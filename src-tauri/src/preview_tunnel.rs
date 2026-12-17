//! Outbound hosted-preview tunnel client (PRO-132, PRO-135).
//!
//! Runs inside `terminalx-serve` for bootstrapped cloud workspaces and holds a
//! single authenticated outbound WebSocket to the API server's
//! `/v1/cloud-workspace-bootstrap/preview-tunnel` endpoint.
//!
//! Security properties:
//! - Opens ZERO inbound TCP listeners on the workspace machine.
//! - Connects exclusively to local loopback (`127.0.0.1`, then `::1`) on the
//!   requested port; never dials any external or metadata address.
//! - Authenticates outbound with the workspace's runtime credential and stops
//!   permanently if the credential is rejected.

use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
#[cfg(test)]
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

pub const TUNNEL_PATH: &str = "/v1/cloud-workspace-bootstrap/preview-tunnel";
pub const FRAME_KIND_HTTP_REQ_BODY: u8 = 1;
pub const FRAME_KIND_HTTP_RES_BODY: u8 = 2;
pub const FRAME_KIND_WS_TEXT: u8 = 3;
pub const FRAME_KIND_WS_BINARY: u8 = 4;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const LOCAL_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const HTTP_HEAD_READ_TIMEOUT: Duration = Duration::from_secs(30);
const INITIAL_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(15);
const READ_CHUNK_SIZE: usize = 32 * 1024;
const MAX_RESPONSE_HEAD_BYTES: usize = 64 * 1024;
const MAX_TUNNEL_FRAME_BYTES: usize = 4 * 1024 * 1024;
const MAX_REQ_BODY_BYTES: usize = 32 * 1024 * 1024;
const REQ_BODY_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
enum ServerMessage {
    HttpRequest {
        stream_id: String,
        port: u16,
        method: String,
        path: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
        #[serde(default)]
        has_body: bool,
    },
    HttpBodyEnd {
        stream_id: String,
    },
    WsOpen {
        stream_id: String,
        port: u16,
        path: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
        #[serde(default)]
        protocols: Vec<String>,
    },
    WsClose {
        stream_id: String,
        code: Option<u16>,
        reason: Option<String>,
    },
    StreamAbort {
        stream_id: String,
        #[allow(dead_code)]
        reason: Option<String>,
    },
    Ping,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
enum RuntimeMessage {
    HttpResponse {
        stream_id: String,
        status: u16,
        headers: Vec<(String, String)>,
    },
    HttpEnd {
        stream_id: String,
    },
    HttpError {
        stream_id: String,
        code: String,
        message: String,
    },
    WsOpened {
        stream_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        protocol: Option<String>,
    },
    WsClose {
        stream_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<u16>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    WsError {
        stream_id: String,
        code: String,
        message: String,
    },
    Pong,
}

enum OutboundFrame {
    Text(String),
    Binary(Vec<u8>),
}

enum StreamInput {
    BodyChunk(Vec<u8>),
    BodyEnd,
    WsText(Vec<u8>),
    WsBinary(Vec<u8>),
    WsClose(Option<u16>, Option<String>),
}

struct StreamHandle {
    tx: mpsc::UnboundedSender<StreamInput>,
    cancel: CancellationToken,
}

pub fn encode_binary_frame(kind: u8, stream_id: &str, payload: &[u8]) -> Result<Vec<u8>> {
    let id = stream_id.as_bytes();
    if id.is_empty() || id.len() > 255 {
        bail!("streamId must be 1..=255 UTF-8 bytes");
    }
    let mut out = Vec::with_capacity(2 + id.len() + payload.len());
    out.push(kind);
    out.push(id.len() as u8);
    out.extend_from_slice(id);
    out.extend_from_slice(payload);
    Ok(out)
}

pub fn decode_binary_frame(data: &[u8]) -> Option<(u8, &str, &[u8])> {
    if data.len() < 2 {
        return None;
    }
    let kind = data[0];
    let id_len = data[1] as usize;
    if id_len == 0 || data.len() < 2 + id_len {
        return None;
    }
    let stream_id = std::str::from_utf8(&data[2..2 + id_len]).ok()?;
    let payload = &data[2 + id_len..];
    Some((kind, stream_id, payload))
}

fn tunnel_ws_url(origin: &str) -> Result<String> {
    let trimmed = origin.trim().trim_end_matches('/');
    if let Some(rest) = trimmed.strip_prefix("https://") {
        Ok(format!("wss://{rest}{TUNNEL_PATH}"))
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        Ok(format!("ws://{rest}{TUNNEL_PATH}"))
    } else if trimmed.starts_with("wss://") || trimmed.starts_with("ws://") {
        Ok(format!("{trimmed}{TUNNEL_PATH}"))
    } else {
        bail!("preview tunnel origin must be http(s) or ws(s): {origin}");
    }
}

/// Spawn the background outbound preview tunnel loop for a bootstrapped cloud
/// workspace. Opens zero inbound listeners.
pub fn spawn(cloud: Arc<crate::cloud_bootstrap::Bootstrapped>, origin: &str) {
    let url = match tunnel_ws_url(origin) {
        Ok(url) => url,
        Err(error) => {
            log::warn!("preview tunnel not started: {error}");
            return;
        }
    };
    tokio::spawn(async move {
        let mut backoff = INITIAL_BACKOFF;
        loop {
            if cloud.is_rejected() {
                log::info!("preview tunnel stopping: runtime credential rejected");
                return;
            }
            let credential = cloud.runtime_credential();
            let started = std::time::Instant::now();
            match run_tunnel_once(&url, &credential).await {
                Ok(()) => log::info!("preview tunnel closed cleanly; reconnecting"),
                Err(error) => log::warn!("preview tunnel disconnected: {error:#}"),
            }
            if started.elapsed() >= Duration::from_secs(30) {
                backoff = INITIAL_BACKOFF;
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(MAX_BACKOFF);
        }
    });
}

async fn connect_loopback(port: u16) -> Result<TcpStream> {
    let v4 = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    if let Ok(Ok(stream)) = tokio::time::timeout(LOCAL_CONNECT_TIMEOUT, TcpStream::connect(v4)).await {
        return Ok(stream);
    }
    let v6 = SocketAddr::from((Ipv6Addr::LOCALHOST, port));
    tokio::time::timeout(LOCAL_CONNECT_TIMEOUT, TcpStream::connect(v6))
        .await
        .map_err(|_| anyhow!("connect to loopback port {port} timed out"))?
        .with_context(|| format!("nothing is listening on loopback port {port}"))
}

fn send_runtime_msg(tx: &mpsc::UnboundedSender<OutboundFrame>, msg: &RuntimeMessage) {
    if let Ok(text) = serde_json::to_string(msg) {
        let _ = tx.send(OutboundFrame::Text(text));
    }
}

fn validate_http_method(method: &str) -> Result<&str> {
    if method.is_empty() || method.len() > 64 {
        bail!("invalid HTTP method");
    }
    let valid = method.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#'
                    | b'$'
                    | b'%'
                    | b'&'
                    | b'\''
                    | b'*'
                    | b'+'
                    | b'-'
                    | b'.'
                    | b'^'
                    | b'_'
                    | b'`'
                    | b'|'
                    | b'~'
            )
    });
    if !valid {
        bail!("invalid HTTP method");
    }
    Ok(method)
}

fn sanitize_http_path(path: &str) -> Result<&str> {
    if path.is_empty() {
        return Ok("/");
    }
    if !path.starts_with('/') {
        bail!("HTTP path must start with '/'");
    }
    if path.bytes().any(|b| b <= 0x20 || b == 0x7f) || path.chars().any(char::is_whitespace) {
        bail!("HTTP path contains disallowed control or whitespace characters");
    }
    Ok(path)
}

fn is_hop_by_hop_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

fn sanitize_header_value(value: &str) -> String {
    value.replace(['\r', '\n'], "")
}

async fn read_http_head_from<R: AsyncRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
) -> Result<Vec<u8>> {
    let mut tmp = [0u8; 4096];
    loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = buf[..pos].to_vec();
            buf.drain(..pos + 4);
            return Ok(head);
        }
        if buf.len() > MAX_RESPONSE_HEAD_BYTES {
            bail!("HTTP response headers exceeded limit");
        }
        let n = reader.read(&mut tmp).await?;
        if n == 0 {
            bail!("local server closed before sending HTTP response headers");
        }
        buf.extend_from_slice(&tmp[..n]);
    }
}

#[cfg(test)]
async fn read_http_head_with_timeout<R: AsyncRead + Unpin>(
    reader: &mut R,
    timeout: Duration,
) -> Result<(Vec<u8>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(4096);
    let head = tokio::time::timeout(timeout, read_http_head_from(reader, &mut buf))
        .await
        .map_err(|_| anyhow!("timed out waiting for local HTTP response headers after {}s", timeout.as_secs()))??;
    Ok((head, buf))
}

#[cfg(test)]
async fn read_http_head<R: AsyncRead + Unpin>(reader: &mut R) -> Result<(Vec<u8>, Vec<u8>)> {
    read_http_head_with_timeout(reader, HTTP_HEAD_READ_TIMEOUT).await
}

/// Read HTTP response headers, skipping any `1xx` interim responses (such as
/// `100 Continue` or `103 Early Hints`) except `101 Switching Protocols`.
async fn read_final_http_response<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> Result<(u16, Vec<(String, String)>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(4096);
    for _ in 0..8 {
        let raw_head = tokio::time::timeout(HTTP_HEAD_READ_TIMEOUT, read_http_head_from(reader, &mut buf))
            .await
            .map_err(|_| {
                anyhow!(
                    "timed out waiting for local HTTP response headers after {}s",
                    HTTP_HEAD_READ_TIMEOUT.as_secs()
                )
            })??;
        let (status, headers) = parse_http_response_head(&raw_head)?;
        if (100..200).contains(&status) && status != 101 {
            continue;
        }
        return Ok((status, headers, buf));
    }
    bail!("too many 1xx interim HTTP responses");
}

fn parse_http_response_head(head: &[u8]) -> Result<(u16, Vec<(String, String)>)> {
    let text = std::str::from_utf8(head).context("invalid UTF-8 in HTTP response head")?;
    let mut lines = text.split("\r\n");
    let status_line = lines.next().ok_or_else(|| anyhow!("empty HTTP response"))?;
    let mut parts = status_line.split_whitespace();
    let _version = parts.next().ok_or_else(|| anyhow!("missing HTTP version"))?;
    let status: u16 = parts
        .next()
        .ok_or_else(|| anyhow!("missing HTTP status"))?
        .parse()
        .context("invalid HTTP status code")?;
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    Ok((status, headers))
}

async fn stream_chunked_body<R: AsyncRead + Unpin>(
    reader: &mut R,
    initial: Vec<u8>,
    stream_id: &str,
    out_tx: &mpsc::UnboundedSender<OutboundFrame>,
    cancel: &CancellationToken,
) -> Result<()> {
    let mut buf = initial;
    let mut tmp = vec![0u8; READ_CHUNK_SIZE];

    async fn fill<R: AsyncRead + Unpin>(
        reader: &mut R,
        buf: &mut Vec<u8>,
        tmp: &mut [u8],
        cancel: &CancellationToken,
    ) -> Result<usize> {
        tokio::select! {
            _ = cancel.cancelled() => bail!("stream canceled"),
            res = reader.read(tmp) => {
                let n = res?;
                if n > 0 {
                    buf.extend_from_slice(&tmp[..n]);
                }
                Ok(n)
            }
        }
    }

    loop {
        let line_end = loop {
            if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                break pos;
            }
            if fill(reader, &mut buf, &mut tmp, cancel).await? == 0 {
                return Ok(());
            }
        };
        let size_line = std::str::from_utf8(&buf[..line_end]).unwrap_or("").trim();
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(size_hex, 16).context("invalid chunked size")?;
        buf.drain(..line_end + 2);
        if chunk_size == 0 {
            return Ok(());
        }
        while buf.len() < chunk_size + 2 {
            if fill(reader, &mut buf, &mut tmp, cancel).await? == 0 {
                break;
            }
        }
        let take = chunk_size.min(buf.len());
        if take > 0 {
            let chunk: Vec<u8> = buf.drain(..take).collect();
            let frame = encode_binary_frame(FRAME_KIND_HTTP_RES_BODY, stream_id, &chunk)?;
            let _ = out_tx.send(OutboundFrame::Binary(frame));
        }
        if buf.len() >= 2 && &buf[..2] == b"\r\n" {
            buf.drain(..2);
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_http_stream(
    stream_id: String,
    port: u16,
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    has_body: bool,
    mut in_rx: mpsc::UnboundedReceiver<StreamInput>,
    out_tx: mpsc::UnboundedSender<OutboundFrame>,
    cancel: CancellationToken,
    streams: Arc<Mutex<HashMap<String, StreamHandle>>>,
) {
    let result: Result<()> = async {
        let clean_method = validate_http_method(&method)?;
        let clean_path = sanitize_http_path(&path)?;
        let mut tcp = connect_loopback(port).await?;

        let mut req_body = Vec::new();
        if has_body {
            let deadline = tokio::time::Instant::now() + REQ_BODY_TIMEOUT;
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => return Ok(()),
                    _ = tokio::time::sleep_until(deadline) => {
                        bail!("HTTP request body timed out");
                    }
                    msg = in_rx.recv() => match msg {
                        Some(StreamInput::BodyChunk(chunk)) => {
                            if req_body.len().saturating_add(chunk.len()) > MAX_REQ_BODY_BYTES {
                                bail!("HTTP request body exceeded 32 MiB limit");
                            }
                            req_body.extend_from_slice(&chunk);
                        }
                        Some(StreamInput::BodyEnd) | None => break,
                        _ => {}
                    }
                }
            }
        }

        let mut head = format!("{clean_method} {clean_path} HTTP/1.1\r\n");
        let mut saw_host = false;
        for (k, v) in &headers {
            let lower = k.to_ascii_lowercase();
            if is_hop_by_hop_header(&lower) || lower == "content-length" {
                continue;
            }
            if lower == "host" {
                saw_host = true;
            }
            head.push_str(&format!("{}: {}\r\n", sanitize_header_value(k), sanitize_header_value(v)));
        }
        if !saw_host {
            head.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
        }
        head.push_str("Connection: close\r\n");
        if !req_body.is_empty() || has_body {
            head.push_str(&format!("Content-Length: {}\r\n", req_body.len()));
        }
        head.push_str("\r\n");

        let mut wire = Vec::with_capacity(head.len() + req_body.len());
        wire.extend_from_slice(head.as_bytes());
        wire.extend_from_slice(&req_body);
        tcp.write_all(&wire).await?;
        tcp.flush().await?;

        let (status, resp_headers, rest) = read_final_http_response(&mut tcp).await?;

        let is_chunked = resp_headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("transfer-encoding") && v.to_ascii_lowercase().contains("chunked"));
        let content_length = resp_headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.trim().parse::<usize>().ok());

        let forwarded_headers: Vec<(String, String)> = resp_headers
            .into_iter()
            .filter(|(k, _)| !is_hop_by_hop_header(k))
            .collect();

        send_runtime_msg(
            &out_tx,
            &RuntimeMessage::HttpResponse {
                stream_id: stream_id.clone(),
                status,
                headers: forwarded_headers,
            },
        );

        let no_body = method.eq_ignore_ascii_case("HEAD") || status == 204 || status == 304 || (100..200).contains(&status);
        if !no_body {
            if is_chunked {
                stream_chunked_body(&mut tcp, rest, &stream_id, &out_tx, &cancel).await?;
            } else if let Some(mut remaining) = content_length {
                if !rest.is_empty() {
                    let take = remaining.min(rest.len());
                    if take > 0 {
                        let frame = encode_binary_frame(FRAME_KIND_HTTP_RES_BODY, &stream_id, &rest[..take])?;
                        let _ = out_tx.send(OutboundFrame::Binary(frame));
                        remaining -= take;
                    }
                }
                let mut buf = vec![0u8; READ_CHUNK_SIZE];
                while remaining > 0 {
                    let limit = remaining.min(buf.len());
                    let n = tokio::select! {
                        _ = cancel.cancelled() => break,
                        res = tcp.read(&mut buf[..limit]) => res?,
                    };
                    if n == 0 {
                        break;
                    }
                    let frame = encode_binary_frame(FRAME_KIND_HTTP_RES_BODY, &stream_id, &buf[..n])?;
                    let _ = out_tx.send(OutboundFrame::Binary(frame));
                    remaining -= n;
                }
            } else {
                if !rest.is_empty() {
                    let frame = encode_binary_frame(FRAME_KIND_HTTP_RES_BODY, &stream_id, &rest)?;
                    let _ = out_tx.send(OutboundFrame::Binary(frame));
                }
                let mut buf = vec![0u8; READ_CHUNK_SIZE];
                loop {
                    let n = tokio::select! {
                        _ = cancel.cancelled() => break,
                        res = tcp.read(&mut buf) => res?,
                    };
                    if n == 0 {
                        break;
                    }
                    let frame = encode_binary_frame(FRAME_KIND_HTTP_RES_BODY, &stream_id, &buf[..n])?;
                    let _ = out_tx.send(OutboundFrame::Binary(frame));
                }
            }
        }

        send_runtime_msg(&out_tx, &RuntimeMessage::HttpEnd { stream_id: stream_id.clone() });
        Ok(())
    }
    .await;

    if let Err(error) = result {
        if !cancel.is_cancelled() {
            send_runtime_msg(
                &out_tx,
                &RuntimeMessage::HttpError {
                    stream_id: stream_id.clone(),
                    code: "port_unreachable".into(),
                    message: format!("{error:#}"),
                },
            );
        }
    }
    streams.lock().unwrap().remove(&stream_id);
}

#[allow(clippy::too_many_arguments)]
async fn handle_ws_stream(
    stream_id: String,
    port: u16,
    path: String,
    headers: Vec<(String, String)>,
    protocols: Vec<String>,
    mut in_rx: mpsc::UnboundedReceiver<StreamInput>,
    out_tx: mpsc::UnboundedSender<OutboundFrame>,
    cancel: CancellationToken,
    streams: Arc<Mutex<HashMap<String, StreamHandle>>>,
) {
    let clean_path = match sanitize_http_path(&path) {
        Ok(clean) => clean,
        Err(error) => {
            send_runtime_msg(
                &out_tx,
                &RuntimeMessage::WsError {
                    stream_id: stream_id.clone(),
                    code: "invalid_request".into(),
                    message: error.to_string(),
                },
            );
            streams.lock().unwrap().remove(&stream_id);
            return;
        }
    };

    let tcp = match connect_loopback(port).await {
        Ok(stream) => stream,
        Err(error) => {
            send_runtime_msg(
                &out_tx,
                &RuntimeMessage::WsError {
                    stream_id: stream_id.clone(),
                    code: "port_unreachable".into(),
                    message: format!("{error:#}"),
                },
            );
            streams.lock().unwrap().remove(&stream_id);
            return;
        }
    };

    let host = match tcp.peer_addr() {
        Ok(addr) if addr.is_ipv6() => "[::1]",
        _ => "127.0.0.1",
    };
    let url = format!("ws://{host}:{port}{clean_path}");
    let mut req = match url.into_client_request() {
        Ok(req) => req,
        Err(error) => {
            send_runtime_msg(
                &out_tx,
                &RuntimeMessage::WsError {
                    stream_id: stream_id.clone(),
                    code: "error".into(),
                    message: error.to_string(),
                },
            );
            streams.lock().unwrap().remove(&stream_id);
            return;
        }
    };
    for (k, v) in &headers {
        let lower = k.to_ascii_lowercase();
        if lower == "host" || is_hop_by_hop_header(&lower) || lower.starts_with("sec-websocket-") {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            tokio_tungstenite::tungstenite::http::HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            req.headers_mut().append(name, val);
        }
    }
    if !protocols.is_empty() {
        if let Ok(val) = HeaderValue::from_str(&protocols.join(", ")) {
            req.headers_mut().insert("sec-websocket-protocol", val);
        }
    }

    let (local_ws, response) = match tokio::time::timeout(
        LOCAL_CONNECT_TIMEOUT,
        tokio_tungstenite::client_async(req, tcp),
    )
    .await
    {
        Ok(Ok(pair)) => pair,
        Ok(Err(error)) => {
            send_runtime_msg(
                &out_tx,
                &RuntimeMessage::WsError {
                    stream_id: stream_id.clone(),
                    code: "port_unreachable".into(),
                    message: error.to_string(),
                },
            );
            streams.lock().unwrap().remove(&stream_id);
            return;
        }
        Err(_) => {
            send_runtime_msg(
                &out_tx,
                &RuntimeMessage::WsError {
                    stream_id: stream_id.clone(),
                    code: "port_unreachable".into(),
                    message: "local WebSocket handshake timed out".into(),
                },
            );
            streams.lock().unwrap().remove(&stream_id);
            return;
        }
    };

    let selected_protocol = response
        .headers()
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    send_runtime_msg(
        &out_tx,
        &RuntimeMessage::WsOpened {
            stream_id: stream_id.clone(),
            protocol: selected_protocol,
        },
    );

    let (mut local_write, mut local_read) = local_ws.split();
    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = local_write.close().await;
                break;
            }
            inbound = in_rx.recv() => match inbound {
                Some(StreamInput::WsText(bytes)) => {
                    if let Ok(text) = String::from_utf8(bytes) {
                        if local_write.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                }
                Some(StreamInput::WsBinary(bytes)) => {
                    if local_write.send(Message::Binary(bytes.into())).await.is_err() {
                        break;
                    }
                }
                Some(StreamInput::WsClose(code, reason)) => {
                    let frame = code.map(|c| CloseFrame {
                        code: CloseCode::from(c),
                        reason: reason.unwrap_or_default().into(),
                    });
                    let _ = local_write.send(Message::Close(frame)).await;
                    break;
                }
                None => {
                    let _ = local_write.close().await;
                    break;
                }
                _ => {}
            },
            local_msg = local_read.next() => match local_msg {
                Some(Ok(Message::Text(text))) => {
                    if let Ok(frame) = encode_binary_frame(FRAME_KIND_WS_TEXT, &stream_id, text.as_bytes()) {
                        let _ = out_tx.send(OutboundFrame::Binary(frame));
                    }
                }
                Some(Ok(Message::Binary(bytes))) => {
                    if let Ok(frame) = encode_binary_frame(FRAME_KIND_WS_BINARY, &stream_id, &bytes) {
                        let _ = out_tx.send(OutboundFrame::Binary(frame));
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    let (code, reason) = frame
                        .map(|f| (Some(u16::from(f.code)), Some(f.reason.to_string())))
                        .unwrap_or((Some(1000), None));
                    send_runtime_msg(&out_tx, &RuntimeMessage::WsClose {
                        stream_id: stream_id.clone(),
                        code,
                        reason,
                    });
                    break;
                }
                Some(Ok(Message::Ping(payload))) => {
                    let _ = local_write.send(Message::Pong(payload)).await;
                }
                Some(Ok(_)) => {}
                Some(Err(_)) | None => {
                    send_runtime_msg(&out_tx, &RuntimeMessage::WsClose {
                        stream_id: stream_id.clone(),
                        code: Some(1000),
                        reason: None,
                    });
                    break;
                }
            }
        }
    }

    streams.lock().unwrap().remove(&stream_id);
}

/// Establish one outbound WebSocket preview tunnel session and run until the
/// tunnel closes or fails.
pub async fn run_tunnel_once(ws_url: &str, runtime_credential: &str) -> Result<()> {
    let mut request = ws_url.into_client_request().context("build preview tunnel request")?;
    let auth_header = HeaderValue::from_str(&format!("Bearer {runtime_credential}"))
        .context("build preview tunnel Authorization header")?;
    request.headers_mut().insert("authorization", auth_header);

    let mut config = WebSocketConfig::default();
    config.max_message_size = Some(MAX_TUNNEL_FRAME_BYTES);
    config.max_frame_size = Some(MAX_TUNNEL_FRAME_BYTES);

    let (ws, _) = tokio::time::timeout(
        CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async_with_config(request, Some(config), false),
    )
    .await
    .map_err(|_| anyhow!("preview tunnel connect timed out"))?
    .context("connect outbound preview tunnel")?;

    let (mut ws_write, mut ws_read) = ws.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundFrame>();
    let streams: Arc<Mutex<HashMap<String, StreamHandle>>> = Arc::new(Mutex::new(HashMap::new()));

    let writer = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            let msg = match frame {
                OutboundFrame::Text(t) => Message::Text(t.into()),
                OutboundFrame::Binary(b) => Message::Binary(b.into()),
            };
            if ws_write.send(msg).await.is_err() {
                break;
            }
        }
    });

    while let Some(next) = ws_read.next().await {
        match next {
            Ok(Message::Text(text)) => {
                let Ok(msg) = serde_json::from_str::<ServerMessage>(&text) else {
                    continue;
                };
                match msg {
                    ServerMessage::Ping => {
                        send_runtime_msg(&out_tx, &RuntimeMessage::Pong);
                    }
                    ServerMessage::HttpRequest { stream_id, port, method, path, headers, has_body } => {
                        let (in_tx, in_rx) = mpsc::unbounded_channel();
                        let cancel = CancellationToken::new();
                        streams.lock().unwrap().insert(
                            stream_id.clone(),
                            StreamHandle { tx: in_tx, cancel: cancel.clone() },
                        );
                        tokio::spawn(handle_http_stream(
                            stream_id,
                            port,
                            method,
                            path,
                            headers,
                            has_body,
                            in_rx,
                            out_tx.clone(),
                            cancel,
                            streams.clone(),
                        ));
                    }
                    ServerMessage::HttpBodyEnd { stream_id } => {
                        if let Some(handle) = streams.lock().unwrap().get(&stream_id) {
                            let _ = handle.tx.send(StreamInput::BodyEnd);
                        }
                    }
                    ServerMessage::WsOpen { stream_id, port, path, headers, protocols } => {
                        let (in_tx, in_rx) = mpsc::unbounded_channel();
                        let cancel = CancellationToken::new();
                        streams.lock().unwrap().insert(
                            stream_id.clone(),
                            StreamHandle { tx: in_tx, cancel: cancel.clone() },
                        );
                        tokio::spawn(handle_ws_stream(
                            stream_id,
                            port,
                            path,
                            headers,
                            protocols,
                            in_rx,
                            out_tx.clone(),
                            cancel,
                            streams.clone(),
                        ));
                    }
                    ServerMessage::WsClose { stream_id, code, reason } => {
                        if let Some(handle) = streams.lock().unwrap().get(&stream_id) {
                            let _ = handle.tx.send(StreamInput::WsClose(code, reason));
                        }
                    }
                    ServerMessage::StreamAbort { stream_id, .. } => {
                        if let Some(handle) = streams.lock().unwrap().remove(&stream_id) {
                            handle.cancel.cancel();
                        }
                    }
                }
            }
            Ok(Message::Binary(bytes)) => {
                if let Some((kind, stream_id, payload)) = decode_binary_frame(&bytes) {
                    if let Some(handle) = streams.lock().unwrap().get(stream_id) {
                        let input = match kind {
                            FRAME_KIND_HTTP_REQ_BODY => Some(StreamInput::BodyChunk(payload.to_vec())),
                            FRAME_KIND_WS_TEXT => Some(StreamInput::WsText(payload.to_vec())),
                            FRAME_KIND_WS_BINARY => Some(StreamInput::WsBinary(payload.to_vec())),
                            _ => None,
                        };
                        if let Some(input) = input {
                            let _ = handle.tx.send(input);
                        }
                    }
                }
            }
            Ok(Message::Close(_)) => break,
            Ok(_) => {}
            Err(_) => break,
        }
    }

    for (_, handle) in streams.lock().unwrap().drain() {
        handle.cancel.cancel();
    }
    drop(out_tx);
    let _ = writer.await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn binary_frame_round_trip() {
        let encoded = encode_binary_frame(FRAME_KIND_HTTP_RES_BODY, "stream-42", b"hello").unwrap();
        let (kind, sid, payload) = decode_binary_frame(&encoded).unwrap();
        assert_eq!(kind, FRAME_KIND_HTTP_RES_BODY);
        assert_eq!(sid, "stream-42");
        assert_eq!(payload, b"hello");
    }

    #[test]
    fn builds_ws_url_from_http_and_https_origin() {
        assert_eq!(
            tunnel_ws_url("https://api.terminalx.ai/").unwrap(),
            "wss://api.terminalx.ai/v1/cloud-workspace-bootstrap/preview-tunnel"
        );
        assert_eq!(
            tunnel_ws_url("http://127.0.0.1:2222").unwrap(),
            "ws://127.0.0.1:2222/v1/cloud-workspace-bootstrap/preview-tunnel"
        );
    }

    #[tokio::test]
    async fn proxies_http_and_ws_outbound_with_zero_inbound_listeners() {
        // 1. Local test HTTP app on loopback
        let app_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let app_port = app_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = app_listener.accept().await {
                tokio::spawn(async move {
                    let (raw_head, mut body) = read_http_head(&mut sock).await.unwrap();
                    let head_text = String::from_utf8_lossy(&raw_head);
                    if head_text.contains("POST /echo") {
                        let content_len: usize = head_text
                            .lines()
                            .find_map(|line| {
                                let (k, v) = line.split_once(':')?;
                                k.eq_ignore_ascii_case("content-length").then(|| v.trim().parse().ok())?
                            })
                            .unwrap_or(0);
                        let mut tmp = [0u8; 1024];
                        while body.len() < content_len {
                            let n = sock.read(&mut tmp).await.unwrap_or(0);
                            if n == 0 {
                                break;
                            }
                            body.extend_from_slice(&tmp[..n]);
                        }
                        let body_str = String::from_utf8_lossy(&body[..content_len.min(body.len())]);
                        let resp_body = format!("echo:{body_str}");
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                            resp_body.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else {
                        let resp = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        // 2. Local test WebSocket app on loopback
        let ws_app_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let ws_app_port = ws_app_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((sock, _)) = ws_app_listener.accept().await {
                tokio::spawn(async move {
                    if let Ok(mut ws) = tokio_tungstenite::accept_async(sock).await {
                        while let Some(Ok(msg)) = ws.next().await {
                            if let Message::Text(t) = msg {
                                let _ = ws.send(Message::Text(format!("ws-echo:{t}").into())).await;
                            }
                        }
                    }
                });
            }
        });

        // 3. Mock ingress server accepting the runtime's outbound WebSocket tunnel
        let ingress_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let ingress_port = ingress_listener.local_addr().unwrap().port();

        let ingress_task = tokio::spawn(async move {
            let (sock, _) = ingress_listener.accept().await.unwrap();
            let mut saw_auth = false;
            #[allow(clippy::result_large_err)]
            let mut ws = tokio_tungstenite::accept_hdr_async(
                sock,
                |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
                 resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    if req.headers().get("authorization").and_then(|v| v.to_str().ok()) == Some("Bearer test-runtime-cred") {
                        saw_auth = true;
                    }
                    Ok(resp)
                },
            )
            .await
            .unwrap();
            assert!(saw_auth, "runtime tunnel must send Bearer credential");

            // Test A: chunked HTTP GET
            ws.send(Message::Text(
                json!({
                    "type": "http_request",
                    "streamId": "s-get",
                    "port": app_port,
                    "method": "GET",
                    "path": "/chunked",
                    "headers": [],
                    "hasBody": false
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

            let mut get_status = 0u16;
            let mut get_body = Vec::new();
            loop {
                match ws.next().await.unwrap().unwrap() {
                    Message::Text(t) => {
                        let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                        if v["type"] == "http_response" {
                            get_status = v["status"].as_u64().unwrap() as u16;
                        } else if v["type"] == "http_end" {
                            break;
                        }
                    }
                    Message::Binary(b) => {
                        let (kind, sid, payload) = decode_binary_frame(&b).unwrap();
                        assert_eq!(kind, FRAME_KIND_HTTP_RES_BODY);
                        assert_eq!(sid, "s-get");
                        get_body.extend_from_slice(payload);
                    }
                    _ => {}
                }
            }
            assert_eq!(get_status, 200);
            assert_eq!(String::from_utf8(get_body).unwrap(), "hello world");

            // Test B: HTTP POST with streamed body
            ws.send(Message::Text(
                json!({
                    "type": "http_request",
                    "streamId": "s-post",
                    "port": app_port,
                    "method": "POST",
                    "path": "/echo",
                    "headers": [["content-type", "text/plain"]],
                    "hasBody": true
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
            ws.send(Message::Binary(
                encode_binary_frame(FRAME_KIND_HTTP_REQ_BODY, "s-post", b"payload-123")
                    .unwrap()
                    .into(),
            ))
            .await
            .unwrap();
            ws.send(Message::Text(
                json!({ "type": "http_body_end", "streamId": "s-post" })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();

            let mut post_body = Vec::new();
            loop {
                match ws.next().await.unwrap().unwrap() {
                    Message::Text(t) => {
                        let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                        if v["type"] == "http_end" {
                            break;
                        }
                    }
                    Message::Binary(b) => {
                        let (_, _, payload) = decode_binary_frame(&b).unwrap();
                        post_body.extend_from_slice(payload);
                    }
                    _ => {}
                }
            }
            assert_eq!(String::from_utf8(post_body).unwrap(), "echo:payload-123");

            // Test C: WebSocket echo
            ws.send(Message::Text(
                json!({
                    "type": "ws_open",
                    "streamId": "s-ws",
                    "port": ws_app_port,
                    "path": "/ws",
                    "headers": [],
                    "protocols": []
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

            loop {
                if let Message::Text(t) = ws.next().await.unwrap().unwrap() {
                    let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                    if v["type"] == "ws_opened" && v["streamId"] == "s-ws" {
                        break;
                    }
                }
            }

            ws.send(Message::Binary(
                encode_binary_frame(FRAME_KIND_WS_TEXT, "s-ws", b"ping-rust")
                    .unwrap()
                    .into(),
            ))
            .await
            .unwrap();

            let echoed = loop {
                if let Message::Binary(b) = ws.next().await.unwrap().unwrap() {
                    let (kind, sid, payload) = decode_binary_frame(&b).unwrap();
                    assert_eq!(kind, FRAME_KIND_WS_TEXT);
                    assert_eq!(sid, "s-ws");
                    break String::from_utf8(payload.to_vec()).unwrap();
                }
            };
            assert_eq!(echoed, "ws-echo:ping-rust");

            let _ = ws.close(None).await;
        });

        let ws_url = format!("ws://127.0.0.1:{ingress_port}{TUNNEL_PATH}");
        let tunnel_task = tokio::spawn(async move {
            run_tunnel_once(&ws_url, "test-runtime-cred").await.unwrap();
        });

        ingress_task.await.unwrap();
        tunnel_task.await.unwrap();
    }

    #[test]
    fn rejects_invalid_http_method_and_crlf_paths() {
        assert_eq!(validate_http_method("GET").unwrap(), "GET");
        assert_eq!(validate_http_method("POST").unwrap(), "POST");
        assert_eq!(validate_http_method("MKCOL").unwrap(), "MKCOL");
        assert!(validate_http_method("").is_err());
        assert!(validate_http_method("GET / HTTP/1.1\r\n").is_err());
        assert!(validate_http_method("GE T").is_err());

        assert_eq!(sanitize_http_path("").unwrap(), "/");
        assert_eq!(sanitize_http_path("/api/v1?x=1&y=2").unwrap(), "/api/v1?x=1&y=2");
        assert!(sanitize_http_path("/ok\r\nX-Injected: 1").is_err());
        assert!(sanitize_http_path("/ok\nnext").is_err());
        assert!(sanitize_http_path("/path with space").is_err());
        assert!(sanitize_http_path("/tab\there").is_err());
        assert!(sanitize_http_path("http://evil.example/foo").is_err());
    }

    #[tokio::test]
    async fn skips_100_continue_and_reads_final_200_response() {
        let mut wire: &[u8] = b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello";
        let (status, headers, rest) = read_final_http_response(&mut wire).await.unwrap();
        assert_eq!(status, 200);
        assert!(headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("content-length") && v == "5"));
        assert_eq!(rest, b"hello");

        let mut upgrade_wire: &[u8] = b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n";
        let (status, _, _) = read_final_http_response(&mut upgrade_wire).await.unwrap();
        assert_eq!(status, 101);
    }

    #[tokio::test]
    async fn proxies_ws_over_ipv6_loopback() {
        let Ok(ws_v6_listener) = TcpListener::bind((Ipv6Addr::LOCALHOST, 0)).await else {
            return;
        };
        let ws_v6_port = ws_v6_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((sock, _)) = ws_v6_listener.accept().await {
                if let Ok(mut ws) = tokio_tungstenite::accept_async(sock).await {
                    while let Some(Ok(msg)) = ws.next().await {
                        if let Message::Text(t) = msg {
                            let _ = ws.send(Message::Text(format!("v6-hmr:{t}").into())).await;
                        }
                    }
                }
            }
        });

        let (in_tx, in_rx) = mpsc::unbounded_channel();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let streams: Arc<Mutex<HashMap<String, StreamHandle>>> = Arc::new(Mutex::new(HashMap::new()));
        let handle = tokio::spawn(handle_ws_stream(
            "s-v6".into(),
            ws_v6_port,
            "/__vite_hmr".into(),
            vec![],
            vec![],
            in_rx,
            out_tx,
            cancel.clone(),
            streams,
        ));

        let opened = match out_rx.recv().await.unwrap() {
            OutboundFrame::Text(t) => serde_json::from_str::<serde_json::Value>(&t).unwrap(),
            OutboundFrame::Binary(_) => panic!("expected ws_opened text frame"),
        };
        assert_eq!(opened["type"], "ws_opened");
        assert_eq!(opened["streamId"], "s-v6");

        in_tx.send(StreamInput::WsText(b"reload".to_vec())).unwrap();
        let echoed = match out_rx.recv().await.unwrap() {
            OutboundFrame::Binary(b) => {
                let (kind, sid, payload) = decode_binary_frame(&b).unwrap();
                assert_eq!(kind, FRAME_KIND_WS_TEXT);
                assert_eq!(sid, "s-v6");
                String::from_utf8(payload.to_vec()).unwrap()
            }
            OutboundFrame::Text(t) => panic!("expected ws text binary frame, got {t}"),
        };
        assert_eq!(echoed, "v6-hmr:reload");

        cancel.cancel();
        let _ = handle.await;
    }

    #[tokio::test]
    async fn read_http_head_times_out_when_local_server_hangs() {
        assert_eq!(HTTP_HEAD_READ_TIMEOUT, Duration::from_secs(30));
        let (mut client, _server) = tokio::io::duplex(64);
        let err = read_http_head_with_timeout(&mut client, Duration::from_millis(50))
            .await
            .expect_err("hung server should trigger read_http_head timeout");
        assert!(
            err.to_string().contains("timed out waiting for local HTTP response headers"),
            "unexpected error: {err}"
        );
    }
}
