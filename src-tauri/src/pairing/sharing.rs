//! Session links enter the existing pairing listener and E2EE handshake, but
//! never enter the host-wide mobile runtime or its broadcast subscriptions.
use std::collections::{HashSet, VecDeque};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose, Engine};
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};
use uuid::Uuid;

use crate::events::AgentEvent;
use crate::harness::settings::allowed_while_shared;
use crate::local_sharing::{
    self, Guest, Link, LinkSettings, Role, Share, IDENTITY_MS,
};
use crate::session::SessionManager;
use crate::local_sharing::runtime::message;
#[cfg(test)]
use crate::local_sharing::runtime::validate_params;
use crate::store::{
    self,
    index,
};

use super::{
    crypto::{random_token, token_hash, E2eeSession, PayloadKind},
    model::PairingOffer,
    PairingManager,
};

pub(crate) fn now() -> i64 {
    Utc::now().timestamp_millis()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ShareOffer {
    pub v: u8,
    pub session_id: String,
    pub link_id: String,
    pub expires_at: i64,
    pub pairing: PairingOffer,
}

pub(crate) fn decode_link(link: &str) -> Result<ShareOffer> {
    if link.len() > 16_384 {
        bail!("Invalid share link.");
    }
    let url = url::Url::parse(link)?;
    if !matches!(
        url.scheme(),
        "terminalx" | "terminalx-dev" | "terminalx-next" | "https"
    ) || (url.scheme() == "https"
        && (!matches!(url.host_str(), Some("console.terminalx.ai" | "terminalx.ai")) || url.path() != "/join"))
        || (url.scheme() != "https" && url.host_str() != Some("join"))
        || url.query().is_some()
    {
        bail!("Invalid share link.");
    }
    let code = url
        .fragment()
        .ok_or_else(|| anyhow!("The share secret is missing."))?;
    let bytes = general_purpose::URL_SAFE_NO_PAD.decode(code)?;
    let offer: ShareOffer = serde_json::from_slice(&bytes)?;
    if offer.v != 1
        || offer.expires_at <= now()
        || offer.pairing.v != 2
        || offer.pairing.scope != "session"
        || offer.pairing.identity_mode != "authenticate"
        || offer.link_id != offer.pairing.paired_device_id
        || offer.pairing.device_token.len() != 43
        || offer.session_id.is_empty()
    {
        bail!("This share link is invalid or expired.");
    }
    // Invitation endpoints may be LAN addresses. They carry no credentials.
    for endpoint in std::iter::once(&offer.pairing.endpoint).chain(&offer.pairing.direct_endpoints)
    {
        let endpoint = url::Url::parse(endpoint)?;
        if !matches!(endpoint.scheme(), "ws" | "wss")
            || endpoint.host_str().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
        {
            bail!("Invalid direct endpoint.");
        }
    }
    if let Some(relay) = &offer.pairing.relay {
        if relay.v != 1
            || relay.e2ee_framing != 2
            || relay.relay_host_id.len() != 16
            || !crate::remote::host::valid_base64url_32(&relay.invite_token)
            || super::cloud::relay_director_url().as_deref() != Some(relay.director_url.as_str())
            || !super::cloud::allowed_https_origin(&relay.director_url)
            || !super::cloud::allowed_https_origin(&relay.cell_url)
        {
            bail!("Invalid relay endpoint.");
        }
    }
    Ok(offer)
}

fn manager(pairing: &PairingManager) -> Result<&SessionManager> {
    pairing.sessions.get().context("Sessions are not ready.")
}

fn shareable(session: &str) -> Result<()> {
    let entry = index::get(session)?;
    if entry
        .tabs
        .iter()
        .any(|t| !allowed_while_shared(&t.permission_mode) || t.requested_permission_mode.as_deref().is_some_and(|mode| !allowed_while_shared(mode)))
    {
        bail!("Change every tab out of Bypass before sharing this session.");
    }
    Ok(())
}

impl PairingManager {
    pub(crate) async fn create_share(
        self: &Arc<Self>,
        session_id: String,
        mut settings: LinkSettings,
        direct_only: bool,
    ) -> Result<Value> {
        crate::data_privacy::require_network()?;
        settings.validate(now())?;
        shareable(&session_id)?;
        let context = self
            .account
            .context()
            .context("Sign in to share a session.")?;
        if self.is_stopped()
            || context.generation == self.sharing_blocked_generation.load(Ordering::SeqCst)
        {
            bail!("Sign in again to share this session.");
        }
        let relay = if direct_only {
            None
        } else {
            if !context.relay_entitled {
                bail!("Relay is unavailable on this account. Choose local network only.");
            }
            Some(
                self.current_relay()
                    .context("Relay is offline. Choose local network only, or retry.")?,
            )
        };
        share_listener(self.ensure_direct_listener(), direct_only)?;
        let keypair = self.host_key(true)?;
        let id = Uuid::new_v4().simple().to_string();
        let token = random_token();
        let credential_expires_at = now() + 24 * 60 * 60 * 1000;
        let relay_offer = match relay.as_ref() {
            Some(relay) => Some(
                relay
                    .create_share_invite(id.clone(), credential_expires_at)
                    .await?,
            ),
            None => None,
        };
        let endpoints = super::advertised_endpoints();
        let offer = ShareOffer {
            v: 1,
            session_id: session_id.clone(),
            link_id: id.clone(),
            expires_at: credential_expires_at,
            pairing: PairingOffer {
                v: 2,
                endpoint: super::first_endpoint(&endpoints),
                direct_endpoints: endpoints,
                device_token: token.clone(),
                public_key_b64: keypair.public_key_b64(),
                paired_device_id: id.clone(),
                scope: "session".into(),
                identity_mode: "authenticate".into(),
                relay: relay_offer,
            },
        };
        let link = Link {
            id: id.clone(),
            settings,
            url: format!(
                "https://console.terminalx.ai/join#{}",
                general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(&offer)?)
            ),
            direct_only,
            credential_expires_at,
            join_attempts: VecDeque::new(),
            revoked: false,
            token_hash: token_hash(&token),
            blocked: HashSet::new(),
            approved: HashSet::new(),
            used_by: None,
            access: Default::default(),
        };
        let result = (|| {
            if self.is_stopped() || !self.account.is_current(&context)
                || context.generation == self.sharing_blocked_generation.load(Ordering::SeqCst) {
                bail!("Your account changed while creating the link. Try again.");
            }
            if let Some(result) = self.runtime_sharing("create", json!({
                "sessionId": session_id, "linkId": id, "settings": link.settings,
                "url": link.url, "directOnly": link.direct_only,
                "credentialExpiresAt": link.credential_expires_at, "tokenHash": link.token_hash,
                "host": { "userId": context.user_id, "displayName": context.display_name,
                    "email": context.email, "emailVerified": false, "organizationIds": [context.organization_id] }
            })) { return result; }
            let mut sharing = manager(self)?.sharing.lock().unwrap();
            shareable(&session_id)?;
            if self.is_stopped()
                || context.generation == self.sharing_blocked_generation.load(Ordering::SeqCst)
                || self.account.current_generation() != context.generation
                || self.account.current_scope().is_none_or(|current| {
                    current.user_id != context.user_id || current.profile_id != context.profile_id
                })
            {
                bail!("Your account changed while creating the link. Try again.");
            }
            let share = sharing
                .sessions
                .entry(session_id.clone())
                .or_insert_with(|| {
                    Share::new(
                        context.user_id.clone(),
                        context.organization_id.clone(),
                        session_id.clone(),
                    )
                });
            if share.links.len() >= 32 {
                bail!("Stop sharing to clear old links before creating more.");
            }
            share.host = local_sharing::Person {
                user_id: context.user_id.clone(),
                display_name: context.display_name.clone(),
                email: context.email.clone(),
                email_verified: false,
                organization_ids: vec![context.organization_id.clone()],
            };
            share.links.insert(id.clone(), link);
            share.record(
                &context.user_id,
                "link-created",
                json!({ "linkId": id }),
                now(),
            );
            Ok(share.snapshot(now(), true))
        })();
        if result.is_err() {
            if let Some(relay) = relay {
                relay.revoke(id);
            }
        }
        self.emit_share(&session_id);
        result
    }

    pub(crate) fn share_status(&self, session_id: &str) -> Result<Value> {
        if let Some(result) = self.runtime_sharing("status", json!({"sessionId": session_id})) { return result; }
        if let Some(share) = manager(self)?
            .sharing
            .lock()
            .unwrap()
            .sessions
            .get(session_id)
        {
            return Ok(share.snapshot(now(), true));
        }
        let activity = store::session_dir(session_id)
            .ok()
            .map(|dir| dir.join("share-activity.jsonl"))
            .and_then(|path| store::read_lines::<Value>(&path).ok())
            .unwrap_or_default();
        Ok(
            json!({ "active": false, "links": [], "people": [], "leases": [], "notes": [],
            "activity": activity.into_iter().rev().take(1000).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>(), "queue": [] }),
        )
    }

    pub(crate) fn change_share(
        &self,
        session_id: &str,
        action: &str,
        params: Value,
    ) -> Result<Value> {
        let mut remote_params = params.clone();
        let object = remote_params.as_object_mut().context("Sharing parameters must be an object.")?;
        object.insert("sessionId".into(), json!(session_id));
        if let Some(result) = self.runtime_sharing(action, remote_params) {
            let state = result?;
            if let Some(relay) = self.current_relay() {
                if action == "stop" {
                    if let Some(links) = state["revokeLinks"].as_array() {
                        for link in links.iter().filter_map(Value::as_str) { relay.revoke(link.into()); }
                    }
                } else if action == "revoke" && params["removeGuests"].as_bool().unwrap_or(true) {
                    if let Some(link) = params["linkId"].as_str() { relay.revoke(link.into()); }
                }
            }
            self.emit_share(session_id);
            return self.share_status(session_id);
        }
        let mut sharing = manager(self)?.sharing.lock().unwrap();
        if action == "stop" {
            if let Some(mut share) = sharing.sessions.remove(session_id) {
                let connections: Vec<_> = share.guests.keys().cloned().collect();
                for id in connections {
                    share.disconnect(&id, now());
                }
                share.record(&share.host_id.clone(), "sharing-stopped", json!({}), now());
                if let Some(relay) = self.current_relay() {
                    for id in share.links.keys() {
                        relay.revoke(id.clone());
                    }
                }
            }
        } else {
            let share = sharing
                .sessions
                .get_mut(session_id)
                .context("This session is not shared.")?;
            let link = params["linkId"].as_str().unwrap_or_default();
            let user = params["userId"].as_str().unwrap_or_default();
            match action {
                "edit" => share.edit(
                    link,
                    serde_json::from_value(params["settings"].clone())?,
                    now(),
                )?,
                "revoke" => {
                    share.revoke(
                        link,
                        params["removeGuests"].as_bool().unwrap_or(true),
                        now(),
                    )?;
                    if params["removeGuests"].as_bool().unwrap_or(true) {
                        if let Some(relay) = self.current_relay() {
                            relay.revoke(link.into());
                        }
                    }
                }
                "remove" => share.remove(link, user, now())?,
                "access" => share.set_role(
                    link,
                    user,
                    serde_json::from_value(params["role"].clone())?,
                    now(),
                )?,
                "approve" => share.approve(
                    link,
                    user,
                    params["allow"].as_bool().unwrap_or(false),
                    now(),
                )?,
                "note" => {
                    let text = message(&params)?;
                    let note = local_sharing::Note {
                        id: Uuid::now_v7().to_string(),
                        author: share.host.clone(),
                        text,
                        created_at: now(),
                    };
                    share.record(
                        &share.host_id.clone(),
                        "note",
                        json!({ "noteId": note.id }),
                        now(),
                    );
                    share.notes.push_back(note);
                    while share.notes.len() > 500 {
                        share.notes.pop_front();
                    }
                }
                "takeover" => {
                    share.host_takeover(params["tabId"].as_str().context("Tab required.")?, now())
                }
                _ => bail!("Unknown share action."),
            }
        }
        drop(sharing);
        self.emit_share(session_id);
        self.share_status(session_id)
    }

    pub(super) fn emit_share(&self, session_id: &str) {
        if let (Some(sink), Ok(state)) = (self.sink.get(), self.share_status(session_id)) {
            sink.emit(
                "session_share_changed",
                &json!({ "sessionId": session_id, "state": state }),
            );
        }
    }

    pub(super) fn share_for_token(
        &self,
        token: &str,
        expected: Option<&str>,
    ) -> Option<(String, String)> {
        let hash = token_hash(token);
        if let Some(result) = self.runtime_sharing("lookup", json!({"tokenHash": hash, "expectedLink": expected})) {
            let found = result.ok()?;
            return Some((found["sessionId"].as_str()?.into(), found["linkId"].as_str()?.into()));
        }
        let sessions = self.sessions.get()?;
        let mut sharing = sessions.sharing.lock().unwrap();
        for (session, share) in &mut sharing.sessions {
            for link in share.links.values_mut() {
                if !link.revoked
                    && link.settings.expires_at > now()
                    && (!link.settings.single_use || link.used_by.is_none())
                    && expected.is_none_or(|id| id == link.id)
                    && bool::from(link.token_hash.as_bytes().ct_eq(hash.as_bytes()))
                {
                    while link
                        .join_attempts
                        .front()
                        .is_some_and(|at| *at < now() - 60_000)
                    {
                        link.join_attempts.pop_front();
                    }
                    if link.join_attempts.len() >= 60 {
                        return None;
                    }
                    link.join_attempts.push_back(now());
                    return Some((session.clone(), link.id.clone()));
                }
            }
        }
        None
    }

    pub(super) async fn share_socket<S>(
        &self,
        mut socket: WebSocketStream<S>,
        mut crypto: E2eeSession,
        session_id: String,
        link_id: String,
    ) -> Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin,
    {
        let id = Uuid::new_v4().to_string();
        let active = Arc::new(AtomicBool::new(false));
        let (cancel, mut cancelled) = mpsc::unbounded_channel();
        let (outgoing, mut output) = mpsc::channel::<Value>(128);
        let sink = self.sink.get().context("App is unavailable.")?;
        let event_session = session_id.clone();
        let event_active = active.clone();
        let listener = sink.listen(
            "agent_event",
            Box::new(move |payload| {
                if !event_active.load(Ordering::SeqCst) {
                    return;
                }
                let Ok(event) = serde_json::from_str::<AgentEvent>(payload) else {
                    return;
                };
                if event.session_id == event_session {
                    // A slow observer is closed instead of losing transcript events.
                    if outgoing
                        .try_send(
                            json!({ "method": "session.event", "params": { "event": event } }),
                        )
                        .is_err()
                    {
                        event_active.store(false, Ordering::SeqCst);
                    }
                }
            }),
        );
        let host_public_key_b64 = self.host_key(false)?.public_key_b64();
        let audience = super::cloud::GuestAssertionAudience {
            session_id: session_id.clone(),
            link_id: link_id.clone(),
            host_public_key_b64,
            transcript_hash_b64: crypto.transcript_hash_b64.clone(),
        };
        let mut authenticated = false;
        let mut verified_at = now();
        let mut verified_until = 0i64;
        let mut auth_attempts = 0;
        let mut requests = VecDeque::new();
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
        let result = async {
            loop {
                tokio::select! {
                    _ = cancelled.recv() => break,
                    _ = tick.tick() => {
                        if authenticated {
                            if now() >= verified_until {
                                bail!("Your sign-in is no longer valid. Sign in again.");
                            }
                            self.drain_share_queue(&session_id)?;
                            let status = self.guest_status(&session_id, &id)?;
                            active.store(status["admitted"].as_bool().unwrap_or(false), Ordering::SeqCst);
                            super::send_encrypted_text(&mut socket, &mut crypto, &json!({ "method": "share.changed", "params": status }).to_string()).await?;
                        } else if now() - verified_at > 15_000 { bail!("Sign in to join this session."); }
                    }
                    Some(frame) = output.recv() => {
                        if active.load(Ordering::SeqCst) {
                            // The owner's revocation/identity state is authoritative,
                            // including for queued output produced before a revoke.
                            let owner_backed = self.runtime.lock().unwrap().is_some();
                            if owner_backed && !self.guest_status(&session_id, &id)?["admitted"].as_bool().unwrap_or(false) {
                                active.store(false, Ordering::SeqCst);
                                continue;
                            }
                            super::send_encrypted_text(&mut socket, &mut crypto, &frame.to_string()).await?;
                        }
                    }
                    frame = socket.next() => {
                        let Some(frame) = frame else { break };
                        match frame? {
                            Message::Text(text) => {
                                let bytes = super::decode_canonical_base64(&text)?;
                                let plain = crypto.open(&bytes, PayloadKind::Text)?;
                                let request: Value = serde_json::from_slice(&plain)?;
                                while requests.front().is_some_and(|at| *at < now() - 1000) { requests.pop_front(); }
                                if requests.len() >= 30 { bail!("Too many requests. Join again after a moment."); }
                                requests.push_back(now());
                                let method = request["method"].as_str().unwrap_or_default();
                                let result = if method == "session.authenticate" {
                                    if !authenticated {
                                        auth_attempts += 1;
                                        if auth_attempts > 3 { bail!("Too many authentication attempts."); }
                                    } else if now() - verified_at < 5000 { bail!("Too many authentication attempts."); }
                                    let assertion = validate_authenticate_params(&request["params"], &session_id)?;
                                    match verify_identity(self.account.clone(), assertion, audience.clone(), &mut cancelled).await {
                                        Ok(verified) => {
                                            let until = verified.expires_at.min(now() + IDENTITY_MS);
                                            let admission = if authenticated {
                                                self.refresh_share_guest(&session_id, &id, verified.person)
                                            } else { self.join_share_guest(&session_id, Guest { privacy:Default::default(), connection_id: id.clone(), link_id: link_id.clone(), person: verified.person, role: Role::Viewer,
                                                can_approve: false, admitted: false, verified_until: until, active: active.clone(), cancel: cancel.clone(),
                                                viewing: None, typing: false, last_write: 0, write_revision: 0 }) };
                                            match admission {
                                                Ok(admitted) => { active.store(admitted, Ordering::SeqCst); authenticated = true; verified_at = now(); verified_until = until; Ok(json!({ "admitted": admitted })) }
                                                Err(error) => Err(error),
                                            }
                                        }
                                        Err(_) => Err(anyhow!("Your sign-in is no longer valid. Sign in again.")),
                                    }
                                } else {
                                    self.share_rpc(&session_id, &id, method, request.get("params").cloned().unwrap_or_else(|| json!({})))
                                };
                                let invalid_refresh = method == "session.authenticate" && result.is_err();
                                let response = match result {
                                    Ok(value) => json!({ "id": request["id"], "ok": true, "result": value }),
                                    Err(error) => json!({ "id": request["id"], "ok": false, "error": { "code": "forbidden", "message": error.to_string() } }),
                                };
                                self.send_share_reply(&mut socket, &mut crypto, &session_id, &id, method, response).await?;
                                self.emit_share(&session_id);
                                if invalid_refresh { bail!("Your sign-in is no longer valid."); }
                            }
                            Message::Close(_) => break,
                            Message::Ping(bytes) => socket.send(Message::Pong(bytes)).await?,
                            Message::Pong(_) => (),
                            _ => bail!("Unsupported session frame."),
                        }
                    }
                }
            }
            Ok(())
        }.await;
        active.store(false, Ordering::SeqCst);
        sink.unlisten(listener);
        if let Some(result) = self.runtime_sharing("disconnect", json!({"sessionId":session_id,"connectionId":id})) {
            if let Err(error) = result { log::debug!("disconnect owner guest: {error:#}"); }
        } else if let Some(sessions) = self.sessions.get() {
            if let Some(share) = sessions.sharing.lock().unwrap().sessions.get_mut(&session_id) { share.disconnect(&id, now()); }
        }
        self.emit_share(&session_id);
        let _ = socket.close(None).await;
        result
    }

    // An RPC result can remain buffered after owner-side removal completes.
    // Revalidate this exact connection before handing successful data to the
    // transport. This cannot retract bytes already handed to the socket, and
    // must never retry the original operation on reconnect.
    async fn send_share_reply<S>(&self, socket: &mut WebSocketStream<S>, crypto: &mut E2eeSession,
        session: &str, connection: &str, method: &str, mut response: Value) -> Result<()>
    where S: AsyncRead + AsyncWrite + Unpin {
        if response["ok"] == true {
            let status = self.guest_status(session, connection)?;
            let admitted = status["admitted"].as_bool().unwrap_or(false);
            match method {
                // Pending approval is a valid authentication outcome, but a
                // previously admitted authentication must not survive removal.
                "session.authenticate" if response["result"]["admitted"] == false => (),
                "session.status" => response["result"] = status,
                _ if !admitted => bail!("Access ended before the reply was delivered."),
                _ => (),
            }
        }
        super::send_encrypted_text(socket, crypto, &response.to_string()).await
    }

    fn join_share_guest(&self, session: &str, guest: Guest) -> Result<bool> {
        if let Some(result) = self.runtime_sharing("join", json!({"sessionId":session,"connectionId":guest.connection_id,"linkId":guest.link_id,"person":guest.person})) {
            return Ok(result?["admitted"].as_bool().unwrap_or(false));
        }
        manager(self)?.sharing.lock().unwrap().sessions.get_mut(session).context("Sharing ended.")?.join(guest, now())
    }

    fn refresh_share_guest(&self, session: &str, connection: &str, person: local_sharing::Person) -> Result<bool> {
        if let Some(result) = self.runtime_sharing("refresh", json!({"sessionId":session,"connectionId":connection,"person":person})) {
            return Ok(result?["admitted"].as_bool().unwrap_or(false));
        }
        let mut sharing = manager(self)?.sharing.lock().unwrap();
        let share = sharing.sessions.get_mut(session).context("Access ended.")?;
        share.refresh_identity(connection, person, now())?;
        Ok(share.guests[connection].admitted)
    }

    fn guest_status(&self, session: &str, connection: &str) -> Result<Value> {
        if let Some(result) = self.runtime_sharing("guest", json!({"sessionId":session,"connectionId":connection,"method":"session.status","params":{"sessionId":session}})) { return result; }
        local_sharing::runtime::guest_status(manager(self)?, None, session, connection)
    }

    pub(crate) fn share_rpc(&self, session: &str, connection: &str, method: &str, params: Value) -> Result<Value> {
        crate::data_privacy::require_network()?;
        if let Some(result) = self.runtime_sharing("guest", json!({"sessionId":session,"connectionId":connection,"method":method,"params":params})) { return result; }
        local_sharing::runtime::request(manager(self)?, None, session, connection, method, params)
    }

    pub(crate) fn drain_share_queue(&self, session: &str) -> Result<()> {
        if let Some(result) = self.runtime_sharing("drain", json!({"sessionId":session})) { return result.map(|_| ()); }
        local_sharing::runtime::drain_queue(manager(self)?, None, session)
    }

}

/// Validate `session.authenticate` params: accept only a scoped, short-lived
/// `assertion` bound to `session`, and explicitly reject raw `accessToken`s.
fn validate_authenticate_params(params: &Value, session: &str) -> Result<String> {
    let Some(map) = params.as_object() else {
        bail!("The request is outside this session's scope.");
    };
    if map.contains_key("accessToken") {
        bail!("Raw account access tokens are not accepted; send a scoped guest assertion.");
    }
    if params["sessionId"].as_str() != Some(session)
        || !map.keys().all(|k| matches!(k.as_str(), "sessionId" | "assertion"))
    {
        bail!("The request is outside this session's scope.");
    }
    let assertion = params["assertion"]
        .as_str()
        .filter(|a| !a.is_empty() && a.len() <= super::cloud::MAX_GUEST_ASSERTION_LEN)
        .context("Sign in to join.")?;
    Ok(assertion.to_string())
}

async fn verify_identity(
    account: Arc<crate::account::AccountManager>,
    assertion: String,
    audience: super::cloud::GuestAssertionAudience,
    cancelled: &mut mpsc::UnboundedReceiver<()>,
) -> Result<super::cloud::VerifiedGuest> {
    tokio::select! {
        _ = cancelled.recv() => bail!("Access ended."),
        result = tokio::task::spawn_blocking(move || {
            let host_context = account.context().context("Sign in to share this session.")?;
            super::cloud::verify_guest_assertion(&host_context, &assertion, &audience)
        }) => result?,
    }
}


/// What a share does with the window's direct listener (PRO-487). The
/// listen setting may open no port here ("Relay only", or no address of the
/// chosen kind): a relay share does not need one, a local-network-only share
/// does. Any other failure is the firewall's or the port's.
fn share_listener(listener: std::io::Result<()>, direct_only: bool) -> Result<()> {
    match listener {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AddrNotAvailable => {
            if direct_only {
                bail!("{}", crate::platform_profile::localize("This Mac listens on no local network address (Settings → Updates and devices → Machines and SSH → Where this Mac listens). Choose Local network there, or share through the relay."));
            }
            Ok(())
        }
        Err(error) => Err(anyhow::Error::new(error).context("Local network access is unavailable. Allow TerminalX in the firewall and retry.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PRO-487 review: under "Relay only" (nothing bound) a relay share goes
    /// on; only a local-network-only share is refused, naming the setting.
    #[test]
    fn a_relay_share_needs_no_direct_listener() {
        let nothing_bound = || Err(std::io::Error::from(std::io::ErrorKind::AddrNotAvailable));
        share_listener(nothing_bound(), false).expect("a relay share goes on with no port open");
        let refused = share_listener(nothing_bound(), true).unwrap_err().to_string();
        assert!(refused.contains(&crate::platform_profile::localize("Where this Mac listens")) && !refused.contains("firewall"), "{refused}");
        share_listener(Ok(()), true).unwrap();
        let blocked = share_listener(Err(std::io::ErrorKind::PermissionDenied.into()), false).unwrap_err().to_string();
        assert!(blocked.contains("firewall"), "another failure is still the firewall's: {blocked}");
    }

    #[cfg(unix)]
    #[test]
    fn delayed_sensitive_reply_is_not_sent_after_guest_removal() {
        use std::os::unix::process::CommandExt;
        let root = tempfile::tempdir().unwrap();
        let log = std::fs::File::create(root.path().join("adapter.log")).unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "pairing::sharing::tests::delayed_reply_child_fixture", "--nocapture"])
            .env("TERMINALX_TEST_SHARING_REPLY_ADAPTER", "1")
            .env("TERMINALX_HOME", root.path().join("store"))
            .env("CLAUDE_CONFIG_DIR", root.path().join("claude"))
            .stdin(std::process::Stdio::null()).stdout(log.try_clone().unwrap()).stderr(log)
            .process_group(0).spawn().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let result = loop {
            if let Some(status) = child.try_wait().unwrap() { break status; }
            if std::time::Instant::now() >= deadline {
                // SAFETY: this is the private process group just created for
                // this fixture, including its disposable runtime owner.
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL); }
                child.wait().unwrap();
                panic!("sharing reply fixture exceeded its process deadline: {}", std::fs::read_to_string(root.path().join("adapter.log")).unwrap());
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        };
        assert!(result.success(), "{}", std::fs::read_to_string(root.path().join("adapter.log")).unwrap());
    }

    #[tokio::test]
    async fn delayed_reply_child_fixture() {
        if std::env::var("TERMINALX_TEST_SHARING_REPLY_ADAPTER").as_deref() != Ok("1") { return; }
        use super::super::{crypto::{begin_e2ee_session, E2eeClientHandshake, HostKeypair}, pairing_websocket_config};
        use tokio_tungstenite::tungstenite::protocol::Role as SocketRole;
        let _home = store::temp_home();
        let root = store::root().unwrap();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id":"shared", "projectPath":root,"cwd":root,"title":"sharing reply",
            "created":index::now(),"modified":index::now(),"tabs":[] })).unwrap();
        index::save(&[entry]).unwrap();
        struct Child(std::process::Child);
        impl Drop for Child { fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); } }
        let log = std::fs::File::create(root.join("owner.log")).unwrap();
        let mut child = Child(std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "serve::tests::sharing_reply_owner_fixture", "--nocapture"])
            .env("TERMINALX_TEST_SHARING_REPLY_OWNER", &root)
            .env("TERMINALX_HOME", &root).env("CLAUDE_CONFIG_DIR", root.join("claude"))
            .stdin(std::process::Stdio::null()).stdout(log.try_clone().unwrap()).stderr(log).spawn().unwrap());
        let until = std::time::Instant::now() + std::time::Duration::from_secs(15);
        let client = loop {
            if let Ok(client) = crate::local_runtime::client::Client::connect(&root) { break client; }
            assert!(child.0.try_wait().unwrap().is_none(), "owner exited: {}", std::fs::read_to_string(root.join("owner.log")).unwrap());
            assert!(std::time::Instant::now() < until, "owner startup deadline");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        };
        let runtime = Arc::new(crate::local_runtime::desktop::Desktop::connect(client,
            Arc::new(crate::sink::BroadcastSink::new(256))).unwrap());
        let account = Arc::new(crate::account::AccountManager::default());
        account.set_context_for_test(Some(crate::account::AccountContext {
            access_token:"fixture".into(),user_id:"host".into(),email:"host@example.invalid".into(),
            display_name:"Host".into(),profile_id:"profile".into(),organization_id:"org".into(),
            relay_entitled:true,generation:1 }));
        let pairing = Arc::new(PairingManager::new(account));
        pairing.attach_runtime(runtime.clone());
        let expiry = now() + 60_000;
        pairing.runtime_sharing("create", json!({"sessionId":"shared","linkId":"link",
            "url":"https://terminalx.ai/join#fixture","tokenHash":"fixture-hash","credentialExpiresAt":expiry,"directOnly":true,
            "host":{"userId":"host","displayName":"Host","email":"host@example.invalid","organizationIds":["org"]},
            "settings":{"audience":"anyone","role":"viewer","people":[],"expiresAt":expiry,
                "approveEachPerson":true,"canApprove":false,"maximumPeople":4,"singleUse":false}})).unwrap().unwrap();
        pairing.runtime_sharing("join", json!({"sessionId":"shared","linkId":"link","connectionId":"connection",
            "person":{"userId":"alice","displayName":"Alice","email":"alice@example.invalid","emailVerified":true,"organizationIds":[]}})).unwrap().unwrap();
        let key = HostKeypair::from_secret([7; 32]);
        let handshake = E2eeClientHandshake::new(&key.public_key_b64(), "direct", None).unwrap();
        let (ready, mut crypto) = begin_e2ee_session(&key, handshake.hello().clone(), "direct", None).unwrap();
        let mut guest_crypto = handshake.accept_ready(&serde_json::to_string(&ready).unwrap()).unwrap();
        let (host_io, guest_io) = tokio::io::duplex(64 * 1024);
        let mut host = WebSocketStream::from_raw_socket(host_io, SocketRole::Server, Some(pairing_websocket_config())).await;
        let mut guest = WebSocketStream::from_raw_socket(guest_io, SocketRole::Client, Some(pairing_websocket_config())).await;
        // Pending authentication must still reach the guest without exposing
        // session data; approval is checked afresh on subsequent replies.
        let pending = json!({"id":"auth", "ok":true,"result":{"admitted":false}});
        pairing.send_share_reply(&mut host, &mut crypto, "shared", "connection", "session.authenticate", pending.clone()).await.unwrap();
        let frame = tokio::time::timeout(std::time::Duration::from_secs(1), guest.next()).await.unwrap().unwrap().unwrap().into_text().unwrap();
        let plain = guest_crypto.open(&super::super::decode_canonical_base64(&frame).unwrap(), PayloadKind::Text).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&plain).unwrap(), pending);
        pairing.runtime_sharing("approve", json!({"sessionId":"shared","linkId":"link","userId":"alice","allow":true})).unwrap().unwrap();
        pairing.share_rpc("shared", "connection", "chat.post", json!({"sessionId":"shared", "text":"private note"})).unwrap();
        // The real authoritative read has completed, but its response has not
        // entered the encrypted transport. Removal completes on another thread
        // before the barrier allows adapter delivery to proceed.
        let value = pairing.share_rpc("shared", "connection", "chat.list", json!({"sessionId":"shared"})).unwrap();
        assert!(value.to_string().contains("private note"));
        let live = json!({"id":"live", "ok":true,"result":value});
        pairing.send_share_reply(&mut host, &mut crypto, "shared", "connection", "chat.list", live.clone()).await.unwrap();
        let frame = tokio::time::timeout(std::time::Duration::from_secs(1), guest.next()).await.unwrap().unwrap().unwrap().into_text().unwrap();
        let plain = guest_crypto.open(&super::super::decode_canonical_base64(&frame).unwrap(), PayloadKind::Text).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&plain).unwrap(), live);
        let value = pairing.share_rpc("shared", "connection", "chat.list", json!({"sessionId":"shared"})).unwrap();
        let (release, released) = tokio::sync::oneshot::channel();
        let removing = pairing.clone();
        let removal = std::thread::spawn(move || {
            removing.runtime_sharing("remove", json!({"sessionId":"shared","linkId":"link","userId":"alice"})).unwrap().unwrap();
            release.send(()).unwrap();
        });
        released.await.unwrap();
        removal.join().unwrap();
        let response = json!({"id":"read", "ok":true, "result":value});
        assert!(pairing.send_share_reply(&mut host, &mut crypto, "shared", "connection", "chat.list", response).await.is_err());
        drop(host);
        let frame = tokio::time::timeout(std::time::Duration::from_secs(1), guest.next()).await.unwrap();
        assert!(!matches!(frame, Some(Ok(Message::Text(_)))), "revoked data crossed the guest socket");
        runtime.stop_all().unwrap();
    }

    #[test]
    fn scoped_router_resolves_only_public_tabs_and_enforces_roles_on_real_session_state() {
        let _home = store::temp_home();
        let entries: Vec<index::SessionEntry> = ["shared", "private"].iter().map(|id| serde_json::from_value(json!({
            "id": id, "projectPath": "/tmp", "cwd": "/tmp", "title": id,
            "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": format!("{id}-tab"), "harness": "claude", "permissionMode": "default", "created": index::now() }]
        })).unwrap()).collect();
        index::save(&entries).unwrap();
        let terminals = Arc::new(crate::pty::Terminals::new());
        let sink: Arc<dyn crate::sink::EventSink> = Arc::new(crate::sink::BroadcastSink::new(256));
        #[cfg(unix)]
        for id in ["shared:shell", "private:shell"] {
            terminals
                .spawn(
                    sink.clone(),
                    id,
                    crate::pty::PaneSpec {
                        cwd: "/tmp",
                        cols: 92,
                        rows: 17,
                        command: Some("/bin/cat"),
                        env: &[],
                    },
                )
                .unwrap();
        }
        let sessions = SessionManager::new(
            sink,
            Arc::new(crate::sink::NoObserver),
            Arc::new(crate::harness::host::Host::new()),
            terminals.clone(),
            Arc::new(Default::default()),
            Arc::new(Default::default()),
            crate::hooks::prepare_control().unwrap(),
        );
        let mut share = local_sharing::tests::fixture();
        let now = now();
        share.links.get_mut("link").unwrap().settings.expires_at = now + 60_000;
        share.links.get_mut("link").unwrap().settings.role = Role::Viewer;
        let mut guest = local_sharing::tests::guest("connection", "alice");
        guest.verified_until = now + 60_000;
        share.join(guest, now).unwrap();
        sessions
            .sharing
            .lock()
            .unwrap()
            .sessions
            .insert("shared".into(), share);
        let pairing = PairingManager::new(Arc::new(crate::account::AccountManager::default()));
        pairing.attach_sessions(sessions);
        let list = pairing
            .share_rpc(
                "shared",
                "connection",
                "session.tabs.list",
                json!({ "sessionId": "shared" }),
            )
            .unwrap();
        assert_eq!(list["tabs"][0]["id"], "shared-tab");
        assert!(list.get("cwd").is_none());
        #[cfg(unix)]
        {
            let shell = list["tabs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tab| tab["kind"] == "terminal")
                .unwrap();
            let id = shell["id"].as_str().unwrap();
            assert_ne!(id, "shared:shell");
            assert!(!list.to_string().contains("private:shell"));
            let output = pairing
                .share_rpc(
                    "shared",
                    "connection",
                    "terminal.read",
                    json!({ "sessionId": "shared", "tabId": id }),
                )
                .unwrap();
            assert_eq!(output["cols"], 92);
            assert_eq!(output["rows"], 17);
            for raw in ["shared:shell", "private:shell"] {
                assert!(pairing
                    .share_rpc(
                        "shared",
                        "connection",
                        "terminal.read",
                        json!({ "sessionId": "shared", "tabId": raw })
                    )
                    .is_err());
            }
            assert!(pairing
                .share_rpc(
                    "shared",
                    "connection",
                    "session.send",
                    json!({ "sessionId": "shared", "tabId": id, "text": "touch /tmp/forbidden" })
                )
                .is_err());
            terminals.kill("shared:shell");
            terminals.kill("private:shell");
        }
        assert!(pairing
            .share_rpc(
                "shared",
                "connection",
                "session.tabs.list",
                json!({ "sessionId": "private" })
            )
            .is_err());
        assert!(pairing
            .share_rpc(
                "shared",
                "connection",
                "session.tail",
                json!({ "sessionId": "shared", "tabId": "private-tab" })
            )
            .is_err());
        for method in [
            "session.send",
            "session.queue",
            "session.steer",
            "session.stop",
            "permission.respond",
        ] {
            assert!(pairing
                .share_rpc(
                    "shared",
                    "connection",
                    method,
                    json!({ "sessionId": "shared", "tabId": "shared-tab", "text": "hello" })
                )
                .is_err());
        }
        let note = pairing
            .share_rpc(
                "shared",
                "connection",
                "chat.post",
                json!({ "sessionId": "shared", "text": "A note" }),
            )
            .unwrap();
        assert_eq!(note["author"]["userId"], "alice");
        assert!(pairing
            .share_rpc(
                "shared",
                "connection",
                "chat.post",
                json!({ "sessionId": "shared", "text": "Forged", "author": "host" })
            )
            .is_err());
        pairing.change_share("shared", "stop", json!({})).unwrap();
        assert!(pairing
            .share_rpc(
                "shared",
                "connection",
                "session.tabs.list",
                json!({ "sessionId": "shared" })
            )
            .is_err());
    }
    #[test]
    fn a_session_with_a_bypass_tab_is_shared_at_the_hosts_choice() {
        let _home = store::temp_home();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": "session", "projectPath": "/tmp", "cwd": "/tmp", "title": "Test",
            "created": index::now(), "modified": index::now(),
            "tabs": [
                { "id": "safe", "harness": "claude", "permissionMode": "default", "created": index::now() },
                { "id": "unsafe", "harness": "codex", "permissionMode": "bypassPermissions", "created": index::now() }
            ]
        })).unwrap();
        index::save(&[entry]).unwrap();
        // In Bypass, on the way into it, or in a stance with no sandbox: the host may share it.
        assert!(shareable("session").is_ok());
        index::update_tab("session", "safe", |tab| {
            tab.requested_permission_mode = Some("bypassPermissions".into());
            tab.permission_mode = "on-request, danger-full-access".into();
            Ok(())
        })
        .unwrap();
        assert!(shareable("session").is_ok());
    }
    #[test]
    fn router_rejects_other_sessions_unknown_methods_and_internal_identifiers() {
        for method in [
            "files.read",
            "sessions.summaries",
            "terminal.send",
            "terminal.resize",
            "session.setMode",
            "session.authenticate.extra",
        ] {
            assert!(validate_params(method, &json!({ "sessionId": "one" }), "one").is_err());
        }
        for params in [
            json!({"sessionId":"two", "tabId":"tab"}),
            json!({"sessionId":"one", "tabId":"tab", "ptyId":"hidden"}),
            json!({"sessionId":"one", "tabId":"tab", "path":"/tmp"}),
        ] {
            assert!(validate_params("terminal.read", &params, "one").is_err());
        }
        assert!(validate_params(
            "terminal.read",
            &json!({"sessionId":"one", "tabId":"tab"}),
            "one"
        )
        .is_ok());
        // `force` is a stop's alone, and a yes or a no.
        for force in [json!(true), json!(false)] {
            assert!(validate_params("session.stop", &json!({"sessionId":"one", "tabId":"tab", "force": force}), "one").is_ok());
        }
        assert!(validate_params("session.stop", &json!({"sessionId":"one", "tabId":"tab"}), "one").is_ok());
        assert!(validate_params("session.stop", &json!({"sessionId":"one", "tabId":"tab", "force": "yes"}), "one").is_err());
        assert!(validate_params("session.steer", &json!({"sessionId":"one", "tabId":"tab", "text": "now", "force": true}), "one").is_err());
    }

    #[test]
    fn authenticate_params_accept_scoped_assertion_and_reject_raw_access_token() {
        assert_eq!(
            validate_authenticate_params(&json!({"sessionId": "one", "assertion": "scoped-123"}), "one").unwrap(),
            "scoped-123"
        );
        assert!(validate_authenticate_params(&json!({"sessionId": "one", "accessToken": "master-token"}), "one").is_err());
        assert!(validate_authenticate_params(&json!({"sessionId": "one", "assertion": "scoped-123", "accessToken": "master"}), "one").is_err());
        assert!(validate_authenticate_params(&json!({"sessionId": "two", "assertion": "scoped-123"}), "one").is_err());
        assert!(validate_authenticate_params(&json!({"sessionId": "one", "assertion": ""}), "one").is_err());
    }
}
