//! The window's side of a machine whose runtime hosts operating computers
//! (PRO-341, `crate::machine_wire`). The window and the runtime never both
//! listen on TCP 6768. The runtime may take the port for computers or for
//! saved phones when the window closes. While the runtime owns it, the window:
//!
//! - closes its own listener and the phones connected to it (they reconnect,
//!   now through the runtime), so the runtime can bind the port;
//! - hands the runtime the bytes of its host key when the runtime has none,
//!   so the machine keeps one fingerprint;
//! - takes phones from a private Unix socket it registers with the runtime
//!   (`runtime.machineHost.phoneRoute`), and serves them exactly as before.
//!
//! If the runtime stops hosting, the window may bind the port again.

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{bail, Result};
#[cfg(any(unix, test))]
use anyhow::Context;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::json;
#[cfg(any(unix, test))]
use tokio::io::AsyncReadExt;
#[cfg(unix)]
use uuid::Uuid;

use super::{ConnectionSignal, PairingManager};
#[cfg(unix)]
use super::{pairing_websocket_config, PairingConnectionContext};
use crate::local_runtime::desktop::Desktop;
use crate::machine_wire::{self as wire, HostKeyState, Status};
#[cfg(any(unix, test))]
use crate::machine_wire::Forwarded;
use super::model::PairingTransport;

/// The phone route this window registered for one attachment. Dropping it
/// stops taking phones and removes the socket.
pub(super) struct PhoneRoute {
    #[cfg_attr(not(unix), allow(dead_code))]
    lease: String,
    path: PathBuf,
    accept: tauri::async_runtime::JoinHandle<()>,
}

impl Drop for PhoneRoute {
    fn drop(&mut self) {
        self.accept.abort();
        let _ = std::fs::remove_file(&self.path);
    }
}

#[derive(Default)]
pub(super) struct MachineSide {
    /// The runtime's last machine host status; `None` before it said, with
    /// no runtime attached, or from a runtime too old to host.
    status: Option<Status>,
    route: Option<PhoneRoute>,
}

/// The runtime's own relay registration (PRO-368), as the window's relay
/// supervisor follows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum RuntimeRelay {
    /// The runtime does not register this Mac: the window registers itself.
    Off,
    /// The runtime is making its first registration: the window waits a
    /// while ([`super::relay`]'s `RUNTIME_WAIT`) rather than take the host id
    /// from it, which the relay would only close again.
    Connecting,
    /// The runtime lost or was refused its registration and registers again,
    /// at `refused.retry_at` when the relay refused it. The window waits for
    /// it as for [`Self::Connecting`] when that is soon (#1579): registering
    /// between two attempts seconds apart only has the window's registration
    /// retired by the runtime's next one.
    Retrying { refused: Option<wire::RelayRefusal> },
    /// The window uses this registration for its phones.
    Registered(wire::RelayRegistration),
}

/// What the window does about the runtime's relay registration in `status`.
fn runtime_relay(status: Option<&Status>) -> RuntimeRelay {
    let Some(status) = status.filter(|status| status.hosting()) else { return RuntimeRelay::Off };
    match (status.relay_state, &status.relay) {
        (wire::RelayState::Registered, Some(registration)) => RuntimeRelay::Registered(registration.clone()),
        (wire::RelayState::Registered | wire::RelayState::Connecting, _) => RuntimeRelay::Connecting,
        (wire::RelayState::Retrying, _) => RuntimeRelay::Retrying { refused: status.relay_refused.clone() },
        (wire::RelayState::Off | wire::RelayState::SignedOut | wire::RelayState::Superseded, _) => RuntimeRelay::Off,
    }
}

impl MachineSide {
    pub(super) fn runtime_owns_direct(&self) -> bool {
        self.status.as_ref().is_some_and(Status::runtime_owns_direct)
    }

    /// As a runtime that hosts and takes the port (`true`) says it.
    #[cfg(test)]
    pub(super) fn set_status_for_test(&mut self, owns_port: bool) {
        self.status = Some(Status {
            enabled: owns_port,
            host_key: wire::HostKeyState::Ready,
            machine_id: None,
            listening: None,
            takes_port: owns_port,
            phone_route: false,
            computers: vec![],
            error: None,
            pending: None,
            code: None,
            paused_until: None,
            phones: Default::default(),
            listen: None,
            runs_as: None,
            relay_state: wire::RelayState::Off,
            relay: None,
            relay_refused: None,
        });
    }

    fn runtime_relay(&self) -> RuntimeRelay {
        runtime_relay(self.status.as_ref())
    }

    /// Take no more phones from the runtime.
    pub(super) fn stop(&mut self) {
        self.route = None;
    }
}

impl PairingManager {
    /// Whether the runtime holds the direct port, as it last said.
    pub(super) fn runtime_owns_direct(&self) -> bool {
        self.machine.lock().unwrap().runtime_owns_direct()
    }

    /// The runtime's relay registration, as it last said.
    pub(super) fn runtime_relay(&self) -> RuntimeRelay {
        self.machine.lock().unwrap().runtime_relay()
    }

    /// Ask the runtime for its machine host status and follow it. IPC: off
    /// the main thread.
    pub(super) fn reconcile_machine_soon(self: &Arc<Self>) {
        let manager = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let Some(runtime) = manager.runtime.lock().unwrap().clone() else { return };
            manager.reconcile_machine(&runtime);
        });
    }

    /// Read and apply the runtime's current machine host status. Blocking IPC.
    pub(crate) fn reconcile_machine(self: &Arc<Self>, runtime: &Arc<Desktop>) {
        match runtime.machine_host_status() {
            Ok(status) => {
                if crate::phone::registry::has_paired_phone().unwrap_or(false) {
                    self.account.sync_runtime_copy();
                }
                self.follow_machine(runtime, status);
            }
            Err(error) => log::debug!("machine host status unavailable: {error:#}"),
        }
    }

    /// The runtime's `machine_host_changed` event carries its new status.
    pub(super) fn machine_host_changed(self: &Arc<Self>, payload: &str) {
        let Ok(status) = serde_json::from_str::<Status>(payload) else {
            log::debug!("ignoring a machine host status this build cannot read");
            return;
        };
        let manager = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let Some(runtime) = manager.runtime.lock().unwrap().clone() else { return };
            manager.follow_machine(&runtime, Some(status));
        });
    }

    /// Bring the window's listener and phone route in line with `status`.
    fn follow_machine(self: &Arc<Self>, runtime: &Arc<Desktop>, status: Option<Status>) {
        if self.is_stopped() {
            return;
        }
        let owns = status.as_ref().is_some_and(Status::runtime_owns_direct);
        let needs_key = status.as_ref().is_some_and(|status| {
            status.host_key == HostKeyState::Needed
                && (status.hosting() || crate::phone::registry::has_paired_phone().unwrap_or(false))
        });
        let signed_out = status.as_ref().is_some_and(|status| status.hosting() && status.relay_state == wire::RelayState::SignedOut);
        let (relay, stopped_phone_hosting) = {
            let mut side = self.machine.lock().unwrap();
            let before = side.runtime_relay();
            let stopped = status.as_ref().is_some_and(|status| !status.phones.hosting)
                && side.status.as_ref().is_some_and(|status| status.phones.hosting);
            side.status = status;
            let after = side.runtime_relay();
            ((before != after).then_some(after), stopped)
        };
        if let Some(relay) = &relay {
            // The window's relay supervisor picks again: its own
            // registration, or the runtime's.
            self.relay_retry.notify_one();
            log::info!("the runtime's relay registration is now {}", match relay {
                RuntimeRelay::Off => "off",
                RuntimeRelay::Connecting => "connecting",
                RuntimeRelay::Retrying { refused: None } => "retrying",
                RuntimeRelay::Retrying { refused: Some(_) } => "refused by Relay",
                RuntimeRelay::Registered(_) => "registered",
            });
            if let RuntimeRelay::Retrying { refused: Some(refusal) } = relay {
                self.runtime_relay_refused(refusal);
            }
        }
        // The runtime found no session to register with while this window
        // is signed in: give it this one (an app updated with the switch on).
        if stopped_phone_hosting || (signed_out && self.account.current_scope().is_some()) {
            self.account.sync_runtime_copy();
        }
        if needs_key {
            if let Err(error) = self.adopt_key(runtime) {
                log::warn!("could not give the runtime this Mac's host key: {error:#}");
            }
        }
        // The runtime passes phones' relay connections to the phone route
        // while it is registered, whoever holds the direct port.
        let relayed = matches!(self.runtime_relay(), RuntimeRelay::Registered(_) | RuntimeRelay::Connecting);
        if relayed {
            if let Err(error) = self.ensure_phone_route(runtime, false) {
                log::warn!("could not take phones from the runtime's relay registration: {error:#}");
            }
        }
        if owns {
            self.release_direct_port();
            if self.inner.lock().unwrap().direct_wanted {
                if let Err(error) = self.ensure_phone_route(runtime, true) {
                    log::warn!("could not take phones from the runtime: {error:#}");
                }
            }
        } else {
            // A route the relay still uses stays; direct phones come here again.
            let route = if relayed { None } else { self.machine.lock().unwrap().route.take() };
            {
                let mut inner = self.inner.lock().unwrap();
                if inner.direct_via_runtime {
                    inner.direct_listener_started = false;
                    inner.direct_via_runtime = false;
                }
            }
            drop(route);
            if self.inner.lock().unwrap().direct_wanted {
                // The runtime's last connections may hold the port a while.
                if self.ensure_direct_listener().is_err() {
                    self.retry_direct_listener();
                }
            }
        }
        self.emit();
    }

    /// The runtime keeps a copy of the phone pairing key (docs/MACHINES.md,
    /// "How PRO-341 builds it"), so a computer and a phone see one fingerprint.
    fn adopt_key(&self, runtime: &Desktop) -> Result<()> {
        let keypair = self.host_key(true)?;
        let secret = zeroize::Zeroizing::new(STANDARD.encode(keypair.secret()));
        runtime.machine_host(wire::ADOPT_KEY, json!({ "secretB64": *secret }))?;
        log::info!("the runtime now answers with this Mac's host key");
        Ok(())
    }

    /// Set up the background path before acknowledging a newly paired
    /// phone so the window can be closed as soon as it connects.
    pub(super) fn keep_new_phone_available(&self) {
        let Some(runtime) = self.runtime.lock().unwrap().clone() else { return };
        if runtime.machine_host_status().ok().flatten().is_some_and(|status| status.host_key == HostKeyState::Needed) {
            if let Err(error) = self.adopt_key(&runtime) {
                log::warn!("could not give the runtime this Mac's phone pairing key: {error:#}");
            }
        }
        self.account.sync_runtime_copy();
    }

    /// Direct connections while the runtime owns the port: its phone route.
    pub(super) fn take_phones_from_runtime(self: &Arc<Self>) -> std::io::Result<()> {
        let runtime = self.runtime.lock().unwrap().clone().ok_or_else(|| std::io::Error::other("no runtime is attached"))?;
        self.ensure_phone_route(&runtime, true).map_err(|error| std::io::Error::other(format!("{error:#}")))
    }

    /// Close the window's own listener on the port and the phones on it.
    pub(super) fn release_direct_port(&self) {
        if self.close_direct_listener() {
            log::info!("the runtime takes this Mac's direct connections now");
        }
    }

    /// Close the window's own listeners and the phones connected to them.
    /// Whether there were any.
    pub(super) fn close_direct_listener(&self) -> bool {
        let accept = {
            let mut inner = self.inner.lock().unwrap();
            if inner.direct_via_runtime {
                return false;
            }
            inner.direct_listener_started = false;
            inner.direct_bound.clear();
            inner.direct_accept.take()
        };
        let Some(accept) = accept else { return false };
        accept.abort();
        // Each open connection holds the port; the phones reconnect to
        // whoever listens next: the runtime, which passes them back here, or
        // this window on the addresses the listen setting names now.
        for connections in self.connections.lock().unwrap().values() {
            for connection in connections.iter().filter(|connection| connection.transport == PairingTransport::Direct) {
                let _ = connection.signal.send(ConnectionSignal::Cancel);
            }
        }
        // And the sockets that are not a logged-in phone yet (PRO-495).
        self.direct_callers.close_all();
        true
    }

    /// Listen on a private socket in the runtime's directory and register it,
    /// once per attachment. `direct`: the runtime holds the direct port too,
    /// so the window's direct phones come this way (else only relay ones).
    #[cfg(unix)]
    fn ensure_phone_route(self: &Arc<Self>, runtime: &Desktop, direct: bool) -> Result<()> {
        let attachment = runtime.attachment()?;
        if self.machine.lock().unwrap().route.as_ref().is_some_and(|route| route.lease == attachment.lease) {
            if direct {
                let mut inner = self.inner.lock().unwrap();
                inner.direct_listener_started = true;
                inner.direct_via_runtime = true;
            }
            return Ok(());
        }
        let run = crate::store::root()?.join("run");
        let path = run.join(format!("phones-{}.sock", &Uuid::new_v4().simple().to_string()[..12]));
        let listener = std::os::unix::net::UnixListener::bind(&path).with_context(|| format!("listen on {}", path.display()))?;
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        }
        listener.set_nonblocking(true)?;
        let manager = self.clone();
        let accept = tauri::async_runtime::spawn(async move {
            let listener = match tokio::net::UnixListener::from_std(listener) {
                Ok(listener) => listener,
                Err(error) => {
                    log::warn!("phone route unavailable: {error}");
                    return;
                }
            };
            loop {
                let stream = match listener.accept().await {
                    Ok((stream, _)) => stream,
                    Err(error) if crate::ipc::is_fatal_accept_error(&error) => return,
                    Err(error) => {
                        log::warn!("accept on the phone route socket: {error}");
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        continue;
                    }
                };
                let manager = manager.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = manager.routed_phone(stream).await {
                        log::debug!("phone from the runtime ended: {error:#}");
                    }
                });
            }
        });
        let route = PhoneRoute { lease: attachment.lease.clone(), path: path.clone(), accept };
        match runtime.machine_host(wire::PHONE_ROUTE_BOUND, json!({ "socket": path })) {
            Ok(_) => {}
            Err(error) if error.chain().any(|cause| cause.downcast_ref::<crate::local_runtime::client::Refused>()
                .is_some_and(|refused| refused.code == "unsupported")) => {
                runtime.machine_host(wire::PHONE_ROUTE, json!({ "socket": path }))?;
            }
            Err(error) => return Err(error),
        }
        self.machine.lock().unwrap().route = Some(route);
        if direct {
            let mut inner = self.inner.lock().unwrap();
            inner.direct_listener_started = true;
            inner.direct_via_runtime = true;
        }
        Ok(())
    }

    #[cfg(not(unix))]
    fn ensure_phone_route(self: &Arc<Self>, _runtime: &Desktop, _direct: bool) -> Result<()> {
        bail!("phone routes need Unix sockets")
    }

    /// One phone the runtime passed on: its header line, then the phone.
    #[cfg(unix)]
    pub(crate) async fn routed_phone(self: Arc<Self>, mut stream: tokio::net::UnixStream) -> Result<()> {
        let header = read_header(&mut stream).await?;
        match wire::decode_header(&header)? {
            // The phone's own bytes follow, from its HTTP upgrade request.
            direct @ (Forwarded::Direct { .. } | Forwarded::DirectBound { .. }) => {
                let socket =
                    tokio_tungstenite::accept_async_with_config(crate::data_privacy::NetworkIo::new(stream), Some(pairing_websocket_config())).await?;
                let forwarded_id = match direct {
                    Forwarded::DirectBound { forwarded_id, .. } => Some(forwarded_id),
                    _ => None,
                };
                let context = PairingConnectionContext::Direct { direct_auth_id: Uuid::new_v4().simple().to_string(), forwarded_id };
                self.handle_e2ee_socket(socket, context, None, None).await.map(drop)
            }
            // The window opens the relay data leg itself.
            Forwarded::Relay { cell_url, relay_host_id, generation, connection } => {
                let connection = super::relay::ConnectionOpen::forwarded(connection)?;
                let keypair = self.host_key(false)?;
                wire::with_relay_route(stream, async { self.handle_relay_connection(cell_url, relay_host_id, generation, keypair, connection).await.map(drop) })
                    .await.unwrap_or(Ok(()))
            }
        }
    }
}

/// Read the header line byte by byte, so nothing after it is consumed.
#[cfg(any(unix, test))]
async fn read_header<S: tokio::io::AsyncRead + Unpin>(stream: &mut S) -> Result<Vec<u8>> {
    let mut line = Vec::with_capacity(256);
    loop {
        let byte = stream.read_u8().await.context("the runtime closed before the phone route header")?;
        line.push(byte);
        if byte == b'\n' {
            return Ok(line);
        }
        if line.len() >= wire::MAX_HEADER_BYTES {
            bail!("phone route header is over {} bytes", wire::MAX_HEADER_BYTES);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn the_header_is_read_without_taking_the_phones_bytes() {
        let (mut runtime, mut window) = tokio::io::duplex(1024);
        let header = wire::encode_header(&Forwarded::Direct { peer: Some("10.0.0.2:5000".into()) }).unwrap();
        runtime.write_all(&header).await.unwrap();
        runtime.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();
        drop(runtime);
        let read = read_header(&mut window).await.unwrap();
        assert_eq!(read, header);
        let mut rest = Vec::new();
        window.read_to_end(&mut rest).await.unwrap();
        assert_eq!(rest, b"GET / HTTP/1.1\r\n\r\n");
    }

    #[tokio::test]
    async fn an_endless_header_is_refused() {
        let (mut runtime, mut window) = tokio::io::duplex(64 * 1024);
        runtime.write_all(&vec![b'x'; wire::MAX_HEADER_BYTES + 1]).await.unwrap();
        assert!(read_header(&mut window).await.is_err());
    }

    #[test]
    fn only_an_enabled_runtime_owns_the_port() {
        let mut side = MachineSide::default();
        assert!(!side.runtime_owns_direct(), "no runtime said anything");
        let status = |enabled| Status {
            enabled,
            host_key: HostKeyState::Ready,
            machine_id: None,
            listening: None,
            takes_port: enabled,
            phone_route: false,
            computers: vec![],
            error: None,
            pending: None,
            code: None,
            paused_until: None,
            phones: Default::default(),
            listen: None,
            runs_as: None,
            relay_state: wire::RelayState::Off,
            relay: None,
            relay_refused: None,
        };
        side.status = Some(status(false));
        assert!(!side.runtime_owns_direct());
        side.status = Some(status(true));
        assert!(side.runtime_owns_direct(), "on, even before its listener is bound");
        side.status = Some(Status { takes_port: false, host_key: HostKeyState::Error, ..status(true) });
        assert!(!side.runtime_owns_direct(), "on, but it cannot listen: the window keeps the port");
    }

    /// PRO-368: the window uses the runtime's relay registration while it is
    /// registered, waits for a first one, and registers itself otherwise.
    #[test]
    fn the_window_follows_the_runtimes_relay_registration() {
        let registration = wire::RelayRegistration {
            relay_host_id: "host".into(),
            director_url: "https://director".into(),
            cell_url: "wss://cell".into(),
            assignment_epoch: 3,
            generation: 2,
            runtime_generation: 7,
        };
        let status = |enabled, relay_state, relay: Option<wire::RelayRegistration>| Status {
            enabled,
            host_key: HostKeyState::Ready,
            machine_id: None,
            listening: None,
            takes_port: enabled,
            phone_route: false,
            computers: vec![],
            error: None,
            pending: None,
            code: None,
            paused_until: None,
            phones: Default::default(),
            listen: None,
            runs_as: None,
            relay_state,
            relay,
            relay_refused: None,
        };
        assert_eq!(runtime_relay(None), RuntimeRelay::Off, "no runtime said anything");
        assert_eq!(
            runtime_relay(Some(&status(true, wire::RelayState::Registered, Some(registration.clone())))),
            RuntimeRelay::Registered(registration.clone())
        );
        assert_eq!(runtime_relay(Some(&status(true, wire::RelayState::Connecting, None))), RuntimeRelay::Connecting);
        // Registered, but its registration is not in the status yet.
        assert_eq!(runtime_relay(Some(&status(true, wire::RelayState::Registered, None))), RuntimeRelay::Connecting);
        for state in [wire::RelayState::Off, wire::RelayState::SignedOut, wire::RelayState::Superseded] {
            assert_eq!(runtime_relay(Some(&status(true, state, None))), RuntimeRelay::Off, "{state:?}: the window registers itself");
        }
        assert_eq!(runtime_relay(Some(&status(true, wire::RelayState::Retrying, None))), RuntimeRelay::Retrying { refused: None });
        let refusal = wire::RelayRefusal { code: 4401, reason: Some("relay_unknown_control_message".into()), refusals: 3, retry_at: 9 };
        let refused = Status { relay_refused: Some(refusal.clone()), ..status(true, wire::RelayState::Retrying, None) };
        assert_eq!(runtime_relay(Some(&refused)), RuntimeRelay::Retrying { refused: Some(refusal) }, "the window learns why");
        // Switched off: whatever it last said about the relay.
        assert_eq!(runtime_relay(Some(&status(false, wire::RelayState::Registered, Some(registration)))), RuntimeRelay::Off);
    }
}
