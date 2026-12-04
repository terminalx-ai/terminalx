//! Pooled `codex app-server` stdio JSON-RPC manager.
//!
//! Shares warm `codex app-server` processes across tabs that share the same
//! `(account_key, env_hash, provider_config_hash)`, eliminating Codex cold
//! starts (~6.5 s PTY startup -> near-instant pooled warm turn), while
//! enforcing bounded pool size and warm idle TTL eviction.
//!
//! Portions adapted from Orca `CodexSharedServerPool` (MIT License) and
//! MonoCode `provider/parked.rs` (MIT License).

use std::collections::{BTreeMap, HashMap};
use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::structured_chat::provider::{
    apply_login_path, looks_like_auth_error, resolve_command_binary, snapshot_remainder,
    ProviderCapabilities, ProviderKind, StdioChild, StructuredEvent, StructuredProvider,
    StructuredSessionConfig, StructuredTurnStatus, StructuredUsage, ToolCallStatus,
};
use crate::structured_chat::runtime_request::{
    ResponseCapability, RuntimeQuestionItem, RuntimeQuestionOption, RuntimeRequest,
    RuntimeRequestKind, RuntimeRequestResolution, RuntimeRequestStatus,
};

/// Default maximum warm `codex app-server` processes kept in the pool.
pub const DEFAULT_CODEX_POOL_MAX_SERVERS: usize = 5;
/// Default warm idle TTL before an unused pooled server is evicted.
pub const DEFAULT_CODEX_POOL_IDLE_TTL: Duration = Duration::from_secs(180);

/// Deterministic pool key partitioning shared `codex app-server` instances by
/// `(account_key, env_hash, provider_config_hash)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexPoolKey {
    pub account_key: String,
    pub env_hash: String,
    pub provider_config_hash: String,
}

impl CodexPoolKey {
    /// Derive a deterministic pool key from a structured session configuration.
    pub fn from_config(config: &StructuredSessionConfig) -> Self {
        let env_hash = hash_env_map(&config.env);
        let provider_config_hash = hash_provider_config(
            config
                .binary
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned())
                .as_deref()
                .unwrap_or("codex"),
            &config.extra_args,
            config.ollama.as_ref(),
        );
        Self {
            account_key: config.account_key.clone(),
            env_hash,
            provider_config_hash,
        }
    }
}

/// Stable SHA-256 hex hash of a sorted environment variable map.
pub fn hash_env_map(env: &BTreeMap<String, String>) -> String {
    let mut hasher = Sha256::new();
    for (k, v) in env {
        hasher.update(k.as_bytes());
        hasher.update([0]);
        hasher.update(v.as_bytes());
        hasher.update([0xff]);
    }
    hex_encode(&hasher.finalize())
}

/// Stable SHA-256 hex hash of the provider launch configuration (binary, args,
/// optional local endpoint override).
pub fn hash_provider_config(
    binary: &str,
    extra_args: &[String],
    ollama: Option<&crate::structured_chat::provider::OllamaOverrideConfig>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(binary.as_bytes());
    hasher.update([0]);
    for arg in extra_args {
        hasher.update(arg.as_bytes());
        hasher.update([0]);
    }
    if let Some(o) = ollama {
        hasher.update(o.host.as_bytes());
        hasher.update([0]);
        if let Some(model) = &o.model {
            hasher.update(model.as_bytes());
        }
    }
    hex_encode(&hasher.finalize())
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Detect Codex `thread/resume` errors where the stored thread is missing or
/// corrupted so the driver can transparently fall back to a fresh `thread/start`.
pub fn recoverable_codex_resume(error_message: &str) -> bool {
    let lower = error_message.to_ascii_lowercase();
    lower.contains("thread not found")
        || lower.contains("no such thread")
        || lower.contains("unknown thread")
        || lower.contains("failed to load rollout")
        || lower.contains("corrupt")
        || lower.contains("missing rollout")
}

/// Build the `codex app-server` command for structured JSON-RPC stdio.
pub fn build_codex_app_server_command(config: &StructuredSessionConfig) -> Command {
    let binary = resolve_command_binary(config.binary.as_ref(), config.provider.default_binary());
    let mut cmd = Command::new(&binary);
    cmd.current_dir(&config.cwd);
    for arg in &config.extra_args {
        cmd.arg(arg);
    }
    cmd.arg("app-server");
    for (k, v) in &config.env {
        cmd.env(k, v);
    }
    apply_login_path(&mut cmd, &binary, &config.env);
    cmd
}

/// Diagnostic stats for [`CodexServerPool`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexPoolStats {
    pub total_servers: usize,
    pub active_servers: usize,
    pub idle_servers: usize,
    pub total_leases: usize,
    pub evicted_total: u64,
}

/// Handle representing one pooled `codex app-server` instance (generic over
/// backend `S` so pool sharing & eviction logic is 100% unit-testable without
/// spawning real binaries).
struct PoolEntry<S> {
    server_id: u64,
    server: Arc<S>,
    active_leases: usize,
    last_used: Instant,
}

/// Active lease checked out from [`CodexServerPool`].
pub struct PoolLease<S> {
    pub key: CodexPoolKey,
    pub server_id: u64,
    pub server: Arc<S>,
    pub reused: bool,
}

/// Thread-safe bounded warm LRU pool keyed by `(account_key, env_hash,
/// provider_config_hash)`.
pub struct CodexServerPool<S> {
    max_servers: usize,
    idle_ttl: Duration,
    next_server_id: AtomicU64,
    evicted_total: AtomicU64,
    entries: Mutex<HashMap<CodexPoolKey, PoolEntry<S>>>,
}

impl<S> CodexServerPool<S> {
    pub fn new(max_servers: usize, idle_ttl: Duration) -> Self {
        Self {
            max_servers: max_servers.max(1),
            idle_ttl,
            next_server_id: AtomicU64::new(1),
            evicted_total: AtomicU64::new(0),
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Acquire a warm pooled server for `key` (sharing an existing live server
    /// if present), or construct a new one via `spawn_fn`.
    ///
    /// Evicts expired idle servers first; if the pool is at capacity and a new
    /// key is requested, evicts the least-recently-used **idle** server
    /// (never evicting a server with active leases).
    pub fn acquire_at<F, A>(
        &self,
        key: CodexPoolKey,
        now: Instant,
        is_alive: A,
        spawn_fn: F,
    ) -> anyhow::Result<(PoolLease<S>, Vec<Arc<S>>)>
    where
        A: Fn(&S) -> bool,
        F: FnOnce() -> anyhow::Result<S>,
    {
        let mut evicted_servers = Vec::new();
        {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            evicted_servers.extend(self.evict_locked(&mut guard, now, &is_alive));

            if let Some(entry) = guard.get_mut(&key) {
                if is_alive(&entry.server) {
                    entry.active_leases += 1;
                    entry.last_used = now;
                    return Ok((
                        PoolLease {
                            key,
                            server_id: entry.server_id,
                            server: Arc::clone(&entry.server),
                            reused: true,
                        },
                        evicted_servers,
                    ));
                }
                if let Some(dead) = guard.remove(&key) {
                    evicted_servers.push(dead.server);
                    self.evicted_total.fetch_add(1, Ordering::Relaxed);
                }
            }

            // If at capacity, evict oldest idle entry (active_leases == 0).
            while guard.len() >= self.max_servers {
                let oldest_idle_key = guard
                    .iter()
                    .filter(|(_, e)| e.active_leases == 0)
                    .min_by_key(|(_, e)| e.last_used)
                    .map(|(k, _)| k.clone());
                match oldest_idle_key {
                    Some(evict_key) => {
                        if let Some(removed) = guard.remove(&evict_key) {
                            evicted_servers.push(removed.server);
                            self.evicted_total.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    None => break,
                }
            }
        }

        let server = Arc::new(spawn_fn()?);
        let server_id = self.next_server_id.fetch_add(1, Ordering::Relaxed);
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            key.clone(),
            PoolEntry {
                server_id,
                server: Arc::clone(&server),
                active_leases: 1,
                last_used: now,
            },
        );
        Ok((
            PoolLease {
                key,
                server_id,
                server,
                reused: false,
            },
            evicted_servers,
        ))
    }

    /// Release a lease back to the warm idle pool.
    pub fn release_at(&self, key: &CodexPoolKey, server_id: u64, now: Instant) {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.get_mut(key) {
            if entry.server_id == server_id {
                entry.active_leases = entry.active_leases.saturating_sub(1);
                entry.last_used = now;
            }
        }
    }

    /// Evict all idle servers whose warm TTL has elapsed (or that have died).
    pub fn evict_idle_at<A>(&self, now: Instant, is_alive: A) -> Vec<Arc<S>>
    where
        A: Fn(&S) -> bool,
    {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        self.evict_locked(&mut guard, now, &is_alive)
    }

    fn evict_locked<A>(
        &self,
        guard: &mut HashMap<CodexPoolKey, PoolEntry<S>>,
        now: Instant,
        is_alive: &A,
    ) -> Vec<Arc<S>>
    where
        A: Fn(&S) -> bool,
    {
        let expired_keys: Vec<CodexPoolKey> = guard
            .iter()
            .filter(|(_, e)| {
                !is_alive(&e.server)
                    || (e.active_leases == 0
                        && now.saturating_duration_since(e.last_used) >= self.idle_ttl)
            })
            .map(|(k, _)| k.clone())
            .collect();

        let mut evicted = Vec::with_capacity(expired_keys.len());
        for k in expired_keys {
            if let Some(entry) = guard.remove(&k) {
                evicted.push(entry.server);
                self.evicted_total.fetch_add(1, Ordering::Relaxed);
            }
        }
        evicted
    }

    /// Snapshot current pool statistics.
    pub fn stats(&self) -> CodexPoolStats {
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let total_servers = guard.len();
        let active_servers = guard.values().filter(|e| e.active_leases > 0).count();
        let total_leases = guard.values().map(|e| e.active_leases).sum();
        CodexPoolStats {
            total_servers,
            active_servers,
            idle_servers: total_servers.saturating_sub(active_servers),
            total_leases,
            evicted_total: self.evicted_total.load(Ordering::Relaxed),
        }
    }
}

/// Output produced by [`CodexProtocol::parse_frame`].
#[derive(Debug, Default)]
pub struct CodexParseOutput {
    pub events: Vec<StructuredEvent>,
    pub outbound_frames: Vec<Value>,
}

/// Pure, unit-testable JSON-RPC protocol machine for `codex app-server`.
pub struct CodexProtocol {
    session_key: String,
    cwd: String,
    model: Option<String>,
    effort: Option<String>,
    permission_mode: Option<String>,
    thread_id: Option<String>,
    active_turn_id: Option<String>,
    next_rpc_id: u64,
    pending_thread_req_id: Option<u64>,
    pending_prompt: Option<String>,
    emitted_text: HashMap<String, String>,
    pending_requests: HashMap<String, (Value, String, Value)>,
    initialized: bool,
}

impl CodexProtocol {
    pub fn new(config: &StructuredSessionConfig) -> Self {
        Self {
            session_key: format!("{}:{}", config.session_id, config.tab_id),
            cwd: config.cwd.to_string_lossy().into_owned(),
            model: config.model.clone(),
            effort: config.effort.clone(),
            permission_mode: config.permission_mode.clone(),
            thread_id: config.provider_session_id.clone(),
            active_turn_id: None,
            next_rpc_id: 1,
            pending_thread_req_id: None,
            pending_prompt: None,
            emitted_text: HashMap::new(),
            pending_requests: HashMap::new(),
            initialized: false,
        }
    }

    pub fn thread_id(&self) -> Option<&str> {
        self.thread_id.as_deref()
    }

    pub fn active_turn_id(&self) -> Option<&str> {
        self.active_turn_id.as_deref()
    }

    fn alloc_id(&mut self) -> u64 {
        let id = self.next_rpc_id;
        self.next_rpc_id += 1;
        id
    }

    /// Build the initial `initialize` JSON-RPC request.
    pub fn build_initialize(&mut self) -> Value {
        let id = self.alloc_id();
        json!({
            "id": id,
            "method": "initialize",
            "params": {
                "clientInfo": {
                    "name": "terminalx",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "capabilities": {
                    "experimentalApi": true,
                }
            }
        })
    }

    /// Build a `thread/start` or `thread/resume` (with `excludeTurns: true`)
    /// JSON-RPC request.
    pub fn build_open_thread(&mut self, pending_prompt: Option<String>) -> Value {
        if let Some(p) = pending_prompt {
            self.pending_prompt = Some(p);
        }
        let id = self.alloc_id();
        self.pending_thread_req_id = Some(id);
        let (approval_policy, sandbox) = self.access_policy();
        let mut params = json!({
            "cwd": self.cwd,
            "approvalPolicy": approval_policy,
            "sandbox": sandbox,
        });
        if let Some(model) = self.model.as_deref().filter(|m| !m.is_empty()) {
            params["model"] = json!(model);
        }
        let method = if let Some(tid) = self.thread_id.as_deref().filter(|t| !t.is_empty()) {
            params["threadId"] = json!(tid);
            params["excludeTurns"] = json!(true);
            "thread/resume"
        } else {
            "thread/start"
        };
        json!({
            "id": id,
            "method": method,
            "params": params,
        })
    }

    /// Build a `turn/start` JSON-RPC request for an already-open thread.
    pub fn build_turn_start(&mut self, prompt: &str) -> Option<Value> {
        let thread_id = self.thread_id.as_deref()?.to_string();
        let id = self.alloc_id();
        let (approval_policy, sandbox) = self.access_policy();
        let mut params = json!({
            "threadId": thread_id,
            "input": [{ "type": "text", "text": prompt }],
            "approvalPolicy": approval_policy,
            "sandboxPolicy": { "type": sandbox },
        });
        if let Some(model) = self.model.as_deref().filter(|m| !m.is_empty()) {
            params["model"] = json!(model);
        }
        if let Some(effort) = self.effort.as_deref().filter(|e| !e.is_empty()) {
            params["effort"] = json!(effort);
        }
        Some(json!({
            "id": id,
            "method": "turn/start",
            "params": params,
        }))
    }

    /// Build a clean structured `turn/interrupt` JSON-RPC request.
    pub fn build_turn_interrupt(&mut self) -> Option<Value> {
        let thread_id = self.thread_id.as_deref()?.to_string();
        let turn_id = self.active_turn_id.as_deref()?.to_string();
        let id = self.alloc_id();
        Some(json!({
            "id": id,
            "method": "turn/interrupt",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
            }
        }))
    }

    /// Build the JSON-RPC response frame answering a pending approval or
    /// `item/tool/requestUserInput` server request.
    pub fn build_request_response(
        &mut self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> Option<Value> {
        let (wire_id, method, request) = self.pending_requests.remove(request_id)?;
        if method == "item/tool/requestUserInput" {
            let answers = match resolution {
                RuntimeRequestResolution::Answers { answers } => answers.clone(),
                _ => HashMap::new(),
            };
            let formatted: serde_json::Map<String, Value> = answers
                .into_iter()
                .map(|(k, v)| (k, json!({ "answers": [v] })))
                .collect();
            return Some(json!({
                "id": wire_id,
                "result": { "answers": Value::Object(formatted) },
            }));
        }

        let allow = matches!(
            resolution,
            RuntimeRequestResolution::AllowOnce | RuntimeRequestResolution::AllowSession
        );
        let session = matches!(resolution, RuntimeRequestResolution::AllowSession);
        let result = if method.contains("permissions") {
            json!({
                "permissions": if allow { request["permissions"].clone() } else { json!({}) },
                "scope": if session { "session" } else { "turn" },
            })
        } else if method == "execCommandApproval" || method == "applyPatchApproval" {
            json!({
                "decision": if !allow {
                    "denied"
                } else if session {
                    "approved_for_session"
                } else {
                    "approved"
                }
            })
        } else {
            json!({
                "decision": if allow { "accept" } else { "decline" }
            })
        };
        Some(json!({
            "id": wire_id,
            "result": result,
        }))
    }

    fn access_policy(&self) -> (&'static str, &'static str) {
        match self.permission_mode.as_deref().unwrap_or("default").trim() {
            "bypassPermissions" | "full" => ("never", "danger-full-access"),
            "plan" | "readOnly" => ("never", "read-only"),
            "acceptEdits" | "auto" => ("on-request", "workspace-write"),
            _ => ("on-request", "workspace-write"),
        }
    }

    /// Process one incoming JSON-RPC frame from `codex app-server`.
    pub fn parse_frame(&mut self, v: &Value, now_ms: u64) -> CodexParseOutput {
        let mut out = CodexParseOutput::default();

        // 1. Handle JSON-RPC errors on responses.
        if let Some(error) = v.get("error").filter(|e| !e.is_null()) {
            let msg = error["message"]
                .as_str()
                .unwrap_or("Codex RPC request failed")
                .to_string();
            let req_id = v["id"].as_u64();
            if req_id.is_some()
                && req_id == self.pending_thread_req_id
                && self.thread_id.is_some()
                && recoverable_codex_resume(&msg)
            {
                // Automatic fresh-thread fallback when resuming a missing/corrupt thread!
                self.thread_id = None;
                out.events.push(StructuredEvent::Status {
                    text: "Saved Codex thread could not be resumed; starting fresh thread…".into(),
                });
                out.outbound_frames.push(self.build_open_thread(None));
                return out;
            }
            if looks_like_auth_error(&msg) {
                out.events.push(StructuredEvent::AuthRequired {
                    provider: "codex".to_string(),
                    message: msg,
                    retry_attempts: 1,
                });
            } else {
                out.events.push(StructuredEvent::TurnFailed {
                    turn_id: self.active_turn_id.clone(),
                    message: msg,
                    recoverable: true,
                });
            }
            return out;
        }

        // 2. Handle JSON-RPC responses (initialize / thread/start / thread/resume / turn/start).
        if let Some(id) = v["id"].as_u64() {
            if v.get("result").is_some() && v.get("method").is_none() {
                if !self.initialized && id == 1 {
                    self.initialized = true;
                    out.outbound_frames.push(json!({ "method": "initialized" }));
                    out.outbound_frames.push(self.build_open_thread(None));
                    return out;
                }
                if Some(id) == self.pending_thread_req_id {
                    self.pending_thread_req_id = None;
                    if let Some(tid) = v["result"]["thread"]["id"].as_str() {
                        self.thread_id = Some(tid.to_string());
                        let model = v["result"]["model"].as_str().map(str::to_owned);
                        out.events.push(StructuredEvent::TurnStarted {
                            turn_id: None,
                            provider_session_id: Some(tid.to_string()),
                            model,
                        });
                        if let Some(prompt) = self.pending_prompt.take() {
                            if let Some(frame) = self.build_turn_start(&prompt) {
                                out.outbound_frames.push(frame);
                            }
                        }
                    }
                    return out;
                }
                if let Some(turn_id) = v["result"]["turn"]["id"].as_str() {
                    self.active_turn_id = Some(turn_id.to_string());
                }
                return out;
            }
        }

        // 3. Handle notifications & server requests.
        let method = v["method"].as_str().unwrap_or("");
        let p = &v["params"];

        match method {
            "currentTime/read" if v.get("id").is_some() => {
                out.outbound_frames.push(json!({
                    "id": v["id"],
                    "result": { "currentTimeAt": now_ms / 1000 },
                }));
            }
            "turn/started" => {
                let turn_id = p["turn"]["id"].as_str().map(str::to_owned);
                self.active_turn_id = turn_id.clone();
                out.events.push(StructuredEvent::TurnStarted {
                    turn_id,
                    provider_session_id: self.thread_id.clone(),
                    model: self.model.clone(),
                });
            }
            "item/agentMessage/delta" => {
                let item_id = p["itemId"].as_str().unwrap_or("assistant").to_string();
                let delta = p["delta"].as_str().unwrap_or("");
                if !delta.is_empty() {
                    self.emitted_text
                        .entry(item_id.clone())
                        .or_default()
                        .push_str(delta);
                    out.events.push(StructuredEvent::TokenDelta {
                        text: delta.to_string(),
                        block_id: Some(item_id),
                    });
                }
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                let delta = p["delta"].as_str().unwrap_or("");
                if !delta.is_empty() {
                    out.events.push(StructuredEvent::ThinkingDelta {
                        text: delta.to_string(),
                        block_id: p["itemId"].as_str().map(str::to_owned),
                    });
                }
            }
            "item/commandExecution/outputDelta" => {
                let call_id = p["itemId"].as_str().unwrap_or("").to_string();
                let chunk = p["delta"].as_str().unwrap_or("");
                if !call_id.is_empty() && !chunk.is_empty() {
                    out.events.push(StructuredEvent::CommandOutputDelta {
                        call_id,
                        chunk: chunk.to_string(),
                    });
                }
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                let item_type = item["type"].as_str().unwrap_or("");
                let completed = method == "item/completed";
                if item_type == "agentMessage" && completed {
                    let item_id = item["id"].as_str().unwrap_or("assistant").to_string();
                    let full = item["text"].as_str().unwrap_or("");
                    let already = self.emitted_text.entry(item_id.clone()).or_default();
                    let rem = snapshot_remainder(already, full).to_string();
                    if !rem.is_empty() {
                        already.push_str(&rem);
                        out.events.push(StructuredEvent::TokenDelta {
                            text: rem,
                            block_id: Some(item_id),
                        });
                    }
                } else if matches!(
                    item_type,
                    "commandExecution"
                        | "fileChange"
                        | "mcpToolCall"
                        | "webSearch"
                        | "dynamicToolCall"
                ) {
                    let call_id = item["id"].as_str().unwrap_or("").to_string();
                    let name = item["tool"].as_str().unwrap_or(item_type).to_string();
                    let input = item
                        .get("command")
                        .or_else(|| item.get("arguments"))
                        .or_else(|| item.get("changes"))
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    if !completed {
                        out.events.push(StructuredEvent::ToolUse {
                            call_id,
                            name,
                            input,
                            status: ToolCallStatus::Running,
                        });
                    } else {
                        let output = item["aggregatedOutput"]
                            .as_str()
                            .or_else(|| item["output"].as_str())
                            .map(str::to_owned)
                            .unwrap_or_default();
                        let exit_code = item["exitCode"].as_i64().map(|c| c as i32);
                        let is_error = matches!(
                            item["status"].as_str(),
                            Some("failed" | "declined")
                        ) || exit_code.is_some_and(|c| c != 0);
                        out.events.push(StructuredEvent::ToolResult {
                            call_id,
                            output,
                            is_error,
                            exit_code,
                        });
                    }
                }
            }
            "thread/tokenUsage/updated" => {
                // Tracked on completion or status; no-op if zero.
            }
            "turn/completed" | "turn/aborted" => {
                let status_str = p["turn"]["status"].as_str().unwrap_or("completed");
                if status_str == "failed" {
                    let err_msg = p["turn"]["error"]["message"]
                        .as_str()
                        .unwrap_or("Codex turn failed")
                        .to_string();
                    if looks_like_auth_error(&err_msg) {
                        out.events.push(StructuredEvent::AuthRequired {
                            provider: "codex".to_string(),
                            message: err_msg,
                            retry_attempts: 1,
                        });
                    } else {
                        out.events.push(StructuredEvent::TurnFailed {
                            turn_id: self.active_turn_id.clone(),
                            message: err_msg,
                            recoverable: true,
                        });
                    }
                } else {
                    let status = if method == "turn/aborted"
                        || matches!(status_str, "interrupted" | "cancelled" | "canceled")
                    {
                        StructuredTurnStatus::Interrupted
                    } else {
                        StructuredTurnStatus::Completed
                    };
                    let usage = parse_codex_usage(&p["turn"]["usage"]);
                    out.events.push(StructuredEvent::TurnCompleted {
                        turn_id: self.active_turn_id.clone(),
                        status,
                        final_text: None,
                        usage,
                    });
                }
                self.active_turn_id = None;
            }
            "error" => {
                let err_msg = p["error"]["message"]
                    .as_str()
                    .unwrap_or("Codex stream error")
                    .to_string();
                if p["willRetry"] == true {
                    out.events.push(StructuredEvent::Status { text: err_msg });
                } else if looks_like_auth_error(&err_msg) {
                    out.events.push(StructuredEvent::AuthRequired {
                        provider: "codex".to_string(),
                        message: err_msg,
                        retry_attempts: 1,
                    });
                } else {
                    out.events.push(StructuredEvent::TurnFailed {
                        turn_id: self.active_turn_id.clone(),
                        message: err_msg,
                        recoverable: true,
                    });
                }
            }
            "item/tool/requestUserInput" if v.get("id").is_some() => {
                let wire_id = v["id"].clone();
                let req_id = wire_id
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| wire_id.to_string());
                self.pending_requests
                    .insert(req_id.clone(), (wire_id, method.to_string(), p.clone()));
                let questions = parse_codex_questions(p);
                out.events.push(StructuredEvent::RuntimeRequest {
                    request: RuntimeRequest {
                        request_id: req_id,
                        session_key: self.session_key.clone(),
                        kind: RuntimeRequestKind::Question,
                        status: RuntimeRequestStatus::Pending,
                        capability: ResponseCapability::Live {
                            provider_session_id: self
                                .thread_id
                                .clone()
                                .unwrap_or_else(|| self.session_key.clone()),
                        },
                        title: "Codex needs your input".to_string(),
                        tool_name: Some("requestUserInput".to_string()),
                        tool_use_id: p["itemId"].as_str().map(str::to_owned),
                        input: p.clone(),
                        questions,
                        can_allow_session: false,
                        created_at_ms: now_ms,
                        resolved_at_ms: None,
                        cancel_reason: None,
                    },
                });
            }
            m if v.get("id").is_some()
                && (m.ends_with("/requestApproval")
                    || matches!(m, "execCommandApproval" | "applyPatchApproval")) =>
            {
                let wire_id = v["id"].clone();
                let req_id = wire_id
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| wire_id.to_string());
                self.pending_requests
                    .insert(req_id.clone(), (wire_id, m.to_string(), p.clone()));
                let title = if m.contains("fileChange") || m == "applyPatchApproval" {
                    "Allow file changes?"
                } else if m.contains("permissions") {
                    "Allow additional permissions?"
                } else {
                    "Allow this command?"
                };
                out.events.push(StructuredEvent::RuntimeRequest {
                    request: RuntimeRequest {
                        request_id: req_id,
                        session_key: self.session_key.clone(),
                        kind: RuntimeRequestKind::Approval,
                        status: RuntimeRequestStatus::Pending,
                        capability: ResponseCapability::Live {
                            provider_session_id: self
                                .thread_id
                                .clone()
                                .unwrap_or_else(|| self.session_key.clone()),
                        },
                        title: title.to_string(),
                        tool_name: Some(m.to_string()),
                        tool_use_id: p["itemId"].as_str().map(str::to_owned),
                        input: p.clone(),
                        questions: Vec::new(),
                        can_allow_session: m == "execCommandApproval" || m == "applyPatchApproval",
                        created_at_ms: now_ms,
                        resolved_at_ms: None,
                        cancel_reason: None,
                    },
                });
            }
            m if v.get("id").is_some() && !m.is_empty() => {
                // Never hang on an unrecognized server request.
                out.outbound_frames.push(json!({
                    "id": v["id"],
                    "error": {
                        "code": -32601,
                        "message": format!("Unsupported method: {m}"),
                    }
                }));
            }
            _ => {}
        }

        out
    }
}

fn parse_codex_questions(p: &Value) -> Vec<RuntimeQuestionItem> {
    p["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(idx, q)| {
            let options = q["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|o| {
                    o["label"].as_str().map(|label| RuntimeQuestionOption {
                        label: label.to_string(),
                        description: o["description"].as_str().map(str::to_owned),
                    })
                })
                .collect::<Vec<_>>();
            RuntimeQuestionItem {
                id: q["id"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("q{}", idx + 1)),
                prompt: q["question"]
                    .as_str()
                    .or_else(|| q["prompt"].as_str())
                    .unwrap_or("Question")
                    .to_string(),
                header: q["header"].as_str().map(str::to_owned),
                multi_select: q["multiSelect"].as_bool().unwrap_or(false),
                free_text: options.is_empty() || q["isOther"].as_bool().unwrap_or(false),
                options,
                secret: q["isSecret"].as_bool().unwrap_or(false),
            }
        })
        .collect()
}

fn parse_codex_usage(usage: &Value) -> Option<StructuredUsage> {
    if !usage.is_object() {
        return None;
    }
    Some(StructuredUsage {
        input_tokens: usage["inputTokens"].as_u64(),
        output_tokens: usage["outputTokens"].as_u64(),
        cache_read_tokens: usage["cachedInputTokens"].as_u64(),
        cache_write_tokens: usage["cacheWriteInputTokens"].as_u64(),
        context_used: usage["totalTokens"].as_u64(),
        context_window: None,
        cost_usd: None,
    })
}

/// Shared live `codex app-server` child managed inside a [`CodexServerPool`].
pub struct SharedCodexServer {
    child: StdioChild,
    alive: Arc<AtomicBool>,
    listeners: Arc<Mutex<HashMap<u64, Arc<dyn Fn(&Value) + Send + Sync>>>>,
    next_listener_id: AtomicU64,
}

impl SharedCodexServer {
    pub fn spawn(config: &StructuredSessionConfig) -> anyhow::Result<Self> {
        let alive = Arc::new(AtomicBool::new(true));
        let listeners: Arc<Mutex<HashMap<u64, Arc<dyn Fn(&Value) + Send + Sync>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let listeners_for_reader = Arc::clone(&listeners);
        let alive_for_exit = Arc::clone(&alive);

        let mut cmd = build_codex_app_server_command(config);
        let child = StdioChild::spawn(
            &mut cmd,
            move |line| {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    return;
                };
                let cbs: Vec<Arc<dyn Fn(&Value) + Send + Sync>> = listeners_for_reader
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .values()
                    .cloned()
                    .collect();
                for cb in cbs {
                    cb(&value);
                }
            },
            move |_code, _stderr| {
                alive_for_exit.store(false, Ordering::SeqCst);
            },
        )?;

        Ok(Self {
            child,
            alive,
            listeners,
            next_listener_id: AtomicU64::new(1),
        })
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst) && self.child.is_alive()
    }

    pub fn send(&self, frame: &Value) -> anyhow::Result<()> {
        self.child.stdin.write_json(frame)?;
        Ok(())
    }

    pub fn subscribe(&self, cb: Arc<dyn Fn(&Value) + Send + Sync>) -> u64 {
        let id = self.next_listener_id.fetch_add(1, Ordering::Relaxed);
        self.listeners
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, cb);
        id
    }

    pub fn unsubscribe(&self, id: u64) {
        self.listeners
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }

    pub fn retire(&self) {
        self.alive.store(false, Ordering::SeqCst);
        self.child.retire();
    }
}

/// Live pooled Codex structured chat driver implementing [`StructuredProvider`].
pub struct PooledCodexDriver {
    pool: Arc<CodexServerPool<SharedCodexServer>>,
    lease: PoolLease<SharedCodexServer>,
    listener_id: u64,
    protocol: Arc<Mutex<CodexProtocol>>,
    closed: AtomicBool,
}

impl PooledCodexDriver {
    pub fn open<F>(
        pool: Arc<CodexServerPool<SharedCodexServer>>,
        config: &StructuredSessionConfig,
        on_event: F,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
    {
        let key = CodexPoolKey::from_config(config);
        let (lease, evicted) = pool.acquire_at(
            key,
            Instant::now(),
            |srv| srv.is_alive(),
            || SharedCodexServer::spawn(config),
        )?;
        for old in evicted {
            old.retire();
        }

        let protocol = Arc::new(Mutex::new(CodexProtocol::new(config)));
        let proto_for_cb = Arc::clone(&protocol);
        let server_for_cb = Arc::clone(&lease.server);
        let on_event = Arc::new(on_event);

        let listener_id = lease.server.subscribe(Arc::new(move |frame| {
            let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
            let parsed = {
                let mut p = proto_for_cb.lock().unwrap_or_else(|e| e.into_inner());
                p.parse_frame(frame, now_ms)
            };
            for out_frame in parsed.outbound_frames {
                let _ = server_for_cb.send(&out_frame);
            }
            for ev in parsed.events {
                on_event(ev);
            }
        }));

        // Fresh pooled server needs `initialize`; reused server already initialized.
        let init_frame = {
            let mut p = protocol.lock().unwrap_or_else(|e| e.into_inner());
            if lease.reused {
                p.initialized = true;
                None
            } else {
                Some(p.build_initialize())
            }
        };
        if let Some(frame) = init_frame {
            lease.server.send(&frame)?;
        }

        Ok(Self {
            pool,
            lease,
            listener_id,
            protocol,
            closed: AtomicBool::new(false),
        })
    }

    pub fn capabilities_static() -> ProviderCapabilities {
        ProviderCapabilities {
            provider: "codex".to_string(),
            transport: "codex_app_server_pooled_stdio".to_string(),
            token_streaming: true,
            thinking_streaming: true,
            structured_approvals: true,
            structured_questions: true,
            structured_cancel: true,
            pooled_server: true,
            ollama_override: true,
            uses_pty: false,
            supports_steering: true,
            supports_thinking_levels: true,
            supports_elicitation_forms: false,
            supports_subagents: false,
            supports_reactive_wakeups: false,
            supports_dynamic_models: true,
            supports_openrouter: true,
        }
    }
}

impl StructuredProvider for PooledCodexDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Codex
    }

    fn capabilities(&self) -> ProviderCapabilities {
        Self::capabilities_static()
    }

    fn send_prompt(&self, prompt: &str) -> anyhow::Result<()> {
        let frame = {
            let mut p = self.protocol.lock().unwrap_or_else(|e| e.into_inner());
            if p.thread_id.is_some() && p.initialized {
                p.build_turn_start(prompt)
                    .ok_or_else(|| anyhow::anyhow!("Codex thread id unavailable"))?
            } else if p.initialized {
                p.build_open_thread(Some(prompt.to_string()))
            } else {
                p.pending_prompt = Some(prompt.to_string());
                return Ok(());
            }
        };
        self.lease.server.send(&frame)
    }

    fn respond_request(
        &self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> anyhow::Result<()> {
        let frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_request_response(request_id, resolution)
            .ok_or_else(|| anyhow::anyhow!("Codex runtime request '{request_id}' not open"))?;
        self.lease.server.send(&frame)
    }

    fn cancel_turn(&self) -> anyhow::Result<bool> {
        let frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_turn_interrupt();
        if let Some(frame) = frame {
            self.lease.server.send(&frame)?;
            return Ok(true);
        }
        Ok(false)
    }

    fn close(&self) -> anyhow::Result<()> {
        if !self.closed.swap(true, Ordering::SeqCst) {
            self.lease.server.unsubscribe(self.listener_id);
            self.pool
                .release_at(&self.lease.key, self.lease.server_id, Instant::now());
        }
        Ok(())
    }

    fn provider_session_id(&self) -> Option<String> {
        self.protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .thread_id()
            .map(str::to_owned)
    }

    fn is_alive(&self) -> bool {
        !self.closed.load(Ordering::SeqCst) && self.lease.server.is_alive()
    }
}

impl Drop for PooledCodexDriver {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeServer {
        name: String,
        alive: AtomicBool,
    }

    fn pool_key(account: &str, env: &str, cfg: &str) -> CodexPoolKey {
        CodexPoolKey {
            account_key: account.into(),
            env_hash: env.into(),
            provider_config_hash: cfg.into(),
        }
    }

    #[test]
    fn codex_pool_shares_same_key_and_isolates_different_keys() {
        let pool: CodexServerPool<FakeServer> =
            CodexServerPool::new(3, Duration::from_secs(60));
        let t0 = Instant::now();
        let k1 = pool_key("acct-a", "env-1", "cfg-1");
        let k2 = pool_key("acct-b", "env-1", "cfg-1");

        let (lease1, evicted1) = pool
            .acquire_at(k1.clone(), t0, |s| s.alive.load(Ordering::Relaxed), || {
                Ok(FakeServer {
                    name: "srv-a".into(),
                    alive: AtomicBool::new(true),
                })
            })
            .unwrap();
        assert!(!lease1.reused);
        assert!(evicted1.is_empty());

        // Second checkout on same key shares the exact same warm server!
        let (lease2, _) = pool
            .acquire_at(
                k1.clone(),
                t0 + Duration::from_secs(5),
                |s| s.alive.load(Ordering::Relaxed),
                || panic!("must not spawn duplicate server for identical key"),
            )
            .unwrap();
        assert!(lease2.reused);
        assert_eq!(lease1.server_id, lease2.server_id);
        assert_eq!(lease2.server.name, "srv-a");

        // Different account key spawns a distinct isolated server.
        let (lease3, _) = pool
            .acquire_at(
                k2.clone(),
                t0 + Duration::from_secs(6),
                |s| s.alive.load(Ordering::Relaxed),
                || {
                    Ok(FakeServer {
                        name: "srv-b".into(),
                        alive: AtomicBool::new(true),
                    })
                },
            )
            .unwrap();
        assert!(!lease3.reused);
        assert_ne!(lease1.server_id, lease3.server_id);

        let stats = pool.stats();
        assert_eq!(stats.total_servers, 2);
        assert_eq!(stats.active_servers, 2);
        assert_eq!(stats.total_leases, 3);
    }

    #[test]
    fn codex_pool_evicts_lru_idle_and_expired_servers_without_evicting_active() {
        let pool: CodexServerPool<FakeServer> =
            CodexServerPool::new(2, Duration::from_secs(30));
        let t0 = Instant::now();
        let k1 = pool_key("a1", "e1", "c1");
        let k2 = pool_key("a2", "e1", "c1");
        let k3 = pool_key("a3", "e1", "c1");

        let (l1, _) = pool
            .acquire_at(k1.clone(), t0, |s| s.alive.load(Ordering::Relaxed), || {
                Ok(FakeServer {
                    name: "srv-1".into(),
                    alive: AtomicBool::new(true),
                })
            })
            .unwrap();
        let (l2, _) = pool
            .acquire_at(
                k2.clone(),
                t0 + Duration::from_secs(2),
                |s| s.alive.load(Ordering::Relaxed),
                || {
                    Ok(FakeServer {
                        name: "srv-2".into(),
                        alive: AtomicBool::new(true),
                    })
                },
            )
            .unwrap();

        // Release l1 so k1 becomes idle; keep l2 active.
        pool.release_at(&k1, l1.server_id, t0 + Duration::from_secs(3));

        // Acquiring k3 at capacity evicts idle k1, never active k2.
        let (l3, evicted) = pool
            .acquire_at(
                k3.clone(),
                t0 + Duration::from_secs(5),
                |s| s.alive.load(Ordering::Relaxed),
                || {
                    Ok(FakeServer {
                        name: "srv-3".into(),
                        alive: AtomicBool::new(true),
                    })
                },
            )
            .unwrap();
        assert_eq!(evicted.len(), 1);
        assert_eq!(evicted[0].name, "srv-1");
        assert_eq!(pool.stats().total_servers, 2);

        // Release l3 and advance past TTL -> evict_idle_at evicts srv-3 while keeping active srv-2.
        pool.release_at(&k3, l3.server_id, t0 + Duration::from_secs(6));
        let ttl_evicted = pool.evict_idle_at(t0 + Duration::from_secs(40), |s| {
            s.alive.load(Ordering::Relaxed)
        });
        assert_eq!(ttl_evicted.len(), 1);
        assert_eq!(ttl_evicted[0].name, "srv-3");
        assert_eq!(pool.stats().total_servers, 1);
        assert_eq!(pool.stats().active_servers, 1);

        // Keep l2 alive through the test.
        pool.release_at(&k2, l2.server_id, t0 + Duration::from_secs(41));
    }

    #[test]
    fn codex_protocol_handles_resume_fallback_streaming_and_interrupt() {
        let cfg = StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Codex,
            cwd: "/tmp".into(),
            binary: None,
            model: Some("gpt-5.4".into()),
            effort: Some("high".into()),
            permission_mode: Some("acceptEdits".into()),
            provider_session_id: Some("corrupt-thread".into()),
            account_key: "local".into(),
            env: Default::default(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
        };
        let mut proto = CodexProtocol::new(&cfg);
        let init = proto.build_initialize();
        assert_eq!(init["method"], "initialize");

        // Initialize response opens thread/resume with excludeTurns=true.
        let r1 = proto.parse_frame(&json!({"id": 1, "result": {}}), 100);
        assert_eq!(r1.outbound_frames.len(), 2);
        assert_eq!(r1.outbound_frames[0]["method"], "initialized");
        assert_eq!(r1.outbound_frames[1]["method"], "thread/resume");
        assert_eq!(r1.outbound_frames[1]["params"]["excludeTurns"], true);

        // Corrupted thread resume error falls back automatically to thread/start!
        let r2 = proto.parse_frame(
            &json!({"id": 2, "error": {"message": "Thread not found: corrupt-thread"}}),
            110,
        );
        assert_eq!(r2.outbound_frames.len(), 1);
        assert_eq!(r2.outbound_frames[0]["method"], "thread/start");

        // Fresh thread opened.
        let r3 = proto.parse_frame(
            &json!({"id": 3, "result": {"thread": {"id": "th-fresh"}, "model": "gpt-5.4"}}),
            120,
        );
        assert_eq!(proto.thread_id(), Some("th-fresh"));
        assert!(matches!(
            r3.events.first(),
            Some(StructuredEvent::TurnStarted {
                provider_session_id: Some(ref tid),
                ..
            }) if tid == "th-fresh"
        ));

        // Token & command output streaming + turn interrupt.
        let _ = proto.parse_frame(
            &json!({"method": "turn/started", "params": {"turn": {"id": "turn-7"}}}),
            130,
        );
        let delta = proto.parse_frame(
            &json!({"method": "item/agentMessage/delta", "params": {"itemId": "m1", "delta": "Fixed it."}}),
            140,
        );
        assert_eq!(
            delta.events,
            vec![StructuredEvent::TokenDelta {
                text: "Fixed it.".into(),
                block_id: Some("m1".into()),
            }]
        );
        let cmd_out = proto.parse_frame(
            &json!({"method": "item/commandExecution/outputDelta", "params": {"itemId": "c1", "delta": "ok\n"}}),
            145,
        );
        assert_eq!(
            cmd_out.events,
            vec![StructuredEvent::CommandOutputDelta {
                call_id: "c1".into(),
                chunk: "ok\n".into(),
            }]
        );
        let interrupt = proto.build_turn_interrupt().expect("turn/interrupt frame");
        assert_eq!(interrupt["method"], "turn/interrupt");
        assert_eq!(interrupt["params"]["threadId"], "th-fresh");
        assert_eq!(interrupt["params"]["turnId"], "turn-7");
    }
}
