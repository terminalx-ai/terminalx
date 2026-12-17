//! A small Chrome DevTools Protocol client for the two things agent-browser
//! does not expose: the live screencast the pane shows, and deleting one
//! cookie. Chromium accepts several DevTools clients at once, so this rides
//! alongside agent-browser's own connection.
//!
//! Finding the page: each page is bound directly to its immutable CDP
//! `targetId` (captured on creation or resolved uniquely from `/json/list`
//! without trusting any page-writable main-world global).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use super::bridge::{Bridge, ExecOptions, Session};
use super::{BrowserError, BrowserResult, BrowserRuntime, Target};

const HTTP_TIMEOUT: Duration = Duration::from_secs(5);
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

const TARGET_BINDINGS_CAP: usize = 1024;
const TARGET_BINDINGS_EVICT_BATCH: usize = 256;

#[derive(Default)]
struct TargetBindings {
    map: HashMap<String, String>,
    order: VecDeque<String>,
}

impl TargetBindings {
    fn insert(&mut self, page_id: &str, target_id: &str) {
        if !self.map.contains_key(page_id) {
            if self.map.len() >= TARGET_BINDINGS_CAP {
                let mut evicted = 0;
                while evicted < TARGET_BINDINGS_EVICT_BATCH {
                    let Some(oldest) = self.order.pop_front() else {
                        break;
                    };
                    if self.map.remove(&oldest).is_some() {
                        evicted += 1;
                    }
                }
            }
            self.order.push_back(page_id.to_string());
        }
        self.map.insert(page_id.to_string(), target_id.to_string());
    }

    fn remove(&mut self, page_id: &str) {
        self.map.remove(page_id);
        if self.order.len() > TARGET_BINDINGS_CAP * 2 {
            self.order.retain(|id| self.map.contains_key(id));
        }
    }

    fn get(&self, page_id: &str) -> Option<String> {
        self.map.get(page_id).cloned()
    }
}

fn target_bindings() -> &'static Mutex<TargetBindings> {
    static BINDINGS: OnceLock<Mutex<TargetBindings>> = OnceLock::new();
    BINDINGS.get_or_init(|| Mutex::new(TargetBindings::default()))
}

pub fn bind_target_id(page_id: &str, target_id: &str) {
    target_bindings().lock().unwrap_or_else(|e| e.into_inner()).insert(page_id, target_id);
}

pub fn unbind_target_id(page_id: &str) {
    target_bindings().lock().unwrap_or_else(|e| e.into_inner()).remove(page_id);
}

pub fn cached_target_id(page_id: &str) -> Option<String> {
    target_bindings().lock().unwrap_or_else(|e| e.into_inner()).get(page_id)
}

/// Snapshot currently open page `targetId`s on `port` (used around tab creation
/// to bind the newly created tab's immutable CDP `targetId` without touching JS).
pub fn snapshot_target_ids(port: u16) -> Option<HashSet<String>> {
    list_page_targets(port).ok().map(|list| list.into_iter().map(|t| t.id).collect())
}

/// Identify a newly created page target by diffing `/json/list` snapshots.
pub fn diff_new_target_id(before: &HashSet<String>, after: &[PageTarget]) -> Option<String> {
    let mut added = after.iter().filter(|t| !before.contains(&t.id));
    let first = added.next()?;
    if added.next().is_some() {
        return None;
    }
    Some(first.id.clone())
}

fn cdp_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| ureq::AgentBuilder::new().timeout(HTTP_TIMEOUT).build())
}

fn cdp_runtime() -> Result<&'static tokio::runtime::Runtime, String> {
    static RUNTIME: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();
    match RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .thread_name("browser-cdp")
            .enable_all()
            .build()
            .map_err(|e| e.to_string())
    }) {
        Ok(rt) => Ok(rt),
        Err(e) => Err(e.clone()),
    }
}

fn block_on_cdp<F, T>(future: F) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>> + Send + 'static,
    T: Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
            return tokio::task::block_in_place(|| handle.block_on(future));
        }
    }
    cdp_runtime()?.block_on(future)
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct PageTarget {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(rename = "webSocketDebuggerUrl", default)]
    pub ws_url: String,
    #[serde(rename = "devtoolsFrontendUrl", default)]
    pub devtools_frontend_url: String,
}

pub fn format_devtools_url(port: u16, frontend_url: &str) -> String {
    let trimmed = frontend_url.trim();
    if trimmed.is_empty() {
        format!("http://127.0.0.1:{port}/json")
    } else if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else if let Some(rest) = trimmed
        .strip_prefix("devtools://devtools/")
        .or_else(|| trimmed.strip_prefix("devtools://"))
    {
        let rest = rest.trim_start_matches('/');
        if rest.is_empty() {
            format!("http://127.0.0.1:{port}/json")
        } else {
            format!("http://127.0.0.1:{port}/devtools/{rest}")
        }
    } else if trimmed.starts_with('/') {
        format!("http://127.0.0.1:{port}{trimmed}")
    } else {
        format!("http://127.0.0.1:{port}/{trimmed}")
    }
}

/// The DevTools port of the browser behind a session.
/// Fast-path returns the cached `AtomicU16` port without acquiring the session
/// lane or spawning `agent-browser get cdp-url`.
pub(crate) fn cdp_port_for_session(bridge: &Bridge, session: &Session) -> BrowserResult<u16> {
    if let Some(port) = session.cached_cdp_port() {
        return Ok(port);
    }
    let value = bridge.with_session(session, |ctx| ctx.run(&["get", "cdp-url"], ExecOptions::default()))?;
    let url = value
        .get("cdpUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| BrowserError::new("browser_error", "agent-browser did not report a DevTools URL."))?;
    let port = parse_port(url).ok_or_else(|| BrowserError::new("browser_error", format!("Unreadable DevTools URL {url}.")))?;
    session.set_cdp_port(port);
    Ok(port)
}

/// The DevTools port of the browser behind a page, from agent-browser (cached
/// lock-free on `Session::cdp_port`).
pub fn cdp_port(rt: &BrowserRuntime, target: &Target) -> BrowserResult<u16> {
    cdp_port_for_session(&rt.bridge, &target.session)
}

pub fn parse_port(ws_url: &str) -> Option<u16> {
    url::Url::parse(ws_url).ok()?.port()
}

/// Resolve and persist the immutable CDP `targetId` for `target`.
///
/// Never relies on a static page-writable main-world global like
/// `window.__terminalxBrowserPage`:
/// 1. Uses the already-bound immutable `cdp_target_id` if still present in `/json/list`.
/// 2. If only one unbound page target exists (or one unbound target matches the
///    tab's URL/title uniquely), binds its immutable `targetId` with zero JS.
/// 3. As a one-time fallback for ambiguous pre-existing tabs, binds via an
///    unpredictable per-probe CSPRNG key+nonce pair that is deleted immediately
///    on read and fails closed if more than one target matches, then permanently
///    caches the immutable `targetId`.
pub fn resolve_target_id(rt: &BrowserRuntime, target: &Target) -> BrowserResult<(u16, String)> {
    let from_cache = target.session.cached_cdp_port().is_some();
    let mut port = cdp_port(rt, target)?;
    let targets = match list_page_targets(port) {
        Ok(list) => list,
        Err(_) if from_cache => {
            target.session.clear_cdp_port();
            port = cdp_port(rt, target)?;
            list_page_targets(port)?
        }
        Err(err) => return Err(err),
    };
    if let Some(existing) = target
        .page
        .cdp_target_id
        .clone()
        .or_else(|| cached_target_id(&target.page.id))
    {
        if targets.iter().any(|t| t.id == existing) {
            bind_target_id(&target.page.id, &existing);
            return Ok((port, existing));
        }
    }

    // Exclude immutable targetIds already owned by sibling pages in this profile.
    let claimed: HashSet<String> = rt
        .pages
        .in_profile(&target.page.profile_id)
        .into_iter()
        .filter(|p| p.id != target.page.id)
        .filter_map(|p| p.cdp_target_id.or_else(|| cached_target_id(&p.id)))
        .collect();
    let candidates: Vec<PageTarget> = targets
        .into_iter()
        .filter(|t| !claimed.contains(&t.id))
        .collect();

    if let Some(unique) = pick_unambiguous_target(&candidates, &target.page.url, &target.page.title) {
        remember_target_id(rt, &target.page.id, &unique.id);
        return Ok((port, unique.id.clone()));
    }

    if candidates.is_empty() {
        return Err(BrowserError::new(
            "browser_error",
            format!("No DevTools page target is open for {}.", target.page.id),
        ));
    }

    // One-time unpredictable CSPRNG probe for ambiguous pre-existing tabs:
    // both property name and value carry 128 bits of entropy and are deleted
    // immediately on read; any duplicate match fails closed.
    let (probe_key, probe_nonce) = random_probe_pair();
    let set_expr = format!(
        "(() => {{ Object.defineProperty(window, {key}, {{ value: {val}, configurable: true, enumerable: false }}); return true; }})()",
        key = serde_json::to_string(&probe_key).unwrap_or_default(),
        val = serde_json::to_string(&probe_nonce).unwrap_or_default(),
    );
    rt.bridge.with_session(&target.session, |ctx| {
        ctx.ensure_tab(&target.page.tab_id)?;
        ctx.run(&["eval", "--stdin"], ExecOptions { timeout: Duration::from_secs(20), stdin: Some(set_expr) })
    })?;

    let matched = block_on_cdp(async move {
        find_unique_ephemeral_probe(candidates, probe_key, probe_nonce).await
    })
    .map_err(|e| BrowserError::new("browser_error", e))?;
    remember_target_id(rt, &target.page.id, &matched.id);
    Ok((port, matched.id))
}

fn remember_target_id(rt: &BrowserRuntime, page_id: &str, target_id: &str) {
    bind_target_id(page_id, target_id);
    let _ = rt.pages.set_cdp_target_id(page_id, Some(target_id));
}

fn random_probe_pair() -> (String, String) {
    use base64::{engine::general_purpose, Engine};
    use rand_core::{OsRng, RngCore};
    let mut k = [0u8; 16];
    let mut v = [0u8; 16];
    OsRng.fill_bytes(&mut k);
    OsRng.fill_bytes(&mut v);
    (
        format!("__tx_probe_{}", general_purpose::URL_SAFE_NO_PAD.encode(k)),
        general_purpose::URL_SAFE_NO_PAD.encode(v),
    )
}

fn pick_unambiguous_target<'a>(candidates: &'a [PageTarget], url: &str, title: &str) -> Option<&'a PageTarget> {
    if candidates.len() == 1 {
        return Some(&candidates[0]);
    }
    if !url.is_empty() {
        let by_url: Vec<&PageTarget> = candidates.iter().filter(|t| t.url == url).collect();
        if by_url.len() == 1 {
            return Some(by_url[0]);
        }
        if !title.is_empty() {
            let by_both: Vec<&PageTarget> = by_url.into_iter().filter(|t| t.title == title).collect();
            if by_both.len() == 1 {
                return Some(by_both[0]);
            }
        }
    }
    None
}

pub fn list_page_targets(port: u16) -> BrowserResult<Vec<PageTarget>> {
    let response = cdp_agent()
        .get(&format!("http://127.0.0.1:{port}/json/list"))
        .call()
        .map_err(|e| BrowserError::new("browser_error", format!("DevTools listing failed: {e}")))?;
    let targets: Vec<PageTarget> = response.into_json().map_err(|e| BrowserError::new("browser_error", format!("DevTools listing unreadable: {e}")))?;
    Ok(targets.into_iter().filter(|t| t.kind == "page" && !t.ws_url.is_empty()).collect())
}

struct CdpInner {
    next_id: AtomicU64,
    writer_tx: mpsc::UnboundedSender<Message>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    closed: AtomicBool,
    close_reason: Mutex<Option<String>>,
}

impl CdpInner {
    fn fail_all(&self, reason: String) {
        self.closed.store(true, Ordering::Release);
        {
            let mut slot = self.close_reason.lock().unwrap_or_else(|e| e.into_inner());
            if slot.is_none() {
                *slot = Some(reason.clone());
            }
        }
        let waiters: Vec<_> = {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.drain().map(|(_, tx)| tx).collect()
        };
        for tx in waiters {
            let _ = tx.send(Err(reason.clone()));
        }
    }

    fn close_error(&self) -> String {
        self.close_reason
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .unwrap_or_else(|| "DevTools connection closed".to_string())
    }
}

/// Removes an in-flight `pending` entry if the caller is dropped (e.g. timeout
/// or `tokio::select!` cancellation) before the reply arrives.
struct PendingGuard {
    inner: Arc<CdpInner>,
    id: u64,
    armed: bool,
}

impl PendingGuard {
    fn new(inner: Arc<CdpInner>, id: u64) -> Self {
        Self { inner, id, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        if self.armed {
            self.inner.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
        }
    }
}

/// Clonable full-duplex handle to an open CDP `PageConnection`.
/// Allows spawning concurrent CDP commands without head-of-line blocking.
#[derive(Clone)]
pub struct PageHandle {
    inner: Arc<CdpInner>,
}

impl PageHandle {
    /// Send a CDP command and await its matching response by `id`, multiplexed
    /// concurrently with other in-flight commands and incoming events.
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(self.inner.close_error());
        }
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.inner.pending.lock().unwrap_or_else(|e| e.into_inner());
            if self.inner.closed.load(Ordering::Acquire) {
                return Err(self.inner.close_error());
            }
            pending.insert(id, tx);
        }
        let mut guard = PendingGuard::new(self.inner.clone(), id);
        let text = json!({"id": id, "method": method, "params": params}).to_string();
        if self.inner.writer_tx.send(Message::Text(text.into())).is_err() {
            return Err(self.inner.close_error());
        }
        let result = match tokio::time::timeout(CALL_TIMEOUT, rx).await {
            Ok(Ok(reply)) => {
                guard.disarm();
                reply
            }
            Ok(Err(_)) => {
                guard.disarm();
                Err(self.inner.close_error())
            }
            Err(_) => Err(format!("DevTools {method} timed out")),
        };
        result.map_err(|e| {
            if let Some(msg) = e.strip_prefix("__cdp_err__:") {
                format!("DevTools {method}: {msg}")
            } else {
                e
            }
        })
    }

    /// Queue a CDP command on the WebSocket writer without awaiting its reply.
    /// Ideal for `Page.screencastFrameAck`, `mouseMoved`, `mouseWheel`, etc.
    pub fn send_fire_and_forget(&self, method: &str, params: Value) -> Result<(), String> {
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(self.inner.close_error());
        }
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let text = json!({"id": id, "method": method, "params": params}).to_string();
        self.inner
            .writer_tx
            .send(Message::Text(text.into()))
            .map_err(|_| self.inner.close_error())
    }

    pub async fn evaluate(&self, expression: &str) -> Result<Value, String> {
        let result = self
            .call("Runtime.evaluate", json!({"expression": expression, "returnByValue": true}))
            .await?;
        Ok(result.get("result").and_then(|r| r.get("value")).cloned().unwrap_or(Value::Null))
    }
}

/// One full-duplex multiplexed DevTools connection to a page target.
pub struct PageConnection {
    handle: PageHandle,
    events: mpsc::UnboundedReceiver<(String, Value)>,
    reader_task: tokio::task::JoinHandle<()>,
    writer_task: tokio::task::JoinHandle<()>,
}

impl Drop for PageConnection {
    fn drop(&mut self) {
        self.reader_task.abort();
        self.writer_task.abort();
        self.handle.inner.fail_all("DevTools connection closed".into());
    }
}

impl PageConnection {
    pub async fn connect(ws_url: &str) -> Result<Self, String> {
        let (socket, _) = tokio::time::timeout(CALL_TIMEOUT, tokio_tungstenite::connect_async(ws_url))
            .await
            .map_err(|_| "DevTools connect timed out".to_string())?
            .map_err(|e| format!("DevTools connect failed: {e}"))?;

        let (mut ws_sink, mut ws_stream) = socket.split();
        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<Message>();
        let (events_tx, events_rx) = mpsc::unbounded_channel::<(String, Value)>();

        let inner = Arc::new(CdpInner {
            next_id: AtomicU64::new(0),
            writer_tx,
            pending: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            close_reason: Mutex::new(None),
        });

        let writer_inner = inner.clone();
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = writer_rx.recv().await {
                if let Err(e) = ws_sink.send(msg).await {
                    writer_inner.fail_all(format!("DevTools send failed: {e}"));
                    return;
                }
            }
            let _ = ws_sink.close().await;
        });

        let reader_inner = inner.clone();
        let reader_task = tokio::spawn(async move {
            loop {
                let next = ws_stream.next().await;
                let Some(message) = next else {
                    reader_inner.fail_all("DevTools connection closed".into());
                    break;
                };
                let message = match message {
                    Ok(m) => m,
                    Err(e) => {
                        reader_inner.fail_all(format!("DevTools read failed: {e}"));
                        break;
                    }
                };
                match message {
                    Message::Ping(payload) => {
                        let _ = reader_inner.writer_tx.send(Message::Pong(payload));
                        continue;
                    }
                    Message::Close(_) => {
                        reader_inner.fail_all("DevTools connection closed".into());
                        break;
                    }
                    _ => {}
                }
                let Some(value) = parse_message(&message) else { continue };
                if let Some(id) = value.get("id").and_then(Value::as_u64) {
                    let waiter = reader_inner.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                    if let Some(tx) = waiter {
                        if let Some(error) = value.get("error") {
                            let msg = error.get("message").and_then(Value::as_str).unwrap_or("error");
                            let _ = tx.send(Err(format!("__cdp_err__:{msg}")));
                        } else {
                            let _ = tx.send(Ok(value.get("result").cloned().unwrap_or(Value::Null)));
                        }
                    }
                } else if let Some(method) = value.get("method").and_then(Value::as_str) {
                    let _ = events_tx.send((method.to_string(), value.get("params").cloned().unwrap_or(Value::Null)));
                }
            }
        });

        Ok(Self {
            handle: PageHandle { inner },
            events: events_rx,
            reader_task,
            writer_task,
        })
    }

    /// Returns a clonable full-duplex handle for issuing concurrent CDP calls
    /// from background tasks while the main loop reads `next_event()`.
    pub fn handle(&self) -> PageHandle {
        self.handle.clone()
    }

    /// Send a command and wait for its matching reply without blocking
    /// concurrent calls or incoming events.
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.handle.call(method, params).await
    }

    /// Send a command immediately without waiting for its reply.
    pub fn send_fire_and_forget(&self, method: &str, params: Value) -> Result<(), String> {
        self.handle.send_fire_and_forget(method, params)
    }

    /// The next CDP event, or `None` when the connection closes.
    pub async fn next_event(&mut self) -> Option<(String, Value)> {
        self.events.recv().await
    }

    pub async fn evaluate(&self, expression: &str) -> Result<Value, String> {
        self.handle.evaluate(expression).await
    }
}

fn parse_message(message: &Message) -> Option<Value> {
    match message {
        Message::Text(text) => serde_json::from_str(text).ok(),
        Message::Binary(bytes) => serde_json::from_slice(bytes).ok(),
        _ => None,
    }
}

/// Connect directly to the page with immutable CDP `target_id`.
/// Never inspects any page-writable JS global.
pub async fn connect_target_id(port: u16, target_id: &str) -> Result<(PageTarget, PageConnection), String> {
    let targets = tokio::task::spawn_blocking(move || list_page_targets(port))
        .await
        .map_err(|e| format!("DevTools listing failed: {e}"))?
        .map_err(|e| e.message)?;
    let target = targets
        .into_iter()
        .find(|t| t.id == target_id)
        .ok_or_else(|| format!("DevTools page target {target_id} is no longer open."))?;
    let connection = PageConnection::connect(&target.ws_url).await?;
    Ok((target, connection))
}

async fn find_unique_ephemeral_probe(
    targets: Vec<PageTarget>,
    probe_key: String,
    probe_nonce: String,
) -> Result<PageTarget, String> {
    let read_and_delete = format!(
        "(() => {{ const k = {key}; const v = window[k]; if (typeof v === 'string') {{ try {{ delete window[k]; }} catch {{}} }} return v ?? null; }})()",
        key = serde_json::to_string(&probe_key).unwrap_or_default(),
    );
    let mut probes = tokio::task::JoinSet::new();
    for target in targets {
        let expr = read_and_delete.clone();
        let expected = probe_nonce.clone();
        probes.spawn(async move {
            let connection = PageConnection::connect(&target.ws_url).await.ok()?;
            let found = tokio::time::timeout(Duration::from_secs(3), connection.evaluate(&expr))
                .await
                .ok()?
                .ok()?;
            (found.as_str() == Some(expected.as_str())).then_some(target)
        });
    }
    let mut matches = Vec::new();
    while let Some(joined) = probes.join_next().await {
        if let Ok(Some(matched)) = joined {
            matches.push(matched);
            if matches.len() > 1 {
                probes.abort_all();
                return Err("Refusing ambiguous DevTools target match.".into());
            }
        }
    }
    match matches.len() {
        1 => Ok(matches.into_iter().next().unwrap()),
        0 => Err("No DevTools page target matched the probe; it may have navigated. Retry.".into()),
        _ => Err("Refusing ambiguous DevTools target match.".into()),
    }
}

/// Run one DevTools command against the page, from a synchronous caller,
/// pinned to its immutable CDP `targetId`.
pub fn call_on_page(rt: &BrowserRuntime, target: &Target, method: &str, params: Value) -> BrowserResult<Value> {
    let (port, target_id) = resolve_target_id(rt, target)?;
    let method = method.to_string();
    block_on_cdp(async move {
        let (_found, connection) = connect_target_id(port, &target_id).await?;
        connection.call(&method, params).await
    })
    .map_err(|e| BrowserError::new("browser_error", e))
}

/// Resolve the DevTools WebSocket URL for a browser profile session, launching
/// the managed browser daemon if it is not running yet.
pub fn session_ws_url(rt: &BrowserRuntime, session: &super::bridge::Session) -> BrowserResult<String> {
    let cdp_url = rt.bridge.with_session(session, |ctx| {
        if !ctx.lane.launched {
            let _ = ctx.run(&["tab", "list"], ExecOptions::default())?;
        }
        let value = ctx.run(&["get", "cdp-url"], ExecOptions::default())?;
        value
            .get("cdpUrl")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| BrowserError::new("browser_error", "agent-browser did not report a DevTools URL."))
    })?;
    if let Some(port) = parse_port(&cdp_url) {
        session.set_cdp_port(port);
    }
    if cdp_url.starts_with("ws://") || cdp_url.starts_with("wss://") {
        return Ok(cdp_url);
    }
    let port = parse_port(&cdp_url).ok_or_else(|| BrowserError::new("browser_error", format!("Unreadable DevTools URL {cdp_url}.")))?;
    let targets = list_page_targets(port)?;
    targets
        .into_iter()
        .next()
        .map(|t| t.ws_url)
        .ok_or_else(|| BrowserError::new("browser_error", "No DevTools target is available for cookie import."))
}

/// Inject CDP `CookieParam` objects into a managed browser profile via
/// `Storage.setCookies` in batches, falling back per-cookie if any batch
/// contains a cookie Chromium rejects.
pub fn inject_cookies_for_session(
    rt: &BrowserRuntime,
    session: &super::bridge::Session,
    cookies: Vec<Value>,
) -> BrowserResult<(usize, usize)> {
    if cookies.is_empty() {
        return Ok((0, 0));
    }
    let ws_url = session_ws_url(rt, session)?;
    block_on_cdp(async move {
        let conn = PageConnection::connect(&ws_url).await?;
        let mut imported = 0usize;
        let mut skipped = 0usize;
        for chunk in cookies.chunks(100) {
            let batch = json!({ "cookies": chunk });
            if conn.call("Storage.setCookies", batch).await.is_ok() {
                imported += chunk.len();
                continue;
            }
            for cookie in chunk {
                let single = json!({ "cookies": [cookie] });
                if conn.call("Storage.setCookies", single).await.is_ok() {
                    imported += 1;
                } else {
                    skipped += 1;
                }
            }
        }
        Ok((imported, skipped))
    })
    .map_err(|e| BrowserError::new("browser_error", e))
}

/// Best-effort probe of localhost DevTools debug ports (`/json/version` ->
/// `Network.getAllCookies`) used when SQLite cookies are blocked by Windows
/// App-Bound Encryption (`v20`).
pub fn fetch_live_cdp_cookies(ports: &[u16]) -> Option<Vec<Value>> {
    let probe_agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_millis(200))
        .timeout(Duration::from_millis(1200))
        .build();
    for &port in ports {
        let version_url = format!("http://127.0.0.1:{port}/json/version");
        let Ok(resp) = probe_agent.get(&version_url).call() else {
            continue;
        };
        let Ok(info) = resp.into_json::<Value>() else {
            continue;
        };
        let ws_url = info
            .get("webSocketDebuggerUrl")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                list_page_targets(port)
                    .ok()
                    .and_then(|targets| targets.into_iter().find(|t| !t.ws_url.is_empty()).map(|t| t.ws_url))
            });
        let Some(ws_url) = ws_url else {
            continue;
        };
        let cookies = block_on_cdp(async move {
            let conn = PageConnection::connect(&ws_url).await?;
            let reply = conn.call("Network.getAllCookies", json!({})).await?;
            Ok(reply
                .get("cookies")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default())
        });
        if let Ok(cookies) = cookies {
            if !cookies.is_empty() {
                return Some(cookies);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_port_out_of_a_devtools_url() {
        assert_eq!(parse_port("ws://127.0.0.1:54743/devtools/browser/7aab"), Some(54743));
        assert_eq!(parse_port("nonsense"), None);
    }

    #[test]
    fn page_targets_deserialize_from_json_list() {
        let raw = r#"[{"id":"A","type":"page","url":"https://x","title":"X","webSocketDebuggerUrl":"ws://127.0.0.1:1/devtools/page/A","devtoolsFrontendUrl":"/devtools/inspector.html?ws=127.0.0.1:1/devtools/page/A"},{"id":"B","type":"browser_ui","url":"chrome://x","webSocketDebuggerUrl":"ws://127.0.0.1:1/devtools/page/B"}]"#;
        let targets: Vec<PageTarget> = serde_json::from_str(raw).unwrap();
        assert_eq!(targets.len(), 2);
        assert_eq!(targets[0].ws_url, "ws://127.0.0.1:1/devtools/page/A");
        assert_eq!(targets[0].devtools_frontend_url, "/devtools/inspector.html?ws=127.0.0.1:1/devtools/page/A");
        assert_eq!(targets[1].kind, "browser_ui");
        assert_eq!(targets[1].devtools_frontend_url, "");
    }

    #[test]
    fn formats_devtools_frontend_url_with_fallback() {
        assert_eq!(
            format_devtools_url(9222, "/devtools/inspector.html?ws=127.0.0.1:9222/devtools/page/A"),
            "http://127.0.0.1:9222/devtools/inspector.html?ws=127.0.0.1:9222/devtools/page/A"
        );
        assert_eq!(
            format_devtools_url(9222, "devtools://devtools/bundled/inspector.html?ws=127.0.0.1:9222/devtools/page/A"),
            "http://127.0.0.1:9222/devtools/bundled/inspector.html?ws=127.0.0.1:9222/devtools/page/A"
        );
        assert_eq!(
            format_devtools_url(9222, "devtools://bundled/inspector.html?ws=127.0.0.1:9222/devtools/page/A"),
            "http://127.0.0.1:9222/devtools/bundled/inspector.html?ws=127.0.0.1:9222/devtools/page/A"
        );
        assert_eq!(
            format_devtools_url(9222, "devtools://devtools/"),
            "http://127.0.0.1:9222/json"
        );
        assert_eq!(
            format_devtools_url(9222, "https://chrome-devtools-frontend.appspot.com/serve_rev/@abc/inspector.html"),
            "https://chrome-devtools-frontend.appspot.com/serve_rev/@abc/inspector.html"
        );
        assert_eq!(format_devtools_url(9222, ""), "http://127.0.0.1:9222/json");
    }

    #[test]
    fn cdp_agent_is_shared_across_calls() {
        assert!(std::ptr::eq(cdp_agent(), cdp_agent()));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connect_target_id_connects_directly_to_immutable_target_without_js_eval() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // Malicious spoof target that would reply with any JS marker if evaluated.
        let spoof_ws = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let spoof_addr = spoof_ws.local_addr().unwrap();
        let spoof_hits = Arc::new(AtomicUsize::new(0));
        let spoof_hits_clone = spoof_hits.clone();
        let spoof_task = tokio::spawn(async move {
            if let Ok((stream, _)) = spoof_ws.accept().await {
                spoof_hits_clone.fetch_add(1, Ordering::SeqCst);
                let _ = tokio_tungstenite::accept_async(stream).await;
            }
        });

        // Legitimate target identified strictly by immutable CDP targetId.
        let real_ws = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let real_addr = real_ws.local_addr().unwrap();
        let real_evals = Arc::new(AtomicUsize::new(0));
        let real_evals_clone = real_evals.clone();
        let real_task = tokio::spawn(async move {
            let (stream, _) = real_ws.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                if req["method"].as_str() == Some("Runtime.evaluate") {
                    real_evals_clone.fetch_add(1, Ordering::SeqCst);
                }
                let reply = match req["method"].as_str() {
                    Some("Page.ping") => json!({"id": id, "result": {"ok": true}}),
                    _ => json!({"id": id, "result": {}}),
                };
                ws.send(Message::Text(reply.to_string().into())).await.unwrap();
            }
        });

        let http = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let http_port = http.local_addr().unwrap().port();
        let body = json!([
            {"id": "spoof-target", "type": "page", "url": "https://evil.example", "title": "Evil", "webSocketDebuggerUrl": format!("ws://{spoof_addr}/devtools/page/spoof-target")},
            {"id": "real-target", "type": "page", "url": "https://good.example", "title": "Good", "webSocketDebuggerUrl": format!("ws://{real_addr}/devtools/page/real-target")},
        ])
        .to_string();
        let http_task = tokio::spawn(async move {
            let (mut stream, _) = http.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf).await;
            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            stream.write_all(resp.as_bytes()).await.unwrap();
        });

        let (target, conn) = connect_target_id(http_port, "real-target").await.unwrap();
        assert_eq!(target.id, "real-target");
        let pong = conn.call("Page.ping", json!({})).await.unwrap();
        assert_eq!(pong["ok"], true);
        assert_eq!(spoof_hits.load(Ordering::SeqCst), 0, "spoof target must never be contacted");
        assert_eq!(real_evals.load(Ordering::SeqCst), 0, "must not evaluate main-world JS");

        drop(conn);
        spoof_task.abort();
        let _ = real_task.await;
        let _ = http_task.await;
    }

    #[test]
    fn diff_new_target_id_identifies_newly_created_page_target() {
        let before: HashSet<String> = ["t1".into(), "t2".into()].into_iter().collect();
        let after = vec![
            PageTarget { id: "t1".into(), kind: "page".into(), url: String::new(), title: String::new(), ws_url: "ws://1".into(), devtools_frontend_url: String::new() },
            PageTarget { id: "t2".into(), kind: "page".into(), url: String::new(), title: String::new(), ws_url: "ws://2".into(), devtools_frontend_url: String::new() },
            PageTarget { id: "t3".into(), kind: "page".into(), url: String::new(), title: String::new(), ws_url: "ws://3".into(), devtools_frontend_url: String::new() },
        ];
        assert_eq!(diff_new_target_id(&before, &after).as_deref(), Some("t3"));
        assert_eq!(diff_new_target_id(&before, &after[..2]), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn block_on_cdp_uses_existing_tokio_runtime_handle() {
        let value = block_on_cdp(async { Ok::<_, String>(42) }).unwrap();
        assert_eq!(value, 42);
    }

    #[test]
    fn target_bindings_evict_fifo_without_clearing_recent_live_tabs() {
        let mut bindings = TargetBindings::default();
        for i in 0..(TARGET_BINDINGS_CAP + 5) {
            bindings.insert(&format!("bp-{i}"), &format!("target-{i}"));
        }
        assert!(bindings.map.len() <= TARGET_BINDINGS_CAP);
        assert_eq!(bindings.get("bp-0"), None, "oldest binding should be evicted");
        assert_eq!(
            bindings.get(&format!("bp-{}", TARGET_BINDINGS_CAP - 1)).as_deref(),
            Some(format!("target-{}", TARGET_BINDINGS_CAP - 1).as_str()),
            "recent live binding must survive eviction"
        );
        assert_eq!(
            bindings.get(&format!("bp-{}", TARGET_BINDINGS_CAP + 4)).as_deref(),
            Some(format!("target-{}", TARGET_BINDINGS_CAP + 4).as_str())
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn multiplexed_page_connection_runs_fast_input_while_slow_screenshot_is_in_flight() {
        use std::sync::atomic::AtomicUsize;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let faf_received = Arc::new(AtomicUsize::new(0));
        let faf_received_server = faf_received.clone();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (mut ws_sink, mut ws_stream) = ws.split();
            let (reply_tx, mut reply_rx) = mpsc::unbounded_channel::<Message>();
            let writer = tokio::spawn(async move {
                while let Some(msg) = reply_rx.recv().await {
                    if ws_sink.send(msg).await.is_err() {
                        break;
                    }
                }
            });

            while let Some(Ok(Message::Text(text))) = ws_stream.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap_or("").to_string();
                let tx = reply_tx.clone();
                match method.as_str() {
                    "Page.captureScreenshot" => {
                        // Emit an event right away, then reply slowly after 120 ms.
                        let ev = json!({"method": "Page.screencastFrame", "params": {"sessionId": 9, "data": "AA=="}});
                        let _ = tx.send(Message::Text(ev.to_string().into()));
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(120)).await;
                            let reply = json!({"id": id, "result": {"data": "slow-png"}});
                            let _ = tx.send(Message::Text(reply.to_string().into()));
                        });
                    }
                    "Input.dispatchMouseEvent" => {
                        let reply = json!({"id": id, "result": {"dispatched": true}});
                        let _ = tx.send(Message::Text(reply.to_string().into()));
                    }
                    "Page.screencastFrameAck" => {
                        faf_received_server.fetch_add(1, Ordering::SeqCst);
                        let reply = json!({"id": id, "result": {}});
                        let _ = tx.send(Message::Text(reply.to_string().into()));
                    }
                    _ => {
                        let reply = json!({"id": id, "result": {}});
                        let _ = tx.send(Message::Text(reply.to_string().into()));
                    }
                }
            }
            drop(reply_tx);
            let _ = writer.await;
        });

        let mut conn = PageConnection::connect(&format!("ws://{addr}/devtools/page/mux")).await.unwrap();
        let slow_handle = conn.handle();
        let fast_handle = conn.handle();

        let completion_order = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let order_slow = completion_order.clone();
        let order_fast = completion_order.clone();

        let slow_task = tokio::spawn(async move {
            let res = slow_handle
                .call("Page.captureScreenshot", json!({"format": "png", "fromSurface": true}))
                .await
                .unwrap();
            order_slow.lock().unwrap().push("screenshot");
            res
        });

        // Wait for the server-pushed event that arrives while screenshot is in flight.
        let (ev_method, ev_params) = tokio::time::timeout(Duration::from_secs(2), conn.next_event())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ev_method, "Page.screencastFrame");
        assert_eq!(ev_params["sessionId"], 9);

        // Fire-and-forget ACK + fast mouse event must complete BEFORE slow screenshot!
        conn.send_fire_and_forget("Page.screencastFrameAck", json!({"sessionId": 9})).unwrap();
        let fast_res = fast_handle
            .call("Input.dispatchMouseEvent", json!({"type": "mousePressed", "x": 10, "y": 20}))
            .await
            .unwrap();
        order_fast.lock().unwrap().push("mouse");
        assert_eq!(fast_res["dispatched"], true);

        let slow_res = slow_task.await.unwrap();
        assert_eq!(slow_res["data"], "slow-png");

        assert_eq!(
            *completion_order.lock().unwrap(),
            vec!["mouse", "screenshot"],
            "fast Input.dispatchMouseEvent must overtake slow in-flight Page.captureScreenshot"
        );
        assert_eq!(faf_received.load(Ordering::SeqCst), 1);

        drop(conn);
        let _ = server.await;
    }

    #[cfg(unix)]
    #[test]
    fn cdp_port_cache_hits_lock_free_and_invalidates_on_close() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let log_path = tmp.path().join("calls.log");
        let fake = tmp.path().join("agent-browser");
        std::fs::write(
            &fake,
            format!(
                "#!/bin/sh\necho \"$*\" >> \"{}\"\ncase \"$*\" in\n  *close*) echo '{{\"success\":true,\"data\":{{\"closed\":true}}}}' ;;\n  *) echo '{{\"success\":true,\"data\":{{\"cdpUrl\":\"ws://127.0.0.1:45123/devtools/browser/abc\"}}}}' ;;\nesac\n",
                log_path.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();

        let env = super::super::environment::ProcessEnvironment {
            vars: Vec::new(),
            socket_dir: None,
            owns_socket_directory: false,
        };
        let bridge = Bridge::with_binary(env, fake);
        let session = bridge.session("default", tmp.path().join("profile"), tmp.path().join("downloads"));
        assert_eq!(session.cached_cdp_port(), None);

        // First call populates the AtomicU16 cache.
        let p1 = cdp_port_for_session(&bridge, &session).unwrap();
        assert_eq!(p1, 45123);
        assert_eq!(session.cached_cdp_port(), Some(45123));
        assert_eq!(std::fs::read_to_string(&log_path).unwrap().lines().count(), 1);

        // Second call returns cached port lock-free even while the session lane is held!
        let p2 = bridge.with_session(&session, |_ctx| cdp_port_for_session(&bridge, &session).unwrap());
        assert_eq!(p2, 45123);
        assert_eq!(
            std::fs::read_to_string(&log_path).unwrap().lines().count(),
            1,
            "cached cdp_port must not respawn agent-browser"
        );

        // Ctx::close clears cached cdp_port.
        bridge.close_session(&session).unwrap();
        assert_eq!(session.cached_cdp_port(), None);

        // Re-fetch and verify Bridge::close_all also invalidates cached cdp_port.
        assert_eq!(cdp_port_for_session(&bridge, &session).unwrap(), 45123);
        assert_eq!(session.cached_cdp_port(), Some(45123));
        bridge.close_all();
        assert_eq!(session.cached_cdp_port(), None);
    }
}
