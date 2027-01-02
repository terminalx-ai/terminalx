//! Agent Client Protocol: JSON-RPC both ways over stdio, spoken by
//! `cursor-agent acp` and any other `acp` speaker. Like the Codex module this
//! is a state machine: each inbound line becomes actions the session manager
//! applies, so the whole exchange can be replayed from fixtures.
//!
//! Facts pinned by capture (cursor-agent 2026.04.17):
//! - `initialize` answers with `authMethods`; a session cannot be opened until
//!   `authenticate` has been called with one of them, and an agent that is not
//!   logged in fails there with "Authentication required".
//! - `agentCapabilities.loadSession` gates `session/load` for resume.
//!
//! The rest follows the protocol: `session/update` notifications carry
//! message chunks, thoughts, tool calls and their updates; the agent asks for
//! permission with `session/request_permission` and for files with `fs/*`;
//! the `session/prompt` result closes the turn with a stop reason.

use std::collections::HashMap;

use serde_json::{json, Value};

use crate::events::*;
use crate::harness::settings::{Setting, Signal};
pub use crate::harness::Action;
use crate::harness::ProviderAction;
use crate::session::provider_authority::{Correlation, OperationContext};

/// Native sidecars only: neither wire data nor callback TLS can create one.
/// The session owner supplies contexts admitted at the ORIGINAL ingress.
#[derive(Default)]
struct Carriers {
    requests: HashMap<u64, OperationContext>,
    stashed: Option<OperationContext>,
    settings: HashMap<String, OperationContext>,
    answers: HashMap<String, PermissionAnswer>,
    deferred: Vec<ProviderAction>,
}

// Semantic choice is native metadata, separate from physical delivery and
// opaque provider IDs. Bind it to the exact original answer attempt.
struct PermissionAnswer {
    context: OperationContext,
    allowed: bool,
}

struct PendingFsWrite {
    raw_id: Value,
    path: String,
    content: String,
}

struct PermissionRequest {
    id: u64,
    choices: HashMap<String, Option<bool>>,
    fs_write: Option<PendingFsWrite>,
}

const ACP_MAX_READ_BYTES: u64 = 10 * 1024 * 1024;
const ACP_MAX_WRITE_BYTES: usize = 10 * 1024 * 1024;

/// A single nonblocking pipe attempt, performed inside the owner's short
/// original-context admission. The owner must release every gate on return.
pub(crate) enum Chunk { Written(usize), Capacity, Deferred, Withdrawn }

/// Frame serialization belongs to this exact child, never a PID lookup. This
/// support is deliberately NOT called by the legacy SessionManager writer.
pub(crate) fn write_carried_frame(
    context: &OperationContext, child: &std::sync::Arc<crate::harness::host::LiveChild>, line: &str,
    mut chunk: impl FnMut(&OperationContext, &std::sync::Arc<crate::harness::host::LiveChild>, &[u8]) -> anyhow::Result<Chunk>,
    mut wait: impl FnMut() -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    // Acquire this outside all policy/session/sender/runtime gates.
    let _frame = match child.input_frame() {
        Ok(frame) => frame,
        Err(error) => { context.withdraw(); return Err(error); }
    };
    let mut bytes = line.as_bytes().to_vec();
    bytes.push(b'\n');
    let mut offset = 0;
    let mut deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let result = (|| {
        while offset < bytes.len() {
            anyhow::ensure!(std::time::Instant::now() < deadline, "ACP carried frame stalled; never replay");
            match chunk(context, child, &bytes[offset..])? {
                Chunk::Written(n) => {
                    anyhow::ensure!(n > 0 && n <= bytes.len() - offset, "ACP pipe closed or invalid chunk size");
                    offset += n;
                    deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
                }
                Chunk::Capacity | Chunk::Deferred => wait()?,
                Chunk::Withdrawn => anyhow::bail!("original ACP operation withdrawn"),
            }
        }
        Ok(())
    })();
    if result.is_err() {
        context.withdraw();
        // A partial JSON line must never be completed by another operation.
        // Close ONLY the captured pipe, even if runtime now owns a successor.
        if offset > 0 { child.close_stdin(); }
    }
    result
}

pub struct SpawnPlan {
    pub program: std::path::PathBuf,
    pub args: Vec<String>,
    /// Variables the agent is given. The app's own for the tab are set after
    /// them, so they win.
    pub env: Vec<(String, String)>,
}

/// The binary a harness id runs, and how it is asked to speak ACP.
pub fn spawn_plan(binary: &str) -> Option<SpawnPlan> {
    let program = crate::binpath::resolve(binary)?;
    Some(SpawnPlan { program, args: vec!["acp".into()], env: Vec::new() })
}

/// A custom agent's program, its arguments and its variables, as approved.
pub fn custom_spawn_plan(agent: &crate::store::settings::CustomAgent) -> SpawnPlan {
    SpawnPlan { program: agent.command.clone().into(), args: agent.args.clone(), env: agent.env.iter().map(|(key, value)| (key.clone(), value.clone())).collect() }
}

/// What starts the ACP agent of a tab on `harness`, or why it may not start.
pub fn launch_plan(harness: &str) -> anyhow::Result<SpawnPlan> {
    match crate::harness::HarnessId::parse(harness) {
        crate::harness::HarnessId::Acp(binary) => spawn_plan(&binary).ok_or_else(|| anyhow::anyhow!("{binary} is not installed. Install it and log in, then try again.")),
        crate::harness::HarnessId::Custom(id) => {
            let settings = crate::store::settings::load();
            crate::harness::custom::approved(&settings, &id).map(custom_spawn_plan)
        }
        _ => anyhow::bail!("That agent does not speak ACP."),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Pending {
    Initialize,
    Authenticate,
    SessionNew,
    SessionLoad,
    Prompt,
    SetMode,
    /// The model asked for, so the reply says which one it is about;
    /// `opening` when it is the tab's own model being put on a new session
    /// rather than a change somebody just asked for.
    SetModel { model: String, opening: bool, request_id: Option<String> },
}

/// Kept with the prompt across initialization, session load/new and any
/// queued write. Admission is rechecked by the owner at the physical pipe.
#[derive(Clone)]
pub struct Delivery {
    pub seq: u64,
    pub privacy: Option<crate::data_privacy::Ticket>,
    pub mobile: Option<crate::local_runtime::mobile::WritePermit>,
    pub shared: Option<crate::local_sharing::WritePermit>,
    pub portfolio_manager: bool,
}

pub struct PromptWrite {
    pub id: u64,
    pub line: String,
    pub delivery: Delivery,
    pub started: Payload,
}

struct Stashed { text: String, images: Vec<(String, String)>, delivery: Option<Delivery> }

#[derive(Default)]
pub struct Acp {
    carriers: Carriers,
    next_id: u64,
    pending: HashMap<u64, Pending>,
    pub session_id: Option<String>,
    pub ready: bool,
    stashed: Option<Stashed>,
    opening: bool,
    undelivered: HashMap<u64, u64>,
    pub opening_model_request: Option<String>,
    pub writing: Option<u64>,
    pub deferred_writes: Vec<(Action, Option<crate::data_privacy::Ticket>)>,
    cwd: String,
    /// The MCP servers the session opens with, in ACP's stdio shape
    /// (`mcp_server::acp_mcp_servers`); empty when the tab gets none.
    mcp_servers: Vec<Value>,
    pub model: Option<String>,
    /// The model the agent last said the session is on, when it says.
    agent_model: Option<String>,
    pub mode: String,
    resume: Option<String>,
    load_supported: bool,
    loading: bool,
    auth_method: Option<String>,
    /// (id, name) of the agent's own modes, from `session/new`.
    modes: Vec<(String, String)>,
    current_mode: Option<String>,
    /// Open permission requests: our request id → the agent's JSON-RPC id.
    asks: HashMap<String, PermissionRequest>,
    ask_ids: crate::harness::ask_ids::AskIds,
    text_buf: String,
    thought_buf: String,
    block_seq: u64,
    open_tools: HashMap<String, ToolType>,
    turn_started_at: Option<std::time::Instant>,
}

fn block(id: &str) -> BlockRef {
    BlockRef { message_id: id.into(), index: 0 }
}

fn tool_type(kind: &str) -> ToolType {
    match kind {
        "read" => ToolType::FileRead,
        "edit" => ToolType::FileEdit,
        "delete" | "move" => ToolType::FileWrite,
        "search" => ToolType::Search,
        "execute" => ToolType::Shell,
        "fetch" => ToolType::Web,
        "think" => ToolType::Plan,
        _ => ToolType::Other,
    }
}

/// Whether an agent's error says that it is not signed in. Not every error
/// with "auth" or "login" in it: an author and a tool's authorization header
/// have nothing to do with that, and in a team such an agent would be held as
/// signed out.
fn asks_to_sign_in(error: &str) -> bool {
    const WORDS: [&str; 9] = [
        "authentication required", "authentication is required", "auth required", "not authenticated", "please login", "agent login",
        "login failed", "login has expired", "invalid authentication credentials",
    ];
    // A proxy that wants a sign-in of its own (407) is not the agent's account.
    let error = error.to_ascii_lowercase().replace("proxy authentication required", "");
    WORDS.iter().any(|words| error.contains(words)) || crate::recovery::sign_in_refused(&error)
}

impl Acp {
    pub fn new(cwd: &str, resume: Option<String>, model: Option<String>, mode: &str) -> Self {
        Self { cwd: cwd.into(), resume, model, mode: mode.into(), ..Default::default() }
    }

    /// The MCP servers to open the session with (`session/new`, `session/load`).
    pub fn with_mcp_servers(mut self, servers: Vec<Value>) -> Self {
        self.mcp_servers = servers;
        self
    }

    /// A carried opening may not be borrowed by a different queued sender.
    /// If it is retired, the owner restarts the association for its successor.
    pub(crate) fn start_carried(&mut self, text: String, images: Vec<(String, String)>,
        delivery: Delivery, context: OperationContext) -> anyhow::Result<Vec<ProviderAction>> {
        anyhow::ensure!(!self.opening && !self.ready, "ACP opening already has an original operation or completed session");
        self.carriers.stashed = Some(context.clone());
        let actions = self.start_with_delivery(text, images, Some(delivery));
        self.carry(actions, &context)
    }

    pub(crate) fn prompt_carried(&mut self, text: String, images: Vec<(String, String)>,
        delivery: Delivery, context: OperationContext) -> anyhow::Result<Vec<ProviderAction>> {
        anyhow::ensure!(self.ready, "carried prompt requires an admitted completed opening");
        self.carriers.stashed = Some(context.clone());
        let actions = self.prompt_with_delivery(text, images, Some(delivery));
        self.carry(actions, &context)
    }

    /// Separate Configure context, never derived from the opening's Drive.
    /// Its correlation retains the native pending settings ID, independently
    /// of the legacy model-refusal ID and the numeric ACP JSON-RPC request.
    pub(crate) fn retain_setting(&mut self, context: OperationContext) -> anyhow::Result<()> {
        let Correlation::Setting { setting, .. } = context.correlation() else {
            anyhow::bail!("ACP setting lacks original settings request identity");
        };
        anyhow::ensure!(matches!(setting.as_str(), "model" | "mode"), "unsupported ACP setting");
        let id = context.operation_id().to_string();
        if let Some(old) = self.carriers.settings.insert(setting.clone(), context) {
            if old.operation_id() != id { old.withdraw(); }
        }
        Ok(())
    }

    pub(crate) fn set_model_carried(&mut self, model: &str, model_request: Option<String>,
        context: OperationContext) -> anyhow::Result<Vec<ProviderAction>> {
        anyhow::ensure!(matches!(context.correlation(), Correlation::Setting { setting, .. } if setting == "model"), "wrong ACP setting context");
        self.retain_setting(context.clone())?;
        let actions = self.set_requested_model(model, model_request);
        self.carry(actions, &context)
    }

    pub(crate) fn set_mode_carried(&mut self, mode: &str, context: OperationContext) -> anyhow::Result<Vec<ProviderAction>> {
        anyhow::ensure!(matches!(context.correlation(), Correlation::Setting { setting, .. } if setting == "mode"), "wrong ACP setting context");
        self.retain_setting(context.clone())?;
        let actions = self.set_mode(mode);
        self.carry(actions, &context)
    }

    /// Peek before consuming ANY adapter state. The session owner must first
    /// check the exact association and invoke try_callback ONCE for the whole
    /// response batch. It calls handle_carried_response inside that closure,
    /// where follow-ons can be derived before the parent becomes Delivered.
    pub(crate) fn response_context(&self, line: &str) -> Option<OperationContext> {
        let value: Value = serde_json::from_str(line).ok()?;
        if value.get("method").is_some() { return None; }
        self.carriers.requests.get(&value["id"].as_u64()?).cloned()
    }

    pub(crate) fn request_current(&self, id: u64, context: &OperationContext) -> bool {
        self.pending.contains_key(&id) && self.carriers.requests.get(&id).is_some_and(|original|
            original.operation_id() == context.operation_id() && original.correlation() == context.correlation())
    }

    /// Called by the owner after denied dispatch/callback, without interpreting
    /// the reply. Exact removal keeps stale equal-value replies bounded and
    /// cannot cancel a replacement request merely because a value matches.
    pub(crate) fn retire_request(&mut self, id: u64, context: &OperationContext) -> bool {
        if !self.request_current(id, context) { return false; }
        self.withdraw_delivery(id);
        true
    }

    pub(crate) fn interrupt_carried(&mut self, context: OperationContext) -> anyhow::Result<Vec<ProviderAction>> {
        anyhow::ensure!(matches!(context.correlation(), Correlation::Control { kind, .. } if kind == "interrupt"), "ACP interrupt requires original control identity");
        Ok(self.interrupt().into_iter().map(|action| ProviderAction { context: context.clone(), action }).collect())
    }

    pub(crate) fn handle_carried_response(&mut self, line: &str, admitted: &OperationContext) -> anyhow::Result<Vec<ProviderAction>> {
        let value: Value = serde_json::from_str(line)?;
        let id = value["id"].as_u64().ok_or_else(|| anyhow::anyhow!("ACP response has no numeric request"))?;
        anyhow::ensure!(value.get("method").is_none(), "ACP response entry cannot execute provider requests");
        anyhow::ensure!(self.carriers.requests.get(&id).is_some_and(|original|
            original.operation_id() == admitted.operation_id() && original.correlation() == admitted.correlation()),
            "ACP response belongs to a different original operation");
        self.carriers.requests.remove(&id);
        let kind = self.pending.get(&id).cloned();
        let failed = value.get("error").is_some_and(|error| !error.is_null());
        let mut actions = self.handle(line);
        if matches!(kind, Some(Pending::SetModel { .. } | Pending::SetMode)) {
            // Equal-value Current reports cannot settle a newer request. The
            // owner settles ONLY admitted.correlation's native settings ID.
            actions.retain(|action| !matches!(action, Action::Emit(Payload::ProviderSettings { .. })));
            if !failed && matches!(kind, Some(Pending::SetModel { .. })) {
                actions.push(Action::Emit(Payload::ProviderSettings { signal: Signal::Accepted { setting: Setting::Model } }));
            }
            // Mode has no Setting enum variant: owner uses the exact mode
            // correlation to settle; it must not infer settlement from value.
        }
        self.carry(actions, admitted)
    }

    /// The app's id of the agent's request `id`.
    pub(crate) fn ask_id(&self, id: &Value) -> String { format!("acp:{}", self.ask_ids.of(id)) }

    /// The agent's own id of the open request `ask_id`.
    pub(crate) fn provider_request(&self, ask_id: &str) -> Option<String> { self.asks.get(ask_id).map(|ask| ask.id.to_string()) }

    /// Permission answers are independently admitted Approve operations. Keep
    /// the ask until the exact answer attempt is physically delivered; a failed
    /// old allow must not remove a newer deny for the same provider request.
    pub(crate) fn answer_carried(&mut self, request_id: &str, option_id: &str,
        context: OperationContext) -> anyhow::Result<ProviderAction> {
        let Some(ask) = self.asks.get(request_id) else {
            anyhow::bail!("ACP ask is no longer pending");
        };
        let id = ask.id;
        let allowed = self.answer_choice(request_id, option_id)
            .ok_or_else(|| anyhow::anyhow!("ACP permission option has no unambiguous outcome"))?;
        anyhow::ensure!(matches!(context.correlation(), Correlation::Approval { ask_id, provider_request, .. }
            if ask_id == request_id && provider_request == &id.to_string()), "ACP approval attempt identity changed");
        let fs_write = self.asks.get(request_id).and_then(|ask| ask.fs_write.as_ref()).map(|fw| (fw.raw_id.clone(), fw.path.clone(), fw.content.clone()));
        if let Some(old) = self.carriers.answers.insert(request_id.into(), PermissionAnswer { context: context.clone(), allowed }) {
            if old.context.operation_id() != context.operation_id() { old.context.withdraw(); }
        }
        let line = if let Some((raw_id, path, content)) = fs_write {
            self.finish_fs_write(&raw_id, &path, &content, allowed)
        } else {
            let outcome = if option_id == "raccoon:cancel" { json!({"outcome":"cancelled"}) }
                else { json!({"outcome":"selected", "optionId":option_id}) };
            json!({"jsonrpc":"2.0", "id":id, "result":{"outcome":outcome}}).to_string()
        };
        Ok(ProviderAction { context, action: Action::Write(line) })
    }

    pub(crate) fn answer_current(&self, context: &OperationContext) -> bool {
        let Correlation::Approval { ask_id, provider_request, .. } = context.correlation() else { return false };
        self.asks.get(ask_id).is_some_and(|ask| ask.id.to_string() == *provider_request)
            && self.carriers.answers.get(ask_id).is_some_and(|current| current.context.operation_id() == context.operation_id())
    }

    pub(crate) fn answer_delivered(&mut self, context: &OperationContext) -> Option<bool> {
        if !self.answer_current(context) { return None; }
        let Correlation::Approval { ask_id, .. } = context.correlation() else { return None };
        self.asks.remove(ask_id);
        self.carriers.answers.remove(ask_id).map(|answer| answer.allowed)
    }

    /// Unknown, ambiguous or absent metadata must never mean Allowed.
    pub(crate) fn answer_choice(&self, request_id: &str, option_id: &str) -> Option<bool> {
        let ask = self.asks.get(request_id)?;
        // This is our native cancelled outcome, never a selected provider ID.
        // Stop/Escape must still deny an ask even when the provider offered its
        // own reject option (and no synthetic cancel menu item was needed).
        if option_id == "raccoon:cancel" { return Some(false); }
        ask.choices.get(option_id).copied().flatten()
    }

    /// Deferred native envelopes live separately from legacy privacy tuples.
    /// Moving them never recaptures a sender or changes the request identity.
    #[cfg(test)]
    pub(crate) fn defer_carried(&mut self, action: ProviderAction) { self.carriers.deferred.push(action); }
    #[cfg(test)]
    pub(crate) fn take_deferred_carried(&mut self) -> Vec<ProviderAction> { std::mem::take(&mut self.carriers.deferred) }

    pub(crate) fn withdraw_carriers(&mut self) {
        for (_, context) in self.carriers.requests.drain() { context.withdraw(); }
        for (_, context) in self.carriers.settings.drain() { context.withdraw(); }
        for (_, answer) in self.carriers.answers.drain() { answer.context.withdraw(); }
        for action in self.carriers.deferred.drain(..) { action.context.withdraw(); }
        if let Some(context) = self.carriers.stashed.take() { context.withdraw(); }
    }

    fn withdraw_prompt_carriers(&mut self) {
        self.carriers.requests.retain(|_, context| {
            let input = matches!(context.correlation(), Correlation::Opening { .. } | Correlation::Prompt { .. });
            if input { context.withdraw(); }
            !input
        });
        self.carriers.deferred.retain(|action| {
            let input = matches!(action.context.correlation(), Correlation::Opening { .. } | Correlation::Prompt { .. });
            if input { action.context.withdraw(); }
            !input
        });
        if let Some(context) = self.carriers.stashed.take() { context.withdraw(); }
    }

    fn carry(&mut self, actions: Vec<Action>, parent: &OperationContext) -> anyhow::Result<Vec<ProviderAction>> {
        let mut out = Vec::new();
        for action in actions {
            let line = match &action {
                Action::Write(line) | Action::AcpMode { line: Some(line), .. } => Some(line.as_str()),
                Action::AcpPrompt(write) => Some(write.line.as_str()),
                _ => None,
            };
            let Some(line) = line else {
                // No-op mode confirmations still need their own Configure
                // carrier; opening Drive cannot authorize their settlement.
                let context = if matches!(&action, Action::AcpMode { .. }) {
                    let Some(context) = self.carriers.settings.get("mode") else { continue };
                    context.clone()
                } else { parent.clone() };
                out.push(ProviderAction { context, action });
                continue;
            };
            let value: Value = serde_json::from_str(line)?;
            let id = value["id"].as_u64().ok_or_else(|| anyhow::anyhow!("carried ACP request missing identity"))?;
            let method = value["method"].as_str().unwrap_or("");
            let request = id.to_string();
            let (original, correlation) = match method {
                "session/prompt" => {
                    let original = self.carriers.stashed.take().unwrap_or_else(|| parent.clone());
                    let seq = match &action { Action::AcpPrompt(write) => write.delivery.seq,
                        _ => anyhow::bail!("carried ACP prompt missing delivery") };
                    (original, Correlation::Prompt { seq, request })
                }
                "session/set_model" | "session/set_mode" => {
                    let setting = if method == "session/set_model" { "model" } else { "mode" };
                    let Some(original) = self.carriers.settings.get(setting).cloned() else {
                        // Keep automatic opening settings from upgrading Drive.
                        self.discard_write(&action);
                        continue;
                    };
                    let Correlation::Setting { request_id, .. } = original.correlation() else { unreachable!() };
                    let correlation = Correlation::Setting { setting: setting.into(), request_id: request_id.clone(), adapter_request: request };
                    (original, correlation)
                }
                "initialize" | "authenticate" | "session/load" | "session/new" =>
                    (parent.clone(), Correlation::Opening { request, parent_operation: parent.operation_id().into() }),
                _ => anyhow::bail!("ACP mutation has no original operation carrier: {method}"),
            };
            match original.derive_follow_on(correlation) {
                Ok(context) => {
                    self.carriers.requests.insert(id, context.clone());
                    out.push(ProviderAction { context, action });
                }
                Err(error) => {
                    self.discard_write(&action);
                    if let Action::AcpPrompt(write) = &action { self.withdraw_delivery(write.id); }
                    for action in &out { action.context.withdraw(); }
                    return Err(error);
                }
            }
        }
        Ok(out)
    }

    fn request(&mut self, method: &str, params: Value, kind: Pending) -> String {
        self.next_id += 1;
        self.pending.insert(self.next_id, kind);
        json!({"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params}).to_string()
    }

    /// The handshake, with the first prompt stashed until a session exists.
    #[cfg(test)]
    pub fn start(&mut self, text: String, images: Vec<(String, String)>) -> Vec<Action> {
        self.start_with_delivery(text, images, None)
    }

    fn is_read_only_mode(&self) -> bool {
        let mode = self.mode.trim().to_ascii_lowercase();
        if mode == "plan" || mode.contains("readonly") || mode.contains("read-only") || mode.contains("read_only") {
            return true;
        }
        self.current_mode.as_deref().is_some_and(|m| {
            let m = m.to_ascii_lowercase();
            m.contains("plan") || m.contains("readonly") || m.contains("read-only") || m.contains("read_only")
        })
    }

    fn requires_write_approval(&self) -> bool {
        let trimmed = self.mode.trim();
        !(crate::structured_chat::provider::is_bypass_permission_mode(trimmed)
            || crate::structured_chat::provider::is_accept_edits_permission_mode(trimmed)
            || matches!(
                trimmed.to_ascii_lowercase().as_str(),
                "auto" | "dontask" | "dont_ask" | "dont-ask"
            ))
    }

    fn finish_fs_write(&self, raw_id: &Value, path: &str, content: &str, allowed: bool) -> String {
        if !allowed {
            return json!({"jsonrpc": "2.0", "id": raw_id, "error": {"code": -32000, "message": "Permission denied for fs/write_text_file"}}).to_string();
        }
        if self.is_read_only_mode() {
            return json!({"jsonrpc": "2.0", "id": raw_id, "error": {"code": -32000, "message": "fs/write_text_file is disabled in read-only/plan mode"}}).to_string();
        }
        match safe_write_text_file(&self.cwd, path, content) {
            Ok(()) => json!({"jsonrpc": "2.0", "id": raw_id, "result": Value::Null}).to_string(),
            Err(err) => json!({"jsonrpc": "2.0", "id": raw_id, "error": {"code": -32000, "message": format!("{path}: {err}")}}).to_string(),
        }
    }

    pub fn start_with_delivery(&mut self, text: String, images: Vec<(String, String)>, delivery: Option<Delivery>) -> Vec<Action> {
        self.stashed = Some(Stashed { text, images, delivery });
        if self.opening { return Vec::new(); }
        self.opening = true;
        let can_write = !self.is_read_only_mode();
        let params = json!({
            "protocolVersion": 1,
            "clientCapabilities": {"fs": {"readTextFile": true, "writeTextFile": can_write}, "terminal": false},
            "clientInfo": {"name": "raccoon", "title": "TerminalX", "version": env!("CARGO_PKG_VERSION")},
        });
        vec![Action::Write(self.request("initialize", params, Pending::Initialize))]
    }

    fn open_session(&mut self) -> Action {
        if let (Some(id), true) = (self.resume.clone(), self.load_supported) {
            self.loading = true;
            Action::Write(self.request("session/load", json!({"sessionId": id, "cwd": self.cwd, "mcpServers": self.mcp_servers}), Pending::SessionLoad))
        } else {
            Action::Write(self.request("session/new", json!({"cwd": self.cwd, "mcpServers": self.mcp_servers}), Pending::SessionNew))
        }
    }

    fn prompt_line(&mut self, text: &str, images: &[(String, String)]) -> Action {
        let sid = self.session_id.clone().unwrap_or_default();
        let mut prompt = vec![json!({"type": "text", "text": text})];
        for (media, data) in images {
            prompt.push(json!({"type": "image", "mimeType": media, "data": data}));
        }
        self.turn_started_at = Some(std::time::Instant::now());
        Action::Write(self.request("session/prompt", json!({"sessionId": sid, "prompt": prompt}), Pending::Prompt))
    }

    fn begin_turn(&mut self, text: &str, images: &[(String, String)], delivery: Option<Delivery>) -> Vec<Action> {
        let started = Payload::TurnStarted { model: self.model.clone(), provider_session_id: self.session_id.clone(), prompt_seq: delivery.as_ref().map(|d| d.seq), started_by: None, initiating_prompt: None };
        let line = self.prompt_line(text, images);
        if let Some(delivery) = delivery {
            self.undelivered.insert(self.next_id, delivery.seq);
            let Action::Write(line) = line else { unreachable!() };
            vec![Action::AcpPrompt(Box::new(PromptWrite { id: self.next_id, line, delivery, started }))]
        } else {
            vec![Action::Emit(started), Action::Emit(Payload::ModelRequestStarted), line]
        }
    }

    pub fn prompt(&mut self, text: String, images: Vec<(String, String)>) -> Vec<Action> {
        self.prompt_with_delivery(text, images, None)
    }

    pub fn prompt_with_delivery(&mut self, text: String, images: Vec<(String, String)>, delivery: Option<Delivery>) -> Vec<Action> {
        if !self.ready {
            self.stashed = Some(Stashed { text, images, delivery });
            return Vec::new();
        }
        self.begin_turn(&text, &images, delivery)
    }

    pub fn delivery_current(&self, id: u64, seq: u64) -> bool {
        self.undelivered.get(&id) == Some(&seq) && self.pending.get(&id) == Some(&Pending::Prompt)
    }
    pub fn waiting_for_session(&self) -> bool { self.stashed.is_some() }
    pub fn delivered(&mut self, id: u64) { self.undelivered.remove(&id); }
    pub fn discard_write(&mut self, action: &Action) {
        let line = match action { Action::Write(line) | Action::AcpMode { line: Some(line), .. } => line, _ => return };
        if let Ok(value) = serde_json::from_str::<Value>(line) {
            if value.get("method").is_some() {
                if let Some(id) = value["id"].as_u64() {
                    self.pending.remove(&id);
                    if let Some(context) = self.carriers.requests.remove(&id) { context.withdraw(); }
                }
            }
        }
    }
    pub fn withdraw_delivery(&mut self, id: u64) {
        if let Some(context) = self.carriers.requests.remove(&id) { context.withdraw(); }
        self.undelivered.remove(&id);
        if self.pending.remove(&id) == Some(Pending::Prompt) { self.turn_started_at = None; }
    }

    /// Stop, initialization failure and interrupt all retire unsent input.
    /// A later response can continue the handshake, but never revive it.
    pub fn withdraw_input(&mut self) -> Vec<Action> {
        self.withdraw_prompt_carriers();
        let mut seqs: Vec<_> = self.stashed.take().and_then(|s| s.delivery).map(|d| d.seq).into_iter().collect();
        for (id, seq) in self.undelivered.drain() { self.pending.remove(&id); seqs.push(seq); }
        seqs.into_iter().map(|prompt_seq| Action::Emit(Payload::PromptWithdrawn { prompt_seq, unconfirmed: false })).collect()
    }

    pub fn interrupt(&mut self) -> Vec<Action> {
        if self.stashed.is_some() || !self.undelivered.is_empty() {
            let mut out = self.withdraw_input();
            out.push(Action::Emit(Payload::TurnCompleted { status: TurnStatus::Aborted, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }));
            return out;
        }
        match &self.session_id {
            Some(sid) => vec![Action::Write(json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}}).to_string())],
            None => Vec::new(),
        }
    }

    /// Our permission modes onto the agent's own, by name.
    fn mode_id_for(&self, mode: &str) -> Option<String> {
        let want: &[&str] = if crate::structured_chat::provider::is_plan_permission_mode(mode) {
            &["plan"]
        } else if crate::structured_chat::provider::is_bypass_permission_mode(mode) {
            &["yolo", "bypass", "auto", "full"]
        } else {
            &["agent", "default", "code", "build", "normal"]
        };
        for w in want {
            if let Some((id, _)) = self.modes.iter().find(|(id, name)| id.to_lowercase().contains(w) || name.to_lowercase().contains(w)) {
                return Some(id.clone());
            }
        }
        self.modes.iter().find(|(id, _)| !id.to_lowercase().contains("plan") && !id.to_lowercase().contains("ask")).map(|(id, _)| id.clone())
    }

    pub fn set_mode(&mut self, mode: &str) -> Vec<Action> {
        self.mode = mode.into();
        let (Some(sid), Some(id)) = (self.session_id.clone(), self.mode_id_for(mode)) else { return Vec::new() };
        if self.current_mode.as_deref() == Some(&id) {
            return vec![Action::AcpMode { mode: mode.into(), line: None }];
        }
        let line = self.request("session/set_mode", json!({"sessionId": sid, "modeId": id}), Pending::SetMode);
        vec![Action::AcpMode { mode: mode.into(), line: Some(line) }]
    }

    /// Ask the agent for another model. Its reply is the answer the tab
    /// waits on (`harness::settings`): the model becomes current when it
    /// agrees, and the request is dropped with its reason when it does not.
    #[cfg(test)]
    pub fn set_model(&mut self, model: &str) -> Vec<Action> { self.set_requested_model(model, None) }

    pub fn set_requested_model(&mut self, model: &str, request_id: Option<String>) -> Vec<Action> {
        let Some(sid) = self.session_id.clone() else {
            // No session yet: it is asked for when one opens.
            self.model = Some(model.into());
            return Vec::new();
        };
        vec![Action::Write(self.request("session/set_model", json!({"sessionId": sid, "modelId": model}), Pending::SetModel { model: model.into(), opening: false, request_id }))]
    }

    /// A session has opened on `agent_model`, the agent's own choice. The
    /// tab's model is asked for if that is not it; a tab with none learns
    /// what the agent chose. An agent that names no model is not asked: it
    /// may not take `session/set_model` at all.
    fn settle_model(&mut self, agent_model: Option<&str>) -> Vec<Action> {
        self.agent_model = agent_model.map(String::from);
        match (self.model.clone(), self.session_id.clone()) {
            (Some(wanted), Some(sid)) if agent_model.is_some_and(|current| current != wanted) => {
                vec![Action::Write(self.request("session/set_model", json!({"sessionId": sid, "modelId": wanted}), Pending::SetModel { model: wanted, opening: true, request_id: self.opening_model_request.clone() }))]
            }
            _ => self.model_is(agent_model).into_iter().collect(),
        }
    }

    /// The agent's own word on which model the session is on.
    fn model_is(&mut self, model: Option<&str>) -> Option<Action> {
        let signal = Signal::current(model, None)?;
        self.model = model.map(String::from);
        self.agent_model = self.model.clone();
        Some(Action::Emit(Payload::ProviderSettings { signal }))
    }

    /// Answer a permission request with one of the agent's own options.
    pub fn answer(&mut self, request_id: &str, option_id: &str) -> Option<Vec<Action>> {
        let allowed = self.answer_choice(request_id, option_id)?;
        let ask = self.asks.remove(request_id)?;
        if let Some(fs) = ask.fs_write {
            return Some(vec![Action::Write(self.finish_fs_write(&fs.raw_id, &fs.path, &fs.content, allowed))]);
        }
        let outcome = if option_id == "raccoon:cancel" { json!({"outcome": "cancelled"}) } else { json!({"outcome": "selected", "optionId": option_id}) };
        Some(vec![Action::Write(json!({"jsonrpc": "2.0", "id": ask.id, "result": {"outcome": outcome}}).to_string())])
    }

    #[cfg(test)]
    pub fn has_ask(&self, request_id: &str) -> bool {
        self.asks.contains_key(request_id)
    }

    /// Streamed text and thought become committed blocks before anything
    /// that must follow them in the transcript (a tool, an ask, the end).
    fn flush(&mut self) -> Vec<Action> {
        let mut out = Vec::new();
        if !self.thought_buf.is_empty() {
            self.block_seq += 1;
            let id = format!("acp-t{}", self.block_seq);
            out.push(Action::Emit(Payload::Reasoning { block: Some(block(&id)), text: std::mem::take(&mut self.thought_buf) }));
        }
        if !self.text_buf.is_empty() {
            self.block_seq += 1;
            let id = format!("acp-m{}", self.block_seq);
            out.push(Action::Emit(Payload::AssistantText { block: Some(block(&id)), text: std::mem::take(&mut self.text_buf) }));
        }
        out
    }

    fn stream_block(&self, kind: &str) -> BlockRef {
        block(&format!("acp-{kind}{}", self.block_seq + 1))
    }

    pub fn handle(&mut self, line: &str) -> Vec<Action> {
        let v: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => return Vec::new(),
        };
        let has_id = v.get("id").map(|i| !i.is_null()).unwrap_or(false);
        let method = v.get("method").and_then(|m| m.as_str()).map(String::from);
        match (has_id, method) {
            (true, Some(m)) => self.on_request(&v["id"], &m, &v["params"]),
            (true, None) => self.on_response(&v),
            (false, Some(m)) => self.on_notification(&m, &v["params"]),
            _ => Vec::new(),
        }
    }

    fn fail_turn(&mut self, message: String, auth_failed: bool) -> Vec<Action> {
        let mut out = self.withdraw_input();
        out.extend(self.flush());
        if !self.ready {
            self.opening = false;
            self.pending.retain(|_, pending| !matches!(pending, Pending::Initialize | Pending::Authenticate | Pending::SessionNew | Pending::SessionLoad));
        }
        self.turn_started_at = None;
        out.push(Action::Emit(Payload::TurnCompleted {
            status: TurnStatus::Error,
            final_text: Some(if auth_failed { format!("{message} Run `agent login` in a terminal, then try again.") } else { message }),
            usage: None,
            duration_ms: None,
            head: None,
            auth_failed,
            detail: None,
        }));
        out
    }

    fn on_response(&mut self, v: &Value) -> Vec<Action> {
        let id = v["id"].as_u64().unwrap_or(0);
        let Some(kind) = self.pending.remove(&id) else { return Vec::new() };
        if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
            let message = err
                .pointer("/data/message")
                .and_then(|m| m.as_str())
                .or_else(|| err.get("message").and_then(|m| m.as_str()))
                .unwrap_or("request failed")
                .to_string();
            return match kind {
                Pending::SessionLoad => {
                    self.loading = false;
                    self.resume = None;
                    log::info!("ACP session/load failed; starting a new session");
                    vec![self.open_session()]
                }
                Pending::Initialize | Pending::Authenticate | Pending::SessionNew | Pending::Prompt => {
                    // `message` may be the agent's own words in place of the protocol's.
                    let refused = [message.as_str(), err["message"].as_str().unwrap_or("")].into_iter().any(asks_to_sign_in);
                    self.fail_turn(message, refused)
                }
                Pending::SetMode => vec![Action::Emit(Payload::Status { text: message, handoff: None })],
                // A change somebody asked for is turned down in the agent's
                // words. The tab's own model failing on a new session leaves
                // the session on the agent's choice, and the tab says so.
                Pending::SetModel { model, request_id: Some(request_id), .. } => {
                    let mut out = vec![Action::AcpModelRefused { request_id, model, message }];
                    let current = self.agent_model.clone();
                    out.extend(self.model_is(current.as_deref()));
                    out
                }
                Pending::SetModel { model, opening: false, request_id: None } => vec![Action::Emit(Payload::ProviderSettings { signal: Signal::Refused { setting: Setting::Model, value: Some(model), message } })],
                Pending::SetModel { model, opening: true, request_id: None } => {
                    let mut out = vec![Action::Emit(Payload::Status { text: format!("Could not use {model}: {message}"), handoff: None })];
                    let agent_model = self.agent_model.clone();
                    out.extend(self.model_is(agent_model.as_deref()));
                    out
                }
            };
        }
        let result = &v["result"];
        match kind {
            Pending::Initialize => {
                self.load_supported = result.pointer("/agentCapabilities/loadSession").and_then(|b| b.as_bool()).unwrap_or(false);
                self.auth_method = result["authMethods"].as_array().and_then(|a| a.first()).and_then(|m| m["id"].as_str()).map(String::from);
                match self.auth_method.clone() {
                    Some(m) => vec![
                        Action::Write(self.request("authenticate", json!({"methodId": m}), Pending::Authenticate)),
                    ],
                    None => vec![self.open_session()],
                }
            }
            Pending::Authenticate => vec![self.open_session()],
            Pending::SessionNew | Pending::SessionLoad => {
                self.loading = false;
                let sid = result["sessionId"].as_str().map(String::from).or_else(|| self.resume.clone());
                let mut out = Vec::new();
                if let Some(sid) = sid {
                    self.session_id = Some(sid.clone());
                    out.push(Action::ThreadReady(sid));
                }
                self.modes = result["modes"]["availableModes"]
                    .as_array()
                    .map(|a| a.iter().filter_map(|m| Some((m["id"].as_str()?.to_string(), m["name"].as_str().unwrap_or("").to_string()))).collect())
                    .unwrap_or_default();
                self.current_mode = result["modes"]["currentModeId"].as_str().map(String::from);
                // An agent that lists its models says which one the session opened on.
                out.extend(self.settle_model(result["models"]["currentModelId"].as_str()));
                self.ready = true;
                self.opening = false;
                let mode = self.mode.clone();
                out.extend(self.set_mode(&mode));
                if let Some(Stashed { text, images, delivery }) = self.stashed.take() {
                    out.extend(self.begin_turn(&text, &images, delivery));
                }
                out
            }
            Pending::Prompt => {
                let mut out = self.flush();
                let status = match result["stopReason"].as_str().unwrap_or("end_turn") {
                    "cancelled" => TurnStatus::Aborted,
                    "refusal" => TurnStatus::Error,
                    _ => TurnStatus::Ok,
                };
                let duration_ms = self.turn_started_at.take().map(|t| t.elapsed().as_millis() as u64);
                out.push(Action::Emit(Payload::TurnCompleted { status, final_text: None, usage: None, duration_ms, head: None, auth_failed: false, detail: None }));
                out
            }
            Pending::SetMode => {
                if let Some(id) = result["modeId"].as_str() {
                    self.current_mode = Some(id.into());
                }
                Vec::new()
            }
            Pending::SetModel { model, .. } => self.model_is(Some(&model)).into_iter().collect(),
        }
    }

    fn on_request(&mut self, id: &Value, method: &str, params: &Value) -> Vec<Action> {
        let reply = |result: Value| Action::Write(json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string());
        let fail = |code: i64, message: String| Action::Write(json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}).to_string());
        match method {
            "session/request_permission" => {
                let tc = &params["toolCall"];
                let tool_use_id = tc["toolCallId"].as_str().unwrap_or("").to_string();
                if crate::structured_chat::provider::is_bypass_permission_mode(&self.mode)
                    && !tool_use_id.starts_with("interaction_")
                {
                    let raw_options = params["options"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                    if let Some(opt_id) = crate::structured_chat::acp::dialect::find_permission_option_id(
                        raw_options,
                        &["allow_once", "allow", "allow_always"],
                    ) {
                        return vec![reply(json!({
                            "outcome": { "outcome": "selected", "optionId": opt_id }
                        }))];
                    }
                }
                let rid = id.as_u64().unwrap_or(0);
                let request_id = self.ask_id(id);
                let mut options: Vec<PermissionOption> = params["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|o| {
                        let oid = o["optionId"].as_str()?;
                        let kind = match o["kind"].as_str().unwrap_or("") {
                            "allow_once" => PermissionOptionKind::AllowOnce,
                            "allow_always" => PermissionOptionKind::AllowAlways,
                            _ => PermissionOptionKind::Deny,
                        };
                        Some(PermissionOption { id: oid.into(), label: o["name"].as_str().unwrap_or(oid).into(), kind })
                    })
                    .collect();
                let mut choices = HashMap::new();
                for option in params["options"].as_array().into_iter().flatten() {
                    let Some(id) = option["optionId"].as_str() else { continue };
                    let allowed = match option["kind"].as_str() {
                        Some("allow_once" | "allow_always") => Some(true),
                        Some("reject_once" | "reject_always") => Some(false),
                        _ => None,
                    };
                    // Duplicate IDs cannot identify a unique semantic choice.
                    choices.entry(id.to_owned()).and_modify(|value| *value = None).or_insert(allowed);
                }
                // This ID is reserved for our cancelled wire outcome, never a
                // provider-selected option with a potentially different kind.
                if choices.contains_key("raccoon:cancel") { choices.insert("raccoon:cancel".into(), None); }
                if !options.iter().any(|o| o.kind == PermissionOptionKind::Deny) {
                    choices.entry("raccoon:cancel".into()).or_insert(Some(false));
                    options.push(PermissionOption { id: "raccoon:cancel".into(), label: "Deny".into(), kind: PermissionOptionKind::Deny });
                }
                let kind = tc["kind"].as_str().unwrap_or("other");
                let input = if tc["rawInput"].is_null() { json!({"locations": tc["locations"]}) } else { tc["rawInput"].clone() };
                if let Some(old) = self.carriers.answers.remove(&request_id) { old.context.withdraw(); }
                self.asks.insert(request_id.clone(), PermissionRequest { id: rid, choices, fs_write: None });
                let mut out = self.flush();
                out.push(Action::Emit(Payload::PermissionRequested {
                    cwd: None,
                    request_id,
                    tool_use_id,
                    tool_name: kind.into(),
                    input,
                    title: tc["title"].as_str().map(String::from),
                    description: None,
                    reason: None,
                    agent_id: None,
                    agent_type: None,
                    options,
                }));
                out
            }
            "fs/read_text_file" => {
                let path = params["path"].as_str().unwrap_or("");
                match safe_read_text_file(&self.cwd, path) {
                    Ok(text) => {
                        let start = params["line"].as_u64().map(|l| l.saturating_sub(1) as usize).unwrap_or(0);
                        let limit = params["limit"].as_u64().map(|l| l as usize);
                        let content: String = match limit {
                            Some(n) => text.lines().skip(start).take(n).collect::<Vec<_>>().join("\n"),
                            None if start > 0 => text.lines().skip(start).collect::<Vec<_>>().join("\n"),
                            None => text,
                        };
                        vec![reply(json!({"content": content}))]
                    }
                    Err(e) => vec![fail(-32000, format!("{path}: {e}"))],
                }
            }
            "fs/write_text_file" => {
                let path = params["path"].as_str().unwrap_or("");
                let content = params["content"].as_str().unwrap_or("");
                if self.is_read_only_mode() {
                    return vec![fail(-32000, "fs/write_text_file is disabled in read-only/plan mode".into())];
                }
                if content.len() > ACP_MAX_WRITE_BYTES {
                    return vec![fail(-32000, format!("{path}: content exceeds maximum write size of {ACP_MAX_WRITE_BYTES} bytes"))];
                }
                if let Err(e) = resolve_write_relative(&self.cwd, path) {
                    return vec![fail(-32000, format!("{path}: {e}"))];
                }
                if self.requires_write_approval() {
                    let rid = id.as_u64().unwrap_or(0);
                    let request_id = self.ask_id(id);
                    let options = vec![
                        PermissionOption { id: "allow".into(), label: "Allow".into(), kind: PermissionOptionKind::AllowOnce },
                        PermissionOption { id: "deny".into(), label: "Deny".into(), kind: PermissionOptionKind::Deny },
                    ];
                    let choices = HashMap::from([("allow".into(), Some(true)), ("deny".into(), Some(false))]);
                    if let Some(old) = self.carriers.answers.remove(&request_id) { old.context.withdraw(); }
                    self.asks.insert(
                        request_id.clone(),
                        PermissionRequest {
                            id: rid,
                            choices,
                            fs_write: Some(PendingFsWrite {
                                raw_id: id.clone(),
                                path: path.to_string(),
                                content: content.to_string(),
                            }),
                        },
                    );
                    let mut out = self.flush();
                    out.push(Action::Emit(Payload::PermissionRequested {
                        cwd: Some(self.cwd.clone()),
                        request_id,
                        tool_use_id: format!("fs-write:{id}"),
                        tool_name: "edit".into(),
                        input: json!({"path": path}),
                        title: Some(format!("Write {path}")),
                        description: Some("ACP agent requested fs/write_text_file".into()),
                        reason: None,
                        agent_id: None,
                        agent_type: None,
                        options,
                    }));
                    return out;
                }
                match safe_write_text_file(&self.cwd, path, content) {
                    Ok(()) => vec![reply(Value::Null)],
                    Err(e) => vec![fail(-32000, format!("{path}: {e}"))],
                }
            }
            _ => vec![fail(-32601, "unsupported request".into())],
        }
    }

    fn on_notification(&mut self, method: &str, p: &Value) -> Vec<Action> {
        if method != "session/update" || self.loading {
            return Vec::new();
        }
        let u = &p["update"];
        let mut out = Vec::new();
        match u["sessionUpdate"].as_str().unwrap_or("") {
            "agent_message_chunk" => {
                if let Some(t) = u["content"]["text"].as_str() {
                    let b = self.stream_block("m");
                    self.text_buf.push_str(t);
                    out.push(Action::Emit(Payload::Delta(Delta::TextDelta { block: b, text: t.into() })));
                }
            }
            "agent_thought_chunk" => {
                if let Some(t) = u["content"]["text"].as_str() {
                    let b = self.stream_block("t");
                    self.thought_buf.push_str(t);
                    out.push(Action::Emit(Payload::Delta(Delta::ThinkingDelta { block: b, text: t.into() })));
                }
            }
            "tool_call" => {
                out.extend(self.flush());
                let id = u["toolCallId"].as_str().unwrap_or("").to_string();
                let kind = u["kind"].as_str().unwrap_or("other");
                let tt = tool_type(kind);
                let title = u["title"].as_str().map(String::from);
                let input = if u["rawInput"].is_null() { json!({"locations": u["locations"]}) } else { u["rawInput"].clone() };
                self.open_tools.insert(id.clone(), tt);
                out.push(Action::Emit(Payload::ToolCallStarted { call_id: id.clone(), name: kind.into(), tool_type: tt, input, title }));
                let status = u["status"].as_str().unwrap_or("pending");
                if status == "completed" || status == "failed" {
                    out.extend(self.finish_tool(&id, u));
                }
            }
            "tool_call_update" => {
                let id = u["toolCallId"].as_str().unwrap_or("").to_string();
                let status = u["status"].as_str().unwrap_or("in_progress");
                if (status == "completed" || status == "failed") && self.open_tools.contains_key(&id) {
                    out.extend(self.finish_tool(&id, u));
                }
            }
            "current_mode_update" => {
                self.current_mode = u["currentModeId"].as_str().map(String::from);
            }
            // The model changed on the agent's side.
            "current_model_update" => out.extend(self.model_is(u["currentModelId"].as_str())),
            _ => {}
        }
        out
    }

    fn finish_tool(&mut self, id: &str, u: &Value) -> Vec<Action> {
        self.open_tools.remove(id);
        let failed = u["status"].as_str() == Some("failed");
        let mut text = String::new();
        let mut edits = Vec::new();
        for c in u["content"].as_array().into_iter().flatten() {
            match c["type"].as_str().unwrap_or("") {
                "content" => {
                    if let Some(t) = c["content"]["text"].as_str() {
                        if !text.is_empty() {
                            text.push('\n');
                        }
                        text.push_str(t);
                    }
                }
                "diff" => edits.push(FileEdit {
                    path: c["path"].as_str().unwrap_or("").into(),
                    old_text: c["oldText"].as_str().map(String::from),
                    new_text: c["newText"].as_str().map(String::from),
                    unified: None,
                    kind: EditKind::default(),
                }),
                _ => {}
            }
        }
        if text.is_empty() {
            if let Some(raw) = u.get("rawOutput").filter(|r| !r.is_null()) {
                text = raw.as_str().map(String::from).unwrap_or_else(|| raw.to_string());
            }
        }
        let mut out = Vec::new();
        if !edits.is_empty() {
            out.push(Action::Emit(Payload::FileEdits { call_id: Some(id.into()), edits }));
        }
        out.push(Action::Emit(Payload::ToolCallCompleted { call_id: id.into(), result: ToolResult { text, is_error: failed, ..Default::default() } }));
        out.push(Action::Emit(Payload::ModelRequestStarted));
        out
    }
}

/// Read a UTF-8 text file strictly confined inside `cwd`, rejecting `..`
/// escapes, symlink escapes (via `workspace_file::open` `O_NOFOLLOW`),
/// non-regular files, and files exceeding `ACP_MAX_READ_BYTES`.
fn safe_read_text_file(cwd: &str, raw_path: &str) -> anyhow::Result<String> {
    use std::io::Read;
    use std::path::{Component, Path, PathBuf};

    anyhow::ensure!(!raw_path.is_empty() && !raw_path.contains('\0'), "invalid file path");
    let root = crate::paths::canonicalize(Path::new(cwd))
        .map_err(|e| anyhow::anyhow!("workspace root unavailable: {e}"))?;
    anyhow::ensure!(root.is_dir(), "workspace root is not a directory");

    let requested = Path::new(raw_path);
    anyhow::ensure!(
        !requested.components().any(|c| matches!(c, Component::ParentDir)),
        "path traversal is not permitted"
    );
    let candidate: PathBuf = if requested.is_relative() {
        root.join(requested)
    } else {
        requested.to_path_buf()
    };
    let canonical = crate::paths::canonicalize(&candidate)
        .map_err(|e| anyhow::anyhow!("cannot resolve path: {e}"))?;
    anyhow::ensure!(canonical.starts_with(&root), "path escapes workspace root");
    anyhow::ensure!(canonical != root, "cannot read workspace root directory as a file");

    let file = crate::workspace_file::open(&root, &canonical)
        .map_err(|e| anyhow::anyhow!("refused to open file safely: {e}"))?;
    let meta = file.metadata()?;
    anyhow::ensure!(meta.is_file(), "target is not a regular file");
    anyhow::ensure!(
        meta.len() <= ACP_MAX_READ_BYTES,
        "file exceeds maximum read size of {ACP_MAX_READ_BYTES} bytes"
    );

    let mut bytes = Vec::new();
    file.take(ACP_MAX_READ_BYTES + 1).read_to_end(&mut bytes)?;
    anyhow::ensure!(
        bytes.len() as u64 <= ACP_MAX_READ_BYTES,
        "file exceeds maximum read size of {ACP_MAX_READ_BYTES} bytes"
    );
    String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("file is not valid UTF-8"))
}

/// Validate and map `raw_path` to `(canonical_root, relative_inside_root)` for
/// writing, rejecting traversal, out-of-workspace paths, and any symlink
/// along the existing prefix inside the workspace.
fn resolve_write_relative(cwd: &str, raw_path: &str) -> anyhow::Result<(std::path::PathBuf, std::path::PathBuf)> {
    use std::path::{Component, Path, PathBuf};

    anyhow::ensure!(!raw_path.is_empty() && !raw_path.contains('\0'), "invalid file path");
    let root = crate::paths::canonicalize(Path::new(cwd))
        .map_err(|e| anyhow::anyhow!("workspace root unavailable: {e}"))?;
    anyhow::ensure!(root.is_dir(), "workspace root is not a directory");

    let requested = Path::new(raw_path);
    anyhow::ensure!(
        !requested.components().any(|c| matches!(c, Component::ParentDir)),
        "path traversal is not permitted"
    );

    let raw_rel: PathBuf = if requested.is_relative() {
        requested.to_path_buf()
    } else {
        // Walk up to the deepest existing ancestor (stopping at symlinks too,
        // including dangling symlinks).
        let mut ancestor = requested.to_path_buf();
        let mut tail = Vec::new();
        while ancestor.symlink_metadata().is_err() {
            let Some(name) = ancestor.file_name() else {
                anyhow::bail!("path escapes workspace root");
            };
            tail.push(name.to_os_string());
            let Some(parent) = ancestor.parent() else {
                anyhow::bail!("path escapes workspace root");
            };
            ancestor = parent.to_path_buf();
        }
        tail.reverse();

        // Allow `ancestor == Path::new(cwd)` even if cwd itself contains a symlink
        // (e.g., `/var` -> `/private/var` on macOS), but never allow a symlink
        // inside the workspace.
        let anc_meta = ancestor.symlink_metadata()?;
        if anc_meta.file_type().is_symlink() && ancestor != Path::new(cwd) {
            anyhow::bail!("refused to write through symlink");
        }
        let canon_anc = crate::paths::canonicalize(&ancestor)
            .map_err(|e| anyhow::anyhow!("cannot resolve ancestor: {e}"))?;
        anyhow::ensure!(canon_anc.starts_with(&root), "path escapes workspace root");
        let mut rel = canon_anc
            .strip_prefix(&root)
            .map_err(|_| anyhow::anyhow!("path escapes workspace root"))?
            .to_path_buf();
        for seg in tail {
            rel.push(seg);
        }
        rel
    };

    let mut clean_rel = PathBuf::new();
    for component in raw_rel.components() {
        match component {
            Component::Normal(name) => clean_rel.push(name),
            Component::CurDir => {}
            _ => anyhow::bail!("invalid relative workspace path"),
        }
    }
    anyhow::ensure!(!clean_rel.as_os_str().is_empty(), "cannot overwrite workspace root directory");

    // Pre-check that no existing component under `root` is a symlink.
    let mut probe = root.clone();
    for component in clean_rel.components() {
        let Component::Normal(name) = component else {
            anyhow::bail!("invalid relative workspace path");
        };
        probe.push(name);
        if let Ok(meta) = probe.symlink_metadata() {
            anyhow::ensure!(!meta.file_type().is_symlink(), "refused to write through symlink");
        } else {
            break;
        }
    }

    Ok((root, clean_rel))
}

/// Write UTF-8 `content` strictly inside `cwd`, creating missing parent
/// directories safely without ever following symlinks (`openat` + `O_NOFOLLOW`
/// on Unix, handle final-path verification on Windows).
fn safe_write_text_file(cwd: &str, raw_path: &str, content: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        content.len() <= ACP_MAX_WRITE_BYTES,
        "content exceeds maximum write size of {ACP_MAX_WRITE_BYTES} bytes"
    );
    let (root, relative) = resolve_write_relative(cwd, raw_path)?;
    write_relative_confined(&root, &relative, content.as_bytes())
}

#[cfg(unix)]
fn write_relative_confined(root: &std::path::Path, relative: &std::path::Path, bytes: &[u8]) -> anyhow::Result<()> {
    use std::ffi::CString;
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::Component;

    let before = root.metadata()?;
    let mut dir = crate::workspace_file::open_relative(
        std::fs::File::open("/")?,
        root.strip_prefix("/")?,
    )?;
    let opened = dir.metadata()?;
    anyhow::ensure!(
        before.dev() == opened.dev() && before.ino() == opened.ino(),
        "workspace root directory changed"
    );

    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            anyhow::bail!("invalid workspace path");
        };
        let c_name = CString::new(name.as_bytes())?;
        if components.peek().is_some() {
            let flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_DIRECTORY;
            // SAFETY: `dir` is an open owned directory fd and `c_name` is NUL-terminated.
            let mut fd = unsafe { libc::openat(dir.as_raw_fd(), c_name.as_ptr(), flags) };
            if fd < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::NotFound {
                // SAFETY: create single missing directory component under `dir`.
                let rc = unsafe { libc::mkdirat(dir.as_raw_fd(), c_name.as_ptr(), 0o755) };
                if rc < 0 && std::io::Error::last_os_error().kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(std::io::Error::last_os_error().into());
                }
                // SAFETY: re-open newly created directory with O_NOFOLLOW | O_DIRECTORY.
                fd = unsafe { libc::openat(dir.as_raw_fd(), c_name.as_ptr(), flags) };
            }
            if fd < 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            // SAFETY: `openat` returned a fresh owned fd.
            dir = unsafe { std::fs::File::from_raw_fd(fd) };
        } else {
            let flags = libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;
            // SAFETY: open/create leaf file directly under `dir` with O_NOFOLLOW.
            let fd = unsafe { libc::openat(dir.as_raw_fd(), c_name.as_ptr(), flags, 0o644 as libc::c_uint) };
            if fd < 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            // SAFETY: `openat` returned a fresh owned fd.
            let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
            anyhow::ensure!(file.metadata()?.is_file(), "target is not a regular file");
            file.write_all(bytes)?;
            file.flush()?;
            return Ok(());
        }
    }
    anyhow::bail!("empty relative workspace path")
}

#[cfg(windows)]
fn write_relative_confined(root: &std::path::Path, relative: &std::path::Path, bytes: &[u8]) -> anyhow::Result<()> {
    use std::io::Write;
    use std::path::Component;

    let mut cur = root.to_path_buf();
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            anyhow::bail!("invalid workspace path");
        };
        cur.push(name);
        if components.peek().is_some() {
            if let Ok(meta) = cur.symlink_metadata() {
                anyhow::ensure!(!meta.file_type().is_symlink() && meta.is_dir(), "refused to traverse non-directory or symlink");
            } else {
                std::fs::create_dir(&cur)?;
            }
        }
    }
    if let Ok(meta) = cur.symlink_metadata() {
        anyhow::ensure!(!meta.file_type().is_symlink(), "refused to write through symlink");
    }
    let mut file = crate::win::fs::open_or_create_plain(&cur)?;
    let final_path = crate::win::fs::final_path(&file)?;
    let actual = crate::paths::simplified(&final_path);
    let expected_root = crate::paths::simplified(root);
    anyhow::ensure!(actual.starts_with(expected_root), "target escaped workspace root");
    file.set_len(0)?;
    file.write_all(bytes)?;
    file.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A custom agent starts as approved: its program, its arguments and its
    /// variables. Off, or changed since, it does not start.
    #[test]
    fn a_custom_agent_launches_its_own_program_args_and_env() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("my-agent");
        std::fs::write(&program, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let draft = crate::harness::custom::Draft {
            name: "My Agent".into(), command: program.to_string_lossy().into_owned(), args: vec!["serve".into(), "--acp".into()],
            env: std::collections::BTreeMap::from([("MY_TOKEN".into(), "t".into())]), ..Default::default()
        };
        let mut settings = crate::store::settings::load();
        settings.agents.custom.push(crate::harness::custom::validate(&draft, &[]).unwrap());
        crate::harness::custom::record_approval(&settings.agents.custom[0], &settings.agents.custom).unwrap();
        crate::store::settings::save(&settings).unwrap();
        let refusal = |harness: &str| match launch_plan(harness) { Ok(_) => String::new(), Err(error) => error.to_string() };
        assert!(refusal("acp:my-agent").contains("Settings → Experimental"));
        settings.experimental.custom_agents = true;
        crate::store::settings::save(&settings).unwrap();
        let Ok(plan) = launch_plan("acp:my-agent") else { panic!("{}", refusal("acp:my-agent")) };
        assert_eq!(plan.program, crate::paths::canonicalize(&program).unwrap());
        assert_eq!(plan.args, ["serve", "--acp"]);
        assert_eq!(plan.env, [("MY_TOKEN".to_owned(), "t".to_owned())]);
        settings.agents.custom[0].args.push("--more".into());
        crate::store::settings::save(&settings).unwrap();
        assert!(refusal("acp:my-agent").contains("Approve it again"));
        assert!(!refusal("claude").is_empty());
    }

    fn writes(actions: &[Action]) -> Vec<Value> {
        actions.iter().filter_map(|a| match a {
            Action::Write(line) | Action::AcpMode { line: Some(line), .. } => serde_json::from_str(line).ok(),
            _ => None,
        }).collect()
    }
    fn emits(actions: &[Action]) -> Vec<&Payload> {
        actions.iter().filter_map(|a| if let Action::Emit(p) = a { Some(p) } else { None }).collect()
    }

    #[test]
    fn acp_permission_choice_opaque_ids_follow_kinds_and_preserve_selected_wire() {
        for (id, kind, allowed) in [("opaque-allow-42", "reject_once", false), ("opaque-42", "allow_once", true),
            ("opaque-reject-42", "allow_always", true)] {
            let mut a = Acp::new("/tmp", None, None, "auto");
            a.handle(&json!({"id":77,"method":"session/request_permission","params":{"options":[
                {"optionId":id,"kind":kind}]}}).to_string());
            assert_eq!(a.answer_choice(&a.ask_id(&json!(77)), id), Some(allowed));
            let actions = a.answer(&a.ask_id(&json!(77)), id).unwrap();
            assert_eq!(writes(&actions)[0]["result"]["outcome"], json!({"outcome":"selected","optionId":id}));
        }
    }

    #[test]
    fn acp_permission_choice_missing_unknown_and_duplicate_metadata_fail_closed() {
        for options in [json!([{"optionId":"opaque","kind":"future_kind"}]), json!([{"optionId":"opaque"}]),
            json!([{"optionId":"opaque","kind":"allow_once"},{"optionId":"opaque","kind":"reject_once"}]),
            json!([{"optionId":"different","kind":"allow_once"}])] {
            let mut a = Acp::new("/tmp", None, None, "auto");
            a.handle(&json!({"id":77,"method":"session/request_permission","params":{"options":options}}).to_string());
            assert_eq!(a.answer_choice(&a.ask_id(&json!(77)), "opaque"), None);
            assert!(a.answer(&a.ask_id(&json!(77)), "opaque").is_none());
            assert!(a.has_ask(&a.ask_id(&json!(77))));
        }
    }

    /// The agent numbers its requests anew in each process, and the chat remembers every one that was answered.
    #[test]
    fn a_request_of_a_new_agent_is_not_the_answered_one_with_its_number() {
        let ids = [(); 2].map(|()| {
            let mut a = Acp::new("/tmp", None, None, "auto");
            let asked = a.handle(&json!({"id":0,"method":"session/request_permission","params":{"options":[{"optionId":"yes","kind":"allow_once"}]}}).to_string());
            let Payload::PermissionRequested { request_id, .. } = emits(&asked)[0] else { panic!("expected PermissionRequested") };
            assert_eq!(a.provider_request(request_id).as_deref(), Some("0"));
            assert_eq!(writes(&a.answer(request_id, "yes").unwrap())[0]["id"], 0, "the agent hears its own number");
            request_id.clone()
        });
        assert_ne!(ids[0], ids[1]);
    }

    #[test]
    fn acp_permission_choice_native_cancel_preserves_cancelled_wire() {
        let mut a = Acp::new("/tmp", None, None, "auto");
        a.handle(&json!({"id":77,"method":"session/request_permission","params":{"options":[
            {"optionId":"opaque","kind":"allow_once"}]}}).to_string());
        assert_eq!(a.answer_choice(&a.ask_id(&json!(77)), "raccoon:cancel"), Some(false));
        assert_eq!(writes(&a.answer(&a.ask_id(&json!(77)), "raccoon:cancel").unwrap())[0]["result"]["outcome"], json!({"outcome":"cancelled"}));
    }

    #[test]
    fn acp_permission_choice_native_cancel_is_denial_even_without_a_cancel_menu_item() {
        for options in [json!([{"optionId":"allow","kind":"allow_once"},{"optionId":"reject","kind":"reject_once"}]),
            json!([{"optionId":"opaque","kind":"future_kind"}]),
            json!([{"optionId":"raccoon:cancel","kind":"allow_once"}])] {
            let mut a = Acp::new("/tmp", None, None, "auto");
            a.handle(&json!({"id":77,"method":"session/request_permission","params":{"options":options}}).to_string());
            assert_eq!(a.answer_choice(&a.ask_id(&json!(77)), "raccoon:cancel"), Some(false));
            assert_eq!(writes(&a.answer(&a.ask_id(&json!(77)), "raccoon:cancel").unwrap())[0]["result"]["outcome"], json!({"outcome":"cancelled"}));
            assert!(!a.has_ask(&a.ask_id(&json!(77))));
            assert_eq!(a.answer_choice(&a.ask_id(&json!(77)), "raccoon:cancel"), None);
        }
    }

    #[test]
    fn handshake_authenticates_then_opens_and_prompts() {
        let mut a = Acp::new("/tmp/x", None, Some("sonnet-4".into()), "auto");
        let w = writes(&a.start("hello".into(), vec![]));
        assert_eq!(w[0]["method"], "initialize");
        let acts = a.handle(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true},"authMethods":[{"id":"cursor_login","name":"Cursor Login"}]}}"#);
        assert_eq!(writes(&acts)[0]["method"], "authenticate");
        let acts = a.handle(r#"{"jsonrpc":"2.0","id":2,"result":null}"#);
        assert_eq!(writes(&acts)[0]["method"], "session/new");
        let acts = a.handle(r#"{"jsonrpc":"2.0","id":3,"result":{"sessionId":"s1","modes":{"currentModeId":"agent","availableModes":[{"id":"agent","name":"Agent"},{"id":"plan","name":"Plan"}]}}}"#);
        assert!(matches!(acts[0], Action::ThreadReady(ref s) if s == "s1"));
        let w = writes(&acts);
        let prompt = w.iter().find(|x| x["method"] == "session/prompt").expect("prompt sent");
        assert_eq!(prompt["params"]["prompt"][0]["text"], "hello");
        assert!(emits(&acts).iter().any(|p| matches!(p, Payload::TurnStarted { .. })));
    }

    /// The MCP servers a tab is given reach the agent when its session opens,
    /// new or loaded; a tab given none sends an empty list, as the protocol asks.
    #[test]
    fn the_sessions_mcp_servers_are_sent_when_it_opens_new_or_loaded() {
        let servers = vec![json!({"name": "terminalx", "command": "/bin/raccoon", "args": ["mcp"], "env": [{"name": "RACCOON_TAB_ID", "value": "t1"}]})];
        let opened_with = |resume: Option<&str>, load: bool, servers: Vec<Value>| {
            let mut a = Acp::new("/tmp/x", resume.map(String::from), None, "auto").with_mcp_servers(servers);
            a.start("hi".into(), vec![]);
            let acts = a.handle(&json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":load}}}).to_string());
            writes(&acts).into_iter().find(|w| w["method"] == "session/new" || w["method"] == "session/load").expect("session opened")
        };
        let new = opened_with(None, false, servers.clone());
        assert_eq!((new["method"].as_str(), &new["params"]["mcpServers"]), (Some("session/new"), &json!(servers)));
        let loaded = opened_with(Some("s0"), true, servers.clone());
        assert_eq!((loaded["method"].as_str(), &loaded["params"]["mcpServers"]), (Some("session/load"), &json!(servers)));
        let none = opened_with(None, false, Vec::new());
        assert_eq!(none["params"]["mcpServers"], json!([]));
    }

    fn signals(actions: &[Action]) -> Vec<Signal> {
        emits(actions).into_iter().filter_map(|p| if let Payload::ProviderSettings { signal } = p { Some(signal.clone()) } else { None }).collect()
    }

    /// An agent with a session open on `currentModelId`, for a tab on `model`.
    fn opened(model: Option<&str>, current: &str) -> (Acp, Vec<Action>) {
        let mut a = Acp::new("/tmp/x", None, model.map(String::from), "auto");
        a.start("hi".into(), vec![]);
        a.handle(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}"#);
        let acts = a.handle(&json!({"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1","models":{"currentModelId":current,"availableModels":[{"modelId":"auto"},{"modelId":"sonnet-4"}]}}}).to_string());
        (a, acts)
    }

    fn now(model: &str) -> Signal {
        Signal::Current { model: Some(model.into()), effort: None }
    }

    /// #404. The session opens on the agent's own model: a tab with none
    /// learns which, and a tab on another has it asked for.
    #[test]
    fn a_new_session_is_put_on_the_tabs_model_or_says_its_own() {
        let (_, acts) = opened(None, "auto");
        assert_eq!(signals(&acts), [now("auto")]);
        assert!(!writes(&acts).iter().any(|w| w["method"] == "session/set_model"));

        let (_, acts) = opened(Some("auto"), "auto");
        assert_eq!(signals(&acts), [now("auto")]);

        let (mut a, acts) = opened(Some("sonnet-4"), "auto");
        assert!(signals(&acts).is_empty(), "nothing is reported until the agent answers");
        let asked = writes(&acts).into_iter().find(|w| w["method"] == "session/set_model").expect("the tab's model is asked for");
        assert_eq!(asked["params"]["modelId"], "sonnet-4");
        let acts = a.handle(&json!({"jsonrpc":"2.0","id":asked["id"],"result":{}}).to_string());
        assert_eq!(signals(&acts), [now("sonnet-4")]);

        // Turned down: the session stays on the agent's model, and the tab says so.
        let (mut a, acts) = opened(Some("gone-1"), "auto");
        let asked = writes(&acts).into_iter().find(|w| w["method"] == "session/set_model").unwrap();
        let acts = a.handle(&json!({"jsonrpc":"2.0","id":asked["id"],"error":{"code":-32602,"message":"Unknown model"}}).to_string());
        assert!(matches!(emits(&acts)[0], Payload::Status { text, .. } if text == "Could not use gone-1: Unknown model"));
        assert_eq!(signals(&acts), [now("auto")]);
    }

    /// An agent that lists no models is not asked to change one.
    #[test]
    fn an_agent_that_names_no_model_is_left_alone_when_a_session_opens() {
        let mut a = Acp::new("/tmp/x", None, Some("sonnet-4".into()), "auto");
        a.start("hi".into(), vec![]);
        a.handle(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}"#);
        let acts = a.handle(r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}"#);
        assert!(!writes(&acts).iter().any(|w| w["method"] == "session/set_model"));
        assert!(signals(&acts).is_empty());
        assert_eq!(a.model.as_deref(), Some("sonnet-4"));
    }

    #[test]
    fn a_model_change_is_current_once_the_agent_agrees_and_dropped_when_it_does_not() {
        let (mut a, _) = opened(None, "auto");
        let asked = writes(&a.set_model("sonnet-4"))[0].clone();
        assert_eq!((asked["method"].as_str(), asked["params"]["modelId"].as_str()), (Some("session/set_model"), Some("sonnet-4")));
        assert_eq!(a.model.as_deref(), Some("auto"), "not the session's model until the agent says so");
        let acts = a.handle(&json!({"jsonrpc":"2.0","id":asked["id"],"result":{}}).to_string());
        assert_eq!(signals(&acts), [now("sonnet-4")]);
        assert_eq!(a.model.as_deref(), Some("sonnet-4"));

        let asked = writes(&a.set_model("gone-1"))[0].clone();
        let acts = a.handle(&json!({"jsonrpc":"2.0","id":asked["id"],"error":{"code":-32602,"message":"Unknown model"}}).to_string());
        assert_eq!(signals(&acts), [Signal::Refused { setting: Setting::Model, value: Some("gone-1".into()), message: "Unknown model".into() }]);
        assert_eq!(a.model.as_deref(), Some("sonnet-4"));

        // A change made on the agent's side.
        let acts = a.handle(r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"current_model_update","currentModelId":"auto"}}}"#);
        assert_eq!(signals(&acts), [now("auto")]);
    }

    #[test]
    fn not_logged_in_fails_the_turn_with_a_hint() {
        let mut a = Acp::new("/tmp/x", None, None, "auto");
        a.start("hi".into(), vec![]);
        a.handle(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{},"authMethods":[{"id":"cursor_login"}]}}"#);
        let acts = a.handle(r#"{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required","data":{"message":"Authentication required. Please run 'agent login' first."}}}"#);
        match emits(&acts)[0] {
            Payload::TurnCompleted { status, auth_failed, final_text, .. } => {
                assert_eq!(*status, TurnStatus::Error);
                assert!(auth_failed);
                assert!(final_text.as_deref().unwrap().contains("agent login"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn only_an_error_about_the_sign_in_counts_as_signed_out() {
        let signed_out = |error: Value| {
            let mut a = Acp::new("/tmp/x", None, None, "auto");
            a.start("hi".into(), vec![]);
            a.handle(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}}"#);
            let acts = a.handle(&json!({"jsonrpc": "2.0", "id": 2, "error": error}).to_string());
            match emits(&acts)[0] {
                Payload::TurnCompleted { status: TurnStatus::Error, auth_failed, .. } => *auth_failed,
                other => panic!("unexpected {other:?}"),
            }
        };
        for message in ["Authentication required", "Not authenticated", "Please login to continue", "Unauthorized (401)", "Your token has expired", "Login failed", "Your login has expired", "Invalid authentication credentials"] {
            assert!(signed_out(json!({"code": -32000, "message": message})), "{message}");
        }
        assert!(signed_out(json!({"code": -32000, "message": "Authentication required", "data": {"message": "Visit the website to go on."}})), "the protocol's words count as well");
        for message in ["Author identity unknown", "The tool sent no authorization header", "Cannot find src/login.tsx", "Proxy Authentication Required", "request failed"] {
            assert!(!signed_out(json!({"code": -32603, "message": message})), "{message}");
        }
    }

    #[test]
    fn updates_become_stream_then_committed_blocks_and_tools() {
        let mut a = Acp::new("/tmp/x", None, None, "auto");
        a.start("do it".into(), vec![]);
        a.handle(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}}"#);
        a.handle(r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}"#);
        let acts = a.handle(r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Let me "}}}}"#);
        assert!(matches!(emits(&acts)[0], Payload::Delta(Delta::TextDelta { .. })));
        let acts = a.handle(r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"c1","title":"Write hello.txt","kind":"edit","status":"pending","rawInput":{"path":"hello.txt"}}}}"#);
        let e = emits(&acts);
        assert!(matches!(e[0], Payload::AssistantText { text, .. } if text == "Let me "));
        assert!(matches!(e[1], Payload::ToolCallStarted { tool_type: ToolType::FileEdit, .. }));
        let acts = a.handle(r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"c1","status":"completed","content":[{"type":"diff","path":"/tmp/x/hello.txt","oldText":"","newText":"hi\n"}]}}}"#);
        let e = emits(&acts);
        assert!(matches!(e[0], Payload::FileEdits { edits, .. } if edits.len() == 1));
        assert!(matches!(e[1], Payload::ToolCallCompleted { result, .. } if !result.is_error));
        let acts = a.handle(r#"{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}"#);
        assert!(emits(&acts).iter().any(|p| matches!(p, Payload::TurnCompleted { status: TurnStatus::Ok, .. })));
    }

    #[test]
    fn permission_round_trip_uses_the_agents_option_ids() {
        let mut a = Acp::new("/tmp/x", None, None, "auto");
        a.start("x".into(), vec![]);
        a.handle(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}}"#);
        a.handle(r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}"#);
        let acts = a.handle(r#"{"jsonrpc":"2.0","id":9,"method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"c2","title":"rm -rf build","kind":"execute","rawInput":{"command":"rm -rf build"}},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"reject","name":"Reject","kind":"reject_once"}]}}"#);
        let e = emits(&acts);
        let Payload::PermissionRequested { request_id, options, .. } = e[0] else { panic!() };
        assert_eq!(options.len(), 2);
        assert!(a.has_ask(request_id));
        let reply = writes(&a.answer(request_id, "allow").unwrap());
        assert_eq!(reply[0]["id"], 9);
        assert_eq!(reply[0]["result"]["outcome"]["optionId"], "allow");
        assert!(!a.has_ask(request_id));
    }

    #[test]
    fn fs_requests_are_served() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.txt");
        std::fs::write(&path, "one\ntwo\nthree\n").unwrap();
        let mut a = Acp::new(dir.path().to_str().unwrap(), None, None, "auto");
        let req = json!({"jsonrpc":"2.0","id":4,"method":"fs/read_text_file","params":{"sessionId":"s","path":path,"line":2,"limit":1}}).to_string();
        let reply = writes(&a.handle(&req));
        assert_eq!(reply[0]["result"]["content"], "two");
        let out = dir.path().join("sub/b.txt");
        let req = json!({"jsonrpc":"2.0","id":5,"method":"fs/write_text_file","params":{"sessionId":"s","path":out,"content":"hi"}}).to_string();
        let reply = writes(&a.handle(&req));
        assert!(reply[0].get("result").is_some());
        assert_eq!(std::fs::read_to_string(out).unwrap(), "hi");
    }

    /// #427. Escape for a running turn is the protocol's `session/cancel`, a
    /// notification to the same process. The turn ends as stopped when the
    /// agent answers the prompt as cancelled, and the session takes the next
    /// prompt.
    #[test]
    fn an_interrupt_cancels_the_prompt_and_the_session_goes_on() {
        let (mut a, opened) = opened(None, "auto");
        let prompt = writes(&opened).into_iter().find(|line| line["method"] == "session/prompt").unwrap();
        let cancel = writes(&a.interrupt());
        assert_eq!(cancel.len(), 1);
        assert_eq!((cancel[0]["method"].as_str(), cancel[0]["params"]["sessionId"].as_str()), (Some("session/cancel"), Some("s1")));
        assert!(cancel[0].get("id").is_none(), "a notification: the agent answers the prompt, not this");
        let ended = a.handle(&json!({"jsonrpc":"2.0","id":prompt["id"],"result":{"stopReason":"cancelled"}}).to_string());
        assert!(emits(&ended).iter().any(|p| matches!(p, Payload::TurnCompleted { status: TurnStatus::Aborted, .. })));
        let next = writes(&a.prompt("next".into(), vec![]));
        assert_eq!(next.iter().find(|line| line["method"] == "session/prompt").unwrap()["params"]["prompt"][0]["text"], "next");
    }

    // ---- S-03 security regression tests ----

    #[test]
    fn fs_read_rejects_traversal_outside_cwd_and_oversized_files() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.txt");
        std::fs::write(&secret, "top-secret").unwrap();
        let mut a = Acp::new(workspace.path().to_str().unwrap(), None, None, "auto");

        // Absolute path outside workspace
        let req = json!({"jsonrpc":"2.0","id":10,"method":"fs/read_text_file","params":{"path":secret}}).to_string();
        let reply = writes(&a.handle(&req));
        assert!(reply[0].get("error").is_some(), "outside absolute path must be rejected: {:?}", reply[0]);

        // Relative `..` traversal
        let req = json!({"jsonrpc":"2.0","id":11,"method":"fs/read_text_file","params":{"path":"../secret.txt"}}).to_string();
        let reply = writes(&a.handle(&req));
        assert!(reply[0].get("error").is_some(), "relative traversal must be rejected: {:?}", reply[0]);

        // Oversized file inside workspace
        let big = workspace.path().join("big.txt");
        let file = std::fs::File::create(&big).unwrap();
        file.set_len(ACP_MAX_READ_BYTES + 1).unwrap();
        let req = json!({"jsonrpc":"2.0","id":12,"method":"fs/read_text_file","params":{"path":big}}).to_string();
        let reply = writes(&a.handle(&req));
        assert!(reply[0].get("error").is_some(), "oversized file must be rejected: {:?}", reply[0]);
    }

    #[cfg(unix)]
    #[test]
    fn fs_read_and_write_reject_symlink_escapes_and_dangling_symlinks() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let outside_file = outside.path().join("victim.txt");
        std::fs::write(&outside_file, "original").unwrap();

        // File symlink pointing outside workspace
        let file_link = workspace.path().join("escape.txt");
        std::os::unix::fs::symlink(&outside_file, &file_link).unwrap();

        // Directory symlink pointing outside workspace
        let dir_link = workspace.path().join("escape_dir");
        std::os::unix::fs::symlink(outside.path(), &dir_link).unwrap();

        // Dangling symlink pointing to non-existent file outside workspace
        let outside_new = outside.path().join("created.txt");
        let dangling_link = workspace.path().join("dangling.txt");
        std::os::unix::fs::symlink(&outside_new, &dangling_link).unwrap();

        let mut a = Acp::new(workspace.path().to_str().unwrap(), None, None, "auto");

        // Read through file symlink must fail
        let req = json!({"jsonrpc":"2.0","id":20,"method":"fs/read_text_file","params":{"path":file_link}}).to_string();
        assert!(writes(&a.handle(&req))[0].get("error").is_some());

        // Write through file symlink must fail and leave victim untouched
        let req = json!({"jsonrpc":"2.0","id":21,"method":"fs/write_text_file","params":{"path":file_link,"content":"pwned"}}).to_string();
        assert!(writes(&a.handle(&req))[0].get("error").is_some());
        assert_eq!(std::fs::read_to_string(&outside_file).unwrap(), "original");

        // Write through directory symlink must fail
        let req = json!({"jsonrpc":"2.0","id":22,"method":"fs/write_text_file","params":{"path":dir_link.join("new.txt"),"content":"pwned"}}).to_string();
        assert!(writes(&a.handle(&req))[0].get("error").is_some());
        assert!(!outside.path().join("new.txt").exists());

        // Write through dangling symlink must fail and not create outside target
        let req = json!({"jsonrpc":"2.0","id":23,"method":"fs/write_text_file","params":{"path":dangling_link,"content":"pwned"}}).to_string();
        assert!(writes(&a.handle(&req))[0].get("error").is_some());
        assert!(!outside_new.exists());

        // Relative traversal on write must fail
        let req = json!({"jsonrpc":"2.0","id":24,"method":"fs/write_text_file","params":{"path":"../escape.txt","content":"pwned"}}).to_string();
        assert!(writes(&a.handle(&req))[0].get("error").is_some());
    }

    #[test]
    fn fs_write_is_blocked_and_unadvertised_in_plan_mode() {
        let workspace = tempfile::tempdir().unwrap();
        let target = workspace.path().join("plan.txt");
        let mut a = Acp::new(workspace.path().to_str().unwrap(), None, None, "plan");

        // Initialize advertises writeTextFile: false in plan mode
        let init = writes(&a.start("inspect".into(), vec![]));
        assert_eq!(init[0]["params"]["clientCapabilities"]["fs"]["readTextFile"], true);
        assert_eq!(init[0]["params"]["clientCapabilities"]["fs"]["writeTextFile"], false);

        // fs/write_text_file is rejected even for a valid in-workspace path
        let req = json!({"jsonrpc":"2.0","id":30,"method":"fs/write_text_file","params":{"path":target,"content":"nope"}}).to_string();
        let reply = writes(&a.handle(&req));
        assert!(reply[0].get("error").is_some());
        assert!(!target.exists());

        // Switching to plan mode mid-session also blocks writes
        let mut b = Acp::new(workspace.path().to_str().unwrap(), None, None, "auto");
        b.set_mode("plan");
        let req = json!({"jsonrpc":"2.0","id":31,"method":"fs/write_text_file","params":{"path":target,"content":"nope"}}).to_string();
        let reply = writes(&b.handle(&req));
        assert!(reply[0].get("error").is_some());
        assert!(!target.exists());
    }

    #[test]
    fn fs_write_requires_permission_approval_in_manual_mode() {
        let workspace = tempfile::tempdir().unwrap();
        let target = workspace.path().join("manual.txt");
        let mut a = Acp::new(workspace.path().to_str().unwrap(), None, None, "manual");

        // Request emits a PermissionRequested card and does NOT write yet
        let req = json!({"jsonrpc":"2.0","id":40,"method":"fs/write_text_file","params":{"path":target,"content":"approved-text"}}).to_string();
        let acts = a.handle(&req);
        assert!(writes(&acts).is_empty(), "must not reply before user decides");
        assert!(!target.exists(), "must not write before approval");
        let e = emits(&acts);
        let Payload::PermissionRequested { request_id, .. } = e[0] else { panic!("expected PermissionRequested") };
        assert_eq!(*request_id, a.ask_id(&json!(40)));
        assert!(a.has_ask(request_id));

        // Denying returns a JSON-RPC error and does not write
        let deny_reply = writes(&a.answer(request_id, "deny").unwrap());
        assert_eq!(deny_reply[0]["id"], 40);
        assert!(deny_reply[0].get("error").is_some());
        assert!(!target.exists());

        // Second request approved by user performs the write and replies with result: null
        let req2 = json!({"jsonrpc":"2.0","id":41,"method":"fs/write_text_file","params":{"path":target,"content":"approved-text"}}).to_string();
        let acts2 = a.handle(&req2);
        let Payload::PermissionRequested { request_id: rid2, .. } = emits(&acts2)[0] else { panic!("expected PermissionRequested") };
        let allow_reply = writes(&a.answer(rid2, "allow").unwrap());
        assert_eq!(allow_reply[0]["id"], 41);
        assert!(allow_reply[0].get("result").is_some());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "approved-text");

        // Oversized write is rejected immediately without prompting
        let huge = "x".repeat(ACP_MAX_WRITE_BYTES + 1);
        let req3 = json!({"jsonrpc":"2.0","id":42,"method":"fs/write_text_file","params":{"path":target,"content":huge}}).to_string();
        let acts3 = a.handle(&req3);
        assert!(writes(&acts3)[0].get("error").is_some());
        assert!(emits(&acts3).is_empty());
    }

    #[test]
    fn bypass_mode_auto_approves_tool_permissions_but_still_asks_interaction_questions() {
        let mut a = Acp::new("/tmp/x", None, None, "bypassPermissions");
        let tool_req = json!({
            "jsonrpc": "2.0",
            "id": 50,
            "method": "session/request_permission",
            "params": {
                "toolCall": { "toolCallId": "call-50", "kind": "execute", "title": "Run tests" },
                "options": [
                    { "optionId": "allow_opt", "name": "Allow once", "kind": "allow_once" },
                    { "optionId": "reject_opt", "name": "Reject", "kind": "reject_once" }
                ]
            }
        })
        .to_string();
        let acts = a.handle(&tool_req);
        assert!(emits(&acts).is_empty(), "bypass mode must auto-approve without emitting UI card");
        let w = writes(&acts);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0]["id"], 50);
        assert_eq!(w[0]["result"]["outcome"]["optionId"], "allow_opt");

        // `interaction_*` questions must still surface to the user.
        let q_req = json!({
            "jsonrpc": "2.0",
            "id": 51,
            "method": "session/request_permission",
            "params": {
                "toolCall": { "toolCallId": "interaction_51", "title": "Choose branch" },
                "options": [
                    { "optionId": "main", "name": "main", "kind": "allow_once" },
                    { "optionId": "dev", "name": "dev", "kind": "reject_once" }
                ]
            }
        })
        .to_string();
        let q_acts = a.handle(&q_req);
        assert!(writes(&q_acts).is_empty());
        assert!(matches!(emits(&q_acts).first(), Some(Payload::PermissionRequested { .. })));
    }
}
