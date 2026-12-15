//! Remote dev server loopback SOCKS5 + HTTP port proxy (PRO-615).
//!
//! Provides a pure-Rust async local loopback proxy (`127.0.0.1:0` ephemeral
//! listener by default) for safely forwarding preview traffic to remote Cloud
//! VM / SSH dev servers (`localhost:3000`, `localhost:5173`, etc.):
//!
//! - **RFC 1928 SOCKS5 proxy** (`LoopbackSocks5Proxy`): no-auth loopback-only
//!   `127.0.0.1` listener supporting `CONNECT` to allowed loopback/IPv4/domain
//!   targets and optional `remote_port -> local_upstream` route overrides.
//! - **Loopback HTTP/TCP port proxy** (`LoopbackHttpPortProxy`): forwards a
//!   local `127.0.0.1` port to an allowed loopback upstream endpoint.
//! - **Port-mapping registry** (`RemoteDevProxyRegistry` / `RemotePortMapping`):
//!   tracks per-session dev server port mappings, builds hardened SSH `-L` /
//!   `-D` tunnel CLI arguments, runs TCP health checks, and performs clean
//!   async teardown on session close.
//!
//! Security invariants:
//! - Strictly rejects any non-loopback bind address (never binds `0.0.0.0` or
//!   `[::]`).
//! - Enforces a target allowlist (`ProxyTargetPolicy`) so SOCKS5 `CONNECT`
//!   cannot be abused to reach cloud metadata (`169.254.169.254`) or arbitrary
//!   external networks.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// RFC 1928 protocol constants.
const SOCKS5_VERSION: u8 = 0x05;
const SOCKS5_AUTH_NONE: u8 = 0x00;
const SOCKS5_AUTH_NO_ACCEPTABLE: u8 = 0xFF;
const SOCKS5_CMD_CONNECT: u8 = 0x01;
const SOCKS5_ATYP_IPV4: u8 = 0x01;
const SOCKS5_ATYP_DOMAIN: u8 = 0x03;
const SOCKS5_ATYP_IPV6: u8 = 0x04;

/// RFC 1928 reply status codes.
const SOCKS5_REP_SUCCEEDED: u8 = 0x00;
const SOCKS5_REP_GENERAL_FAILURE: u8 = 0x01;
const SOCKS5_REP_NOT_ALLOWED: u8 = 0x02;
const SOCKS5_REP_CONNECTION_REFUSED: u8 = 0x05;
const SOCKS5_REP_COMMAND_NOT_SUPPORTED: u8 = 0x07;
const SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED: u8 = 0x08;

const DEFAULT_UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// Errors emitted by the loopback proxy, SSH tunnel builder, or registry.
#[derive(Debug, Error, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RemoteDevProxyError {
    #[error("non-loopback bind address rejected: {addr}")]
    NonLoopbackBind { addr: String },
    #[error("target not allowed by proxy policy: {target}")]
    TargetNotAllowed { target: String },
    #[error("invalid SSH tunnel argument: {reason}")]
    InvalidSshConfig { reason: String },
    #[error("port mapping not found: {mapping_id}")]
    MappingNotFound { mapping_id: String },
    #[error("proxy I/O error: {reason}")]
    Io { reason: String },
}

/// Transport protocol for a registered local loopback proxy mapping.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProxyProtocol {
    Http,
    Socks5,
}

/// Lifecycle state of a registered remote port mapping.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ProxyMappingState {
    Starting,
    Active { local_addr: String },
    Unhealthy { reason: String },
    Closed,
}

/// TCP health probe result for a local proxy or upstream port.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PortHealthStatus {
    Healthy { latency_ms: u64 },
    Unreachable { reason: String },
}

/// Metadata describing a port mapping between a local loopback listener and a
/// remote Cloud VM / SSH dev server port.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePortMapping {
    pub id: String,
    pub session_id: String,
    pub remote_host: String,
    pub remote_port: u16,
    pub local_port: u16,
    pub protocol: ProxyProtocol,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub state: ProxyMappingState,
}

/// Target allowlist enforced by the SOCKS5 `CONNECT` handler.
///
/// By default only loopback destinations (`127.0.0.1`, `::1`, `localhost`) are
/// permitted. Additional explicit domains, IPv4 addresses, or port restrictions
/// can be added for controlled dev-server forwarding.
#[derive(Debug, Clone)]
pub struct ProxyTargetPolicy {
    pub allow_loopback: bool,
    pub allowed_domains: HashSet<String>,
    pub allowed_ipv4: HashSet<Ipv4Addr>,
    pub allowed_ports: Option<HashSet<u16>>,
    /// Optional port translation table: when a SOCKS5 client connects to
    /// `localhost:<remote_port>` (or `127.0.0.1:<remote_port>`), forward to the
    /// mapped local upstream socket (e.g. an SSH `-L` tunnel endpoint).
    pub port_routes: HashMap<u16, SocketAddr>,
}

impl Default for ProxyTargetPolicy {
    fn default() -> Self {
        Self {
            allow_loopback: true,
            allowed_domains: HashSet::new(),
            allowed_ipv4: HashSet::new(),
            allowed_ports: None,
            port_routes: HashMap::new(),
        }
    }
}

impl ProxyTargetPolicy {
    pub fn loopback_only() -> Self {
        Self::default()
    }

    pub fn with_allowed_domain(mut self, domain: impl Into<String>) -> Self {
        let normalized = domain.into().trim().to_ascii_lowercase();
        if !normalized.is_empty() {
            self.allowed_domains.insert(normalized);
        }
        self
    }

    pub fn with_allowed_ipv4(mut self, ip: Ipv4Addr) -> Self {
        self.allowed_ipv4.insert(ip);
        self
    }

    pub fn with_allowed_ports(mut self, ports: impl IntoIterator<Item = u16>) -> Self {
        self.allowed_ports = Some(ports.into_iter().collect());
        self
    }

    pub fn with_port_route(mut self, remote_port: u16, local_upstream: SocketAddr) -> Self {
        self.port_routes.insert(remote_port, local_upstream);
        self
    }

    fn is_port_allowed(&self, port: u16) -> bool {
        if port == 0 {
            return false;
        }
        match &self.allowed_ports {
            Some(ports) => ports.contains(&port),
            None => true,
        }
    }

    /// Resolve a SOCKS5 destination against the policy, returning the target
    /// `(host, port)` to dial or rejecting with `TargetNotAllowed`.
    pub fn resolve_target(&self, target: &Socks5Target) -> Result<ResolvedTarget, RemoteDevProxyError> {
        let port = target.port();
        if !self.is_port_allowed(port) {
            return Err(RemoteDevProxyError::TargetNotAllowed {
                target: target.display_string(),
            });
        }

        match target {
            Socks5Target::Ipv4(ip, port) => {
                if ip.is_loopback() && self.allow_loopback {
                    if let Some(routed) = self.port_routes.get(port) {
                        ensure_loopback_addr(*routed)?;
                        return Ok(ResolvedTarget::SocketAddr(*routed));
                    }
                    return Ok(ResolvedTarget::SocketAddr(SocketAddr::new(IpAddr::V4(*ip), *port)));
                }
                if self.allowed_ipv4.contains(ip) {
                    return Ok(ResolvedTarget::SocketAddr(SocketAddr::new(IpAddr::V4(*ip), *port)));
                }
                Err(RemoteDevProxyError::TargetNotAllowed {
                    target: format!("{ip}:{port}"),
                })
            }
            Socks5Target::Ipv6(ip, port) => {
                if ip.is_loopback() && self.allow_loopback {
                    if let Some(routed) = self.port_routes.get(port) {
                        ensure_loopback_addr(*routed)?;
                        return Ok(ResolvedTarget::SocketAddr(*routed));
                    }
                    return Ok(ResolvedTarget::SocketAddr(SocketAddr::new(IpAddr::V6(*ip), *port)));
                }
                Err(RemoteDevProxyError::TargetNotAllowed {
                    target: format!("[{ip}]:{port}"),
                })
            }
            Socks5Target::Domain(domain, port) => {
                let lower = domain.trim().to_ascii_lowercase();
                if lower.is_empty() || lower.contains('\0') {
                    return Err(RemoteDevProxyError::TargetNotAllowed {
                        target: target.display_string(),
                    });
                }
                let is_localhost = lower == "localhost" || lower.ends_with(".localhost");
                if is_localhost && self.allow_loopback {
                    if let Some(routed) = self.port_routes.get(port) {
                        ensure_loopback_addr(*routed)?;
                        return Ok(ResolvedTarget::SocketAddr(*routed));
                    }
                    return Ok(ResolvedTarget::SocketAddr(SocketAddr::new(
                        IpAddr::V4(Ipv4Addr::LOCALHOST),
                        *port,
                    )));
                }
                if self.allowed_domains.contains(&lower) {
                    return Ok(ResolvedTarget::Domain(lower, *port));
                }
                Err(RemoteDevProxyError::TargetNotAllowed {
                    target: format!("{lower}:{port}"),
                })
            }
        }
    }
}

/// Parsed RFC 1928 SOCKS5 target address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Socks5Target {
    Ipv4(Ipv4Addr, u16),
    Ipv6(Ipv6Addr, u16),
    Domain(String, u16),
}

impl Socks5Target {
    pub fn port(&self) -> u16 {
        match self {
            Self::Ipv4(_, p) | Self::Ipv6(_, p) | Self::Domain(_, p) => *p,
        }
    }

    pub fn display_string(&self) -> String {
        match self {
            Self::Ipv4(ip, port) => format!("{ip}:{port}"),
            Self::Ipv6(ip, port) => format!("[{ip}]:{port}"),
            Self::Domain(host, port) => format!("{host}:{port}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedTarget {
    SocketAddr(SocketAddr),
    Domain(String, u16),
}

/// Ensure a bind or local tunnel socket address is strictly IPv4/IPv6 loopback.
pub fn ensure_loopback_addr(addr: SocketAddr) -> Result<(), RemoteDevProxyError> {
    if !addr.ip().is_loopback() {
        return Err(RemoteDevProxyError::NonLoopbackBind {
            addr: addr.to_string(),
        });
    }
    Ok(())
}

/// Running handle for an async local loopback SOCKS5 proxy.
pub struct LoopbackSocks5Proxy {
    local_addr: SocketAddr,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

impl LoopbackSocks5Proxy {
    /// Start an ephemeral `127.0.0.1:0` RFC 1928 SOCKS5 proxy with `policy`.
    pub async fn start_ephemeral(policy: ProxyTargetPolicy) -> Result<Self, RemoteDevProxyError> {
        let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
        Self::start_on(bind_addr, policy).await
    }

    /// Start a SOCKS5 proxy on an explicit loopback socket address.
    /// Strictly rejects non-loopback bind addresses (e.g. `0.0.0.0`).
    pub async fn start_on(
        bind_addr: SocketAddr,
        policy: ProxyTargetPolicy,
    ) -> Result<Self, RemoteDevProxyError> {
        ensure_loopback_addr(bind_addr)?;
        let listener = TcpListener::bind(bind_addr)
            .await
            .map_err(|err| RemoteDevProxyError::Io {
                reason: err.to_string(),
            })?;
        let local_addr = listener.local_addr().map_err(|err| RemoteDevProxyError::Io {
            reason: err.to_string(),
        })?;
        ensure_loopback_addr(local_addr)?;

        let cancel = CancellationToken::new();
        let loop_cancel = cancel.clone();
        let policy = Arc::new(policy);

        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = loop_cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _peer)) = accepted else {
                            break;
                        };
                        let conn_policy = Arc::clone(&policy);
                        let conn_cancel = loop_cancel.child_token();
                        tokio::spawn(async move {
                            let _ = handle_socks5_client(stream, conn_policy, conn_cancel).await;
                        });
                    }
                }
            }
        });

        Ok(Self {
            local_addr,
            cancel,
            task,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub async fn shutdown(self) {
        self.cancel.cancel();
        let _ = self.task.await;
    }

    fn into_parts(self) -> (SocketAddr, CancellationToken, JoinHandle<()>) {
        (self.local_addr, self.cancel, self.task)
    }
}

async fn write_socks5_reply(
    stream: &mut TcpStream,
    reply_code: u8,
    bound: SocketAddr,
) -> std::io::Result<()> {
    match bound {
        SocketAddr::V4(v4) => {
            let mut buf = [0u8; 10];
            buf[0] = SOCKS5_VERSION;
            buf[1] = reply_code;
            buf[2] = 0x00;
            buf[3] = SOCKS5_ATYP_IPV4;
            buf[4..8].copy_from_slice(&v4.ip().octets());
            buf[8..10].copy_from_slice(&v4.port().to_be_bytes());
            stream.write_all(&buf).await
        }
        SocketAddr::V6(v6) => {
            let mut buf = [0u8; 22];
            buf[0] = SOCKS5_VERSION;
            buf[1] = reply_code;
            buf[2] = 0x00;
            buf[3] = SOCKS5_ATYP_IPV6;
            buf[4..20].copy_from_slice(&v6.ip().octets());
            buf[20..22].copy_from_slice(&v6.port().to_be_bytes());
            stream.write_all(&buf).await
        }
    }
}

async fn handle_socks5_client(
    mut client: TcpStream,
    policy: Arc<ProxyTargetPolicy>,
    cancel: CancellationToken,
) -> std::io::Result<()> {
    let zero_v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0);

    // 1. Greeting: VER | NMETHODS | METHODS[NMETHODS]
    let greeting = tokio::time::timeout(DEFAULT_HANDSHAKE_TIMEOUT, async {
        let mut head = [0u8; 2];
        client.read_exact(&mut head).await?;
        if head[0] != SOCKS5_VERSION {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "unsupported SOCKS version",
            ));
        }
        let nmethods = head[1] as usize;
        let mut methods = vec![0u8; nmethods];
        client.read_exact(&mut methods).await?;
        Ok::<Vec<u8>, std::io::Error>(methods)
    })
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "SOCKS5 greeting timeout"))??;

    if !greeting.contains(&SOCKS5_AUTH_NONE) {
        client
            .write_all(&[SOCKS5_VERSION, SOCKS5_AUTH_NO_ACCEPTABLE])
            .await?;
        return Ok(());
    }
    client.write_all(&[SOCKS5_VERSION, SOCKS5_AUTH_NONE]).await?;

    // 2. Request: VER | CMD | RSV | ATYP | DST.ADDR | DST.PORT
    let (cmd, target) = tokio::time::timeout(DEFAULT_HANDSHAKE_TIMEOUT, async {
        let mut req_head = [0u8; 4];
        client.read_exact(&mut req_head).await?;
        if req_head[0] != SOCKS5_VERSION || req_head[2] != 0x00 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "malformed SOCKS5 request header",
            ));
        }
        let cmd = req_head[1];
        let atyp = req_head[3];

        let target = match atyp {
            SOCKS5_ATYP_IPV4 => {
                let mut addr = [0u8; 4];
                client.read_exact(&mut addr).await?;
                let mut port = [0u8; 2];
                client.read_exact(&mut port).await?;
                Some(Socks5Target::Ipv4(Ipv4Addr::from(addr), u16::from_be_bytes(port)))
            }
            SOCKS5_ATYP_DOMAIN => {
                let mut len = [0u8; 1];
                client.read_exact(&mut len).await?;
                let mut host = vec![0u8; len[0] as usize];
                client.read_exact(&mut host).await?;
                let mut port = [0u8; 2];
                client.read_exact(&mut port).await?;
                let domain = String::from_utf8(host).map_err(|_| {
                    std::io::Error::new(std::io::ErrorKind::InvalidData, "non-UTF8 domain")
                })?;
                Some(Socks5Target::Domain(domain, u16::from_be_bytes(port)))
            }
            SOCKS5_ATYP_IPV6 => {
                let mut addr = [0u8; 16];
                client.read_exact(&mut addr).await?;
                let mut port = [0u8; 2];
                client.read_exact(&mut port).await?;
                Some(Socks5Target::Ipv6(Ipv6Addr::from(addr), u16::from_be_bytes(port)))
            }
            _ => None,
        };
        Ok::<(u8, Option<Socks5Target>), std::io::Error>((cmd, target))
    })
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "SOCKS5 request timeout"))??;

    if cmd != SOCKS5_CMD_CONNECT {
        write_socks5_reply(&mut client, SOCKS5_REP_COMMAND_NOT_SUPPORTED, zero_v4).await?;
        return Ok(());
    }

    let Some(target) = target else {
        write_socks5_reply(&mut client, SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED, zero_v4).await?;
        return Ok(());
    };

    // 3. Enforce target allowlist policy
    let resolved = match policy.resolve_target(&target) {
        Ok(resolved) => resolved,
        Err(_) => {
            write_socks5_reply(&mut client, SOCKS5_REP_NOT_ALLOWED, zero_v4).await?;
            return Ok(());
        }
    };

    // 4. Dial upstream target
    let upstream_result = match resolved {
        ResolvedTarget::SocketAddr(addr) => {
            tokio::time::timeout(DEFAULT_UPSTREAM_CONNECT_TIMEOUT, TcpStream::connect(addr)).await
        }
        ResolvedTarget::Domain(host, port) => {
            tokio::time::timeout(
                DEFAULT_UPSTREAM_CONNECT_TIMEOUT,
                TcpStream::connect((host.as_str(), port)),
            )
            .await
        }
    };

    let mut upstream = match upstream_result {
        Ok(Ok(stream)) => stream,
        Ok(Err(err)) if err.kind() == std::io::ErrorKind::ConnectionRefused => {
            write_socks5_reply(&mut client, SOCKS5_REP_CONNECTION_REFUSED, zero_v4).await?;
            return Ok(());
        }
        _ => {
            write_socks5_reply(&mut client, SOCKS5_REP_GENERAL_FAILURE, zero_v4).await?;
            return Ok(());
        }
    };

    let bound = upstream.local_addr().unwrap_or(zero_v4);
    write_socks5_reply(&mut client, SOCKS5_REP_SUCCEEDED, bound).await?;

    // 5. Bidirectional TCP relay until either side closes or session cancels
    tokio::select! {
        _ = cancel.cancelled() => {}
        _ = tokio::io::copy_bidirectional(&mut client, &mut upstream) => {}
    }

    Ok(())
}

/// Running handle for a local loopback HTTP/TCP port forwarder (`127.0.0.1:0`).
pub struct LoopbackHttpPortProxy {
    local_addr: SocketAddr,
    upstream_addr: SocketAddr,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

impl LoopbackHttpPortProxy {
    /// Start an ephemeral `127.0.0.1:0` forwarder to a loopback `upstream_addr`.
    pub async fn start_ephemeral(upstream_addr: SocketAddr) -> Result<Self, RemoteDevProxyError> {
        let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
        Self::start_on(bind_addr, upstream_addr).await
    }

    /// Start a local loopback HTTP/TCP forwarder on `bind_addr` -> `upstream_addr`.
    /// Both `bind_addr` and `upstream_addr` must be loopback addresses.
    pub async fn start_on(
        bind_addr: SocketAddr,
        upstream_addr: SocketAddr,
    ) -> Result<Self, RemoteDevProxyError> {
        ensure_loopback_addr(bind_addr)?;
        ensure_loopback_addr(upstream_addr)?;

        let listener = TcpListener::bind(bind_addr)
            .await
            .map_err(|err| RemoteDevProxyError::Io {
                reason: err.to_string(),
            })?;
        let local_addr = listener.local_addr().map_err(|err| RemoteDevProxyError::Io {
            reason: err.to_string(),
        })?;
        ensure_loopback_addr(local_addr)?;

        let cancel = CancellationToken::new();
        let loop_cancel = cancel.clone();

        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = loop_cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut client, _peer)) = accepted else {
                            break;
                        };
                        let conn_cancel = loop_cancel.child_token();
                        tokio::spawn(async move {
                            let Ok(Ok(mut upstream)) = tokio::time::timeout(
                                DEFAULT_UPSTREAM_CONNECT_TIMEOUT,
                                TcpStream::connect(upstream_addr),
                            ).await else {
                                return;
                            };
                            tokio::select! {
                                _ = conn_cancel.cancelled() => {}
                                _ = tokio::io::copy_bidirectional(&mut client, &mut upstream) => {}
                            }
                        });
                    }
                }
            }
        });

        Ok(Self {
            local_addr,
            upstream_addr,
            cancel,
            task,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn upstream_addr(&self) -> SocketAddr {
        self.upstream_addr
    }

    pub async fn shutdown(self) {
        self.cancel.cancel();
        let _ = self.task.await;
    }

    fn into_parts(self) -> (SocketAddr, CancellationToken, JoinHandle<()>) {
        (self.local_addr, self.cancel, self.task)
    }
}

/// Specification for building OpenSSH `-L` and/or `-D` loopback tunnel flags.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTunnelSpec {
    /// SSH destination (`user@host` or SSH config alias). Must not start with `-`.
    pub destination: String,
    /// Optional SSH server port (`-p`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_port: Option<u16>,
    /// Optional private key identity file (`-i`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    /// Optional jump host (`-J`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
    /// Local port forwards (`-L 127.0.0.1:<local>:127.0.0.1:<remote>`).
    #[serde(default)]
    pub local_forwards: Vec<SshLocalForward>,
    /// Optional dynamic SOCKS5 loopback port (`-D 127.0.0.1:<port>`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dynamic_socks_port: Option<u16>,
}

/// Single `-L` local loopback forward (`127.0.0.1:<local_port> -> <remote_host>:<remote_port>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshLocalForward {
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
}

fn validate_ssh_token(field: &str, value: &str) -> Result<String, RemoteDevProxyError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(RemoteDevProxyError::InvalidSshConfig {
            reason: format!("{field} must not be empty"),
        });
    }
    if trimmed.starts_with('-') {
        return Err(RemoteDevProxyError::InvalidSshConfig {
            reason: format!("{field} must not start with '-'"),
        });
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(RemoteDevProxyError::InvalidSshConfig {
            reason: format!("{field} contains whitespace or control characters"),
        });
    }
    Ok(trimmed.to_owned())
}

/// Build hardened OpenSSH CLI arguments for `-L` local port forwards and/or
/// `-D` dynamic SOCKS5 loopback forwarding.
///
/// Always binds exclusively to `127.0.0.1` and fails fast if any forward fails
/// (`ExitOnForwardFailure=yes`).
pub fn build_ssh_tunnel_args(spec: &SshTunnelSpec) -> Result<Vec<String>, RemoteDevProxyError> {
    let destination = validate_ssh_token("destination", &spec.destination)?;
    if spec.local_forwards.is_empty() && spec.dynamic_socks_port.is_none() {
        return Err(RemoteDevProxyError::InvalidSshConfig {
            reason: "at least one -L local forward or -D dynamic SOCKS port is required".into(),
        });
    }

    let mut args = vec![
        "-N".to_owned(),
        "-T".to_owned(),
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "ExitOnForwardFailure=yes".to_owned(),
        "-o".to_owned(),
        "ServerAliveInterval=15".to_owned(),
        "-o".to_owned(),
        "ServerAliveCountMax=3".to_owned(),
    ];

    if let Some(ssh_port) = spec.ssh_port {
        if ssh_port == 0 {
            return Err(RemoteDevProxyError::InvalidSshConfig {
                reason: "ssh_port must be non-zero".into(),
            });
        }
        args.push("-p".to_owned());
        args.push(ssh_port.to_string());
    }

    if let Some(identity) = &spec.identity_file {
        let trimmed = identity.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.contains('\0') {
            return Err(RemoteDevProxyError::InvalidSshConfig {
                reason: "invalid identity_file path".into(),
            });
        }
        args.push("-i".to_owned());
        args.push(trimmed.to_owned());
    }

    if let Some(jump) = &spec.proxy_jump {
        let clean_jump = validate_ssh_token("proxy_jump", jump)?;
        args.push("-J".to_owned());
        args.push(clean_jump);
    }

    for fwd in &spec.local_forwards {
        if fwd.local_port == 0 || fwd.remote_port == 0 {
            return Err(RemoteDevProxyError::InvalidSshConfig {
                reason: "forward ports must be non-zero".into(),
            });
        }
        let remote_host = validate_ssh_token("remote_host", &fwd.remote_host)?;
        args.push("-L".to_owned());
        args.push(format!(
            "127.0.0.1:{}:{remote_host}:{}",
            fwd.local_port, fwd.remote_port
        ));
    }

    if let Some(socks_port) = spec.dynamic_socks_port {
        if socks_port == 0 {
            return Err(RemoteDevProxyError::InvalidSshConfig {
                reason: "dynamic_socks_port must be non-zero".into(),
            });
        }
        args.push("-D".to_owned());
        args.push(format!("127.0.0.1:{socks_port}"));
    }

    args.push("--".to_owned());
    args.push(destination);
    Ok(args)
}

/// Probe TCP reachability of a local loopback proxy or upstream socket.
pub async fn check_port_health(addr: SocketAddr, timeout: Duration) -> PortHealthStatus {
    let started = Instant::now();
    match tokio::time::timeout(timeout, TcpStream::connect(addr)).await {
        Ok(Ok(_stream)) => PortHealthStatus::Healthy {
            latency_ms: started.elapsed().as_millis() as u64,
        },
        Ok(Err(err)) => PortHealthStatus::Unreachable {
            reason: err.to_string(),
        },
        Err(_) => PortHealthStatus::Unreachable {
            reason: format!("timed out after {}ms", timeout.as_millis()),
        },
    }
}

struct LiveMappingEntry {
    mapping: RemotePortMapping,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

/// Per-session registry of live local loopback SOCKS5 and HTTP port proxies.
///
/// Guarantees clean async teardown of all listeners and active relay streams
/// when a workspace/agent session closes.
#[derive(Default)]
pub struct RemoteDevProxyRegistry {
    entries: RwLock<HashMap<String, LiveMappingEntry>>,
}

impl RemoteDevProxyRegistry {
    pub fn new() -> Self {
        Self {
            entries: RwLock::new(HashMap::new()),
        }
    }

    /// The app's one registry: what the window manages and what a session's
    /// deletion closes ([`session_closed`]).
    pub fn shared() -> Arc<RemoteDevProxyRegistry> {
        SHARED.get_or_init(|| Arc::new(RemoteDevProxyRegistry::new())).clone()
    }

    /// [`Self::close_session`] without waiting for the proxies' tasks to end:
    /// each is cancelled (its listener closes as its task ends) and dropped.
    pub fn close_session_now(&self, session_id: &str) -> usize {
        let closed: Vec<LiveMappingEntry> = {
            let mut guard = self.entries.write();
            let ids: Vec<String> = guard
                .iter()
                .filter(|(_, e)| e.mapping.session_id == session_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter().filter_map(|id| guard.remove(&id)).collect()
        };
        for entry in &closed {
            entry.cancel.cancel();
            entry.task.abort();
        }
        closed.len()
    }

    /// Start and register a loopback HTTP/TCP port proxy for `session_id`.
    pub async fn start_http_mapping(
        &self,
        id: impl Into<String>,
        session_id: impl Into<String>,
        remote_host: impl Into<String>,
        remote_port: u16,
        local_upstream: SocketAddr,
        label: Option<String>,
    ) -> Result<RemotePortMapping, RemoteDevProxyError> {
        let proxy = LoopbackHttpPortProxy::start_ephemeral(local_upstream).await?;
        let (local_addr, cancel, task) = proxy.into_parts();
        let mapping = RemotePortMapping {
            id: id.into(),
            session_id: session_id.into(),
            remote_host: remote_host.into(),
            remote_port,
            local_port: local_addr.port(),
            protocol: ProxyProtocol::Http,
            label,
            state: ProxyMappingState::Active {
                local_addr: local_addr.to_string(),
            },
        };
        self.insert_entry(mapping.clone(), cancel, task);
        Ok(mapping)
    }

    /// Start and register an ephemeral loopback SOCKS5 proxy for `session_id`.
    pub async fn start_socks5_mapping(
        &self,
        id: impl Into<String>,
        session_id: impl Into<String>,
        remote_host: impl Into<String>,
        remote_port: u16,
        policy: ProxyTargetPolicy,
        label: Option<String>,
    ) -> Result<RemotePortMapping, RemoteDevProxyError> {
        let proxy = LoopbackSocks5Proxy::start_ephemeral(policy).await?;
        let (local_addr, cancel, task) = proxy.into_parts();
        let mapping = RemotePortMapping {
            id: id.into(),
            session_id: session_id.into(),
            remote_host: remote_host.into(),
            remote_port,
            local_port: local_addr.port(),
            protocol: ProxyProtocol::Socks5,
            label,
            state: ProxyMappingState::Active {
                local_addr: local_addr.to_string(),
            },
        };
        self.insert_entry(mapping.clone(), cancel, task);
        Ok(mapping)
    }

    fn insert_entry(
        &self,
        mapping: RemotePortMapping,
        cancel: CancellationToken,
        task: JoinHandle<()>,
    ) {
        let previous = self.entries.write().insert(
            mapping.id.clone(),
            LiveMappingEntry {
                mapping,
                cancel,
                task,
            },
        );
        if let Some(old) = previous {
            old.cancel.cancel();
            old.task.abort();
        }
    }

    pub fn get_mapping(&self, mapping_id: &str) -> Option<RemotePortMapping> {
        self.entries.read().get(mapping_id).map(|e| e.mapping.clone())
    }

    pub fn list_for_session(&self, session_id: &str) -> Vec<RemotePortMapping> {
        let mut list: Vec<RemotePortMapping> = self
            .entries
            .read()
            .values()
            .filter(|e| e.mapping.session_id == session_id)
            .map(|e| e.mapping.clone())
            .collect();
        list.sort_by(|a, b| a.id.cmp(&b.id));
        list
    }

    pub fn list_all(&self) -> Vec<RemotePortMapping> {
        let mut list: Vec<RemotePortMapping> = self
            .entries
            .read()
            .values()
            .map(|e| e.mapping.clone())
            .collect();
        list.sort_by(|a, b| a.session_id.cmp(&b.session_id).then_with(|| a.id.cmp(&b.id)));
        list
    }

    /// Start a local loopback HTTP or SOCKS5 proxy mapping from a typed request payload.
    pub async fn start_from_input(
        &self,
        input: StartRemoteDevProxyInput,
    ) -> Result<RemotePortMapping, RemoteDevProxyError> {
        let session_id = input.session_id.trim().to_owned();
        if session_id.is_empty() {
            return Err(RemoteDevProxyError::InvalidSshConfig {
                reason: "session_id must not be empty".into(),
            });
        }
        let remote_host = input.remote_host.trim().to_owned();
        if remote_host.is_empty() {
            return Err(RemoteDevProxyError::InvalidSshConfig {
                reason: "remote_host must not be empty".into(),
            });
        }
        if remote_host
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(RemoteDevProxyError::InvalidSshConfig {
                reason: "remote_host must not contain whitespace or control characters".into(),
            });
        }
        if input.remote_port == 0 {
            return Err(RemoteDevProxyError::InvalidSshConfig {
                reason: "remote_port must be non-zero".into(),
            });
        }

        let proto_tag = match input.protocol {
            ProxyProtocol::Http => "http",
            ProxyProtocol::Socks5 => "socks5",
        };
        let id = input
            .id
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                format!(
                    "{session_id}:{proto_tag}:{remote_host}:{}",
                    input.remote_port
                )
            });

        if self.entries.read().contains_key(&id) {
            return Err(RemoteDevProxyError::InvalidSshConfig {
                reason: format!(
                    "proxy mapping '{id}' is already running; stop it first or choose a different ID"
                ),
            });
        }

        match input.protocol {
            ProxyProtocol::Http => {
                let upstream_port = match input.local_upstream_port {
                    Some(port) if port > 0 => port,
                    _ => {
                        return Err(RemoteDevProxyError::InvalidSshConfig {
                            reason: "local_upstream_port must be a non-zero port for http proxy".into(),
                        });
                    }
                };
                let upstream = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), upstream_port);
                self.start_http_mapping(
                    id,
                    session_id,
                    remote_host,
                    input.remote_port,
                    upstream,
                    input.label,
                )
                .await
            }
            ProxyProtocol::Socks5 => {
                let mut policy = ProxyTargetPolicy::loopback_only();
                if let Some(upstream_port) = input.local_upstream_port {
                    if upstream_port == 0 {
                        return Err(RemoteDevProxyError::InvalidSshConfig {
                            reason: "local_upstream_port must be non-zero when provided".into(),
                        });
                    }
                    let upstream = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), upstream_port);
                    policy = policy.with_port_route(input.remote_port, upstream);
                }
                self.start_socks5_mapping(
                    id,
                    session_id,
                    remote_host,
                    input.remote_port,
                    policy,
                    input.label,
                )
                .await
            }
        }
    }

    /// Run a TCP health check against a registered mapping's local listener and
    /// update its cached state.
    pub async fn check_mapping_health(
        &self,
        mapping_id: &str,
        timeout: Duration,
    ) -> Result<PortHealthStatus, RemoteDevProxyError> {
        let local_port = self
            .entries
            .read()
            .get(mapping_id)
            .map(|e| e.mapping.local_port)
            .ok_or_else(|| RemoteDevProxyError::MappingNotFound {
                mapping_id: mapping_id.to_owned(),
            })?;

        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), local_port);
        let health = check_port_health(addr, timeout).await;

        if let Some(entry) = self.entries.write().get_mut(mapping_id) {
            entry.mapping.state = match &health {
                PortHealthStatus::Healthy { .. } => ProxyMappingState::Active {
                    local_addr: addr.to_string(),
                },
                PortHealthStatus::Unreachable { reason } => ProxyMappingState::Unhealthy {
                    reason: reason.clone(),
                },
            };
        }

        Ok(health)
    }

    /// Stop and remove a single mapping cleanly.
    pub async fn remove_mapping(&self, mapping_id: &str) -> bool {
        let removed = self.entries.write().remove(mapping_id);
        if let Some(entry) = removed {
            entry.cancel.cancel();
            let _ = entry.task.await;
            true
        } else {
            false
        }
    }

    /// Tear down all proxies belonging to `session_id` cleanly on session close.
    /// Returns the number of mappings closed.
    pub async fn close_session(&self, session_id: &str) -> usize {
        let to_close: Vec<LiveMappingEntry> = {
            let mut guard = self.entries.write();
            let ids: Vec<String> = guard
                .iter()
                .filter(|(_, e)| e.mapping.session_id == session_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter().filter_map(|id| guard.remove(&id)).collect()
        };

        let count = to_close.len();
        for entry in to_close {
            entry.cancel.cancel();
            let _ = entry.task.await;
        }
        count
    }

    /// Tear down every registered proxy cleanly.
    pub async fn shutdown_all(&self) {
        let entries: Vec<LiveMappingEntry> = {
            let mut guard = self.entries.write();
            guard.drain().map(|(_, v)| v).collect()
        };
        for entry in entries {
            entry.cancel.cancel();
            let _ = entry.task.await;
        }
    }
}

static SHARED: std::sync::OnceLock<Arc<RemoteDevProxyRegistry>> = std::sync::OnceLock::new();

/// A session was deleted: its proxies must not outlive it.
pub fn session_closed(session_id: &str) {
    if let Some(registry) = SHARED.get() {
        let closed = registry.close_session_now(session_id);
        if closed > 0 {
            log::info!("closed {closed} remote dev proxies of deleted session {session_id}");
        }
    }
}

/// Request payload for starting a local loopback remote dev server proxy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRemoteDevProxyInput {
    #[serde(default)]
    pub id: Option<String>,
    pub session_id: String,
    pub remote_host: String,
    pub remote_port: u16,
    pub protocol: ProxyProtocol,
    #[serde(default)]
    pub local_upstream_port: Option<u16>,
    #[serde(default)]
    pub label: Option<String>,
}

/// Desktop Tauri IPC commands for managing local loopback remote dev server proxies.
#[cfg(feature = "desktop")]
pub mod commands {
    use super::*;

    #[tauri::command]
    pub async fn start_remote_dev_proxy(
        registry: tauri::State<'_, Arc<RemoteDevProxyRegistry>>,
        input: StartRemoteDevProxyInput,
    ) -> Result<RemotePortMapping, String> {
        registry
            .start_from_input(input)
            .await
            .map_err(|err| err.to_string())
    }

    #[tauri::command]
    pub async fn stop_remote_dev_proxy(
        registry: tauri::State<'_, Arc<RemoteDevProxyRegistry>>,
        mapping_id: String,
    ) -> Result<bool, String> {
        if mapping_id.trim().is_empty() {
            return Err("mapping_id must not be empty".into());
        }
        Ok(registry.remove_mapping(mapping_id.trim()).await)
    }

    #[tauri::command]
    pub fn list_remote_dev_proxies(
        registry: tauri::State<'_, Arc<RemoteDevProxyRegistry>>,
        session_id: Option<String>,
    ) -> Vec<RemotePortMapping> {
        match session_id.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
            Some(sid) => registry.list_for_session(&sid),
            None => registry.list_all(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Spawn a tiny loopback echo TCP server on `127.0.0.1:0`.
    async fn spawn_echo_server() -> (SocketAddr, CancellationToken, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let cancel = CancellationToken::new();
        let loop_cancel = cancel.clone();

        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = loop_cancel.cancelled() => break,
                    res = listener.accept() => {
                        let Ok((mut sock, _)) = res else { break; };
                        tokio::spawn(async move {
                            let mut buf = [0u8; 1024];
                            while let Ok(n) = sock.read(&mut buf).await {
                                if n == 0 { break; }
                                if sock.write_all(&buf[..n]).await.is_err() { break; }
                            }
                        });
                    }
                }
            }
        });

        (addr, cancel, task)
    }

    async fn socks5_handshake(stream: &mut TcpStream) -> [u8; 2] {
        stream
            .write_all(&[SOCKS5_VERSION, 0x01, SOCKS5_AUTH_NONE])
            .await
            .unwrap();
        let mut resp = [0u8; 2];
        stream.read_exact(&mut resp).await.unwrap();
        resp
    }

    #[tokio::test]
    async fn deleting_a_session_closes_its_proxies_and_no_others() {
        let (echo_addr, echo_cancel, echo_task) = spawn_echo_server().await;
        let registry = RemoteDevProxyRegistry::shared();
        let doomed = registry
            .start_http_mapping("map-doomed", "session-deleted-x", "dev-box", 5173, echo_addr, None)
            .await
            .unwrap();
        registry
            .start_http_mapping("map-kept", "session-kept-x", "dev-box", 5174, echo_addr, None)
            .await
            .unwrap();
        let entry: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "session-deleted-x", "projectPath": "/fixture", "cwd": "/fixture", "title": "Fixture",
            "created": "now", "modified": "now", "tabs": [],
        }))
        .unwrap();
        crate::session_ops::notify_sessions_deleted(&crate::sink::BroadcastSink::new(4), std::slice::from_ref(&entry));
        assert!(registry.list_for_session("session-deleted-x").is_empty(), "a proxy must not outlive its session");
        assert_eq!(registry.list_for_session("session-kept-x").len(), 1);
        // Its listener goes as its task ends, which the close does not wait for.
        let mut health = PortHealthStatus::Healthy { latency_ms: 0 };
        for _ in 0..40 {
            health = check_port_health(
                SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), doomed.local_port),
                Duration::from_millis(250),
            )
            .await;
            if !matches!(health, PortHealthStatus::Healthy { .. }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(!matches!(health, PortHealthStatus::Healthy { .. }), "{health:?}");
        registry.remove_mapping("map-kept").await;
        echo_cancel.cancel();
        let _ = echo_task.await;
    }

    #[tokio::test]
    async fn socks5_loopback_ipv4_and_domain_roundtrip_succeeds() {
        let (echo_addr, echo_cancel, echo_task) = spawn_echo_server().await;

        let proxy = LoopbackSocks5Proxy::start_ephemeral(ProxyTargetPolicy::loopback_only())
            .await
            .unwrap();
        assert!(proxy.local_addr().ip().is_loopback());

        // 1. IPv4 CONNECT to 127.0.0.1:<echo_port>
        let mut client = TcpStream::connect(proxy.local_addr()).await.unwrap();
        assert_eq!(socks5_handshake(&mut client).await, [SOCKS5_VERSION, SOCKS5_AUTH_NONE]);

        let mut req = vec![SOCKS5_VERSION, SOCKS5_CMD_CONNECT, 0x00, SOCKS5_ATYP_IPV4];
        req.extend_from_slice(&[127, 0, 0, 1]);
        req.extend_from_slice(&echo_addr.port().to_be_bytes());
        client.write_all(&req).await.unwrap();

        let mut rep = [0u8; 10];
        client.read_exact(&mut rep).await.unwrap();
        assert_eq!(rep[0], SOCKS5_VERSION);
        assert_eq!(rep[1], SOCKS5_REP_SUCCEEDED);

        client.write_all(b"hello-socks5-v4").await.unwrap();
        let mut echoed = [0u8; 15];
        client.read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, b"hello-socks5-v4");

        // 2. Domain CONNECT to localhost:<echo_port>
        let mut domain_client = TcpStream::connect(proxy.local_addr()).await.unwrap();
        assert_eq!(
            socks5_handshake(&mut domain_client).await,
            [SOCKS5_VERSION, SOCKS5_AUTH_NONE]
        );
        let host = b"localhost";
        let mut dreq = vec![
            SOCKS5_VERSION,
            SOCKS5_CMD_CONNECT,
            0x00,
            SOCKS5_ATYP_DOMAIN,
            host.len() as u8,
        ];
        dreq.extend_from_slice(host);
        dreq.extend_from_slice(&echo_addr.port().to_be_bytes());
        domain_client.write_all(&dreq).await.unwrap();

        let mut drep = [0u8; 10];
        domain_client.read_exact(&mut drep).await.unwrap();
        assert_eq!(drep[1], SOCKS5_REP_SUCCEEDED);

        domain_client.write_all(b"hello-localhost").await.unwrap();
        let mut decho = [0u8; 15];
        domain_client.read_exact(&mut decho).await.unwrap();
        assert_eq!(&decho, b"hello-localhost");

        proxy.shutdown().await;
        echo_cancel.cancel();
        let _ = echo_task.await;
    }

    #[tokio::test]
    async fn socks5_port_route_translates_remote_dev_port_to_local_tunnel() {
        let (echo_addr, echo_cancel, echo_task) = spawn_echo_server().await;

        // Route remote dev server port 5173 -> local ephemeral echo server
        let policy = ProxyTargetPolicy::loopback_only().with_port_route(5173, echo_addr);
        let proxy = LoopbackSocks5Proxy::start_ephemeral(policy).await.unwrap();

        let mut client = TcpStream::connect(proxy.local_addr()).await.unwrap();
        assert_eq!(socks5_handshake(&mut client).await, [SOCKS5_VERSION, SOCKS5_AUTH_NONE]);

        let host = b"localhost";
        let mut req = vec![
            SOCKS5_VERSION,
            SOCKS5_CMD_CONNECT,
            0x00,
            SOCKS5_ATYP_DOMAIN,
            host.len() as u8,
        ];
        req.extend_from_slice(host);
        req.extend_from_slice(&5173u16.to_be_bytes());
        client.write_all(&req).await.unwrap();

        let mut rep = [0u8; 10];
        client.read_exact(&mut rep).await.unwrap();
        assert_eq!(rep[1], SOCKS5_REP_SUCCEEDED);

        client.write_all(b"vite-hmr").await.unwrap();
        let mut out = [0u8; 8];
        client.read_exact(&mut out).await.unwrap();
        assert_eq!(&out, b"vite-hmr");

        proxy.shutdown().await;
        echo_cancel.cancel();
        let _ = echo_task.await;
    }

    #[tokio::test]
    async fn rejects_non_loopback_binds_and_disallowed_socks5_targets_and_commands() {
        // Non-loopback bind must be rejected before touching the OS socket
        let wildcard = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0);
        assert!(matches!(
            LoopbackSocks5Proxy::start_on(wildcard, ProxyTargetPolicy::loopback_only()).await,
            Err(RemoteDevProxyError::NonLoopbackBind { .. })
        ));
        assert!(matches!(
            LoopbackHttpPortProxy::start_on(
                wildcard,
                SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 3000)
            )
            .await,
            Err(RemoteDevProxyError::NonLoopbackBind { .. })
        ));

        let proxy = LoopbackSocks5Proxy::start_ephemeral(ProxyTargetPolicy::loopback_only())
            .await
            .unwrap();

        // 1. Disallowed metadata IP 169.254.169.254:80 -> 0x02 NOT_ALLOWED
        let mut client = TcpStream::connect(proxy.local_addr()).await.unwrap();
        assert_eq!(socks5_handshake(&mut client).await, [SOCKS5_VERSION, SOCKS5_AUTH_NONE]);
        let mut req = vec![SOCKS5_VERSION, SOCKS5_CMD_CONNECT, 0x00, SOCKS5_ATYP_IPV4];
        req.extend_from_slice(&[169, 254, 169, 254]);
        req.extend_from_slice(&80u16.to_be_bytes());
        client.write_all(&req).await.unwrap();
        let mut rep = [0u8; 10];
        client.read_exact(&mut rep).await.unwrap();
        assert_eq!(rep[1], SOCKS5_REP_NOT_ALLOWED);

        // 2. Unsupported BIND command (0x02) -> 0x07 COMMAND_NOT_SUPPORTED
        let mut bind_client = TcpStream::connect(proxy.local_addr()).await.unwrap();
        assert_eq!(
            socks5_handshake(&mut bind_client).await,
            [SOCKS5_VERSION, SOCKS5_AUTH_NONE]
        );
        let mut breq = vec![SOCKS5_VERSION, 0x02, 0x00, SOCKS5_ATYP_IPV4];
        breq.extend_from_slice(&[127, 0, 0, 1]);
        breq.extend_from_slice(&3000u16.to_be_bytes());
        bind_client.write_all(&breq).await.unwrap();
        let mut brep = [0u8; 10];
        bind_client.read_exact(&mut brep).await.unwrap();
        assert_eq!(brep[1], SOCKS5_REP_COMMAND_NOT_SUPPORTED);

        // 3. Unsupported auth method only (0x02 username/password) -> 0xFF
        let mut auth_client = TcpStream::connect(proxy.local_addr()).await.unwrap();
        auth_client.write_all(&[SOCKS5_VERSION, 0x01, 0x02]).await.unwrap();
        let mut arep = [0u8; 2];
        auth_client.read_exact(&mut arep).await.unwrap();
        assert_eq!(arep, [SOCKS5_VERSION, SOCKS5_AUTH_NO_ACCEPTABLE]);

        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn registry_manages_http_and_socks5_mappings_health_and_session_teardown() {
        let (echo_addr, echo_cancel, echo_task) = spawn_echo_server().await;
        let registry = RemoteDevProxyRegistry::new();

        let http_map = registry
            .start_http_mapping(
                "map-vite",
                "session-1",
                "localhost",
                5173,
                echo_addr,
                Some("Vite Dev".into()),
            )
            .await
            .unwrap();
        let socks_map = registry
            .start_socks5_mapping(
                "map-socks",
                "session-1",
                "localhost",
                3000,
                ProxyTargetPolicy::loopback_only().with_port_route(3000, echo_addr),
                Some("Cloud VM SOCKS5".into()),
            )
            .await
            .unwrap();

        assert_eq!(registry.list_for_session("session-1").len(), 2);

        // Roundtrip through HTTP loopback proxy
        let http_local = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), http_map.local_port);
        let mut conn = TcpStream::connect(http_local).await.unwrap();
        conn.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();
        let mut buf = [0u8; 18];
        conn.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"GET / HTTP/1.1\r\n\r\n");

        // Health check passes while active
        let health = registry
            .check_mapping_health("map-vite", Duration::from_secs(1))
            .await
            .unwrap();
        assert!(matches!(health, PortHealthStatus::Healthy { .. }));

        // Teardown closes every mapping in session-1 cleanly
        let closed = registry.close_session("session-1").await;
        assert_eq!(closed, 2);
        assert!(registry.list_for_session("session-1").is_empty());

        // Listener is no longer reachable after teardown
        let post_close_health = check_port_health(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), socks_map.local_port),
            Duration::from_millis(250),
        )
        .await;
        assert!(matches!(
            post_close_health,
            PortHealthStatus::Unreachable { .. }
        ));

        echo_cancel.cancel();
        let _ = echo_task.await;
    }

    #[test]
    fn ssh_tunnel_arg_builder_constructs_hardened_loopback_flags_and_blocks_injection() {
        let spec = SshTunnelSpec {
            destination: "dev@cloud-vm.internal".into(),
            ssh_port: Some(2222),
            identity_file: Some("/Users/dev/.ssh/id_ed25519".into()),
            proxy_jump: Some("bastion.internal".into()),
            local_forwards: vec![
                SshLocalForward {
                    local_port: 13000,
                    remote_host: "127.0.0.1".into(),
                    remote_port: 3000,
                },
                SshLocalForward {
                    local_port: 15173,
                    remote_host: "localhost".into(),
                    remote_port: 5173,
                },
            ],
            dynamic_socks_port: Some(10808),
        };

        let args = build_ssh_tunnel_args(&spec).unwrap();
        assert!(args.contains(&"-N".to_owned()));
        assert!(args.contains(&"-T".to_owned()));
        assert!(args.contains(&"ExitOnForwardFailure=yes".to_owned()));
        assert!(args.contains(&"127.0.0.1:13000:127.0.0.1:3000".to_owned()));
        assert!(args.contains(&"127.0.0.1:15173:localhost:5173".to_owned()));
        assert!(args.contains(&"127.0.0.1:10808".to_owned()));
        assert_eq!(args.last().map(String::as_str), Some("dev@cloud-vm.internal"));

        // Option injection rejected
        let bad = SshTunnelSpec {
            destination: "-oProxyCommand=evil".into(),
            ssh_port: None,
            identity_file: None,
            proxy_jump: None,
            local_forwards: vec![],
            dynamic_socks_port: Some(10808),
        };
        assert!(matches!(
            build_ssh_tunnel_args(&bad),
            Err(RemoteDevProxyError::InvalidSshConfig { .. })
        ));
    }

    #[tokio::test]
    async fn start_from_input_manages_http_and_socks5_lifecycle_and_listing() {
        let (echo_addr, echo_cancel, echo_task) = spawn_echo_server().await;
        let registry = RemoteDevProxyRegistry::new();

        // Start an HTTP proxy mapping via typed input (camelCase JSON round-trip)
        let http_input: StartRemoteDevProxyInput = serde_json::from_str(&format!(
            r#"{{
                "sessionId": "sess-1",
                "remoteHost": "dev-box.internal",
                "remotePort": 5173,
                "protocol": "http",
                "localUpstreamPort": {},
                "label": "Vite"
            }}"#,
            echo_addr.port()
        ))
        .unwrap();

        let http_mapping = registry.start_from_input(http_input).await.unwrap();
        assert_eq!(http_mapping.id, "sess-1:http:dev-box.internal:5173");
        assert_eq!(http_mapping.session_id, "sess-1");
        assert_eq!(http_mapping.protocol, ProxyProtocol::Http);
        assert!(http_mapping.local_port > 0);
        assert!(matches!(http_mapping.state, ProxyMappingState::Active { .. }));

        // Different remote_host on the same session + port gets its own ID and coexists
        let other_host_mapping = registry
            .start_from_input(StartRemoteDevProxyInput {
                id: None,
                session_id: "sess-1".into(),
                remote_host: "other-box.internal".into(),
                remote_port: 5173,
                protocol: ProxyProtocol::Http,
                local_upstream_port: Some(echo_addr.port()),
                label: Some("Vite 2".into()),
            })
            .await
            .unwrap();
        assert_eq!(other_host_mapping.id, "sess-1:http:other-box.internal:5173");
        assert_eq!(registry.list_for_session("sess-1").len(), 2);

        // Starting a duplicate mapping with the same ID is refused without killing the live proxy
        let duplicate = registry
            .start_from_input(StartRemoteDevProxyInput {
                id: None,
                session_id: "sess-1".into(),
                remote_host: "dev-box.internal".into(),
                remote_port: 5173,
                protocol: ProxyProtocol::Http,
                local_upstream_port: Some(echo_addr.port()),
                label: None,
            })
            .await;
        assert!(matches!(
            duplicate,
            Err(RemoteDevProxyError::InvalidSshConfig { .. })
        ));
        assert!(registry.get_mapping("sess-1:http:dev-box.internal:5173").is_some());

        // Whitespace in remote_host is rejected
        let bad_host = registry
            .start_from_input(StartRemoteDevProxyInput {
                id: None,
                session_id: "sess-1".into(),
                remote_host: "dev box".into(),
                remote_port: 5173,
                protocol: ProxyProtocol::Http,
                local_upstream_port: Some(echo_addr.port()),
                label: None,
            })
            .await;
        assert!(matches!(
            bad_host,
            Err(RemoteDevProxyError::InvalidSshConfig { .. })
        ));

        // Start a SOCKS5 mapping for a second session
        let socks_mapping = registry
            .start_from_input(StartRemoteDevProxyInput {
                id: Some("custom-socks".into()),
                session_id: "sess-2".into(),
                remote_host: "gpu-box.internal".into(),
                remote_port: 3000,
                protocol: ProxyProtocol::Socks5,
                local_upstream_port: Some(echo_addr.port()),
                label: Some("SOCKS5".into()),
            })
            .await
            .unwrap();
        assert_eq!(socks_mapping.id, "custom-socks");
        assert_eq!(socks_mapping.protocol, ProxyProtocol::Socks5);

        // list_all returns both sessions sorted; list_for_session scopes accurately
        let all = registry.list_all();
        assert_eq!(all.len(), 3);
        assert_eq!(registry.list_for_session("sess-1").len(), 2);
        assert_eq!(registry.list_for_session("sess-2").len(), 1);

        // Removing a mapping stops it cleanly
        assert!(registry.remove_mapping("sess-1:http:dev-box.internal:5173").await);
        assert!(!registry.remove_mapping("sess-1:http:dev-box.internal:5173").await);
        assert_eq!(registry.list_all().len(), 2);

        // Validation errors are surfaced cleanly
        let missing_upstream = registry
            .start_from_input(StartRemoteDevProxyInput {
                id: None,
                session_id: "sess-1".into(),
                remote_host: "dev-box".into(),
                remote_port: 3000,
                protocol: ProxyProtocol::Http,
                local_upstream_port: None,
                label: None,
            })
            .await;
        assert!(matches!(
            missing_upstream,
            Err(RemoteDevProxyError::InvalidSshConfig { .. })
        ));

        let empty_session = registry
            .start_from_input(StartRemoteDevProxyInput {
                id: None,
                session_id: "   ".into(),
                remote_host: "dev-box".into(),
                remote_port: 3000,
                protocol: ProxyProtocol::Socks5,
                local_upstream_port: None,
                label: None,
            })
            .await;
        assert!(matches!(
            empty_session,
            Err(RemoteDevProxyError::InvalidSshConfig { .. })
        ));

        registry.shutdown_all().await;
        assert!(registry.list_all().is_empty());

        echo_cancel.cancel();
        let _ = echo_task.await;
    }
}
