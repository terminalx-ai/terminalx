//! Explicitly experimental, single-owner stdio protocol. No process or store I/O.
//! Contracts/emitter ordering were verified on Codex 0.164.0; later releases
//! only add optional fields to the stable v2 surface used here (checked through
//! 0.166.0). The session manager fences every action by the exact child launch
//! and is the only final writer.
use crate::paths::Canonical;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use anyhow::{bail, ensure, Result};
use serde_json::{json, Value};

use crate::events::*;
use super::owned_transport::{self, Observation};
use crate::harness::ask_ids::AskIds;

pub const MIN_VERSION: &str = "0.164.0";
const MAX_PENDING: usize = 32;
const MAX_ASKS: usize = 64;

#[derive(Debug)]
pub(crate) enum Action {
    Write(Outbound),
    ThreadReady(String),
    Emit(Payload),
    Lifecycle(Observation),
    /// A manual compact command ends without becoming a user/model turn.
    CompactEnded,
    /// Codex took the latest prompt: its turn was started or reported.
    Accepted,
}

/// A queued frame retains the authority that produced it until the last byte.
#[derive(Debug)]
pub(crate) struct Outbound {
    pub line: String,
    validity: WriteValidity,
}
#[derive(Debug)]
enum WriteValidity { Connection, Request { id: u64, discard_if_stale: bool, prompt: bool }, Reply { key: String, allow: Option<bool> } }
impl Outbound {
    pub(crate) fn connection(line: String) -> Self { Self { line, validity: WriteValidity::Connection } }
    /// The frame that hands Codex a prompt: a turn or a manual compaction.
    /// Its sender's authority is checked before its first byte is written.
    pub(crate) fn delivers_prompt(&self) -> bool { matches!(self.validity, WriteValidity::Request { prompt: true, .. }) }
    pub(crate) fn approval(&self) -> Option<(&str, bool)> {
        match &self.validity { WriteValidity::Reply { key, allow: Some(allow) } => Some((key, *allow)), _ => None }
    }
    pub(crate) fn can_discard_unsent(&self) -> bool {
        matches!(self.validity, WriteValidity::Reply { .. } | WriteValidity::Request { discard_if_stale: true, .. })
    }
}
struct Pending { kind: Request, epoch: u64, turn: Option<String> }

#[derive(Clone, Copy)]
enum Request { Initialize, Thread, Turn, Compact, Interrupt }

/// `agent`: the thread of the agent Codex started that asks, whose turn `turn`
/// then is. `None` for the thread the person sees.
struct Ask { id: Value, turn: String, method: String, agent: Option<String> }

/// An agent Codex started for this thread. Its work is not drawn in the chat,
/// but what it asks for is the person's to allow.
#[derive(Default)]
struct Agent { name: Option<String>, turn: Option<String> }

/// What one reply or reasoning item has streamed so far. A reasoning
/// summary's next part starts a new paragraph, as in its completed summary.
struct Stream { item: String, reasoning: bool, part: i64, text: String }

const SUMMARY_BREAK: &str = "\n\n";

pub struct Stdio {
    pub(crate) actual_stance: Option<crate::harness::settings::Stance>,
    /// The secret this launch's app server was given (`RACCOON_HOOK_TOKEN`),
    /// which proves a `terminalx` call comes from this tab. Empty before launch.
    pub(crate) hook_token: String,
    pub launch: Arc<()>,
    pub thread: Option<String>,
    pub exited: bool,
    /// It has exited, and what it wrote before that may still be read
    /// ([`Self::leave`]).
    unread: bool,
    pub blocked: bool,
    pub ready: bool,
    pub lifecycle_lost: bool,
    turn: Option<String>,
    manual_compact: bool,
    next_id: u64,
    pending: HashMap<u64, Pending>,
    turn_epoch: u64,
    /// Both by the app's ids.
    answers: HashMap<String, Ask>,
    asks: HashMap<String, Ask>,
    ask_ids: AskIds,
    /// By their threads.
    agents: HashMap<String, Agent>,
    /// The latest prompt stands in the writer's queue: a turn that begins now
    /// is one Codex began by itself.
    unwritten: bool,
    /// Some of that prompt's bytes are out.
    begun: bool,
    /// The turn's streamed items not yet committed, in the order they began.
    /// Each piece is only a preview; an item is committed once, whole, when
    /// it completes or, failing that, when its turn ends.
    streams: Vec<Stream>,
    usage: crate::harness::metrics::TurnUsage,
    /// Items of this turn already committed: a late piece or a repeated
    /// completion adds nothing.
    committed: HashSet<String>,
    cwd: String,
    model: String,
    /// The thread's resolved model, then the override used by its latest
    /// turn. A null model in turn/start preserves the thread's selection.
    usage_model: Option<String>,
    prompt_model: Option<String>,
    effort: Option<String>,
    mode: String,
    /// Only the initial, explicitly submitted local input. Never replayed.
    first: Option<(String, Vec<(String, String)>)>,
    /// The tab's earlier thread, continued with `thread/resume` instead of a
    /// new `thread/start`. Its turns are not requested back.
    resume: Option<String>,
    /// The latest prompt has not been taken yet: neither its `turn/start`
    /// result nor its `turn/started` has arrived. Failure leaves it as it was.
    awaiting: bool,
    /// The owner has already reported this connection's failure.
    failed: bool,
    /// A cloud workspace creator's route (`cloud_grants::RouteLaunch`) serves
    /// the model it names, whatever the tab asks for.
    routed: bool,
}

/// Read the provider's resolved thread stance, never the requested launch
/// mode. The app-server schema reports a tagged SandboxPolicy object. New
/// shapes, granular approvals and non-human reviewers stay unknown. Extra
/// writable roots must remain inside this checkout, not widen it to `/`.
fn reported_stance(result: &Value, cwd: &str) -> Option<crate::harness::settings::Stance> {
    if result.get("approvalsReviewer").is_some_and(|reviewer| reviewer.as_str() != Some("user")) { return None; }
    let approval = result["approvalPolicy"].as_str()?;
    let raw = &result["sandbox"];
    let sandbox = if let Some(raw) = raw.as_str() {
        raw
    } else {
        let object = raw.as_object()?;
        let kind = object.get("type")?.as_str()?;
        let allowed: &[&str] = match kind {
            "readOnly" => &["type", "networkAccess"],
            "workspaceWrite" => &["type", "networkAccess", "writableRoots", "excludeTmpdirEnvVar", "excludeSlashTmp"],
            "dangerFullAccess" => &["type"],
            _ => return None,
        };
        if object.keys().any(|key| !allowed.contains(&key.as_str())) { return None; }
        for key in ["networkAccess", "excludeTmpdirEnvVar", "excludeSlashTmp"] {
            if object.get(key).is_some_and(|value| !value.is_boolean()) { return None; }
        }
        if let Some(roots) = object.get("writableRoots") {
            let cwd = std::path::Path::new(cwd).canonical().ok()?;
            for root in roots.as_array()? {
                let root = std::path::Path::new(root.as_str()?);
                if !root.is_absolute() || !root.canonical().ok()?.starts_with(&cwd) { return None; }
            }
        }
        match kind { "readOnly" => "read-only", "workspaceWrite" => "workspace-write", "dangerFullAccess" => "danger-full-access", _ => return None }
    };
    Some(crate::harness::settings::Stance::Sandboxed { approval: approval.into(), sandbox: sandbox.into() })
}

/// Whether `codex --version` reports MIN_VERSION or a later release.
pub(crate) fn supported(version: &str) -> bool {
    let release = |text: &str| -> Option<(u64, u64, u64)> {
        let mut parts = text.split(|c: char| !c.is_ascii_digit()).filter(|part| !part.is_empty()).map(str::parse);
        Some((parts.next()?.ok()?, parts.next()?.ok()?, parts.next()?.ok()?))
    };
    let Some(found) = version.trim().strip_prefix("codex-cli ").and_then(release) else { return false };
    release(MIN_VERSION).is_some_and(|min| found >= min)
}

impl Stdio {
    /// The tab's permission mode this launch runs in.
    pub(crate) fn mode(&self) -> &str {
        &self.mode
    }

    pub(crate) fn validate_mode(mode: &str) -> Result<()> {
        let trimmed = mode.trim();
        let allowed = trimmed.is_empty()
            || trimmed.eq_ignore_ascii_case("auto")
            || crate::structured_chat::provider::is_plan_permission_mode(trimmed)
            || crate::structured_chat::provider::is_accept_edits_permission_mode(trimmed)
            || crate::structured_chat::provider::is_bypass_permission_mode(trimmed);
        ensure!(
            allowed,
            "Experimental Codex stdio does not support Ask every time. Choose plan, auto, or bypass for a new experimental session."
        );
        Ok(())
    }

    pub(crate) fn new(cwd: String, model: String, effort: Option<String>, mode: String, resume: Option<String>) -> Self {
        Self { actual_stance: None, hook_token: String::new(), launch: Arc::new(()), thread: None, exited: false, unread: false, blocked: false, ready: false, lifecycle_lost: false,
            usage: Default::default(), usage_model: None, prompt_model: None,
            turn: None, manual_compact: false, next_id: 0, pending: HashMap::new(), asks: HashMap::new(), ask_ids: AskIds::fresh(), agents: HashMap::new(), unwritten: false, begun: false, turn_epoch: 0, answers: HashMap::new(),
            streams: Vec::new(), committed: HashSet::new(), cwd, model, effort, mode, first: None, resume, awaiting: false, failed: false, routed: false }
    }

    /// Start on, and keep, the model a cloud route names (PRO-18): the route's
    /// provider serves that model, not the account's list.
    pub(crate) fn route_model(&mut self, model: String) {
        self.model = model;
        self.routed = true;
    }

    /// A new model or effort reaches Codex with the next turn it starts;
    /// `turn/start` takes both for that turn and the ones after it.
    pub(crate) fn set_model(&mut self, model: &str) {
        if !self.routed { self.model = model.to_owned(); }
    }
    pub(crate) fn set_effort(&mut self, effort: Option<&str>) { self.effort = effort.map(str::to_owned); }

    fn request(&mut self, method: &str, params: Value, kind: Request) -> Result<Action> {
        ensure!(!self.exited && !self.blocked, "Experimental Codex connection is no longer writable");
        ensure!(self.pending.len() < MAX_PENDING, "Too many pending Codex requests");
        self.next_id = self.next_id.checked_add(1).ok_or_else(|| anyhow::anyhow!("request IDs exhausted"))?;
        self.pending.insert(self.next_id, Pending { kind, epoch: self.turn_epoch, turn: self.turn.clone() });
        Ok(Action::Write(Outbound { line: json!({"id": self.next_id, "method": method, "params": params}).to_string(), validity: WriteValidity::Request { id: self.next_id, discard_if_stale: matches!(kind, Request::Interrupt), prompt: matches!(kind, Request::Turn | Request::Compact) } }))
    }

    pub(crate) fn start(&mut self, text: String, images: Vec<(String, String)>) -> Result<Vec<Action>> {
        ensure!(self.next_id == 0, "Codex handshake already started");
        self.manual_compact = text.trim() == "/compact";
        self.awaiting = !self.manual_compact;
        self.first = Some((text, images));
        Ok(vec![self.request("initialize", json!({"clientInfo": {"name": "terminalx_experimental", "title": "TerminalX experimental stdio", "version": env!("CARGO_PKG_VERSION")}, "capabilities": {"experimentalApi": false}}), Request::Initialize)?])
    }

    pub(crate) fn prompt(&mut self, text: String, images: Vec<(String, String)>) -> Result<Vec<Action>> {
        ensure!(self.ready && self.turn.is_none(), "Codex is not ready for another prompt");
        let thread = self.thread.clone().ok_or_else(|| anyhow::anyhow!("missing Codex thread"))?;
        if text.trim() == "/compact" {
            ensure!(images.is_empty(), "Compaction does not accept images");
            self.manual_compact = true;
            self.awaiting = false;
            return Ok(vec![self.request("thread/compact/start", json!({"threadId": thread}), Request::Compact)?]);
        }
        ensure!(!text.trim_start().starts_with('/'), "Only /compact is supported in experimental Codex stdio");
        self.manual_compact = false;
        self.awaiting = true;
        let mut input = vec![json!({"type": "text", "text": text})];
        input.extend(images.into_iter().map(|(mime, data)| json!({"type": "image", "url": format!("data:{mime};base64,{data}")})));
        let model = if self.model.is_empty() { None } else { Some(&self.model) };
        self.prompt_model = model.cloned();
        Ok(vec![self.request("turn/start", json!({"threadId": thread, "input": input, "model": model, "effort": self.effort}), Request::Turn)?])
    }

    pub(crate) fn can_interrupt(&self) -> bool { self.turn.is_some() && !self.exited && !self.blocked }

    pub(crate) fn interrupt(&mut self) -> Result<Vec<Action>> {
        // Before thread/turn acceptance there is no safe interrupt target. Fence
        // the deferred input instead of letting a late handshake send it.
        if self.turn.is_none() {
            self.first = None;
            self.blocked = true;
            bail!("Codex has not reported a turn to interrupt. Stop this experimental session.");
        }
        Ok(vec![self.request("turn/interrupt", json!({"threadId": self.thread, "turnId": self.turn}), Request::Interrupt)?])
    }

    pub(crate) fn answer(&mut self, request: &str, option: &str) -> Result<Vec<Action>> {
        ensure!(!self.exited && !self.blocked, "Codex permission request has expired");
        ensure!(matches!(option, "allow" | "deny"), "Unknown Codex permission decision");
        ensure!(!self.answers.contains_key(request), "An answer to this request is still being delivered; try again when it settles");
        let ask = self.asks.get(request).ok_or_else(|| anyhow::anyhow!("Codex permission request has expired"))?;
        ensure!(self.open(ask), "Codex permission belongs to an earlier turn");
        let result = match ask.method.as_str() {
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => json!({"decision": if option == "allow" { "accept" } else { "decline" }}),
            _ => bail!("Unsupported Codex permission request"),
        };
        let ask = self.asks.remove(request).unwrap();
        let line = json!({"id": ask.id, "result": result}).to_string();
        self.answers.insert(request.to_owned(), ask);
        Ok(vec![Action::Write(Outbound { line, validity: WriteValidity::Reply { key: request.to_owned(), allow: Some(option == "allow") } })])
    }

    pub(crate) fn cancel_asks(&mut self) -> Vec<Action> {
        self.asks.drain().map(|(key, ask)| {
            let line = json!({"id": ask.id, "result": {"decision": "cancel"}}).to_string();
            self.answers.insert(key.clone(), ask);
            Action::Write(Outbound { line, validity: WriteValidity::Reply { key, allow: None } })
        }).collect()
    }

    /// Whether the turn that asked is still running.
    fn open(&self, ask: &Ask) -> bool {
        let turn = match &ask.agent {
            None => self.turn.as_ref(),
            Some(thread) => self.agents.get(thread).and_then(|agent| agent.turn.as_ref()),
        };
        turn == Some(&ask.turn)
    }

    /// The latest prompt's frame was handed to the writer.
    pub(crate) fn prompt_queued(&mut self) { self.unwritten = true; self.begun = false; }

    /// The first bytes of the latest prompt are out: from here on nobody
    /// knows what Codex made of it until it says so.
    pub(crate) fn prompt_begun(&mut self) { self.begun = true; }

    /// Whether the latest prompt waits for its turn with nothing of it written.
    pub(crate) fn never_written(&self) -> bool { self.unwritten && !self.begun && self.turn.is_none() && !self.is_manual_compact() }

    /// Codex has exited. The process is seen to end before the last of its
    /// output is read: that still counts, until [`Self::read_out`]. Nothing is
    /// written to it any more.
    pub(crate) fn leave(&mut self) {
        if !self.exited { self.unread = true; }
        self.exited = true;
    }

    /// Its output is read to the end.
    pub(crate) fn read_out(&mut self) { self.exited = true; self.unread = false; }

    pub(crate) fn unread(&self) -> bool { self.unread }

    /// What a prompt's frame asked, taken back with nothing of it written. A
    /// manual compaction asked nothing.
    pub(crate) fn take_back(&mut self, frame: &Outbound) -> Option<(String, Vec<(String, String)>)> {
        self.withdraw(frame);
        let request: Value = serde_json::from_str(&frame.line).ok()?;
        let mut parts = request["params"]["input"].as_array()?.iter();
        let text = parts.next()?["text"].as_str()?.to_owned();
        let images = parts.filter_map(|part| part["url"].as_str()?.strip_prefix("data:")?.split_once(";base64,")).map(|(mime, data)| (mime.to_owned(), data.to_owned())).collect();
        Some((text, images))
    }

    pub(crate) fn write_is_current(&self, frame: &Outbound) -> bool {
        if self.exited || self.blocked { return false; }
        match &frame.validity {
            WriteValidity::Connection => true,
            WriteValidity::Reply { key, .. } => self.answers.get(key).is_some_and(|ask| self.open(ask)),
            WriteValidity::Request { id, .. } => self.pending.get(id).is_some_and(|pending| match pending.kind {
                Request::Initialize | Request::Thread => true,
                Request::Turn | Request::Compact => pending.epoch == self.turn_epoch && self.turn.is_none(),
                Request::Interrupt => pending.epoch == self.turn_epoch && pending.turn == self.turn && self.turn.is_some(),
            }),
        }
    }

    /// Retire an entirely unsent stale frame or a fully delivered reply. Never
    /// remove a live request on delivery: its response still needs correlation.
    pub(crate) fn retire_write(&mut self, frame: &Outbound, sent: bool) {
        if frame.delivers_prompt() { self.unwritten = false; }
        match &frame.validity {
            WriteValidity::Request { id, .. } if !sent => { self.pending.remove(id); }
            WriteValidity::Reply { key, .. } => { self.answers.remove(key); }
            _ => {},
        }
    }

    /// Whether Codex has yet to take the latest prompt: one that fails now
    /// was never received, and is the reader's to send again.
    pub(crate) fn unaccepted(&self) -> bool { self.awaiting }

    fn accepted(&mut self) -> Option<Action> {
        if self.unwritten { return None; }
        std::mem::take(&mut self.awaiting).then_some(Action::Accepted)
    }

    /// A prompt its sender may no longer give: nothing of it was written, so
    /// its request is forgotten and the connection stays ready for the next.
    /// It is settled as stopped, not awaited as one Codex has yet to take.
    pub(crate) fn withdraw(&mut self, frame: &Outbound) {
        if let Some((key, _)) = frame.approval() {
            if let Some(ask) = self.answers.remove(key) { self.asks.insert(key.to_owned(), ask); }
            return;
        }
        self.retire_write(frame, false);
        if frame.delivers_prompt() { self.manual_compact = false; self.awaiting = false; self.prompt_model = None; }
    }

    pub(crate) fn is_manual_compact(&self) -> bool { self.manual_compact || self.first.as_ref().is_some_and(|(text, _)| text.trim() == "/compact") }

    pub(crate) fn failed(&self) -> bool { self.failed }

    pub(crate) fn fail(&mut self) {
        self.failed = true;
        self.blocked = true;
        self.first = None;
        self.pending.clear();
        self.asks.clear();
        self.answers.clear();
    }

    pub(crate) fn handle(&mut self, line: &str) -> Result<Vec<Action>> {
        let mut actions = self.take(line)?;
        // Nobody is left to read an answer.
        if self.exited { actions.retain(|action| !matches!(action, Action::Write(_))); }
        Ok(actions)
    }

    fn take(&mut self, line: &str) -> Result<Vec<Action>> {
        ensure!(line.len() <= 16 * 1024 * 1024, "Codex protocol frame exceeds limit");
        let v: Value = serde_json::from_str(line)?;
        if self.blocked || (self.exited && !self.unread) {
            // Closing input authority does not discard positive lifecycle
            // evidence buffered before the owned reader reached EOF. Ignore
            // other late frames, including approval requests, without turning
            // them into a protocol failure that masks a later completion.
            return Ok(self.thread.as_deref().and_then(|thread| owned_transport::decode(line, thread))
                .filter(|observation| matches!(observation, Observation::ItemCompleted { .. }))
                .map(Action::Lifecycle).into_iter().collect());
        }
        if let Some(id) = v.get("id") {
            if v.get("method").is_some() {
                if self.exited { return Ok(Vec::new()); }
                return self.server_request(&v, id);
            }
            let Some(pending) = id.as_u64().and_then(|id| self.pending.remove(&id)) else { return Ok(Vec::new()); };
            // Of one that has exited, only what became of the prompt matters.
            if self.exited && !matches!(pending.kind, Request::Turn) { return Ok(Vec::new()); }
            if let Some(error) = v.get("error") { bail!("Codex request failed: {}", error["message"].as_str().unwrap_or("unknown protocol error")); }
            let result = v.get("result").ok_or_else(|| anyhow::anyhow!("Codex response has no result"))?;
            return match pending.kind {
                Request::Initialize => {
                    let (approval, sandbox) = super::stance(&self.mode);
                    let approval = if approval == super::pty::BYPASS { "never" } else { approval };
                    let mut params = json!({"cwd": self.cwd, "model": if self.model.is_empty() { None } else { Some(&self.model) }, "approvalPolicy": approval, "sandbox": sandbox});
                    let method = match &self.resume {
                        Some(thread) => {
                            params["threadId"] = json!(thread);
                            params["excludeTurns"] = json!(true);
                            "thread/resume"
                        }
                        None => "thread/start",
                    };
                    Ok(vec![Action::Write(Outbound::connection(json!({"method":"initialized"}).to_string())),
                        self.request(method, params, Request::Thread)?])
                }
                Request::Thread => {
                    let id = required(&result["thread"], "id")?;
                    ensure!(self.thread.is_none(), "Codex changed thread during initialization");
                    ensure!(self.resume.as_ref().is_none_or(|thread| *thread == id), "Codex resumed a different thread");
                    self.usage_model = result["model"].as_str().filter(|model| !model.is_empty()).map(str::to_owned);
                    self.actual_stance = reported_stance(result, &self.cwd);
                    self.thread = Some(id.clone());
                    self.ready = true;
                    let mut actions = vec![Action::ThreadReady(id)];
                    if let Some((text, images)) = self.first.take() { actions.extend(self.prompt(text, images)?); }
                    Ok(actions)
                }
                Request::Turn => {
                    let id = required(&result["turn"], "id")?;
                    // The notification owns turn lifetime; a delayed response
                    // must not reopen a turn that already completed. It does
                    // say the prompt was taken, whichever of the two is first.
                    let _ = id;
                    Ok(self.accepted().into_iter().collect())
                }
                Request::Compact | Request::Interrupt => Ok(Vec::new()),
            };
        }
        let method = required(&v, "method")?;
        let p = &v["params"];
        if self.thread.is_none() { return Ok(Vec::new()); }
        if p["threadId"].as_str() != self.thread.as_deref() { return self.of_an_agent(&method, p); }
        let mut out = Vec::new();
        if let Some(observation) = owned_transport::decode(line, self.thread.as_deref().unwrap()) {
            out.push(Action::Lifecycle(observation));
        }
        match method.as_str() {
            "turn/started" => {
                self.turn_epoch = self.turn_epoch.checked_add(1).ok_or_else(|| anyhow::anyhow!("turn epochs exhausted"))?;
                self.turn = Some(required(&p["turn"], "id")?);
                self.streams.clear();
                self.committed.clear();
                if let Some(model) = self.prompt_model.take() { self.usage_model = Some(model); }
                self.usage.record(&json!({"type":"turn_context", "payload":{"model": self.usage_model}}), Some(crate::harness::tui::TurnMark::Opened), &mut Vec::new());
                if !self.manual_compact {
                    out.extend(self.accepted());
                    out.push(Action::Emit(Payload::TurnStarted { model: self.usage_model.clone(), provider_session_id: self.thread.clone(), prompt_seq: None, started_by: None, initiating_prompt: None }));
                }
            }
            "turn/completed" => {
                let id = required(&p["turn"], "id")?;
                if self.turn.as_deref() != Some(&id) { return Ok(out); }
                // What the reader saw stream in stays, ahead of the turn's end.
                out.extend(self.unfinished().into_iter().map(Action::Emit));
                self.turn = None;
                self.turn_epoch = self.turn_epoch.checked_add(1).ok_or_else(|| anyhow::anyhow!("turn epochs exhausted"))?;
                // An agent of the turn may go on after it, and gets its answer.
                self.answers.retain(|_, ask| ask.agent.is_some());
                // Terminal notifications outrank a delayed RPC error for that
                // turn. In particular an already-sent interrupt may race its
                // natural completion; its stale error cannot fail the next turn.
                self.pending.retain(|_, pending| matches!(pending.kind, Request::Initialize | Request::Thread));
                for (request_id, ask) in self.asks.drain() {
                    // It would wait for its answer although nobody is asked any more.
                    if ask.agent.is_some() { out.push(Action::Write(refusal(&ask.id, &ask.method))); }
                    out.push(Action::Emit(lapsed(request_id)));
                }
                if self.manual_compact {
                    self.manual_compact = false;
                    out.push(Action::CompactEnded);
                } else {
                    let status = match p["turn"]["status"].as_str() {
                        Some("completed") => TurnStatus::Ok,
                        Some("failed") => TurnStatus::Error,
                        Some("interrupted") => TurnStatus::Aborted,
                        _ => bail!("Unknown Codex terminal turn status"),
                    };
                    let error = &p["turn"]["error"];
                    // A turn's error is about its model request, so a 401
                    // there is Codex's own sign-in being refused (#667).
                    let auth_failed = status == TurnStatus::Error
                        && (error["codexErrorInfo"] == "unauthorized"
                            || error["codexErrorInfo"].as_object().is_some_and(|info| info.values().any(|detail| detail["httpStatusCode"] == 401))
                            || error["message"].as_str().is_some_and(crate::recovery::sign_in_refused));
                    out.push(Action::Emit(Payload::TurnCompleted { status, final_text: error["message"].as_str().map(str::to_owned), usage: None, duration_ms: None, head: None, auth_failed, detail: None }));
                }
            }
            "turn/plan/updated" => {
                if let Some(events) = super::plan::notification(p, self.turn.as_deref()) {
                    out.extend(events.iter().flat_map(crate::structured_chat::structured_event_to_payloads).map(Action::Emit));
                }
            }
            "item/agentMessage/delta" => out.extend(self.stream(required(p, "itemId")?, false, 0, p["delta"].as_str().unwrap_or_default())),
            "item/reasoning/summaryTextDelta" => out.extend(self.stream(required(p, "itemId")?, true, p["summaryIndex"].as_i64().unwrap_or(0), p["delta"].as_str().unwrap_or_default())),
            "item/started" | "item/completed" => {
                let item = &p["item"];
                let id = required(item, "id")?;
                let completed = method == "item/completed";
                match item["type"].as_str() {
                    Some("subAgentActivity") => {
                        let name = item["agentPath"].as_str().and_then(|path| path.rsplit('/').next()).filter(|name| !name.is_empty());
                        if let (Some(thread), Some(name)) = (item["agentThreadId"].as_str(), name) {
                            self.agents.entry(thread.to_owned()).or_default().name = Some(name.to_owned());
                        }
                    }
                    // The lifecycle channel above is the sole compaction source.
                    Some("contextCompaction" | "userMessage") => {},
                    Some("agentMessage") if completed => out.extend(self.commit(&id, false, item["text"].as_str().unwrap_or_default())),
                    Some("reasoning") if completed => {
                        let summary: Vec<&str> = item["summary"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|part| !part.is_empty()).collect();
                        out.extend(self.commit(&id, true, &summary.join(SUMMARY_BREAK)));
                    }
                    Some("mcpToolCall") if item["server"] == "terminalx" && item["tool"] == "update_steps" && !completed => {
                        out.push(Action::Emit(Payload::ToolCallStarted {
                            call_id: id, name: "mcp__terminalx__update_steps".into(),
                            tool_type: ToolType::Plan, input: item["arguments"].clone(), title: None,
                        }));
                    }
                    Some(kind @ ("commandExecution" | "fileChange" | "mcpToolCall" | "webSearch")) => {
                        if completed {
                            out.push(Action::Emit(Payload::ToolCallCompleted { call_id: id, result: ToolResult { text: item["aggregatedOutput"].as_str().unwrap_or("").to_owned(), is_error: matches!(item["status"].as_str(), Some("failed" | "declined")), exit_code: item["exitCode"].as_i64().and_then(|n| i32::try_from(n).ok()), structured: Some(item.clone()), ..Default::default() } }));
                        } else {
                            out.push(Action::Emit(Payload::ToolCallStarted { call_id: id, name: kind.into(), tool_type: match kind { "commandExecution" => ToolType::Shell, "fileChange" => ToolType::FileEdit, "webSearch" => ToolType::Web, _ => ToolType::Mcp }, input: item.clone(), title: None }));
                        }
                    }
                    _ => {},
                }
            }
            "thread/tokenUsage/updated" => {
                if self.turn.is_none() || self.manual_compact || p["turnId"].as_str().is_some_and(|id| Some(id) != self.turn.as_deref()) { return Ok(out); }
                let usage = &p["tokenUsage"];
                let counts = |value: &Value| if value.is_object() { json!({
                    "input_tokens": value["inputTokens"], "cached_input_tokens": value["cachedInputTokens"],
                    "output_tokens": value["outputTokens"], "reasoning_output_tokens": value["reasoningOutputTokens"], "total_tokens": value["totalTokens"],
                }) } else { Value::Null };
                let record = json!({"type":"event_msg", "payload":{"type":"token_count", "info":{
                    "total_token_usage": counts(&usage["total"]), "last_token_usage": counts(&usage["last"]),
                }}});
                let mut mapped = vec![Payload::UsageUpdate(Usage { context_used: usage["last"]["totalTokens"].as_u64(), context_max: usage["modelContextWindow"].as_u64(), ..Default::default() })];
                self.usage.record(&record, None, &mut mapped);
                out.extend(mapped.into_iter().map(Action::Emit));
            }
            "serverRequest/resolved" => out.extend(self.resolved(p)),
            "error" if p["willRetry"].as_bool() == Some(true) => out.push(Action::Emit(Payload::Status { text: "Codex is retrying its request".into(), handoff: None })),
            "error" => out.push(Action::Emit(Payload::Error { message: p["error"]["message"].as_str().unwrap_or("Codex reported an error").to_owned(), fatal: false, detail: None })),
            _ => {},
        }
        Ok(out)
    }

    /// Said of another thread on this connection, which is one of an agent's.
    fn of_an_agent(&mut self, method: &str, p: &Value) -> Result<Vec<Action>> {
        let Some(thread) = p["threadId"].as_str() else { return Ok(Vec::new()) };
        match method {
            "turn/started" => {
                self.agents.entry(thread.to_owned()).or_default().turn = Some(required(&p["turn"], "id")?);
                Ok(Vec::new())
            }
            "turn/completed" => {
                if let Some(agent) = self.agents.get_mut(thread) { agent.turn = None; }
                self.answers.retain(|_, ask| ask.agent.as_deref() != Some(thread));
                let over: Vec<String> = self.asks.iter().filter(|(_, ask)| ask.agent.as_deref() == Some(thread)).map(|(key, _)| key.clone()).collect();
                Ok(over.into_iter().map(|key| { self.asks.remove(&key); Action::Emit(lapsed(key)) }).collect())
            }
            "serverRequest/resolved" => Ok(self.resolved(p).into_iter().collect()),
            _ => Ok(Vec::new()),
        }
    }

    /// Codex settled a request itself. The writer may still hold an unsent
    /// answer: that card is retired too, without reporting the queued consent
    /// as delivered. A later duplicate sees neither state and says nothing.
    fn resolved(&mut self, p: &Value) -> Option<Action> {
        let key = self.ask_ids.of(&p["requestId"]);
        let queued = self.answers.remove(&key).is_some();
        let asking = self.asks.remove(&key).is_some();
        (queued || asking).then(|| Action::Emit(lapsed(key)))
    }

    /// A streamed piece of an item, shown as a live preview of its block.
    fn stream(&mut self, item: String, reasoning: bool, part: i64, delta: &str) -> Option<Action> {
        if delta.is_empty() || self.committed.contains(&item) { return None; }
        let at = match self.streams.iter().position(|stream| stream.item == item) {
            Some(at) => at,
            None => {
                self.streams.push(Stream { item, reasoning, part, text: String::new() });
                self.streams.len() - 1
            }
        };
        let stream = &mut self.streams[at];
        let mut text = String::new();
        if part != stream.part {
            stream.part = part;
            if !stream.text.is_empty() { text.push_str(SUMMARY_BREAK); }
        }
        text.push_str(delta);
        stream.text.push_str(&text);
        let block = block(&stream.item);
        Some(Action::Emit(Payload::Delta(if reasoning { Delta::ThinkingDelta { block, text } } else { Delta::TextDelta { block, text } })))
    }

    /// An item is committed once: with the text it completed with, or else
    /// what it streamed.
    fn commit(&mut self, item: &str, reasoning: bool, text: &str) -> Option<Action> {
        if !self.committed.insert(item.to_owned()) { return None; }
        let streamed = self.streams.iter().position(|stream| stream.item == item).map(|at| self.streams.remove(at).text);
        let text = if text.is_empty() { streamed.unwrap_or_default() } else { text.to_owned() };
        (!text.is_empty()).then(|| Action::Emit(committed(item, reasoning, text)))
    }

    /// What the turn streamed of items that never completed, committed as it
    /// ends without them: by its end, a lost connection or Stop.
    pub(crate) fn unfinished(&mut self) -> Vec<Payload> {
        let mut out = Vec::new();
        for stream in std::mem::take(&mut self.streams) {
            self.committed.insert(stream.item.clone());
            out.push(committed(&stream.item, stream.reasoning, stream.text));
        }
        out
    }

    fn server_request(&mut self, v: &Value, id: &Value) -> Result<Vec<Action>> {
        ensure!(!self.exited, "Codex exited before its request was handled");
        let method = required(v, "method")?;
        let p = &v["params"];
        ensure!(id.is_string() || id.is_i64() || id.is_u64(), "Invalid Codex request ID");
        let key = self.ask_ids.of(id);
        ensure!(self.asks.len() + self.answers.len() < MAX_ASKS && !self.asks.contains_key(&key) && !self.answers.contains_key(&key), "Duplicate or excessive Codex approval requests");
        let ask = Ask {
            id: id.clone(), turn: p["turnId"].as_str().unwrap_or_default().to_owned(), method: method.clone(),
            agent: p["threadId"].as_str().filter(|thread| Some(*thread) != self.thread.as_deref()).map(str::to_owned),
        };
        // Asked by a turn that is over, or by an agent whose work outlasted the
        // turn the person sees: nobody is there to be asked. It is refused, and
        // Codex goes on.
        if self.turn.is_none() || !self.open(&ask) {
            return Ok(vec![Action::Write(refusal(id, &method)), Action::Emit(Payload::Status { text: "Codex asked for an approval outside the turn you see. Nothing was approved.".into(), handoff: None })]);
        }
        if !approval(&method) {
            // Fail closed for protocol extensions; never synthesize consent.
            self.answers.insert(key.clone(), ask);
            return Ok(vec![Action::Write(Outbound { validity: WriteValidity::Reply { key, allow: None }, ..refusal(id, &method) }), Action::Emit(Payload::Error { message: format!("Experimental Codex stdio cannot handle {method}. No approval was granted."), fatal: false, detail: None })]);
        }
        // Only a yes for this once has to be on offer. Codex 0.180 lists
        // "cancel" and not "decline", and honours a "decline" all the same.
        // Without that yes there is nothing to ask the person: it is declined
        // and they are told, and the turn goes on. As a notice of the app's
        // own, since the chat keeps no error's words.
        if p.get("availableDecisions").and_then(Value::as_array).is_some_and(|decisions| !decisions.iter().any(|d| d == "accept")) {
            self.answers.insert(key.clone(), ask);
            return Ok(vec![Action::Write(Outbound { validity: WriteValidity::Reply { key, allow: None }, ..refusal(id, &method) }), Action::Emit(Payload::Status { text: "Codex asked for an approval that cannot be given for this once only. Nothing was approved.".into(), handoff: None })]);
        }
        let agent_type = ask.agent.as_ref().and_then(|thread| self.agents.get(thread)?.name.clone());
        let agent_id = ask.agent.clone();
        self.asks.insert(key.clone(), ask);
        Ok(vec![Action::Emit(Payload::PermissionRequested { request_id: key, tool_use_id: required(p, "itemId")?, tool_name: method, input: p.clone(), cwd: p["cwd"].as_str().map(str::to_owned), title: Some("Codex requests approval".into()), description: p["reason"].as_str().map(str::to_owned), reason: None, agent_id, agent_type, options: vec![PermissionOption { id: "allow".into(), label: "Allow once".into(), kind: PermissionOptionKind::AllowOnce }, PermissionOption { id: "deny".into(), label: "Deny".into(), kind: PermissionOptionKind::Deny }] })])
    }
}

fn approval(method: &str) -> bool { matches!(method, "item/commandExecution/requestApproval" | "item/fileChange/requestApproval") }

/// The answer to a request the person is not asked about.
fn refusal(id: &Value, method: &str) -> Outbound {
    Outbound::connection(if approval(method) {
        json!({"id": id, "result": {"decision": "decline"}})
    } else {
        json!({"id": id, "error": {"code": -32601, "message": "This request is not supported by TerminalX experimental stdio"}})
    }.to_string())
}

fn lapsed(request_id: String) -> Payload {
    Payload::PermissionDecided { request_id, tool_use_id: None, allowed: false, label: "Lapsed".into(), automatic: true }
}

fn required(value: &Value, key: &str) -> Result<String> {
    value[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned).ok_or_else(|| anyhow::anyhow!("Codex frame missing {key}"))
}
fn block(id: &str) -> BlockRef { BlockRef { message_id: id.into(), index: 0 } }
fn committed(item: &str, reasoning: bool, text: String) -> Payload {
    let block = Some(block(item));
    if reasoning { Payload::Reasoning { block, text } } else { Payload::AssistantText { block, text } }
}

#[cfg(test)]
#[path = "stdio_tests.rs"]
mod tests;
