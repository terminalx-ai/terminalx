//! Scoped admission into the existing AgentEvent log. No producer is enabled.
//! This is callback identity, not a second provider owner or physical lease.
use super::*;

const MAX_SAFE_SEQUENCE: u64 = (1_u64 << 53) - 1;

#[derive(Default)]
pub(super) struct Admission {
    owners: HashMap<CompactionScope, Owner>,
    degraded: bool,
}

impl Admission {
    /// Nothing is admitted: what a handover can leave behind (#765).
    pub(super) fn is_idle(&self) -> bool {
        self.owners.is_empty() && !self.degraded
    }

    /// Exit alone leaves buffered observations admissible. Once this exact
    /// launch's readers have joined, no callback can use its bindings again.
    /// Keep any uncertainty latch: draining cannot repair a failed append.
    pub(super) fn stdio_drained(&mut self, launch: &Arc<()>, epoch: u64) {
        self.owners.retain(|_, owner| !matches!(&owner.identity,
            Identity::Stdio { launch: owned, epoch: owned_epoch } if Arc::ptr_eq(owned, launch) && *owned_epoch == epoch));
    }
}
#[derive(Clone)]
pub(super) enum Identity {
    Pty { tail: Arc<tui::Tail>, launch: u64 },
    Stdio { launch: Arc<()>, epoch: u64 },
}
#[derive(Clone)]
struct Owner {
    identity: Identity,
    connection: u64,
}

/// Only a current runtime/launch can mint this token. No provider contract is
/// inferred from the existence of a token or from a schema's item_started.
#[derive(Clone)]
pub(crate) struct Token {
    runtime: std::sync::Weak<Mutex<TabRuntime>>,
    scope: CompactionScope,
    owner: Owner,
}
impl Token {
    pub(crate) fn generation(&self) -> u64 { self.owner.connection }
}

/// Uncertain is not rejection-before-write: append may have partially succeeded.
/// Never retry provider input on either outcome. Reconcile history instead.
pub(crate) enum Publication { Committed(AgentEvent), Uncertain(AgentEvent) }

fn current(rt: &TabRuntime, scope: &CompactionScope, owner: &Owner) -> bool {
    if scope.session_id != rt.session_id || scope.tab_id != rt.tab_id || scope.provider != rt.harness { return false; }
    let matches = match (&rt.engine, &owner.identity) {
        (Engine::Cli(cli), Identity::Pty { tail, launch }) => cli.generation == *launch && Arc::ptr_eq(&cli.tail, tail),
        (Engine::CodexStdio(engine), Identity::Stdio { launch, epoch }) => Arc::ptr_eq(&engine.launch, launch) && rt.child.as_ref().is_some_and(|c| c.epoch == *epoch),
        _ => false,
    };
    if !matches { return false; }
    index::get(&rt.session_id).ok().and_then(|entry| entry.tab(&rt.tab_id).map(|tab| {
        tab.follow.conversation == scope.conversation_id && tab.provider_session_id.as_deref() == Some(scope.thread_id.as_str())
    })).unwrap_or(false)
}

fn generation(observation: &CompactionObservation) -> Option<u64> {
    match observation {
        CompactionObservation::ConnectionOpened { generation }
        | CompactionObservation::ContinuityLost { generation, .. }
        | CompactionObservation::ItemStarted { generation, .. }
        | CompactionObservation::ItemCompleted { generation, .. }
        | CompactionObservation::TurnError { generation, .. }
        | CompactionObservation::TurnEnded { generation, .. } => Some(*generation),
        CompactionObservation::CompletionReconciled { .. } => None,
    }
}

fn stamp(rt: &mut TabRuntime, evidence: CompactionEvidence, confirmed_start: bool, persisted: bool) -> AgentEvent {
    rt.seq += 1;
    AgentEvent {
        // A retained operation may belong to the provider before this tab
        // switched harnesses. Keep its validated scope and envelope aligned.
        id: uuid::Uuid::now_v7().to_string(), session_id: rt.session_id.clone(), tab_id: rt.tab_id.clone(), harness: evidence.scope.provider.clone(),
        seq: rt.seq, ts: index::now(), message_ts: None, prompt_request_id: None,
        subagent: evidence.scope.subagent_id.clone().map(|id| SubagentRef { id, label: None }),
        payload: Payload::ContextCompactionLifecycle { evidence, confirmed_start, persisted },
    }
}

impl SessionManager {
    /// Future verified producer entry. Binding itself never confirms compaction.
    /// Generation comes from the serialized tab log sequence, not a local launch
    /// counter. The old connection loses continuity before replacement opens.
    pub(crate) fn bind_compaction(&self, scope: CompactionScope, tail: Arc<tui::Tail>, launch: u64) -> Result<Token> {
        let runtime = self.runtime(&scope.session_id, &scope.tab_id)?;
        let mut rt = runtime.lock().unwrap();
        self.bind_compaction_locked(&mut rt, scope, Identity::Pty { tail, launch })
    }

    pub(super) fn bind_compaction_locked(&self, rt: &mut TabRuntime, scope: CompactionScope, identity: Identity) -> Result<Token> {
        let mut owner = Owner { identity, connection: 0 };
        anyhow::ensure!(current(rt, &scope, &owner), "compaction owner is no longer current");
        anyhow::ensure!(!rt.compaction.degraded, "compaction publication is uncertain");
        if let Some(old) = rt.compaction.owners.remove(&scope) {
            let evidence = CompactionEvidence { scope: scope.clone(), observation: CompactionObservation::ContinuityLost { generation: old.connection, reason: CompactionLoss::Restarted } };
            anyhow::ensure!(matches!(self.commit_compaction(rt, evidence, false)?, Publication::Committed(_)), "compaction replacement append uncertain");
        }
        // Reconcile an earlier backend's open connections before a new binding.
        let mut history = read_compaction_lifecycle_events(&rt.log_path)?;
        self.reconcile_compactions(rt, &mut history)?;
        anyhow::ensure!(!rt.compaction.degraded, "compaction reconciliation uncertain");
        owner.connection = rt.seq.checked_add(1).context("compaction sequence exhausted")?;
        let evidence = CompactionEvidence { scope: scope.clone(), observation: CompactionObservation::ConnectionOpened { generation: owner.connection } };
        anyhow::ensure!(matches!(self.commit_compaction(rt, evidence, false)?, Publication::Committed(_)), "compaction binding append uncertain");
        rt.compaction.owners.insert(scope.clone(), owner.clone());
        Ok(Token { runtime: rt.me.clone(), scope, owner })
    }

    /// Called only for evidence authenticated by a supported current producer.
    /// confirmed_start means verified after-gates work, never /compact/pre-hook.
    /// CompletionReconciled requires positive source history, not a busy status.
    pub(crate) fn publish_compaction(&self, token: &Token, observation: CompactionObservation, confirmed_start: bool) -> Result<Publication> {
        let runtime = self.runtime(&token.scope.session_id, &token.scope.tab_id)?;
        anyhow::ensure!(token.runtime.upgrade().is_some_and(|old| Arc::ptr_eq(&old, &runtime)), "stale compaction runtime");
        let mut rt = runtime.lock().unwrap();
        self.publish_compaction_locked(&mut rt, token, observation, confirmed_start)
    }

    pub(super) fn publish_compaction_locked(&self, rt: &mut TabRuntime, token: &Token, observation: CompactionObservation, confirmed_start: bool) -> Result<Publication> {
        anyhow::ensure!(rt.me.ptr_eq(&token.runtime), "stale compaction runtime");
        let lost = matches!(observation, CompactionObservation::ContinuityLost { .. });
        // A departing owner may retire only its own still-bound connection,
        // even after the engine has already removed its physical launch.
        anyhow::ensure!(lost || current(rt, &token.scope, &token.owner), "stale compaction launch/scope");
        anyhow::ensure!(!rt.compaction.degraded, "compaction publication is uncertain; do not retry provider input");
        anyhow::ensure!(rt.compaction.owners.get(&token.scope).is_some_and(|owner| owner.connection == token.owner.connection), "stale compaction connection");
        anyhow::ensure!(!matches!(observation, CompactionObservation::ConnectionOpened { .. }), "binding owns connection admission");
        anyhow::ensure!(generation(&observation).is_none_or(|g| g == token.owner.connection), "wrong compaction generation");
        anyhow::ensure!(!matches!(observation, CompactionObservation::ItemStarted { .. }) || confirmed_start, "start is not confirmed after provider gates");
        let result = self.commit_compaction(rt, CompactionEvidence { scope: token.scope.clone(), observation }, confirmed_start)?;
        // Buffered completion remains admissible after leader exit until the
        // exact owner's readers drain. Replacement still fences the old token.
        if lost && !matches!(token.owner.identity, Identity::Stdio { .. }) { rt.compaction.owners.remove(&token.scope); }
        Ok(result)
    }

    /// A narrow append-result path, leaving legacy publication semantics alone.
    /// Same runtime lock orders append and fanout as the existing manager. Store
    /// append is not fsync/atomic replacement: no power-loss durability claim.
    fn commit_compaction(&self, rt: &mut TabRuntime, evidence: CompactionEvidence, confirmed_start: bool) -> Result<Publication> {
        anyhow::ensure!(rt.seq <= MAX_SAFE_SEQUENCE - 2, "compaction sequence exceeds portable safe integer");
        let fallback_generation = generation(&evidence.observation).or_else(|| rt.compaction.owners.get(&evidence.scope).map(|o| o.connection)).context("missing compaction connection")?;
        let scope = evidence.scope.clone();
        let event = stamp(rt, evidence, confirmed_start, true);
        let appended = if rt.compaction.degraded { Err(anyhow!("compaction continuity already uncertain")) } else {
            (|| -> Result<()> {
                // A failed old append must not join a new record onto its tail.
                ensure_complete_log_tail(&rt.log_path)?;
                store::append_line(&rt.log_path, &serde_json::to_string(&event)?)
            })()
        };
        let (event, committed) = match appended {
            Ok(()) => (event, true),
            Err(error) => {
                log::error!("compaction append uncertain: {error:#}");
                rt.compaction.degraded = true;
                // Never fan out an optimistic success after an append error.
                let loss = CompactionEvidence { scope, observation: CompactionObservation::ContinuityLost { generation: fallback_generation, reason: CompactionLoss::Disconnected } };
                (stamp(rt, loss, false, false), false)
            }
        };
        self.observer.agent_event(&event);
        self.sink.emit("agent_event", &event);
        if committed {
            self.agent_progress(rt, &event.payload, event.subagent.is_none());
        }
        Ok(if committed { Publication::Committed(event) } else { Publication::Uncertain(event) })
    }

    /// Existing load/reconnect path: read under the same gate as admission.
    /// No second snapshot or provider action. Loss is appended before returning
    /// the history; on append failure the returned/fanned-out loss is explicitly
    /// uncertain and the runtime refuses further positive publication.
    pub(super) fn reconcile_compactions(&self, rt: &mut TabRuntime, events: &mut Vec<AgentEvent>) -> Result<()> {
        if !events.iter().any(|e| matches!(e.payload, Payload::ContextCompactionLifecycle { .. })) { return Ok(()); }
        let mut open = HashMap::new();
        for event in events.iter() {
            if let Payload::ContextCompactionLifecycle { evidence, persisted: true, .. } = &event.payload {
                if evidence.scope.session_id != rt.session_id || evidence.scope.tab_id != rt.tab_id { continue; }
                match evidence.observation {
                    CompactionObservation::ConnectionOpened { generation } => { open.insert((evidence.scope.clone(), generation), ()); }
                    CompactionObservation::ContinuityLost { generation, .. } => { open.remove(&(evidence.scope.clone(), generation)); }
                    _ => {},
                }
            }
        }
        let mut open: Vec<_> = open.into_keys().collect();
        open.sort_by_key(|(_, generation)| *generation);
        for (scope, generation) in open {
            let continuous = !rt.compaction.degraded && rt.compaction.owners.get(&scope).is_some_and(|owner| owner.connection == generation && current(rt, &scope, owner));
            if continuous { continue; }
            rt.compaction.owners.remove(&scope);
            let evidence = CompactionEvidence { scope, observation: CompactionObservation::ContinuityLost { generation, reason: CompactionLoss::Restarted } };
            let event = match self.commit_compaction(rt, evidence, false)? { Publication::Committed(e) | Publication::Uncertain(e) => e };
            events.push(event);
        }
        Ok(())
    }
}

/// Verify in O(1) I/O that an existing event log ends with a newline so a new
/// compaction record is never fused onto a truncated line.
fn ensure_complete_log_tail(path: &std::path::Path) -> Result<()> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    let len = file.metadata()?.len();
    if len == 0 {
        return Ok(());
    }
    file.seek(SeekFrom::End(-1))?;
    let mut last = [0u8; 1];
    file.read_exact(&mut last)?;
    anyhow::ensure!(last[0] == b'\n', "incomplete event log tail");
    Ok(())
}

/// Stream the event log line-by-line and parse only `context_compaction_lifecycle`
/// records so binding never materializes tens of megabytes of unrelated events.
fn read_compaction_lifecycle_events(path: &std::path::Path) -> Result<Vec<AgentEvent>> {
    use std::io::{BufRead, BufReader};
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut line = String::new();
    let mut out = Vec::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.contains("\"context_compaction_lifecycle\"") {
            continue;
        }
        if let Ok(event) = serde_json::from_str::<AgentEvent>(trimmed) {
            if matches!(event.payload, Payload::ContextCompactionLifecycle { .. }) {
                out.push(event);
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_complete_log_tail_checks_final_byte_without_rejecting_empty_or_missing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.jsonl");
        ensure_complete_log_tail(&path).expect("missing file is complete");

        std::fs::write(&path, b"").unwrap();
        ensure_complete_log_tail(&path).expect("empty file is complete");

        std::fs::write(&path, b"{\"seq\":1}\n").unwrap();
        ensure_complete_log_tail(&path).expect("newline-terminated file is complete");

        std::fs::write(&path, b"{\"seq\":1}\n{\"seq\":2").unwrap();
        assert!(ensure_complete_log_tail(&path).is_err(), "truncated tail must error");
    }

    #[test]
    fn read_compaction_lifecycle_events_skips_unrelated_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.jsonl");
        let scope = CompactionScope {
            session_id: "s-1".into(),
            tab_id: "t-1".into(),
            conversation_id: None,
            provider: "claude".into(),
            thread_id: "th-1".into(),
            subagent_id: None,
        };
        let lifecycle = AgentEvent {
            id: "ev-2".into(),
            session_id: "s-1".into(),
            tab_id: "t-1".into(),
            harness: "claude".into(),
            seq: 2,
            ts: "2026-12-30T00:00:00Z".into(),
            message_ts: None,
            prompt_request_id: None,
            subagent: None,
            payload: Payload::ContextCompactionLifecycle {
                evidence: CompactionEvidence {
                    scope,
                    observation: CompactionObservation::ConnectionOpened { generation: 1 },
                },
                confirmed_start: false,
                persisted: true,
            },
        };
        let unrelated = AgentEvent {
            id: "ev-1".into(),
            session_id: "s-1".into(),
            tab_id: "t-1".into(),
            harness: "claude".into(),
            seq: 1,
            ts: "2026-12-30T00:00:00Z".into(),
            message_ts: None,
            prompt_request_id: None,
            subagent: None,
            payload: Payload::ContextCompacted {
                pre_tokens: Some(100),
                post_tokens: Some(20),
            },
        };
        let body = format!(
            "{}\n{}\n",
            serde_json::to_string(&unrelated).unwrap(),
            serde_json::to_string(&lifecycle).unwrap()
        );
        std::fs::write(&path, body).unwrap();

        let events = read_compaction_lifecycle_events(&path).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].seq, 2);
    }
}
