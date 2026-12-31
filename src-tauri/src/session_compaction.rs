//! Scoped admission into the existing AgentEvent log. No producer is enabled.
//! This is callback identity, not a second provider owner or physical lease.
use super::*;

const MAX_SAFE_SEQUENCE: u64 = (1_u64 << 53) - 1;

#[derive(Default)]
pub(super) struct Admission {
    owners: HashMap<CompactionScope, Owner>,
}

impl Admission {
    /// Nothing is admitted: what a handover can leave behind (#765).
    pub(super) fn is_idle(&self) -> bool {
        self.owners.is_empty()
    }

    /// Exit alone leaves buffered observations admissible. Once this exact
    /// launch's readers have joined, no callback can use its bindings again.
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

fn stamp(rt: &mut TabRuntime, evidence: CompactionEvidence, confirmed_start: bool) -> AgentEvent {
    rt.seq += 1;
    AgentEvent {
        // A retained operation may belong to the provider before this tab
        // switched harnesses. Keep its validated scope and envelope aligned.
        id: uuid::Uuid::now_v7().to_string(), session_id: rt.session_id.clone(), tab_id: rt.tab_id.clone(), harness: evidence.scope.provider.clone(),
        seq: rt.seq, ts: index::now(), message_ts: None, prompt_request_id: None,
        subagent: evidence.scope.subagent_id.clone().map(|id| SubagentRef { id, label: None }),
        payload: Payload::ContextCompactionLifecycle { evidence, confirmed_start, persisted: true },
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
        if let Some(old) = rt.compaction.owners.remove(&scope) {
            let evidence = CompactionEvidence { scope: scope.clone(), observation: CompactionObservation::ContinuityLost { generation: old.connection, reason: CompactionLoss::Restarted } };
            self.commit_compaction(rt, evidence, false)?;
        }
        // Reconcile an earlier backend's open connections before a new binding.
        let mut history = read_compaction_lifecycle_events(&rt.log_path)?;
        self.reconcile_compactions(rt, &mut history)?;
        owner.connection = rt.seq.checked_add(1).context("compaction sequence exhausted")?;
        let evidence = CompactionEvidence { scope: scope.clone(), observation: CompactionObservation::ConnectionOpened { generation: owner.connection } };
        self.commit_compaction(rt, evidence, false)?;
        rt.compaction.owners.insert(scope.clone(), owner.clone());
        Ok(Token { runtime: rt.me.clone(), scope, owner })
    }

    /// Called only for evidence authenticated by a supported current producer.
    /// confirmed_start means verified after-gates work, never /compact/pre-hook.
    /// CompletionReconciled requires positive source history, not a busy status.
    pub(crate) fn publish_compaction(&self, token: &Token, observation: CompactionObservation, confirmed_start: bool) -> Result<AgentEvent> {
        let runtime = self.runtime(&token.scope.session_id, &token.scope.tab_id)?;
        anyhow::ensure!(token.runtime.upgrade().is_some_and(|old| Arc::ptr_eq(&old, &runtime)), "stale compaction runtime");
        let mut rt = runtime.lock().unwrap();
        self.publish_compaction_locked(&mut rt, token, observation, confirmed_start)
    }

    pub(super) fn publish_compaction_locked(&self, rt: &mut TabRuntime, token: &Token, observation: CompactionObservation, confirmed_start: bool) -> Result<AgentEvent> {
        anyhow::ensure!(rt.me.ptr_eq(&token.runtime), "stale compaction runtime");
        let lost = matches!(observation, CompactionObservation::ContinuityLost { .. });
        // A departing owner may retire only its own still-bound connection,
        // even after the engine has already removed its physical launch.
        anyhow::ensure!(lost || current(rt, &token.scope, &token.owner), "stale compaction launch/scope");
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

    /// Same runtime lock orders append and fanout as the existing manager. What cannot be saved now is kept behind
    /// what is, like every entry of a chat: the agent it tells of goes on, and must not be stopped for it.
    fn commit_compaction(&self, rt: &mut TabRuntime, evidence: CompactionEvidence, confirmed_start: bool) -> Result<AgentEvent> {
        anyhow::ensure!(rt.seq <= MAX_SAFE_SEQUENCE - 2, "compaction sequence exceeds portable safe integer");
        anyhow::ensure!(generation(&evidence.observation).is_some() || rt.compaction.owners.contains_key(&evidence.scope), "missing compaction connection");
        let event = stamp(rt, evidence, confirmed_start);
        store::append_or_keep(&rt.log_path, &serde_json::to_string(&event)?);
        self.observer.agent_event(&event);
        self.sink.emit("agent_event", &event);
        self.agent_progress(rt, &event.payload, event.subagent.is_none());
        Ok(event)
    }

    /// Existing load/reconnect path: read under the same gate as admission.
    /// No second snapshot or provider action. Loss is appended before returning
    /// the history.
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
            let continuous = rt.compaction.owners.get(&scope).is_some_and(|owner| owner.connection == generation && current(rt, &scope, owner));
            if continuous { continue; }
            rt.compaction.owners.remove(&scope);
            let evidence = CompactionEvidence { scope, observation: CompactionObservation::ContinuityLost { generation, reason: CompactionLoss::Restarted } };
            events.push(self.commit_compaction(rt, evidence, false)?);
        }
        Ok(())
    }
}

/// Stream the event log line-by-line and parse only `context_compaction_lifecycle`
/// records so binding never materializes tens of megabytes of unrelated events.
fn read_compaction_lifecycle_events(path: &std::path::Path) -> Result<Vec<AgentEvent>> {
    let lines = match store::log_lines(path, u64::MAX) {
        Ok(lines) => lines,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    Ok(lines
        .filter(|line| line.contains("\"context_compaction_lifecycle\""))
        .filter_map(|line| serde_json::from_str::<AgentEvent>(&line).ok())
        .filter(|event| matches!(event.payload, Payload::ContextCompactionLifecycle { .. }))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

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
