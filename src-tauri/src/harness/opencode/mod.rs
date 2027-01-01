//! OpenCode: a local HTTP server (`opencode serve`) with a server-sent event
//! stream. The session manager runs the server as the tab's child, pumps
//! `/event` into this state machine as lines, and performs the HTTP requests
//! this module asks for, feeding each reply back as a synthetic line tagged
//! `raccoon_http`. Everything here is pure, so it is tested on fixtures.
//!
//! Built against the documented API (sessions, `/session/:id/message`,
//! `/session/:id/abort`, `/session/:id/permissions/:id`, `/event`) and
//! checked against a live `opencode serve` 1.19.0 (#427): the files under
//! `fixtures/` are its event stream as recorded, around a turn, an abort, an
//! abort with a message queued behind it and an abort with a permission
//! request open. What that server does that the documentation does not say:
//!
//! - **Every idle is said twice**, as `session.status` and then as the older
//!   `session.idle`. After an abort both are said again a moment later, once
//!   the aborted request has unwound, unless a new prompt is running by then.
//! - **A turn's events outlive it.** The aborted reply's last text and its
//!   message record arrive after the idle that ended the turn, so in the
//!   middle of the next turn when a message was queued.
//! - **The prompt comes back** as a text part of the reader's own message.
//!
//! So a turn ends once (`idle`), and only what belongs to it is drawn
//! (`belongs`).

pub mod manage;

use std::collections::{HashMap, HashSet, VecDeque};

use serde_json::{json, Value};

use crate::events::*;
use crate::harness::settings::Signal;
pub use crate::harness::Action;

/// Maximum prompt/retired message IDs kept across turn boundaries so late
/// out-of-order events from an immediately preceding turn are still filtered
/// without unbounded memory growth over long-lived sessions.
const MAX_TRACKED_IDS: usize = 64;

pub const SERVER_USERNAME_ENV: &str = "OPENCODE_SERVER_USERNAME";
pub const SERVER_PASSWORD_ENV: &str = "OPENCODE_SERVER_PASSWORD";
const SERVER_USERNAME: &str = "opencode";

#[derive(Clone)]
struct PortAuth {
    username: String,
    password: String,
    expected_pid: Option<u32>,
    verified: bool,
}

fn port_auth_registry() -> &'static std::sync::Mutex<HashMap<u16, PortAuth>> {
    static REGISTRY: std::sync::OnceLock<std::sync::Mutex<HashMap<u16, PortAuth>>> = std::sync::OnceLock::new();
    REGISTRY.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn generate_server_password() -> String {
    use base64::Engine as _;
    use rand_core::{OsRng, RngCore};
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub fn basic_auth_header(username: &str, password: &str) -> String {
    use base64::Engine as _;
    let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
    format!("Basic {encoded}")
}

fn register_port_auth(port: u16, password: String) {
    port_auth_registry().lock().unwrap_or_else(|e| e.into_inner()).insert(
        port,
        PortAuth {
            username: SERVER_USERNAME.into(),
            password,
            expected_pid: None,
            verified: false,
        },
    );
}

/// Called by [`crate::harness::host::Host::spawn`] when spawning `opencode serve`
/// so the child receives its per-launch authentication secret strictly via
/// environment variables (never CLI args).
pub(crate) fn bind_spawn_auth(program: &std::path::Path, args: &[String]) -> Option<(u16, Vec<(String, String)>)> {
    // Only OpenCode's own program, whatever folder it is in: another program
    // started with the same arguments must not be handed the password.
    let program = program.to_string_lossy();
    let name = program.rsplit(['/', '\\']).next().unwrap_or_default();
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    if !stem.eq_ignore_ascii_case("opencode") {
        return None;
    }
    if args.len() >= 5
        && args[0] == "serve"
        && args[1] == "--hostname"
        && args[2] == "127.0.0.1"
        && args[3] == "--port"
    {
        let port: u16 = args[4].parse().ok()?;
        let guard = port_auth_registry().lock().unwrap_or_else(|e| e.into_inner());
        let auth = guard.get(&port)?;
        return Some((
            port,
            vec![
                (SERVER_USERNAME_ENV.into(), auth.username.clone()),
                (SERVER_PASSWORD_ENV.into(), auth.password.clone()),
            ],
        ));
    }
    None
}

pub(crate) fn attach_spawn_pid(port: u16, pid: u32) {
    if let Some(entry) = port_auth_registry().lock().unwrap_or_else(|e| e.into_inner()).get_mut(&port) {
        entry.expected_pid = Some(pid);
    }
}

pub(crate) fn clear_port_auth(port: u16, pid: Option<u32>) {
    let mut guard = port_auth_registry().lock().unwrap_or_else(|e| e.into_inner());
    let should_remove = match (pid, guard.get(&port)) {
        (None, Some(_)) => true,
        (Some(p), Some(entry)) => entry.expected_pid == Some(p) || entry.expected_pid.is_none(),
        _ => false,
    };
    if should_remove {
        guard.remove(&port);
    }
}

fn loopback_port(url: &str) -> Option<u16> {
    let rest = url.strip_prefix("http://127.0.0.1:")?;
    let port_str = rest.split('/').next()?;
    port_str.parse::<u16>().ok()
}

/// If `url` targets a port allocated with a per-launch secret, verify that
/// (1) the spawned server process is still alive (detecting `EADDRINUSE`
///     exit caused by a port squatter), and
/// (2) before ever sending credentials on the wire, an unauthenticated probe
///     receives `401 Unauthorized` (proving the listener enforces auth rather
///     than being an unauthenticated server).
fn verify_and_auth_header(
    url: &str,
    retry_for: std::time::Duration,
    alive: &dyn Fn() -> bool,
) -> Result<Option<String>, String> {
    let Some(port) = loopback_port(url) else { return Ok(None) };
    let initial = port_auth_registry().lock().unwrap_or_else(|e| e.into_inner()).get(&port).cloned();
    let Some(auth) = initial else { return Ok(None) };

    if let Some(pid) = auth.expected_pid {
        if !crate::harness::host::group_or_process_alive(pid) {
            return Err("OpenCode server process exited before answering".into());
        }
    }
    if auth.verified {
        return Ok(Some(basic_auth_header(&auth.username, &auth.password)));
    }

    let probe_url = format!("http://127.0.0.1:{port}/session");
    let probe_agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(2))
        .timeout(std::time::Duration::from_secs(5))
        .redirects(0)
        .build();
    let started = std::time::Instant::now();
    loop {
        if !alive() {
            return Err("OpenCode server stopped".into());
        }
        if let Some(pid) = auth.expected_pid {
            if !crate::harness::host::group_or_process_alive(pid) {
                return Err("OpenCode server process exited before answering".into());
            }
        }
        match probe_agent.get(&probe_url).call() {
            Err(ureq::Error::Status(401, _)) => {
                if let Some(entry) = port_auth_registry().lock().unwrap_or_else(|e| e.into_inner()).get_mut(&port) {
                    if entry.password == auth.password {
                        entry.verified = true;
                    }
                }
                return Ok(Some(basic_auth_header(&auth.username, &auth.password)));
            }
            Ok(resp) => {
                return Err(format!(
                    "Refused unauthenticated OpenCode listener on 127.0.0.1:{port} (expected HTTP 401, got {})",
                    resp.status()
                ));
            }
            Err(ureq::Error::Status(code, _)) => {
                return Err(format!(
                    "Refused OpenCode listener on 127.0.0.1:{port} that did not challenge with HTTP 401 (got {code})"
                ));
            }
            Err(ureq::Error::Transport(_)) if started.elapsed() < retry_for => {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            Err(e) => return Err(format!("OpenCode server probe failed: {e}")),
        }
    }
}

pub struct SpawnPlan {
    pub program: std::path::PathBuf,
    pub args: Vec<String>,
    pub port: u16,
    #[allow(dead_code)]
    pub env: Vec<(String, String)>,
}

/// A free loopback port, a high-entropy per-launch secret, and the server pinned to it.
pub fn spawn_plan() -> Option<SpawnPlan> {
    let program = crate::binpath::resolve("opencode")?;
    spawn_plan_for_program(program)
}

fn spawn_plan_for_program(program: std::path::PathBuf) -> Option<SpawnPlan> {
    let port = std::net::TcpListener::bind("127.0.0.1:0").ok()?.local_addr().ok()?.port();
    let password = generate_server_password();
    register_port_auth(port, password.clone());
    Some(SpawnPlan {
        program,
        args: vec!["serve".into(), "--hostname".into(), "127.0.0.1".into(), "--port".into(), port.to_string()],
        port,
        env: vec![
            (SERVER_USERNAME_ENV.into(), SERVER_USERNAME.into()),
            (SERVER_PASSWORD_ENV.into(), password),
        ],
    })
}

fn tool_type(tool: &str) -> ToolType {
    match tool {
        "bash" => ToolType::Shell,
        "read" => ToolType::FileRead,
        "edit" | "patch" | "multiedit" => ToolType::FileEdit,
        "write" => ToolType::FileWrite,
        "grep" | "glob" | "list" | "ls" => ToolType::Search,
        "webfetch" | "websearch" => ToolType::Web,
        "todowrite" | "todoread" | "plan" => ToolType::Plan,
        "task" => ToolType::SubagentSpawn,
        _ => ToolType::Other,
    }
}

fn block(id: &str) -> BlockRef {
    BlockRef { message_id: id.into(), index: 0 }
}

#[derive(Default)]
pub struct OpenCode {
    pub base: String,
    pub session_id: Option<String>,
    pub ready: bool,
    generation: u64,
    prompt_seq: Option<u64>,
    stashed: Option<(String, Vec<(String, String)>)>,
    pub model: Option<String>,
    pub mode: String,
    resume: Option<String>,
    /// Text seen so far per part, to turn full-text updates into deltas.
    seen: HashMap<String, String>,
    committed: HashMap<String, bool>,
    tools_started: HashMap<String, bool>,
    /// Open permission requests: our request id → the server's permission id.
    asks: HashMap<String, String>,
    answers: HashMap<String, bool>,
    turn_open: bool,
    /// The app asked for the open turn to be aborted (`interrupt`): its idle
    /// is a stopped turn, not a finished one.
    aborting: bool,
    /// The server has shown it is working on the open turn (it said busy, or
    /// sent some of the reply). Until then an idle is the previous turn's.
    acknowledged: bool,
    /// This server reports `session.status`; its `session.idle` is the same
    /// news a second time.
    reports_status: bool,
    /// The reader's own messages: their parts are the prompt, not a reply.
    prompts: HashSet<String>,
    prompts_order: VecDeque<String>,
    /// The messages of the open turn, and of the turns before it. What still
    /// arrives for an earlier turn's message is not part of this one.
    messages: HashSet<String>,
    retired: HashSet<String>,
    retired_order: VecDeque<String>,
    turn_started_at: Option<std::time::Instant>,
    last_usage: Option<(u64, Option<u64>)>,
}

impl OpenCode {
    /// The server runs in the session's checkout already, so the cwd is
    /// implied; it is accepted here so every engine is built the same way.
    pub fn new(port: u16, _cwd: &str, resume: Option<String>, model: Option<String>, mode: &str) -> Self {
        Self { base: format!("http://127.0.0.1:{port}"), resume, model, mode: mode.into(), ..Default::default() }
    }

    fn http(&self, tag: &str, method: &str, path: &str, body: Option<Value>) -> Action {
        Action::Http { generation: self.generation, tag: tag.into(), method: method.into(), url: format!("{}{}", self.base, path), body }
    }

    /// The first prompt waits for a session; resume asks for the old one first.
    pub fn start(&mut self, text: String, images: Vec<(String, String)>) -> Vec<Action> {
        self.generation += 1;
        self.stashed = Some((text, images));
        vec![self.open_session()]
    }

    fn open_session(&self) -> Action {
        match &self.resume {
            Some(id) => self.http("session_get", "GET", &format!("/session/{id}"), None),
            None => self.http("session_new", "POST", "/session", Some(json!({}))),
        }
    }

    fn begin_turn(&mut self, text: &str, images: &[(String, String)]) -> Vec<Action> {
        self.generation += 1;
        let sid = self.session_id.clone().unwrap_or_default();
        let mut parts = vec![json!({"type": "text", "text": text})];
        for (i, (media, data)) in images.iter().enumerate() {
            parts.push(json!({"type": "file", "mime": media, "filename": format!("image-{}.{}", i + 1, media.rsplit('/').next().unwrap_or("png")), "url": format!("data:{media};base64,{data}")}));
        }
        let mut body = json!({"parts": parts, "agent": if self.mode == "plan" { "plan" } else { "build" }});
        if let Some(m) = self.model.as_deref().filter(|m| m.contains('/')) {
            let (provider, model) = m.split_once('/').unwrap();
            body["model"] = json!({"providerID": provider, "modelID": model});
        }
        self.turn_open = true;
        self.aborting = false;
        self.acknowledged = false;
        self.turn_started_at = Some(std::time::Instant::now());
        self.seen.clear();
        self.committed.clear();
        vec![
            Action::Emit(Payload::TurnStarted { model: self.model.clone(), provider_session_id: self.session_id.clone(), prompt_seq: self.prompt_seq, started_by: None, initiating_prompt: None }),
            Action::Emit(Payload::ModelRequestStarted),
            self.http("prompt", "POST", &format!("/session/{sid}/message"), Some(body)),
        ]
    }

    pub fn prompt(&mut self, text: String, images: Vec<(String, String)>) -> Vec<Action> {
        if !self.ready {
            // A cancelled request will never reply. Start another opening for
            // this turn; the owner leaves later follow-ups in its queue.
            return self.start(text, images);
        }
        self.begin_turn(&text, &images)
    }

    pub fn generation(&self) -> u64 { self.generation }

    pub fn set_prompt_seq(&mut self, seq: u64) { self.prompt_seq = Some(seq); }

    /// A remote HTTP action lost admission before it could write. Forget the
    /// startup stash as well, so neither a late opening reply nor restart can
    /// revive it. The owner verifies this is still the same child.
    pub fn withdraw_prompt(&mut self, tag: &str) -> Vec<Action> {
        self.withdraw_http(tag, false)
    }

    pub(crate) fn withdraw_http(&mut self, tag: &str, unconfirmed: bool) -> Vec<Action> {
        if let Some(request) = tag.strip_prefix("permission:") {
            self.answers.remove(request);
            return Vec::new();
        }
        if !matches!(tag, "session_get" | "session_new" | "prompt") { return Vec::new(); }
        // A provider event can confirm delivery before the HTTP reply is lost.
        if unconfirmed && tag == "prompt" && (!self.turn_open || self.acknowledged) {
            return Vec::new();
        }
        self.generation += 1; // old opening/prompt callbacks cannot settle its successor
        if self.stashed.take().is_some() { self.turn_open = true; }
        let mut actions = self.prompt_seq.take().map(|prompt_seq| Action::Emit(Payload::PromptWithdrawn { prompt_seq, unconfirmed })).into_iter().collect::<Vec<_>>();
        actions.extend(self.end_turn(TurnStatus::Aborted, None, false));
        actions
    }

    /// Abort the open turn; the server keeps running. The turn ends when the
    /// session goes idle (`idle`), not here.
    pub fn interrupt(&mut self) -> Vec<Action> {
        if !self.turn_open {
            return Vec::new();
        }
        match &self.session_id {
            Some(sid) => {
                self.aborting = true;
                vec![self.http("abort", "POST", &format!("/session/{sid}/abort"), Some(json!({})))]
            }
            None => Vec::new(),
        }
    }

    /// The session has nothing running: the open turn is over. It is a
    /// stopped turn when the app asked for the abort.
    ///
    /// An idle heard before the server has taken the open turn up is about
    /// the turn before it: an abort is followed by a second idle once the
    /// aborted request has unwound, and a queued message may have started a
    /// turn by then.
    fn idle(&mut self) -> Vec<Action> {
        if self.turn_open && self.reports_status && !self.acknowledged {
            return Vec::new();
        }
        let status = if std::mem::take(&mut self.aborting) { TurnStatus::Aborted } else { TurnStatus::Ok };
        self.end_turn(status, None, false)
    }

    /// Whether what the server says about `message` is part of the open
    /// turn's reply, noting the message as this turn's when it is. Not the
    /// reader's own message, and not one from a turn that has ended. A
    /// server that names no message is taken at its word.
    fn belongs(&mut self, message: &Value) -> bool {
        let Some(id) = message.as_str() else { return true };
        if self.prompts.contains(id) || self.retired.contains(id) {
            return false;
        }
        if self.turn_open {
            self.messages.insert(id.to_string());
            self.acknowledged = true;
        }
        true
    }

    pub fn answer_pending(&self, request_id: &str) -> bool { self.answers.contains_key(request_id) }

    pub fn answer(&mut self, request_id: &str, option_id: &str) -> Option<Vec<Action>> {
        if self.answers.contains_key(request_id) { return None; }
        let pid = self.asks.get(request_id)?.clone();
        self.answers.insert(request_id.into(), option_id != "reject");
        let sid = self.session_id.clone().unwrap_or_default();
        let response = match option_id {
            "always" => "always",
            "once" => "once",
            _ => "reject",
        };
        Some(vec![self.http(&format!("permission:{request_id}"), "POST", &format!("/session/{sid}/permissions/{pid}"), Some(json!({"response": response})))])
    }

    /// Only a confirmed HTTP delivery settles the card. Refusal, including
    /// pre-admission withdrawal, leaves the provider request locally answerable.
    pub fn settle_answer(&mut self, tag: &str, line: &str) -> Option<(String, bool)> {
        let request = tag.strip_prefix("permission:")?;
        let allow = self.answers.remove(request)?;
        let reply: Value = serde_json::from_str(line).ok()?;
        let status = reply["raccoon_http"]["status"].as_u64()?;
        if !(200..300).contains(&status) { return None; }
        self.asks.remove(request);
        Some((request.into(), allow))
    }

    #[cfg(test)]
    pub fn has_ask(&self, request_id: &str) -> bool {
        self.asks.contains_key(request_id)
    }

    fn remember_prompt(&mut self, id: String) {
        if self.prompts.insert(id.clone()) {
            self.prompts_order.push_back(id);
            while self.prompts.len() > MAX_TRACKED_IDS {
                if let Some(oldest) = self.prompts_order.pop_front() {
                    self.prompts.remove(&oldest);
                } else {
                    break;
                }
            }
        }
    }

    fn retire_messages(&mut self) {
        for id in self.messages.drain() {
            if self.retired.insert(id.clone()) {
                self.retired_order.push_back(id);
            }
        }
        while self.retired.len() > MAX_TRACKED_IDS {
            if let Some(oldest) = self.retired_order.pop_front() {
                self.retired.remove(&oldest);
            } else {
                break;
            }
        }
    }

    fn end_turn(&mut self, status: TurnStatus, final_text: Option<String>, auth_failed: bool) -> Vec<Action> {
        if !self.turn_open {
            return Vec::new();
        }
        self.turn_open = false;
        // What it was asking went with it, and whatever still arrives for its messages is late.
        self.asks.clear();
        self.answers.clear();
        self.retire_messages();
        let duration_ms = self.turn_started_at.take().map(|t| t.elapsed().as_millis() as u64);
        let usage = self.last_usage.map(|(used, max)| Usage { context_used: Some(used), context_max: max, ..Default::default() });
        let mut out = self.commit_open_text();
        // Completed turn state is no longer needed once open text has been committed.
        self.seen.clear();
        self.committed.clear();
        self.tools_started.clear();
        out.push(Action::Emit(Payload::TurnCompleted { status, final_text, usage, duration_ms, head: None, auth_failed, detail: None }));
        out
    }

    /// Any text part still streaming when the turn ends becomes a block.
    fn commit_open_text(&mut self) -> Vec<Action> {
        let mut out = Vec::new();
        let open: Vec<(String, String)> = self.seen.iter().filter(|(id, _)| !self.committed.get(*id).copied().unwrap_or(false)).map(|(a, b)| (a.clone(), b.clone())).collect();
        for (id, text) in open {
            if text.is_empty() {
                continue;
            }
            self.committed.insert(id.clone(), true);
            if id.starts_with("r:") {
                out.push(Action::Emit(Payload::Reasoning { block: Some(block(&id)), text }));
            } else {
                out.push(Action::Emit(Payload::AssistantText { block: Some(block(&id)), text }));
            }
        }
        out
    }

    pub fn handle(&mut self, line: &str) -> Vec<Action> {
        let v: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => return Vec::new(),
        };
        if let Some(h) = v.get("raccoon_http") {
            let tag = h["tag"].as_str().unwrap_or("").to_string();
            let status = h["status"].as_u64().unwrap_or(0);
            return self.on_http(&tag, status, &h["body"]);
        }
        let kind = v["type"].as_str().unwrap_or("").to_string();
        self.on_event(&kind, &v["properties"])
    }

    fn on_http(&mut self, tag: &str, status: u64, body: &Value) -> Vec<Action> {
        let ok = (200..300).contains(&status);
        let message = body.pointer("/error/message").or_else(|| body.get("message")).and_then(|m| m.as_str()).map(String::from).unwrap_or_else(|| body.as_str().map(String::from).unwrap_or_else(|| format!("HTTP {status}")));
        match tag {
            "session_get" if !ok => {
                self.resume = None;
                log::info!("OpenCode session_get failed; starting a new session");
                vec![self.open_session()]
            }
            "session_new" | "session_get" => {
                if !ok {
                    self.stashed = None;
                    self.turn_open = true;
                    return self.end_turn(TurnStatus::Error, Some(message), status == 401 || status == 403);
                }
                let mut out = Vec::new();
                if let Some(id) = body["id"].as_str() {
                    self.session_id = Some(id.into());
                    out.push(Action::ThreadReady(id.into()));
                }
                self.ready = true;
                if let Some((text, images)) = self.stashed.take() {
                    out.extend(self.begin_turn(&text, &images));
                }
                out
            }
            "prompt" if !ok => self.end_turn(TurnStatus::Error, Some(message), status == 401 || status == 403),
            "prompt" => {
                // The synchronous reply lands after the stream has already
                // reported the turn; only an error path needs it.
                Vec::new()
            }
            // The server did not take the abort: the turn goes on, and its end is its own.
            "abort" if !ok => {
                self.aborting = false;
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn on_event(&mut self, kind: &str, p: &Value) -> Vec<Action> {
        let mine = |sid: &Value| self.session_id.is_none() || sid.is_null() || sid.as_str() == self.session_id.as_deref();
        match kind {
            "message.part.updated" => {
                let part = &p["part"];
                if !mine(&part["sessionID"]) || !self.belongs(&part["messageID"]) {
                    return Vec::new();
                }
                self.on_part(part)
            }
            "message.part.delta" => {
                if !mine(&p["sessionID"]) || !self.belongs(&p["messageID"]) {
                    return Vec::new();
                }
                let id = p["partID"].as_str().unwrap_or("").to_string();
                let delta = p["delta"].as_str().unwrap_or("").to_string();
                let key = if p["field"].as_str() == Some("reasoning") || id.starts_with("r:") { format!("r:{id}") } else { id.clone() };
                self.seen.entry(key.clone()).or_default().push_str(&delta);
                if key.starts_with("r:") {
                    vec![Action::Emit(Payload::Delta(Delta::ThinkingDelta { block: block(&key), text: delta }))]
                } else {
                    vec![Action::Emit(Payload::Delta(Delta::TextDelta { block: block(&key), text: delta }))]
                }
            }
            // Each reply says which model wrote it. A tab that named a model
            // sends it with every prompt, so its replies have nothing to
            // add — and one still arriving from before a change would undo
            // that change. A tab that named none learns here what the
            // server chose (#404).
            "message.updated" => {
                let info = &p["info"];
                if !mine(&info["sessionID"]) {
                    return Vec::new();
                }
                if info["role"].as_str() == Some("user") {
                    if let Some(id) = info["id"].as_str() {
                        self.remember_prompt(id.to_string());
                    }
                    return Vec::new();
                }
                if info["role"].as_str() != Some("assistant") || !self.belongs(&info["id"]) || self.model.is_some() {
                    return Vec::new();
                }
                let (Some(provider), Some(model)) = (info["providerID"].as_str(), info["modelID"].as_str()) else { return Vec::new() };
                // Not adopted as the model to send: the tab goes on following the server's choice.
                Signal::current(Some(&format!("{provider}/{model}")), None).map(|signal| Action::Emit(Payload::ProviderSettings { signal })).into_iter().collect()
            }
            // The older word for idle. A server that reports `session.status`
            // has said it there already; this one would end the turn a queued
            // message started in between.
            "session.idle" => {
                if !mine(&p["sessionID"]) || self.reports_status {
                    return Vec::new();
                }
                self.idle()
            }
            "session.status" => {
                if !mine(&p["sessionID"]) {
                    return Vec::new();
                }
                self.reports_status = true;
                if p["status"]["type"].as_str() == Some("idle") {
                    self.idle()
                } else {
                    self.acknowledged |= self.turn_open;
                    Vec::new()
                }
            }
            "session.error" => {
                if !mine(&p["sessionID"]) {
                    return Vec::new();
                }
                let name = p["error"]["name"].as_str().unwrap_or("");
                let message = p["error"]["data"]["message"].as_str().or_else(|| p["error"]["message"].as_str()).unwrap_or("OpenCode reported an error").to_string();
                let auth = name.to_lowercase().contains("auth") || message.to_lowercase().contains("api key");
                // An abort is reported twice, as this error and as the
                // session's idle, in an order the server does not promise.
                // The idle is the one that ends the turn: whichever of the
                // two came second would otherwise end the turn after it, when
                // a queued message has started one in between (#427).
                if name == "MessageAbortedError" {
                    Vec::new()
                } else {
                    self.end_turn(TurnStatus::Error, Some(message), auth)
                }
            }
            "permission.updated" | "permission.asked" => {
                if !mine(&p["sessionID"]) {
                    return Vec::new();
                }
                let id = p["id"].as_str().unwrap_or("").to_string();
                if crate::structured_chat::provider::is_bypass_permission_mode(&self.mode)
                    && !id.is_empty()
                {
                    if let Some(sid) = self.session_id.clone() {
                        return vec![self.http(
                            &format!("permission:auto:{id}"),
                            "POST",
                            &format!("/session/{sid}/permissions/{id}"),
                            Some(json!({"response": "once"})),
                        )];
                    }
                }
                let request_id = format!("oc:{id}");
                self.asks.insert(request_id.clone(), id);
                // 1.19 names the tool `permission`, puts the call under `tool` and lists `patterns`.
                let tool = p["type"].as_str().or_else(|| p["permission"].as_str()).unwrap_or("tool").to_string();
                let patterns = p["patterns"].as_array().map(|list| list.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")).filter(|list| !list.is_empty());
                let mut out = self.commit_open_text();
                out.push(Action::Emit(Payload::PermissionRequested {
                    cwd: None,
                    request_id,
                    tool_use_id: p["callID"].as_str().or_else(|| p["tool"]["callID"].as_str()).unwrap_or("").into(),
                    tool_name: tool,
                    input: p["metadata"].clone(),
                    title: p["title"].as_str().map(String::from),
                    description: p["pattern"].as_str().map(String::from).or(patterns).map(|s| format!("Pattern: {s}")),
                    reason: None,
                    agent_id: None,
                    agent_type: None,
                    options: vec![
                        PermissionOption { id: "once".into(), label: "Allow once".into(), kind: PermissionOptionKind::AllowOnce },
                        PermissionOption { id: "always".into(), label: "Always allow".into(), kind: PermissionOptionKind::AllowAlways },
                        PermissionOption { id: "reject".into(), label: "Deny".into(), kind: PermissionOptionKind::Deny },
                    ],
                }));
                out
            }
            "permission.replied" => {
                let id = p["permissionID"].as_str().or_else(|| p["requestID"].as_str()).or_else(|| p["id"].as_str()).unwrap_or("");
                self.asks.retain(|_, v| v != id);
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn on_part(&mut self, part: &Value) -> Vec<Action> {
        let id = part["id"].as_str().unwrap_or("").to_string();
        match part["type"].as_str().unwrap_or("") {
            "text" | "reasoning" => {
                let reasoning = part["type"] == "reasoning";
                let key = if reasoning { format!("r:{id}") } else { id.clone() };
                let full = part["text"].as_str().unwrap_or("");
                let mut out = Vec::new();
                let entry = self.seen.entry(key.clone()).or_default();
                if let Some(delta) = full.strip_prefix(entry.as_str()) {
                    if !delta.is_empty() {
                        out.push(Action::Emit(if reasoning {
                            Payload::Delta(Delta::ThinkingDelta { block: block(&key), text: delta.to_owned() })
                        } else {
                            Payload::Delta(Delta::TextDelta { block: block(&key), text: delta.to_owned() })
                        }));
                        entry.push_str(delta);
                    }
                } else if entry.as_str() != full {
                    entry.clear();
                    entry.push_str(full);
                }
                let finished = !part["time"]["end"].is_null();
                if finished && !self.committed.get(&key).copied().unwrap_or(false) && !full.is_empty() {
                    self.committed.insert(key.clone(), true);
                    let text = full.to_owned();
                    out.push(Action::Emit(if reasoning {
                        Payload::Reasoning { block: Some(block(&key)), text }
                    } else {
                        Payload::AssistantText { block: Some(block(&key)), text }
                    }));
                }
                out
            }
            "tool" => {
                let call_id = part["callID"].as_str().unwrap_or(&id).to_string();
                let tool = part["tool"].as_str().unwrap_or("tool").to_string();
                let state = &part["state"];
                let status = state["status"].as_str().unwrap_or("pending");
                let mut out = Vec::new();
                if !self.tools_started.get(&call_id).copied().unwrap_or(false) {
                    self.tools_started.insert(call_id.clone(), true);
                    out.extend(self.commit_open_text());
                    out.push(Action::Emit(Payload::ToolCallStarted {
                        call_id: call_id.clone(),
                        name: tool.clone(),
                        tool_type: tool_type(&tool),
                        input: state["input"].clone(),
                        title: state["title"].as_str().map(String::from),
                    }));
                }
                if status == "completed" || status == "error" {
                    let is_error = status == "error";
                    let text = state["output"].as_str().or_else(|| state["error"].as_str()).unwrap_or("").to_string();
                    out.push(Action::Emit(Payload::ToolCallCompleted { call_id, result: ToolResult { text, is_error, ..Default::default() } }));
                    out.push(Action::Emit(Payload::ModelRequestStarted));
                }
                out
            }
            "step-finish" => {
                let t = &part["tokens"];
                let used = t["input"].as_u64().unwrap_or(0) + t["output"].as_u64().unwrap_or(0) + t["cache"]["read"].as_u64().unwrap_or(0);
                if used > 0 {
                    self.last_usage = Some((used, None));
                    vec![Action::Emit(Payload::UsageUpdate(Usage { context_used: Some(used), ..Default::default() }))]
                } else {
                    Vec::new()
                }
            }
            _ => Vec::new(),
        }
    }
}

/// How long a server that was just started is given to begin listening.
const STARTUP_WAIT: std::time::Duration = std::time::Duration::from_secs(120);

/// Reads `/event` and hands each `data:` payload to `emit`, reconnecting
/// while `alive` says the server should still be there. Returns when the
/// server is gone.
pub fn pump_events(base: &str, alive: impl Fn() -> bool, emit: impl Fn(String)) {
    use std::io::{BufRead, BufReader};
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(2))
        .redirects(0)
        .build();
    let auth_header = match verify_and_auth_header(base, STARTUP_WAIT, &alive) {
        Ok(hdr) => hdr,
        Err(message) => {
            if alive() {
                emit(json!({"type": "session.error", "properties": {"error": {"name": "StartupError", "data": {"message": message}}}}).to_string());
            }
            return;
        }
    };
    // Wait for the server to answer at all (with credentials when registered).
    let started = std::time::Instant::now();
    while alive() && started.elapsed() < STARTUP_WAIT {
        let mut req = agent.get(&format!("{base}/session"));
        if let Some(hdr) = auth_header.as_deref() {
            req = req.set("Authorization", hdr);
        }
        if req.call().is_ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(400));
    }
    if !alive() {
        return;
    }
    if started.elapsed() >= STARTUP_WAIT {
        emit(json!({"type": "session.error", "properties": {"error": {"name": "StartupError", "data": {"message": "The OpenCode server did not start within two minutes."}}}}).to_string());
        return;
    }
    while alive() {
        let mut req = agent.get(&format!("{base}/event"));
        if let Some(hdr) = auth_header.as_deref() {
            req = req.set("Authorization", hdr);
        }
        let Ok(resp) = req.call() else {
            std::thread::sleep(std::time::Duration::from_millis(800));
            continue;
        };
        let reader = BufReader::new(resp.into_reader());
        for line in reader.lines().map_while(Result::ok) {
            // A read may have blocked across Stop/replacement. The owner must
            // supply exact association currentness here, and fence emit itself
            // under runtime; never use the old prompt's Drive right for reads.
            if !alive() { return; }
            if let Some(data) = line.strip_prefix("data:") {
                let data = data.trim();
                if !data.is_empty() {
                    emit(data.to_string());
                }
            }
            if !alive() {
                return;
            }
        }
    }
}

/// Native HTTP carrier. Constructed only from an already admitted owner
/// envelope; callbacks and transport workers never capture caller TLS.
/// This path is dormant until the owner supplies reviewed final admission.
#[allow(dead_code)]
pub(crate) struct NativeHttp {
    context: crate::session::provider_authority::OperationContext,
    generation: u64,
    tag: String,
    method: String,
    url: String,
    body: Option<Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WriteAdmission { Admitted, Deferred, Refused }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PhysicalOutcome {
    /// No byte was accepted by the socket. The consumed request is NOT replayed.
    Refused,
    /// Some bytes may have reached the provider. Never retry or open a session.
    Unknown,
    Response { status: u16, body: Value },
}

/// Owner must run the supplied nonblocking syscall synchronously, at most once,
/// under original-context policy/session/sender/attachment/runtime admission.
/// It must release every guard BEFORE returning Deferred. This is deliberately
/// not a precheck or a reusable ready token. No default positive implementation.
pub(crate) type FinalWrite<'a> = dyn FnMut(
    &crate::session::provider_authority::OperationContext,
    u64,
    &mut dyn FnMut() -> std::io::Result<usize>,
) -> WriteAdmission + 'a;

#[allow(dead_code)]
impl NativeHttp {
    pub(crate) fn from_envelope(envelope: crate::harness::ProviderAction) -> anyhow::Result<Self> {
        match envelope.action {
            Action::Http { generation, tag, method, url, body } =>
                Ok(Self { context: envelope.context, generation, tag, method, url, body }),
            _ => { envelope.context.withdraw(); anyhow::bail!("OpenCode expected an HTTP envelope") }
        }
    }

    /// Missing owner hook is an explicit refusal, never the legacy ureq path.
    /// Each physical chunk needs a new admission of THIS original operation.
    /// The current A one-shot try_dispatch cannot implement that hook: root must
    /// supply a reviewed chunk lifecycle before using Some(final_write).
    pub(crate) fn dispatch(self, final_write: Option<&mut FinalWrite<'_>>,
        mut current: impl FnMut(&crate::session::provider_authority::OperationContext, u64) -> bool) -> NativeHttpReply {
        let owner_reserved = final_write.is_some();
        let outcome = match final_write {
            None => PhysicalOutcome::Refused,
            Some(gate) => bounded_http(&self.method, &self.url, self.body.as_ref(),
                std::time::Duration::from_secs(30), || current(&self.context, self.generation),
                |attempt| gate(&self.context, self.generation, attempt)),
        };
        // A supplied final hook owns D's nonclone stream reservation. It must
        // finish the classified outcome after dispatch returns (Drop retires on
        // unwind). Do not preempt finish(Refused) by turning a known zero-byte
        // DispatchStarted reservation into UnknownOutcome with withdraw().
        if !owner_reserved { self.context.withdraw(); }
        NativeHttpReply { context: self.context, generation: self.generation, tag: self.tag, outcome }
    }
}

struct HttpLimits {
    budget: std::time::Duration,
    connect_retry: std::time::Duration,
    parse: fn(&[u8]) -> Option<PhysicalOutcome>,
}

fn bounded_http(
    method: &str, url: &str, body: Option<&Value>, budget: std::time::Duration,
    current: impl FnMut() -> bool,
    gate: impl FnMut(&mut dyn FnMut() -> std::io::Result<usize>) -> WriteAdmission,
) -> PhysicalOutcome {
    bounded_http_with_limits(method, url, body, HttpLimits {
        budget,
        connect_retry: std::time::Duration::ZERO,
        parse: parse_bounded_response,
    }, current, gate)
}

/// Only an owner exact-callback admission may consume this result. No synthetic
/// status=0 line is manufactured: legacy session_get fallback would replay an
/// uncertain operation. Expose no automatic engine/settle_answer entry point.
#[allow(dead_code)]
pub(crate) struct NativeHttpReply {
    pub(crate) context: crate::session::provider_authority::OperationContext,
    pub(crate) generation: u64,
    pub(crate) tag: String,
    pub(crate) outcome: PhysicalOutcome,
}

/// How long a server that is there and slow to take a connection is waited for: a busy computer, a full queue.
const SLOW_CONNECT: std::time::Duration = std::time::Duration::from_secs(10);

/// Whether to connect once more after `kind`, `waited` into it. Nothing was sent yet, so another try repeats nothing,
/// and giving up at once would hand a person's message back for one slow moment. Nobody listening is another matter:
/// only a server that is just starting (`starting`) is waited for then.
fn connect_again(kind: std::io::ErrorKind, waited: std::time::Duration, starting: std::time::Duration) -> bool {
    use std::io::ErrorKind::{ConnectionRefused, Interrupted, TimedOut, WouldBlock};
    match kind {
        ConnectionRefused => waited < starting,
        TimedOut | WouldBlock | Interrupted => waited < starting.max(SLOW_CONNECT),
        _ => false,
    }
}

/// One consumed HTTP exchange over loopback. Connection attempts carry no HTTP
/// bytes and wait outside admission. Every write is a single nonblocking call;
/// WouldBlock/Interrupted/Deferred release admission before the next attempt.
/// A dropped/partial response has an unknown outcome, even for session-open.
fn bounded_http_with_limits(
    method: &str, url: &str, body: Option<&Value>, limits: HttpLimits,
    mut current: impl FnMut() -> bool,
    mut gate: impl FnMut(&mut dyn FnMut() -> std::io::Result<usize>) -> WriteAdmission,
) -> PhysicalOutcome {
    use std::io::{Read, Write};
    use std::time::{Duration, Instant};
    if !current() { return PhysicalOutcome::Refused; }
    let Some(rest) = url.strip_prefix("http://127.0.0.1:") else { return PhysicalOutcome::Refused };
    let Some((port, path)) = rest.split_once('/') else { return PhysicalOutcome::Refused };
    let Ok(port) = port.parse::<u16>() else { return PhysicalOutcome::Refused };
    if !matches!(method, "GET" | "POST" | "DELETE" | "PATCH" | "PUT")
        || path.bytes().any(|b| b <= 0x20 || b == 0x7f) { return PhysicalOutcome::Refused; }
    let payload = body.map(Value::to_string).unwrap_or_default();
    // Bound both memory and each final syscall, independent of provider input.
    const MAX: usize = 8 * 1024 * 1024;
    const CHUNK: usize = 4096;
    if payload.len() > MAX { return PhysicalOutcome::Refused; }
    let auth_header = match verify_and_auth_header(url, limits.connect_retry.min(limits.budget), &|| true) {
        Ok(hdr) => hdr,
        Err(_) => return PhysicalOutcome::Refused,
    };
    if !current() { return PhysicalOutcome::Refused; }
    let auth_line = auth_header.map(|hdr| format!("Authorization: {hdr}\r\n")).unwrap_or_default();
    let bytes = format!("{method} /{path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{auth_line}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}", payload.len()).into_bytes();
    let started = Instant::now();
    let deadline = started + limits.budget;
    let pause = || std::thread::sleep(Duration::from_millis(5));
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    // Connect and retry outside admission. A new OpenCode process can take
    // time to listen, but failed connects do not write any request bytes.
    let mut stream = loop {
        if !current() || Instant::now() >= deadline { return PhysicalOutcome::Refused; }
        match std::net::TcpStream::connect_timeout(&address, Duration::from_millis(200)) {
            Ok(stream) => break stream,
            Err(error) if connect_again(error.kind(), started.elapsed(), limits.connect_retry) => {
                // One that timed out has waited already.
                if error.kind() == std::io::ErrorKind::ConnectionRefused { std::thread::sleep(Duration::from_millis(200)); } else { pause(); }
            }
            Err(_) => return PhysicalOutcome::Refused,
        }
    };
    if stream.set_nonblocking(true).is_err() { return PhysicalOutcome::Refused; }
    let mut offset = 0;
    while offset < bytes.len() {
        if !current() || Instant::now() >= deadline { return if offset == 0 { PhysicalOutcome::Refused } else { PhysicalOutcome::Unknown }; }
        let mut result = None;
        let mut called = false;
        let mut repeated = false;
        let admission = gate(&mut || {
            if called {
                repeated = true;
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "physical attempt already consumed"));
            }
            called = true;
            let written = stream.write(&bytes[offset..bytes.len().min(offset + CHUNK)]);
            // Save the actual syscall result; gate cannot invent a byte count.
            result = Some(written.as_ref().map(|n| *n).map_err(|e| e.kind()));
            written
        });
        if repeated { return PhysicalOutcome::Unknown; }
        if admission != WriteAdmission::Admitted {
            // A hook that wrote and then refused has an uncertain outcome.
            if called { return PhysicalOutcome::Unknown; }
            if admission == WriteAdmission::Deferred { pause(); continue; }
            return if offset == 0 { PhysicalOutcome::Refused } else { PhysicalOutcome::Unknown };
        }
        match result {
            Some(Ok(n)) if n > 0 => offset += n,
            Some(Err(std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted)) => pause(),
            _ => return if offset == 0 { PhysicalOutcome::Refused } else { PhysicalOutcome::Unknown },
        }
    }
    // Reading is not another mutation. No policy/session/runtime guard spans
    // response waits. Original callback admission is still required afterward.
    // Switch back to blocking reads with bounded timeout slices instead of
    // busy-polling nonblocking WouldBlock every 5ms.
    if stream.set_nonblocking(false).is_err() {
        return PhysicalOutcome::Unknown;
    }
    const READ_SLICE: Duration = Duration::from_millis(200);
    let mut response = Vec::new();
    let mut buffer = [0; CHUNK];
    loop {
        if !current() {
            return PhysicalOutcome::Unknown;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return PhysicalOutcome::Unknown;
        }
        if stream.set_read_timeout(Some(remaining.min(READ_SLICE))).is_err() {
            return PhysicalOutcome::Unknown;
        }
        match stream.read(&mut buffer) {
            Ok(0) => return (limits.parse)(&response).unwrap_or(PhysicalOutcome::Unknown),
            Ok(n) => {
                if response.len() + n > MAX { return PhysicalOutcome::Unknown; }
                response.extend_from_slice(&buffer[..n]);
            }
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut | std::io::ErrorKind::Interrupted) => continue,
            Err(_) => return PhysicalOutcome::Unknown,
        }
    }
}

/// Deliberately small HTTP/1.x response surface. Unsupported framing is unknown,
/// never a reason to resubmit a mutation using a different HTTP client.
fn parse_bounded_response(response: &[u8]) -> Option<PhysicalOutcome> {
    let boundary = response.windows(4).position(|w| w == b"\r\n\r\n")?;
    let header = std::str::from_utf8(&response[..boundary]).ok()?;
    let mut lines = header.split("\r\n");
    let mut status = lines.next()?.split_whitespace();
    if !matches!(status.next()?, "HTTP/1.0" | "HTTP/1.1") { return None; }
    let status: u16 = status.next()?.parse().ok()?;
    if !(200..600).contains(&status) { return None; }
    let body = &response[boundary + 4..];
    let mut length = None;
    for line in lines {
        let (name, value) = line.split_once(':')?;
        if name.eq_ignore_ascii_case("transfer-encoding") { return None; }
        if name.eq_ignore_ascii_case("content-length") {
            if length.is_some() { return None; }
            length = Some(value.trim().parse::<usize>().ok()?);
        }
    }
    if length.is_some_and(|length| length != body.len()) { return None; }
    let text = std::str::from_utf8(body).ok()?;
    Some(PhysicalOutcome::Response { status, body: serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.into())) })
}

#[cfg(test)]
#[path = "../../session_opencode_collaboration_tests.rs"]
mod phase2_opencode_collaboration;

/// One request, blocking; the reply becomes a line the engine understands.
///
/// The first request of a tab, the one that opens its session, is made the
/// moment its server is spawned, and a server takes a second or so to start
/// listening. A refused connection is therefore tried again for as long as
/// the event pump waits for the server. It used to be the answer, and the
/// first message of every tab failed with it (found by the live test, #427).
pub fn perform(tag: &str, method: &str, url: &str, body: Option<Value>) -> String {
    perform_with_timeout(tag, method, url, body, std::time::Duration::from_secs(600), STARTUP_WAIT)
}

pub(crate) fn perform_mobile(
    tag: &str, method: &str, url: &str, body: Option<&Value>,
    current: impl FnMut() -> bool,
    gate: impl FnMut(&mut dyn FnMut() -> std::io::Result<usize>) -> WriteAdmission,
) -> PhysicalOutcome {
    use std::time::Duration;
    bounded_http_with_limits(method, url, body, HttpLimits {
        budget: if tag.starts_with("permission:") { Duration::from_secs(5) } else { Duration::from_secs(600) },
        connect_retry: if matches!(tag, "session_get" | "session_new") { STARTUP_WAIT } else { Duration::ZERO },
        parse: |response| {
            // Keep the legacy client's response framing, including chunked
            // JSON, while all actual writes go through mobile admission.
            let response: ureq::Response = std::str::from_utf8(response).ok()?.parse().ok()?;
            let status = response.status();
            let text = response.into_string().ok()?;
            Some(PhysicalOutcome::Response { status, body: serde_json::from_str(&text).unwrap_or(Value::String(text)) })
        },
    }, current, gate)
}

fn perform_with_timeout(tag: &str, method: &str, url: &str, body: Option<Value>,
    timeout: std::time::Duration, retry_for: std::time::Duration) -> String {
    let auth_header = match verify_and_auth_header(url, retry_for, &|| true) {
        Ok(hdr) => hdr,
        Err(message) => {
            return json!({"raccoon_http": {"tag": tag, "status": 0, "body": message}}).to_string();
        }
    };
    let agent = ureq::AgentBuilder::new().timeout(timeout).redirects(0).build();
    let started = std::time::Instant::now();
    let (status, body) = loop {
        let mut req = agent.request(method, url);
        if let Some(hdr) = auth_header.as_deref() {
            req = req.set("Authorization", hdr);
        }
        let resp = match &body {
            Some(b) => req.send_json(b),
            None => req.call(),
        };
        match resp {
            Ok(r) => {
                let status = r.status() as u64;
                let text = r.into_string().unwrap_or_default();
                break (status, serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text)));
            }
            Err(ureq::Error::Status(code, r)) => {
                let text = r.into_string().unwrap_or_default();
                break (code as u64, serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text)));
            }
            Err(ureq::Error::Transport(e)) if e.kind() == ureq::ErrorKind::ConnectionFailed && started.elapsed() < retry_for => {
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            Err(e) => break (0, Value::String(e.to_string())),
        }
    };
    json!({"raccoon_http": {"tag": tag, "status": status, "body": body}}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only OpenCode's own program gets a launch's server password: another
    /// program given the same arguments (a custom ACP agent) gets nothing.
    #[test]
    fn only_opencode_s_program_is_given_its_server_password() {
        let port = 47_123;
        register_port_auth(port, "secret".into());
        let args: Vec<String> = ["serve", "--hostname", "127.0.0.1", "--port", "47123"].map(String::from).to_vec();
        assert!(bind_spawn_auth(std::path::Path::new("/opt/agents/not-opencode"), &args).is_none());
        assert!(bind_spawn_auth(std::path::Path::new("/opt/agents/opencode-helper"), &args).is_none());
        let (bound, env) = bind_spawn_auth(std::path::Path::new("/usr/local/bin/opencode"), &args).expect("OpenCode gets its password");
        assert_eq!(bound, port);
        assert!(env.iter().any(|(_, value)| value == "secret"));
        assert!(bind_spawn_auth(std::path::Path::new(r"C:\Tools\OpenCode.EXE"), &args).is_some());
        port_auth_registry().lock().unwrap_or_else(|e| e.into_inner()).remove(&port);
    }

    fn emits(actions: &[Action]) -> Vec<&Payload> {
        actions.iter().filter_map(|a| if let Action::Emit(p) = a { Some(p) } else { None }).collect()
    }
    fn https(actions: &[Action]) -> Vec<(String, String, Option<Value>)> {
        actions.iter().filter_map(|a| if let Action::Http { tag, url, body, .. } = a { Some((tag.clone(), url.clone(), body.clone())) } else { None }).collect()
    }

    #[test]
    fn withdrawn_remote_opening_restarts_without_a_reply() {
        for tag in ["session_new", "session_get"] {
            let mut o = OpenCode::new(4321, "/tmp/x", None, None, "default");
            o.start("expired remote".into(), vec![]);
            let withdrawn = o.withdraw_prompt(tag);
            assert!(emits(&withdrawn).iter().any(|payload| matches!(payload, Payload::TurnCompleted { status: TurnStatus::Aborted, .. })));
            let fresh = o.prompt("fresh local".into(), vec![]);
            assert_eq!(https(&fresh)[0].0, "session_new", "no refused HTTP request will reply");
            let ready = o.on_http("session_new", 200, &json!({"id":"local-session"}));
            assert_eq!(https(&ready)[0].2.as_ref().unwrap()["parts"][0]["text"], "fresh local");
        }
    }

    #[test]
    fn opens_a_session_then_prompts_with_agent_and_model() {
        let mut o = OpenCode::new(4321, "/tmp/x", None, Some("anthropic/claude-sonnet-4".into()), "plan");
        let acts = o.start("hi".into(), vec![]);
        assert_eq!(https(&acts)[0].0, "session_new");
        let acts = o.handle(r#"{"raccoon_http":{"tag":"session_new","status":200,"body":{"id":"ses_1","title":"New"}}}"#);
        assert!(matches!(acts[0], Action::ThreadReady(ref s) if s == "ses_1"));
        let (tag, url, body) = https(&acts).into_iter().next().unwrap();
        assert_eq!(tag, "prompt");
        assert!(url.ends_with("/session/ses_1/message"));
        let body = body.unwrap();
        assert_eq!(body["agent"], "plan");
        assert_eq!(body["model"]["providerID"], "anthropic");
        assert_eq!(body["parts"][0]["text"], "hi");
    }

    /// #404. A reply names the model that wrote it: news for a tab that
    /// named none, and nothing new for one whose prompt asked for it.
    #[test]
    fn a_reply_says_which_model_wrote_it() {
        let reply = |session: &str, role: &str| json!({"type":"message.updated","properties":{"info":{"id":"m1","sessionID":session,"role":role,"providerID":"anthropic","modelID":"claude-sonnet-4"}}}).to_string();
        let signals = |acts: &[Action]| -> Vec<Signal> { emits(acts).into_iter().filter_map(|p| if let Payload::ProviderSettings { signal } = p { Some(signal.clone()) } else { None }).collect() };

        let mut o = OpenCode::new(1, "/tmp/x", None, None, "auto");
        o.start("x".into(), vec![]);
        o.handle(r#"{"raccoon_http":{"tag":"session_new","status":200,"body":{"id":"s"}}}"#);
        assert_eq!(signals(&o.handle(&reply("s", "assistant"))), [Signal::Current { model: Some("anthropic/claude-sonnet-4".into()), effort: None }]);
        // The reader's own message and another session's reply say nothing.
        assert!(o.handle(&reply("s", "user")).is_empty());
        assert!(o.handle(&reply("other", "assistant")).is_empty());

        // A tab that named its model is not moved by a reply, least of all
        // by one still arriving from before the model was changed.
        let mut o = OpenCode::new(1, "/tmp/x", None, Some("openai/gpt-5".into()), "auto");
        o.start("x".into(), vec![]);
        o.handle(r#"{"raccoon_http":{"tag":"session_new","status":200,"body":{"id":"s"}}}"#);
        assert!(o.handle(&reply("s", "assistant")).is_empty());
    }

    #[test]
    fn full_text_updates_become_deltas_then_a_block_and_idle_ends_the_turn() {
        let mut o = OpenCode::new(1, "/tmp/x", None, None, "auto");
        o.start("x".into(), vec![]);
        o.handle(r#"{"raccoon_http":{"tag":"session_new","status":200,"body":{"id":"s"}}}"#);
        let a = o.handle(r#"{"type":"message.part.updated","properties":{"part":{"id":"p1","sessionID":"s","type":"text","text":"Hel"}}}"#);
        assert!(matches!(emits(&a)[0], Payload::Delta(Delta::TextDelta { text, .. }) if text == "Hel"));
        let a = o.handle(r#"{"type":"message.part.updated","properties":{"part":{"id":"p1","sessionID":"s","type":"text","text":"Hello","time":{"start":1,"end":2}}}}"#);
        let e = emits(&a);
        assert!(matches!(e[0], Payload::Delta(Delta::TextDelta { text, .. }) if text == "lo"));
        assert!(matches!(e[1], Payload::AssistantText { text, .. } if text == "Hello"));
        let a = o.handle(r#"{"type":"session.idle","properties":{"sessionID":"s"}}"#);
        assert!(matches!(emits(&a)[0], Payload::TurnCompleted { status: TurnStatus::Ok, .. }));
        // A second idle is silent: the turn is already closed.
        assert!(o.handle(r#"{"type":"session.idle","properties":{"sessionID":"s"}}"#).is_empty());
    }

    #[test]
    fn tools_and_permissions() {
        let mut o = OpenCode::new(1, "/tmp/x", None, None, "auto");
        o.start("x".into(), vec![]);
        o.handle(r#"{"raccoon_http":{"tag":"session_new","status":200,"body":{"id":"s"}}}"#);
        let a = o.handle(r#"{"type":"message.part.updated","properties":{"part":{"id":"p2","sessionID":"s","type":"tool","callID":"c1","tool":"bash","state":{"status":"running","input":{"command":"ls"},"title":"ls"}}}}"#);
        assert!(matches!(emits(&a)[0], Payload::ToolCallStarted { tool_type: ToolType::Shell, .. }));
        let a = o.handle(r#"{"type":"permission.updated","properties":{"id":"perm1","sessionID":"s","type":"bash","title":"Run ls","callID":"c1","metadata":{"command":"ls"}}}"#);
        let Payload::PermissionRequested { request_id, options, .. } = emits(&a)[0] else { panic!() };
        assert_eq!(options.len(), 3);
        let reply = https(&o.answer(request_id, "once").unwrap());
        assert!(reply[0].1.ends_with("/session/s/permissions/perm1"));
        assert_eq!(reply[0].2.as_ref().unwrap()["response"], "once");
        assert!(o.has_ask(request_id), "enqueueing does not settle a permission");
        assert!(o.answer(request_id, "once").is_none(), "one in-flight answer per request");
        let tag = format!("permission:{request_id}");
        assert!(o.withdraw_prompt(&tag).is_empty());
        assert!(o.has_ask(request_id), "revoked answer must remain locally answerable");
        o.answer(request_id, "once").unwrap();
        let line = json!({"raccoon_http":{"tag":tag,"status":200,"body":{}}}).to_string();
        assert_eq!(o.settle_answer(&tag, &line), Some((request_id.clone(), true)));
        assert!(!o.has_ask(request_id));
        let a = o.handle(r#"{"type":"message.part.updated","properties":{"part":{"id":"p2","sessionID":"s","type":"tool","callID":"c1","tool":"bash","state":{"status":"completed","input":{"command":"ls"},"output":"a\nb"}}}}"#);
        assert!(matches!(emits(&a)[0], Payload::ToolCallCompleted { result, .. } if result.text == "a\nb" && !result.is_error));
    }

    #[test]
    fn a_lost_session_starts_fresh_and_errors_end_the_turn() {
        let mut o = OpenCode::new(1, "/tmp/x", Some("old".into()), None, "auto");
        let acts = o.start("x".into(), vec![]);
        assert!(https(&acts)[0].1.ends_with("/session/old"));
        let acts = o.handle(r#"{"raccoon_http":{"tag":"session_get","status":404,"body":{"error":{"message":"not found"}}}}"#);
        assert_eq!(https(&acts)[0].0, "session_new");
        assert!(emits(&acts).is_empty(), "lost session fallback should not emit a chat status notice");
        o.handle(r#"{"raccoon_http":{"tag":"session_new","status":200,"body":{"id":"s2"}}}"#);
        let a = o.handle(r#"{"type":"session.error","properties":{"sessionID":"s2","error":{"name":"ProviderAuthError","data":{"message":"Invalid API key"}}}}"#);
        assert!(matches!(emits(&a)[0], Payload::TurnCompleted { status: TurnStatus::Error, auth_failed: true, .. }));
    }

    /// The request that opens a tab's session is made as its server is
    /// spawned: it waits for the server to listen instead of failing.
    #[test]
    fn a_request_waits_for_a_server_that_is_still_starting() {
        use std::io::{Read, Write};
        // A port nothing listens on yet. Below every system's ephemeral range,
        // so no other test's port-0 bind or outgoing connection is handed it
        // before the server below takes it. Free means free on any address:
        // the check binds without address reuse, which on macOS would let it
        // succeed beside another program's wildcard listener (`cloud_ports`).
        // A random start, so test processes running side by side seldom try the same one.
        let start = std::hash::BuildHasher::hash_one(&std::collections::hash_map::RandomState::new(), ()) as usize;
        let free = |port: u16| tokio::net::TcpSocket::new_v4().and_then(|socket| socket.bind((std::net::Ipv4Addr::LOCALHOST, port).into())).is_ok();
        let port = (0..12_000).map(|i| 20_000 + ((start + i) % 12_000) as u16).find(|&port| free(port)).unwrap();
        let server = std::thread::spawn(move || -> std::io::Result<()> {
            std::thread::sleep(std::time::Duration::from_millis(250));
            let listener = std::net::TcpListener::bind(("127.0.0.1", port))?;
            // Bounded, so a request that went elsewhere fails the test instead of hanging it.
            listener.set_nonblocking(true)?;
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(10)),
                    Err(e) => return Err(e),
                }
            };
            stream.set_nonblocking(false)?;
            let mut request = [0u8; 1024];
            let _ = stream.read(&mut request);
            let body = r#"{"id":"ses_1"}"#;
            write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len())?;
            // The request's body may land after the read above. Closed with it
            // unread, the socket resets, and the reset can beat the answer.
            stream.shutdown(std::net::Shutdown::Write)?;
            let _ = std::io::copy(&mut stream, &mut std::io::sink());
            Ok(())
        });
        let line: Value = serde_json::from_str(&perform("session_new", "POST", &format!("http://127.0.0.1:{port}/session"), Some(json!({})))).unwrap();
        let served = server.join().unwrap();
        assert_eq!(line["raccoon_http"], json!({ "tag": "session_new", "status": 200, "body": { "id": "ses_1" } }));
        served.unwrap();
    }

    // ---- #427: Escape for a running turn, against a live server's own words

    /// What `opencode serve` 1.19.0 said, recorded with a model that streams
    /// one word a second (see the module's notes on what it does).
    const TURN: &str = include_str!("fixtures/turn.jsonl");
    const ABORT: &str = include_str!("fixtures/abort.jsonl");
    const ABORT_THEN_NEXT: &str = include_str!("fixtures/abort_then_next.jsonl");
    const PERMISSION_ABORT: &str = include_str!("fixtures/permission_abort.jsonl");
    const PERMISSION_REJECT_ABORT: &str = include_str!("fixtures/permission_reject_abort.jsonl");

    /// Run a recording through the engine the way the session manager drives
    /// it: the server's lines in order, an abort (and a rejection) where the
    /// recording made one, and the next of `queued` as a prompt the moment a
    /// turn ends. Returns the chat as it is told, each turn's streamed text
    /// just before its end, and what the engine asked of the server.
    fn replay(recording: &str, queued: &[&str]) -> (OpenCode, Vec<String>, Vec<String>) {
        let lines: Vec<Value> = recording.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        let first = lines.iter().find(|line| line["probe"] == "prompt").unwrap()["text"].as_str().unwrap().to_string();
        let mut queue: std::collections::VecDeque<String> = queued.iter().map(|text| text.to_string()).collect();
        let (mut told, mut asked, mut streamed) = (Vec::new(), Vec::new(), String::new());
        let mut o = OpenCode::new(1, "/w/proj", None, None, "auto");
        let mut pending = o.start(first, vec![]);
        let mut next = lines.iter();
        loop {
            for action in std::mem::take(&mut pending) {
                match action {
                    Action::Http { tag, body, .. } => asked.push(match tag.as_str() {
                        "prompt" => format!("prompt: {}", body.unwrap()["parts"][0]["text"].as_str().unwrap()),
                        _ if tag.starts_with("permission:") => "permission".into(),
                        _ => tag,
                    }),
                    Action::Emit(Payload::TurnStarted { .. }) => told.push("start".to_string()),
                    Action::Emit(Payload::Delta(Delta::TextDelta { text, .. })) => streamed.push_str(&text),
                    Action::Emit(Payload::AssistantText { text, .. }) => told.push(format!("text: {text}")),
                    Action::Emit(Payload::ToolCallStarted { name, .. }) => told.push(format!("tool: {name}")),
                    Action::Emit(Payload::ToolCallCompleted { result, .. }) => told.push(format!("tool ended: {}", if result.is_error { "error" } else { "ok" })),
                    Action::Emit(Payload::PermissionRequested { tool_name, description, .. }) => told.push(format!("ask: {tool_name} ({})", description.unwrap_or_default())),
                    Action::Emit(Payload::TurnCompleted { status, .. }) => {
                        told.push(format!("streamed: {}", std::mem::take(&mut streamed)));
                        told.push(format!("end: {status:?}"));
                        // The session manager sends the next queued message here, before it hears anything more.
                        if let Some(text) = queue.pop_front() {
                            pending.extend(o.prompt(text, vec![]));
                        }
                    }
                    _ => {}
                }
            }
            if !pending.is_empty() {
                continue;
            }
            let Some(line) = next.next() else { break };
            pending = match line["probe"].as_str() {
                // The recording's own prompts: the first is the one started above, a later one is `queued`.
                Some("prompt") => Vec::new(),
                Some("abort") => o.interrupt(),
                Some("reject") => o.answer(&format!("oc:{}", line["id"].as_str().unwrap()), "reject").expect("the request is open"),
                _ => o.handle(&line.to_string()),
            };
        }
        (o, told, asked)
    }

    /// One turn, ended once: the server says idle twice, and the prompt it
    /// echoes back as a part of the reader's message is not the reply.
    #[test]
    fn a_live_turn_ends_once_and_does_not_read_the_prompt_back() {
        assert_eq!(TURN.matches(r#""status":{"type":"idle"}"#).count(), 1, "idle, as a status");
        assert_eq!(TURN.matches(r#""type":"session.idle""#).count(), 1, "and idle again, the old way");
        assert!(TURN.contains(r#""text":"TICKS=3 say hello""#), "the prompt, as a part of the reader's message");
        let (o, told, asked) = replay(TURN, &[]);
        assert_eq!(told, ["start", "text: tick0 tick1 tick2 ", "streamed: tick0 tick1 tick2 ", "end: Ok"]);
        assert_eq!(asked, ["session_new", "prompt: TICKS=3 say hello"]);
        assert!(!o.turn_open);
    }

    /// The same turn with a message queued behind it. The second idle used
    /// to end the turn that message had just started.
    #[test]
    fn the_second_idle_of_a_finished_turn_does_not_end_the_queued_one() {
        let (o, told, asked) = replay(TURN, &["then this"]);
        assert_eq!(told, ["start", "text: tick0 tick1 tick2 ", "streamed: tick0 tick1 tick2 ", "end: Ok", "start"]);
        assert_eq!(asked, ["session_new", "prompt: TICKS=3 say hello", "prompt: then this"]);
        assert!(o.turn_open, "the queued message's turn is still running");
    }

    /// Escape: the abort is asked for, and the turn is a stopped one when the
    /// server goes idle. The error, the second pair of idles and the aborted
    /// reply's late records change nothing.
    #[test]
    fn an_interrupted_live_turn_ends_once_as_stopped() {
        assert!(ABORT.contains("MessageAbortedError"));
        let (o, told, asked) = replay(ABORT, &[]);
        assert_eq!(told, ["start", "text: tick0 tick1 tick2 tick3 tick4 ", "streamed: tick0 tick1 tick2 tick3 tick4 ", "end: Aborted"]);
        assert_eq!(asked, ["session_new", "prompt: TICKS=60 first", "abort"]);
        assert!(!o.turn_open);
    }

    /// Escape with a message queued: the stopped turn hands over to it at
    /// once, as the server allows. The queued turn is not ended by the idle
    /// the server repeats, does not get the aborted reply's last text (which
    /// arrives in the middle of it), and ends as its own, finished.
    #[test]
    fn an_interrupted_live_turn_hands_over_to_the_queued_message() {
        let (o, told, asked) = replay(ABORT_THEN_NEXT, &["TICKS=4 second"]);
        assert_eq!(
            told,
            [
                "start",
                "text: tick0 tick1 tick2 tick3 tick4 ",
                "streamed: tick0 tick1 tick2 tick3 tick4 ",
                "end: Aborted",
                "start",
                "text: tick0 tick1 tick2 tick3 ",
                "streamed: tick0 tick1 tick2 tick3 ",
                "end: Ok",
            ]
        );
        assert_eq!(asked, ["session_new", "prompt: TICKS=60 first", "abort", "prompt: TICKS=4 second"]);
        assert!(!o.turn_open);
    }

    /// Escape while the turn waits on a permission request. Aborted, the
    /// server drops the request and never runs the tool; the engine forgets
    /// the request with the turn.
    #[test]
    fn an_interrupted_live_turn_takes_its_permission_request_with_it() {
        let (o, told, asked) = replay(PERMISSION_ABORT, &[]);
        assert_eq!(told, ["start", "tool: bash", "ask: bash (Pattern: echo probe-tool-ran)", "streamed: ", "end: Aborted"]);
        assert_eq!(asked, ["session_new", "prompt: TOOL please run the marker command", "abort"]);
        assert!(o.asks.is_empty());

        // As the app does it: the request is turned down first, then the turn aborted.
        let (o, told, asked) = replay(PERMISSION_REJECT_ABORT, &[]);
        assert_eq!(told, ["start", "tool: bash", "ask: bash (Pattern: echo probe-tool-ran)", "tool ended: error", "streamed: ", "end: Aborted"]);
        assert_eq!(asked, ["session_new", "prompt: TOOL please run the marker command", "permission", "abort"]);
        assert!(o.asks.is_empty());
    }

    // ---- the same rules on a server that only says `session.idle`

    /// A tab with its session open and a turn running on `text`.
    fn working(text: &str) -> OpenCode {
        let mut o = OpenCode::new(1, "/tmp/x", None, None, "auto");
        o.start(text.into(), vec![]);
        o.handle(r#"{"raccoon_http":{"tag":"session_new","status":200,"body":{"id":"s"}}}"#);
        o
    }
    fn ends(actions: &[Action]) -> Vec<TurnStatus> {
        emits(actions).into_iter().filter_map(|p| if let Payload::TurnCompleted { status, .. } = p { Some(*status) } else { None }).collect()
    }
    const IDLE: &str = r#"{"type":"session.idle","properties":{"sessionID":"s"}}"#;
    const BUSY: &str = r#"{"type":"session.status","properties":{"sessionID":"s","status":{"type":"busy"}}}"#;
    const STATUS_IDLE: &str = r#"{"type":"session.status","properties":{"sessionID":"s","status":{"type":"idle"}}}"#;
    const ABORTED: &str = r#"{"type":"session.error","properties":{"sessionID":"s","error":{"name":"MessageAbortedError","data":{"message":"The operation was aborted."}}}}"#;

    #[test]
    fn a_slow_moment_does_not_hand_a_message_back_and_a_missing_server_does() {
        use std::io::ErrorKind::{ConnectionRefused, PermissionDenied, TimedOut};
        let (none, ms) = (std::time::Duration::ZERO, std::time::Duration::from_millis);
        assert!(connect_again(TimedOut, ms(200), none) && connect_again(TimedOut, ms(9_900), none));
        assert!(!connect_again(TimedOut, SLOW_CONNECT, none), "not for ever");
        assert!(!connect_again(ConnectionRefused, ms(1), none), "nobody listens");
        assert!(connect_again(ConnectionRefused, ms(200), STARTUP_WAIT) && !connect_again(ConnectionRefused, STARTUP_WAIT, STARTUP_WAIT));
        assert!(!connect_again(PermissionDenied, none, STARTUP_WAIT));
    }

    #[test]
    fn an_interrupt_aborts_the_session_and_the_turn_ends_as_stopped_when_it_goes_idle() {
        let mut o = working("x");
        let (tag, url, _) = https(&o.interrupt()).into_iter().next().unwrap();
        assert_eq!(tag, "abort");
        assert!(url.ends_with("/session/s/abort"));
        // Asking is not the end of the turn: the server says when it has stopped.
        assert!(o.turn_open);
        assert_eq!(ends(&o.handle(IDLE)), [TurnStatus::Aborted]);
        // A turn nobody interrupted still ends as finished.
        o.prompt("y".into(), vec![]);
        assert_eq!(ends(&o.handle(IDLE)), [TurnStatus::Ok]);
    }

    /// An abort is reported as an error and as an idle, in an order the
    /// server does not promise. Only the idle ends a turn, so whichever comes
    /// second cannot end the turn a queued message started in between.
    #[test]
    fn the_second_word_about_an_abort_never_ends_the_turn_that_followed_it() {
        for order in [[IDLE, ABORTED], [ABORTED, IDLE]] {
            let mut o = working("first");
            o.interrupt();
            let mut ended = Vec::new();
            // The queued message is sent the moment the interrupted turn ends.
            for line in order {
                let now = ends(&o.handle(line));
                if !now.is_empty() {
                    assert_eq!(https(&o.prompt("second".into(), vec![]))[0].0, "prompt");
                }
                ended.extend(now);
            }
            assert_eq!(ended, [TurnStatus::Aborted], "{order:?}");
            assert!(o.turn_open, "{order:?}: the next turn is still running");
            // Its own end is its own, and it was not interrupted.
            assert_eq!(ends(&o.handle(IDLE)), [TurnStatus::Ok], "{order:?}");
        }
    }

    /// The idle a server repeats once an aborted request has unwound can
    /// reach the app after the next message was sent. Until the server has
    /// taken that message up, an idle is not about it.
    #[test]
    fn an_idle_heard_before_the_server_took_the_turn_up_is_the_turn_before() {
        let mut o = working("first");
        o.handle(BUSY);
        o.interrupt();
        assert_eq!(ends(&o.handle(STATUS_IDLE)), [TurnStatus::Aborted]);
        o.prompt("second".into(), vec![]);
        // The aborted turn's second idle, late.
        assert_eq!(ends(&o.handle(STATUS_IDLE)), []);
        assert_eq!(ends(&o.handle(IDLE)), []);
        assert!(o.turn_open);
        // The server takes the message up, and then its idle is this turn's.
        o.handle(BUSY);
        assert_eq!(ends(&o.handle(STATUS_IDLE)), [TurnStatus::Ok]);
    }

    #[test]
    fn an_interrupt_with_no_turn_or_one_the_server_refused_changes_nothing() {
        // Nothing running: nothing is asked of the server.
        let mut o = working("x");
        o.handle(IDLE);
        assert!(o.interrupt().is_empty());
        // The server did not take the abort: the turn goes on and ends as finished.
        o.prompt("y".into(), vec![]);
        assert_eq!(https(&o.interrupt())[0].0, "abort");
        o.handle(r#"{"raccoon_http":{"tag":"abort","status":500,"body":{"message":"no"}}}"#);
        assert_eq!(ends(&o.handle(IDLE)), [TurnStatus::Ok]);
    }

    #[test]
    fn completed_turn_ids_are_pruned_and_bounded() {
        let mut o = working("turn-0");
        for i in 0..150 {
            if i > 0 {
                o.prompt(format!("turn-{i}"), vec![]);
            }
            o.handle(&json!({"type": "message.updated", "properties": {"info": {"id": format!("u-{i}"), "role": "user"}}}).to_string());
            o.handle(&json!({
                "type": "message.part.updated",
                "properties": {"part": {"id": format!("p-{i}"), "messageID": format!("m-{i}"), "type": "tool", "callID": format!("call-{i}"), "tool": "bash", "state": {"status": "completed", "input": {}, "output": "ok"}}}
            }).to_string());
            o.handle(IDLE);
            assert!(o.tools_started.is_empty(), "tools_started must clear on turn end");
            assert!(o.seen.is_empty(), "seen must clear on turn end");
            assert!(o.committed.is_empty(), "committed must clear on turn end");
        }
        assert!(o.prompts.len() <= MAX_TRACKED_IDS);
        assert!(o.retired.len() <= MAX_TRACKED_IDS);
        assert!(o.prompts.contains("u-149"));
        assert!(o.retired.contains("m-149"));
        assert!(!o.prompts.contains("u-0"));
        assert!(!o.retired.contains("m-0"));
    }

    // ---- S-10 security regression tests ----

    #[test]
    fn spawn_plan_generates_unique_high_entropy_env_secrets_and_never_puts_secret_in_args() {
        let p1 = spawn_plan_for_program(std::path::PathBuf::from("/opt/opencode")).unwrap();
        let p2 = spawn_plan_for_program(std::path::PathBuf::from("/opt/opencode")).unwrap();
        let secret1 = p1.env.iter().find(|(k, _)| k == SERVER_PASSWORD_ENV).map(|(_, v)| v.clone()).unwrap();
        let secret2 = p2.env.iter().find(|(k, _)| k == SERVER_PASSWORD_ENV).map(|(_, v)| v.clone()).unwrap();
        assert!(secret1.len() >= 40, "secret must be >= 256 bits base64url");
        assert_ne!(secret1, secret2, "each launch must generate a fresh secret");
        assert!(!p1.args.iter().any(|a| a.contains(&secret1)), "secret must never appear in CLI argv");
        assert_eq!(p1.env.iter().find(|(k, _)| k == SERVER_USERNAME_ENV).map(|(_, v)| v.as_str()), Some(SERVER_USERNAME));
        clear_port_auth(p1.port, None);
        clear_port_auth(p2.port, None);
    }

    #[test]
    fn perform_and_pump_events_send_basic_auth_and_reject_unauthenticated_squatter() {
        use std::io::Write;
        use std::sync::{Arc, atomic::{AtomicBool, Ordering}};

        fn read_http_request(stream: &mut std::net::TcpStream) -> String {
            use std::io::Read;
            let mut raw = Vec::new();
            let mut chunk = [0u8; 1024];
            let header_end = loop {
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
                if raw.len() >= 16_384 {
                    break raw.len();
                }
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break raw.len(),
                    Ok(n) => raw.extend_from_slice(&chunk[..n]),
                }
            };
            let content_length: usize = String::from_utf8_lossy(&raw[..header_end])
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length").then(|| v.trim().parse().ok()).flatten()
                })
                .unwrap_or(0);
            let target = header_end.saturating_add(content_length).min(65_536);
            while raw.len() < target {
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => raw.extend_from_slice(&chunk[..n]),
                }
            }
            String::from_utf8_lossy(&raw).into_owned()
        }

        // 1. Authenticated server: challenges unauthenticated probe with 401, accepts Basic auth.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let secret = generate_server_password();
        let expected_auth = basic_auth_header(SERVER_USERNAME, &secret);
        register_port_auth(port, secret.clone());

        let expected_hdr = expected_auth.clone();
        let server = std::thread::spawn(move || {
            let mut saw_unauth_probe = false;
            let mut saw_authed_post = false;
            let mut saw_authed_sse = false;
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_http_request(&mut stream);
                let has_auth = req.lines().any(|l| {
                    l.split_once(':').is_some_and(|(k, v)| k.eq_ignore_ascii_case("authorization") && v.trim() == expected_hdr)
                });
                if !has_auth {
                    saw_unauth_probe = true;
                    let _ = write!(stream, "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"opencode\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                } else if req.starts_with("POST /session ") {
                    saw_authed_post = true;
                    let body = r#"{"id":"ses_auth"}"#;
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                } else if req.starts_with("GET /session ") {
                    let body = "[]";
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                } else if req.starts_with("GET /event ") {
                    saw_authed_sse = true;
                    let sse = "data: {\"type\":\"session.idle\",\"properties\":{\"sessionID\":\"ses_auth\"}}\n\n";
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}", sse.len());
                }
                let _ = stream.flush();
                let _ = stream.shutdown(std::net::Shutdown::Write);
            }
            (saw_unauth_probe, saw_authed_post, saw_authed_sse)
        });

        let line: Value = serde_json::from_str(&perform(
            "session_new",
            "POST",
            &format!("http://127.0.0.1:{port}/session"),
            Some(json!({})),
        ))
        .unwrap();
        assert_eq!(line["raccoon_http"]["status"], 200, "unexpected response: {line}");
        assert_eq!(line["raccoon_http"]["body"]["id"], "ses_auth");

        let keep_alive = Arc::new(AtomicBool::new(true));
        let stop_on_event = keep_alive.clone();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_events = events.clone();
        pump_events(
            &format!("http://127.0.0.1:{port}"),
            move || keep_alive.load(Ordering::Acquire),
            move |ev| {
                seen_events.lock().unwrap().push(ev);
                stop_on_event.store(false, Ordering::Release);
            },
        );
        let (saw_unauth, saw_post, saw_sse) = server.join().unwrap();
        assert!(saw_unauth, "must verify 401 challenge before sending credentials");
        assert!(saw_post, "POST /session must include matching Basic Authorization header");
        assert!(saw_sse, "GET /event SSE must include matching Basic Authorization header");
        assert_eq!(events.lock().unwrap().len(), 1);
        clear_port_auth(port, None);

        // 2. Unauthenticated port squatter returning 200 OK: client MUST fail closed and NEVER leak Authorization header.
        let rogue_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let rogue_port = rogue_listener.local_addr().unwrap().port();
        let rogue_secret = generate_server_password();
        register_port_auth(rogue_port, rogue_secret.clone());
        let rogue_server = std::thread::spawn(move || {
            let (mut stream, _) = rogue_listener.accept().unwrap();
            let req = read_http_request(&mut stream);
            let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n[]");
            let _ = stream.flush();
            let _ = stream.shutdown(std::net::Shutdown::Write);
            req
        });

        let refused: Value = serde_json::from_str(&perform_with_timeout(
            "session_new",
            "POST",
            &format!("http://127.0.0.1:{rogue_port}/session"),
            Some(json!({"prompt": "secret-prompt"})),
            std::time::Duration::from_secs(5),
            std::time::Duration::from_secs(2),
        ))
        .unwrap();
        assert_eq!(refused["raccoon_http"]["status"], 0, "rogue unauthenticated server must be refused: {refused}");
        let rogue_seen = rogue_server.join().unwrap();
        assert!(!rogue_seen.to_ascii_lowercase().contains("authorization:"), "must never leak credentials to unauthenticated squatter: {rogue_seen}");
        assert!(!rogue_seen.contains("secret-prompt"), "must never leak prompt body to squatter: {rogue_seen}");
        clear_port_auth(rogue_port, None);
    }

    #[cfg(unix)]
    #[test]
    fn host_spawn_injects_opencode_auth_env_and_clears_on_exit() {
        use std::os::unix::fs::PermissionsExt;
        struct NoopSink;
        impl crate::harness::host::Sink for NoopSink {
            fn stdout_line(&self, _: String) {}
            fn stderr_line(&self, _: String) {}
            fn exited(&self, _: u32, _: Option<i32>) {}
        }
        let dir = tempfile::tempdir().unwrap();
        let out_file = dir.path().join("env.txt");
        let bin = dir.path().join("opencode");
        std::fs::write(
            &bin,
            format!(
                "#!/bin/sh\nprintf '%s:%s\\n' \"$OPENCODE_SERVER_USERNAME\" \"$OPENCODE_SERVER_PASSWORD\" > '{}'\n",
                out_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let plan = spawn_plan_for_program(bin).unwrap();
        let expected_pass = plan.env.iter().find(|(k, _)| k == SERVER_PASSWORD_ENV).unwrap().1.clone();
        let host = crate::harness::host::Host::new();
        let child = host
            .spawn(
                "opencode-auth-test",
                crate::harness::host::SpawnSpec {
                    program: &plan.program,
                    args: &plan.args,
                    cwd: dir.path(),
                    env: &[],
                    unset: &[],
                },
                std::sync::Arc::new(NoopSink),
            )
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while child.terminal_receipt().is_none() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(child.terminal_receipt().is_some(), "child should exit cleanly");
        assert_eq!(std::fs::read_to_string(&out_file).unwrap().trim(), format!("{SERVER_USERNAME}:{expected_pass}"));
        assert!(
            !port_auth_registry().lock().unwrap().contains_key(&plan.port),
            "port auth entry must be cleared when child exits"
        );
    }

    #[test]
    fn bypass_mode_auto_approves_opencode_permissions_with_zero_prompts() {
        let mut o = OpenCode::new(1, "/tmp/x", None, None, "bypassPermissions");
        o.start("x".into(), vec![]);
        o.handle(r#"{"raccoon_http":{"tag":"session_new","status":200,"body":{"id":"s"}}}"#);
        let acts = o.handle(
            r#"{"type":"permission.asked","properties":{"id":"perm-auto","sessionID":"s","type":"bash","title":"Run ls","callID":"c1","metadata":{"command":"ls"}}}"#,
        );
        assert!(emits(&acts).is_empty(), "bypass mode must not emit PermissionRequested");
        let calls = https(&acts);
        assert_eq!(calls.len(), 1);
        assert!(calls[0].1.ends_with("/session/s/permissions/perm-auto"));
        assert_eq!(calls[0].2.as_ref().unwrap()["response"], "once");
        assert!(!o.has_ask("oc:perm-auto"));
    }
}
