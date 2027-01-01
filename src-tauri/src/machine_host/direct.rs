//! The direct listener on TCP 6768, for this network and Tailscale.
//!
//! One listener per address `machines.listen` binds (PRO-487,
//! `crate::listen`): none for "Relay only", the wildcard for "All
//! interfaces". Each refuses a connection whose source is a public address
//! before reading anything from it, unless public callers are allowed.
//!
//! Phones already connect here (`ws://<mac>:6768`). Before any handshake the
//! listener reads the HTTP upgrade request's head to learn its path:
//! [`MACHINE_PATH`] is an operating computer, which is served here; any other
//! path is a phone, whose bytes go untouched to the window's phone route
//! (`machine_wire`), where the phone's E2EE handshake and pairing run as they
//! always have. Each side checks the token against its own registry.

use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpSocket};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame};
use tokio_tungstenite::tungstenite::Message;

use super::pairing::{Asking, Decision, Outcome};
use super::registry::token_hash;
use super::MachineHost;
use crate::machine_wire::{ComputerRoute, MACHINE_PATH, REFUSED_CODE_INACTIVE, REFUSED_NOT_APPROVED};
#[cfg(unix)]
use crate::machine_wire::{encode_header, Forwarded};
use crate::relay_e2ee::{begin_e2ee_session, E2eeHello, PayloadKind};
use crate::remote::protocol::Authority;
use crate::remote::server::{Peer, WorkspaceRpc};

/// The most an HTTP request head may take before the path is known.
const MAX_HEAD: usize = 16 * 1024;
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// The close code a refused credential gets, as at the relay: "Access removed".
const CREDENTIAL_REFUSED: u16 = 4401;

/// The open listener; dropping [`Listening::stop`]s nothing by itself.
pub(crate) struct Listening {
    pub address: SocketAddr,
    accept: tokio::task::JoinHandle<()>,
}

impl Listening {
    /// A reported endpoint for consent tests that never opens a TCP listener.
    #[cfg(all(test, feature = "desktop", target_os = "macos"))]
    pub(super) fn for_window_consent_test() -> Self {
        Self {
            // Every interface, as a machine nobody chose a listen setting for
            // binds: a code names the addresses a listener answers on.
            address: SocketAddr::from((std::net::Ipv4Addr::UNSPECIFIED, 6768)),
            accept: tokio::spawn(std::future::pending()),
        }
    }

    /// Close the port. Open connections are closed by the host.
    pub fn stop(self) {
        self.accept.abort();
    }
}

/// Bind `address` exclusively, as the phone listener always has, so an
/// advertised address cannot reach another program's listener.
fn bind(address: SocketAddr) -> std::io::Result<TcpListener> {
    let socket = TcpSocket::new_v4()?;
    // Linux refuses a second listener on the port even with SO_REUSEADDR, so
    // there it only lets the port be bound past connections still closing
    // (TIME_WAIT is 60 s there). macOS lets it share the port, so not there.
    #[cfg(target_os = "linux")]
    socket.set_reuseaddr(true)?;
    // Windows lets a wildcard listener coexist with one on a single address.
    #[cfg(windows)]
    crate::win::net::bind_exclusively(&socket)?;
    socket.bind(address)?;
    socket.listen(1024)
}

/// Every interface on `port` (0: any), for in-process tests over a real socket.
#[cfg(test)]
pub(crate) fn listen_everywhere(host: Arc<MachineHost>, rpc: Arc<WorkspaceRpc>, port: u16) -> Result<Listening> {
    listen(host, rpc, SocketAddr::from((std::net::Ipv4Addr::UNSPECIFIED, port)))
}

/// Listen on `address`: one of the addresses the listen setting binds.
pub(crate) fn listen(host: Arc<MachineHost>, rpc: Arc<WorkspaceRpc>, address: SocketAddr) -> Result<Listening> {
    let port = address.port();
    let listener = bind(address).map_err(|error| match crate::listen::port_taken(&error) {
        // Kept as the cause, so the host can tell a port still in use (which
        // frees up) from a failure that does not.
        true => anyhow!(error).context(format!("port {port} is in use; another program, or the window, still holds it")),
        false => anyhow!(error).context(format!("listen on {address}")),
    })?;
    let address = listener.local_addr()?;
    const MAX_DIRECT_CONNECTIONS: usize = 128;
    let permits = Arc::new(tokio::sync::Semaphore::new(MAX_DIRECT_CONNECTIONS));
    let accept = tokio::spawn(async move {
        loop {
            let (stream, peer) = match listener.accept().await {
                Ok(accepted) => accepted,
                Err(error) => {
                    log::warn!("machine host: accept: {error}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            };
            // Before a byte is read: a public caller reaches no handshake,
            // no pairing code and no phone route (PRO-487).
            if !host.answers(peer) {
                drop(stream);
                continue;
            }
            let Ok(permit) = permits.clone().try_acquire_owned() else {
                log::warn!("machine host: direct connection cap ({MAX_DIRECT_CONNECTIONS}) reached; dropping {peer}");
                drop(stream);
                continue;
            };
            let (host, rpc) = (host.clone(), rpc.clone());
            tokio::spawn(async move {
                let _permit = permit;
                if let Err(error) = connection(host, rpc, stream, peer, address).await {
                    log::debug!("machine host: connection from {peer} ended: {error:#}");
                }
            });
        }
    });
    Ok(Listening { address, accept })
}

/// Plain-HTTP health endpoint answered alongside WebSocket routes on port 6768.
pub(crate) const HEALTH_PATH: &str = "/health";

/// `via`: the listener's address, so the connection closes with it.
async fn connection(host: Arc<MachineHost>, rpc: Arc<WorkspaceRpc>, stream: tokio::net::TcpStream, peer: SocketAddr, via: SocketAddr) -> Result<()> {
    let mut stream = crate::data_privacy::NetworkIo::new(stream);
    let head = tokio::time::timeout(HEAD_TIMEOUT, read_head(&mut stream)).await.context("no request")??;
    if is_plain_health_request(&head) {
        return respond_health(&mut stream).await;
    }
    if request_path(&head)? == MACHINE_PATH {
        anyhow::ensure!(host.enabled(), "computer operation is off");
        serve_computer(host, rpc, Prefixed::new(head, stream), ComputerRoute::of_peer(peer.ip()), Some(super::Via { listener: via, peer })).await
    } else {
        forward_phone(&host, head, stream, peer, via).await
    }
}

/// Whether `head` is a plain HTTP `GET /health` request (not a WebSocket upgrade).
pub(crate) fn is_plain_health_request(head: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(head) else {
        return false;
    };
    let mut lines = text.split("\r\n");
    let Some(request_line) = lines.next() else {
        return false;
    };
    let mut parts = request_line.split(' ');
    let (Some(method), Some(target), Some(version)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    if method != "GET" || !version.starts_with("HTTP/") {
        return false;
    }
    if target.split('?').next().unwrap_or_default() != HEALTH_PATH {
        return false;
    }
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("upgrade") && val.trim().eq_ignore_ascii_case("websocket") {
                return false;
            }
        }
    }
    true
}

/// Answer a plain HTTP `GET /health` probe without entering the WebSocket path.
async fn respond_health<S: AsyncWrite + Unpin>(stream: &mut S) -> Result<()> {
    let body = json!({
        "ok": true,
        "product": "terminalx-serve",
        "version": env!("CARGO_PKG_VERSION"),
    })
    .to_string();
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Read up to the end of the HTTP head (`\r\n\r\n`), keeping every byte.
pub(crate) async fn read_head<S: AsyncRead + Unpin>(stream: &mut S) -> Result<Vec<u8>> {
    let mut head = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    loop {
        let count = stream.read(&mut chunk).await?;
        if count == 0 {
            bail!("closed before its request was complete");
        }
        head.extend_from_slice(&chunk[..count]);
        if head.windows(4).any(|window| window == b"\r\n\r\n") {
            return Ok(head);
        }
        if head.len() > MAX_HEAD {
            bail!("request head over {MAX_HEAD} bytes");
        }
    }
}

/// The path of an HTTP request, without its query.
pub(crate) fn request_path(head: &[u8]) -> Result<String> {
    let line = head.split(|byte| *byte == b'\n').next().unwrap_or_default();
    let line = std::str::from_utf8(line).context("request line is not text")?.trim_end_matches('\r');
    let mut parts = line.split(' ');
    let (Some(_method), Some(target), Some(version)) = (parts.next(), parts.next(), parts.next()) else { bail!("not an HTTP request") };
    if !version.starts_with("HTTP/") {
        bail!("not an HTTP request");
    }
    Ok(target.split('?').next().unwrap_or_default().to_string())
}

/// A stream that first gives back bytes already read from it.
pub(crate) struct Prefixed<S> {
    prefix: Vec<u8>,
    at: usize,
    inner: S,
}

impl<S> Prefixed<S> {
    pub(crate) fn new(prefix: Vec<u8>, inner: S) -> Self {
        Self { prefix, at: 0, inner }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Prefixed<S> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut TaskContext<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        if this.at < this.prefix.len() {
            let count = (this.prefix.len() - this.at).min(buf.remaining());
            buf.put_slice(&this.prefix[this.at..this.at + count]);
            this.at += count;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Prefixed<S> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut TaskContext<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

/// E2EE v2 with the machine's host key, then the computer's `e2ee_auth`,
/// answered in the order docs/MACHINES.md "As built (PRO-342)" gives: a
/// paired computer with the key it paired with is served workspace RPC with
/// full operating rights (decision 5); the live code's token waits for Allow;
/// anything else is refused. Nothing is granted before Allow: no
/// `e2ee_authenticated`, no record, no RPC.
pub(crate) async fn serve_computer<S: AsyncRead + AsyncWrite + Unpin>(host: Arc<MachineHost>, rpc: Arc<WorkspaceRpc>, stream: S, route: ComputerRoute, via: Option<super::Via>) -> Result<()> {
    #[allow(clippy::result_large_err)]
    fn reject_browser_origin(
        req: &tokio_tungstenite::tungstenite::handshake::server::Request,
        resp: tokio_tungstenite::tungstenite::handshake::server::Response,
    ) -> std::result::Result<
        tokio_tungstenite::tungstenite::handshake::server::Response,
        tokio_tungstenite::tungstenite::handshake::server::ErrorResponse,
    > {
        if req.headers().contains_key("origin") {
            let mut err = tokio_tungstenite::tungstenite::handshake::server::ErrorResponse::new(Some(
                "Forbidden browser origin".into(),
            ));
            *err.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::FORBIDDEN;
            return Err(err);
        }
        Ok(resp)
    }
    let mut socket = tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        tokio_tungstenite::accept_hdr_async_with_config(
            stream,
            reject_browser_origin,
            Some(crate::remote::host::websocket_config()),
        ),
    )
    .await
    .context("WebSocket handshake timed out")??;
    let keypair = host.keypair().context("the machine host key is not loaded")?;
    let hello = match tokio::time::timeout(HANDSHAKE_TIMEOUT, socket.next()).await.context("no E2EE hello")? {
        Some(Ok(Message::Text(text))) => text,
        _ => bail!("closed before the E2EE hello"),
    };
    let hello: E2eeHello = serde_json::from_str(&hello).context("decode E2EE hello")?;
    let (ready, mut session) = begin_e2ee_session(&keypair, hello, "direct", None)?;
    socket.send(Message::Text(serde_json::to_string(&ready)?.into())).await?;
    let auth = match tokio::time::timeout(HANDSHAKE_TIMEOUT, socket.next()).await.context("no E2EE authentication")? {
        Some(Ok(Message::Text(text))) => text,
        _ => bail!("closed before E2EE authentication"),
    };
    let auth: Value = serde_json::from_slice(&session.open(&STANDARD.decode(auth.as_bytes())?, PayloadKind::Text)?)?;
    if auth["type"] != "e2ee_auth" || auth["v"] != 2 || auth["transcriptHashB64"].as_str() != Some(&session.transcript_hash_b64) {
        bail!("E2EE authentication was not bound to the handshake");
    }
    let token = auth["deviceToken"].as_str().map(str::to_string).ok_or_else(|| anyhow!("E2EE authentication lacks a device token"))?;
    let client_key = session.client_public_key_b64.clone();
    let computer = match find(&host, &token).await? {
        Some(computer) => computer,
        None => {
            let asking = Asking {
                token_hash: token_hash(&token),
                client_key_b64: &client_key,
                label: computer_label(auth["label"].as_str()),
                platform: computer_platform(auth["platform"].as_str()),
                fingerprint: computer_fingerprint(keypair.public(), &client_key, &token)?,
                transport: "direct",
                relay_device_id: None,
            };
            let (request_id, outcome) = match host.ask(asking) {
                Decision::Wait { request_id, outcome } => (request_id, outcome),
                Decision::Refuse(reason) => return refuse_pairing(&mut socket, &mut session, reason).await,
            };
            match await_allow(&host, gave_up(&mut socket), &request_id, outcome).await {
                Some(Outcome::Approved) => {}
                Some(Outcome::Refused(reason)) => return refuse_pairing(&mut socket, &mut session, reason).await,
                Some(Outcome::Waiting) | None => bail!("the asking computer closed before an answer"),
            }
            // Allow wrote its record: admitted as any paired computer is.
            find(&host, &token).await?.ok_or_else(|| anyhow!("the computer allowed a moment ago was removed"))?
        }
    };
    let Some(computer) = host.paired_with_key(computer, &client_key) else {
        refuse(&mut socket).await;
        bail!("a paired computer's credential with another key");
    };
    let (cancel_tx, mut cancel) = mpsc::unbounded_channel();
    // Admitted before it is told it is in, so turning the switch off or a
    // revocation meanwhile either refuses it here or finds it and closes it.
    // An expired credential or a computer the person disconnected is
    // refused with its reason (PRO-357).
    let admit = host.clone();
    let admitted = computer.clone();
    let tracked = match tokio::task::spawn_blocking(move || admit.admit(&admitted, &token, route, via, cancel_tx)).await? {
        Ok(Ok(tracked)) => tracked,
        Ok(Err(reason)) => return refuse_pairing(&mut socket, &mut session, reason).await,
        Err(error) => {
            refuse(&mut socket).await;
            return Err(error);
        }
    };
    let result = async {
        let authenticated = json!({ "type": "e2ee_authenticated", "v": 2, "transcriptHashB64": session.transcript_hash_b64 });
        crate::remote::host::send_sealed(&mut socket, &mut session, &authenticated).await?;
        log::info!("machine host: computer {} connected directly", computer.id);
        let (peer, notifications) = Peer::for_installation(computer.id.clone(), Authority::Manage, None, None);
        crate::remote::host::serve_rpc(&mut socket, &mut session, &rpc, &peer, notifications, &mut cancel, crate::remote::host::DIRECT_MESSAGE_BYTES, |_| None).await
    }
    .await;
    host.untrack(&computer.id, tracked);
    result
}

/// The paired computer whose token this is. Blocking, so off this task.
async fn find(host: &Arc<MachineHost>, token: &str) -> Result<Option<crate::machine_host::registry::PairedComputer>> {
    let (lookup, token) = (host.clone(), token.to_string());
    tokio::task::spawn_blocking(move || lookup.registry.find_by_token(&token)).await?
}

/// Wait for Allow, two minutes at most. `gave_up` resolving (a frame from
/// the computer, or its connection closing: [`gave_up`]) means it gave up:
/// `None`, and the last such connection declines the request. The relay
/// route waits the same way (`MachineHost::pair_computer`).
pub(crate) async fn await_allow(
    host: &MachineHost,
    gave_up: impl std::future::Future<Output = ()>,
    request_id: &str,
    mut outcome: watch::Receiver<Outcome>,
) -> Option<Outcome> {
    let deadline = tokio::time::Instant::now() + host.approval_ttl();
    let answered = tokio::select! {
        answered = outcome.wait_for(|outcome| *outcome != Outcome::Waiting) => answered.map(|outcome| *outcome).ok(),
        _ = tokio::time::sleep_until(deadline) => {
            host.decline(request_id);
            Some(Outcome::Refused(REFUSED_NOT_APPROVED))
        }
        _ = gave_up => None,
    };
    match answered {
        Some(answered) => Some(answered),
        None => {
            // Closed, or the request ended with its sender: never Allow.
            host.leave(request_id);
            let ended = *outcome.borrow();
            (ended != Outcome::Waiting).then_some(ended)
        }
    }
}

/// Resolves when the waiting computer sends anything but a ping or pong, or
/// its connection ends. Nothing it sends before Allow is answered.
pub(crate) async fn gave_up<S: AsyncRead + AsyncWrite + Unpin>(socket: &mut tokio_tungstenite::WebSocketStream<S>) {
    while let Some(Ok(Message::Ping(_) | Message::Pong(_))) = socket.next().await {}
}

/// `pairing_refused`, sealed, then the socket closes. A token this machine
/// does not know (`code-inactive`) may be a revoked computer's as well as a
/// spent code's, so that close is `4401`, "Access removed", as a refused
/// credential's always was: a computer that was connecting stops retrying,
/// and one that was pairing has read the reason first.
async fn refuse_pairing<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
    session: &mut crate::relay_e2ee::E2eeSession,
    reason: &'static str,
) -> Result<()> {
    let refused = json!({ "type": "pairing_refused", "v": 1, "reason": reason });
    let _ = crate::remote::host::send_sealed(socket, session, &refused).await;
    if reason == REFUSED_CODE_INACTIVE {
        refuse(socket).await;
    } else {
        let _ = socket.close(None).await;
    }
    bail!("pairing refused ({reason})")
}

/// The name the computer gave, as the approval dialog may show it: control
/// characters stripped, 1 to 64 characters.
pub(crate) fn computer_label(label: Option<&str>) -> String {
    let label: String = label.unwrap_or_default().chars().filter(|char| !char.is_control()).collect();
    let label: String = label.trim().chars().take(64).collect();
    let label = label.trim();
    if label.is_empty() { "Unnamed computer".into() } else { label.into() }
}

pub(crate) fn computer_platform(platform: Option<&str>) -> Option<String> {
    platform.filter(|platform| matches!(*platform, "macos" | "linux" | "windows")).map(str::to_string)
}

/// The pairing fingerprint both screens show (decision 5).
pub(crate) fn computer_fingerprint(host_pk: &[u8; 32], client_key_b64: &str, token: &str) -> Result<String> {
    let client: [u8; 32] = STANDARD.decode(client_key_b64)?.try_into().map_err(|_| anyhow!("client key is not 32 bytes"))?;
    Ok(crate::pairing_fingerprint::fingerprint(host_pk, &client, &token_hash(token)))
}

async fn refuse<S: AsyncRead + AsyncWrite + Unpin>(socket: &mut tokio_tungstenite::WebSocketStream<S>) {
    let frame = CloseFrame { code: CloseCode::from(CREDENTIAL_REFUSED), reason: "credential refused".into() };
    let _ = socket.close(Some(frame)).await;
}

/// Pass a phone to the window, from the first byte it sent.
async fn forward_phone<S: AsyncRead + AsyncWrite + Unpin>(host: &MachineHost, head: Vec<u8>, stream: S, peer: SocketAddr, via: SocketAddr) -> Result<()> {
    #[cfg(unix)]
    {
        // No window takes phones: the runtime serves the phone itself (PRO-359).
        let Some((route, device_scoped)) = host.direct_phone_route() else {
            return serve_phone(host, head, stream, super::Via { listener: via, peer }).await;
        };
        let id = uuid::Uuid::new_v4().simple().to_string();
        let mut forwarded = host.phones.get().context("phone authority is unavailable")?.forwarded_output(id.clone(), !device_scoped);
        let output = &mut forwarded.authority;
        let generation = *output.borrow_and_update();
        let mut window = tokio::net::UnixStream::connect(&route).await.context("reach the window's phone route")?;
        let phone_peer = peer;
        let peer = Some(peer.to_string());
        let header = if device_scoped { Forwarded::DirectBound { peer, forwarded_id: id } } else { Forwarded::Direct { peer } };
        window.write_all(&encode_header(&header)?).await?;
        window.write_all(&head).await?;
        // Closed when the host gives up the port, so the window can take it
        // back: the phone reconnects to the window's own listener.
        let (cancel_tx, mut cancel) = mpsc::unbounded_channel();
        let Some(tracked) = host.track_phone(Some(super::Via { listener: via, peer: phone_peer }), cancel_tx) else { bail!("the machine host is off") };
        let (mut phone_read, mut phone_write) = tokio::io::split(stream);
        let (mut window_read, mut window_write) = window.into_split();
        let output_authority = output.clone();
        // A WebSocket is done when either peer closes. In particular, an
        // idle revoked phone need not close its own half of the TCP socket.
        let result = tokio::select! {
            copied = tokio::io::copy(&mut phone_read, &mut window_write) => copied.map(drop).map_err(anyhow::Error::from),
            copied = copy_window_output(&mut window_read, &mut phone_write, &output_authority, generation) => copied,
            _ = output.changed() => Ok(()),
            _ = cancel.recv() => Ok(()),
        };
        host.untrack_phone(tracked);
        result
    }
    #[cfg(not(unix))]
    {
        let _ = (host, head, stream, peer, via);
        bail!("phone routes need Unix sockets")
    }
}

/// Every physical write of opaque window output is ordered with revocation.
/// The watch read guard is held during a single nonblocking write poll.
#[cfg(unix)]
async fn copy_window_output<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    window: &mut R, phone: &mut W, authority: &watch::Receiver<u64>, generation: u64,
) -> Result<()> {
    let mut buffer = [0; 8192];
    loop {
        let count = window.read(&mut buffer).await?;
        if count == 0 { return Ok(()); }
        let mut remaining = &buffer[..count];
        while !remaining.is_empty() {
            let written = std::future::poll_fn(|cx| {
                let current = authority.borrow();
                if *current != generation {
                    return Poll::Ready(Err(std::io::Error::other("forwarded phone output was revoked")));
                }
                Pin::new(&mut *phone).poll_write(cx, remaining)
            }).await?;
            anyhow::ensure!(written != 0, "the forwarded phone socket stopped accepting output");
            remaining = &remaining[written..];
        }
    }
}

/// Serve a phone here, while no window takes phones (`phones`). It holds
/// the port as a forwarded phone does, so it closes with the listener.
#[cfg(unix)]
async fn serve_phone<S: AsyncRead + AsyncWrite + Unpin>(host: &MachineHost, head: Vec<u8>, stream: S, via: super::Via) -> Result<()> {
    let (phones, keypair, port, stopped, epoch) = host.phone_admission().context("the runtime no longer owns phone admission")?;
    let (cancel_tx, mut cancel) = mpsc::unbounded_channel();
    let Some(tracked) = host.track_phone(Some(via), cancel_tx) else { bail!("the machine host is off") };
    let result = tokio::select! {
        served = phones.serve(keypair, Prefixed::new(head, stream), port, stopped, epoch) => served,
        _ = cancel.recv() => Ok(()),
    };
    host.untrack_phone(tracked);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn revocation_drops_window_bytes_buffered_behind_tcp_backpressure() {
        let mobile = Arc::new(crate::local_runtime::mobile::Registry::default());
        let forwarded = mobile.forwarded_output("legacy-route".into(), true);
        let authority = &forwarded.authority;
        let generation = *authority.borrow();
        let (mut window, mut proxy_input) = tokio::io::duplex(64);
        let (mut proxy_output, mut phone) = tokio::io::duplex(1);
        proxy_output.write_all(b"x").await.unwrap();
        window.write_all(b"buffered session reply").await.unwrap();
        let mut copy = std::pin::pin!(copy_window_output(&mut proxy_input, &mut proxy_output, authority, generation));
        assert!(futures_util::poll!(&mut copy).is_pending());

        mobile.retire_device("revoked-phone");
        assert_eq!(phone.read_u8().await.unwrap(), b'x');
        assert!(copy.await.unwrap_err().to_string().contains("revoked"));

        let reconnected = mobile.forwarded_output("legacy-reconnected".into(), true);
        let session_invitation = mobile.forwarded_output("unbound-session-invitation".into(), false);
        mobile.retire_device("revoked-phone");
        assert!(!reconnected.authority.has_changed().unwrap());
        assert!(!session_invitation.authority.has_changed().unwrap());
    }

    #[test]
    fn the_path_decides_who_serves_a_connection() {
        let computer = b"GET /machine/1 HTTP/1.1\r\nHost: mac.local:6768\r\nUpgrade: websocket\r\n\r\n";
        assert_eq!(request_path(computer).unwrap(), MACHINE_PATH);
        assert_eq!(request_path(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").unwrap(), "/");
        assert_eq!(request_path(b"GET /machine/1?x=1 HTTP/1.1\r\n\r\n").unwrap(), MACHINE_PATH);
        assert!(request_path(b"\x16\x03\x01garbage").is_err());
        assert!(request_path(b"GET /machine/1\r\n\r\n").is_err());
    }

    #[tokio::test]
    async fn the_head_is_kept_and_replayed_before_the_rest() {
        let (mut client, server) = tokio::io::duplex(64);
        client.write_all(b"GET / HTTP/1.1\r\nA: b\r\n\r\nbody").await.unwrap();
        drop(client);
        let mut server = server;
        let head = read_head(&mut server).await.unwrap();
        assert!(head.starts_with(b"GET / HTTP/1.1"));
        let mut replayed = Vec::new();
        Prefixed::new(head, server).read_to_end(&mut replayed).await.unwrap();
        assert_eq!(replayed, b"GET / HTTP/1.1\r\nA: b\r\n\r\nbody");
    }

    #[tokio::test]
    async fn an_endless_head_is_refused() {
        let (mut client, mut server) = tokio::io::duplex(64 * 1024);
        client.write_all(&vec![b'a'; MAX_HEAD + 10]).await.unwrap();
        assert!(read_head(&mut server).await.is_err());
    }

    #[tokio::test]
    async fn plain_http_health_request_is_recognized_and_answered() {
        assert!(is_plain_health_request(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1:6768\r\n\r\n"));
        assert!(is_plain_health_request(b"GET /health?probe=1 HTTP/1.1\r\nHost: 127.0.0.1:6768\r\n\r\n"));
        assert!(!is_plain_health_request(b"POST /health HTTP/1.1\r\nHost: 127.0.0.1:6768\r\n\r\n"));
        assert!(!is_plain_health_request(b"GET /machine/1 HTTP/1.1\r\nHost: 127.0.0.1:6768\r\n\r\n"));
        assert!(!is_plain_health_request(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1:6768\r\nUpgrade: websocket\r\n\r\n"));

        let (mut client, mut server) = tokio::io::duplex(4096);
        respond_health(&mut server).await.unwrap();
        drop(server);

        let mut raw = String::new();
        client.read_to_string(&mut raw).await.unwrap();
        assert!(raw.starts_with("HTTP/1.1 200 OK\r\n"), "{raw}");
        let (_, body) = raw.split_once("\r\n\r\n").expect("http body");
        let parsed: Value = serde_json::from_str(body).expect("json body");
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["product"], "terminalx-serve");
        assert_eq!(parsed["version"], env!("CARGO_PKG_VERSION"));
    }
}
