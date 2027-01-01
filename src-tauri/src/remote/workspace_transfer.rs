//! Export a pinned branch and one visible conversation to the requesting attachment.
use super::*;
use crate::workspace_transfer_bundle::{self as bundle, BranchCommit, TransferBundle, CHUNK_BYTES};
use base64::{engine::general_purpose::STANDARD, Engine as _};

const EXPORT_TTL: Duration = Duration::from_secs(180);
const EXPORT_MAX_AGE: Duration = Duration::from_secs(15 * 60);
const MAX_EXPORTS: usize = 4;
const MAX_TRANSCRIPT_BYTES: usize = 4 * 1024 * 1024;

pub(super) struct Export {
    id: String,
    request: uuid::Uuid,
    manifest: Value,
    session: String,
    tab: String,
    generation: u64,
    stamp: Option<collab::v2::Stamp>,
    expires: Instant,
    hard_expires: Instant,
    bundle: Option<TransferBundle>,
    transcript: Vec<u8>,
}

impl WorkspaceRpc {
    pub(super) fn is_cloud_transfer_runtime(&self) -> bool {
        !self.is_machine()
            && self
                .agents
                .get()
                .is_some_and(|agents| agents.identity.is_some())
    }

    fn transfer_authorize(&self, peer: &Peer) -> Result<(), RpcError> {
        if !self.is_cloud_transfer_runtime()
            || !self.collab.known()
            || peer.hung_up()
            || peer.user_id.is_none()
            || !self.may_use_ports(peer)
        {
            return Err(RpcError::forbidden(
                "Workspace export needs current management access",
            ));
        }
        Ok(())
    }

    pub(super) fn workspace_transfer(
        self: &Arc<Self>,
        peer: &Arc<Peer>,
        method: &str,
        params: &Value,
    ) -> Result<Value, RpcError> {
        self.transfer_authorize(peer)?;
        let session = required_str(params, "sessionId")?;
        let tab = self.visible_tab(peer, params)?;
        match method {
            "transfer.open" => {
                let request = uuid::Uuid::parse_str(required_str(params, "requestId")?)
                    .map_err(|_| RpcError::invalid("Invalid export request ID"))?;
                self.open_transfer(peer, session, &tab.tab_id, request)
            }
            "transfer.preview" => self.preview_transfer(peer, session, &tab.tab_id),
            "transfer.read" | "transfer.close" => {
                let token = required_str(params, "transferId")?;
                let _admission = self.collab.enter_admission();
                self.transfer_authorize(peer)?;
                self.visible_tab(peer, params)?;
                let stamp = self
                    .collab
                    .runtime_policy
                    .stamp_for_peer(peer.user_id.as_deref().unwrap_or(""), peer);
                let mut transfers = self.transfers.lock().unwrap();
                transfers.retain(|_, entry| entry.expires > Instant::now());
                let entry = transfers
                    .get_mut(&peer.id())
                    .filter(|entry| {
                        entry.id == token
                            && entry.session == session
                            && entry.tab == tab.tab_id
                            && entry.generation == self.generation()
                            && entry.stamp == stamp
                    })
                    .ok_or_else(|| RpcError::not_found("This export has expired"))?;
                if method == "transfer.close" {
                    transfers.remove(&peer.id());
                    return Ok(json!({}));
                }
                let offset = params
                    .get("offset")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| RpcError::invalid("A transfer offset is required"))?;
                let bytes = match required_str(params, "part")? {
                    "bundle" => entry
                        .bundle
                        .as_ref()
                        .ok_or_else(|| RpcError::invalid("This transfer needs no bundle"))?
                        .read_chunk(offset)
                        .map_err(RpcError::internal)?,
                    "transcript" => {
                        let start = usize::try_from(offset)
                            .ok()
                            .filter(|offset| *offset <= entry.transcript.len())
                            .ok_or_else(|| RpcError::invalid("Offset is outside the transcript"))?;
                        entry.transcript
                            [start..entry.transcript.len().min(start + CHUNK_BYTES as usize)]
                            .to_vec()
                    }
                    _ => return Err(RpcError::invalid("Unknown transfer part")),
                };
                if !bytes.is_empty() {
                    entry.expires = renew_expiry(Instant::now(), entry.hard_expires);
                }
                Ok(json!({ "offset": offset, "data": STANDARD.encode(bytes) }))
            }
            _ => Err(RpcError::new("method_not_found", "Unknown transfer method")),
        }
    }

    /// What would move, read without preparing an export: the branch, how
    /// many commits move and whether they have a remote base, the messages
    /// and the uncommitted files that stay behind.
    fn preview_transfer(
        &self,
        peer: &Arc<Peer>,
        session_id: &str,
        tab_id: &str,
    ) -> Result<Value, RpcError> {
        // Same checks as an export, before any Git or log reading, and one
        // preview or export prepared at a time.
        self.transfer_authorize(peer)?;
        let session = self.visible_session(peer, session_id)?;
        let tab = session
            .tabs
            .iter()
            .find(|tab| tab.id == tab_id)
            .ok_or_else(|| RpcError::not_found("No such conversation"))?;
        let (_, checkout) = self.session_checkout(&session)?;
        if session.worktree_removed
            || crate::paths::canonicalize(&session.cwd).ok().as_ref() != Some(&checkout)
        {
            return Err(RpcError::invalid("The session checkout is unavailable"));
        }
        let _preparing = self.transfer_preparing.try_lock().map_err(|_| {
            RpcError::new("backpressure", "Another workspace export is being prepared")
        })?;
        let branch = bundle::git(&checkout, &["symbolic-ref", "--quiet", "--short", "HEAD"])
            .map_err(RpcError::internal)?;
        let head = bundle::git(&checkout, &["rev-parse", "--verify", "HEAD"])
            .map_err(RpcError::internal)?;
        let pin = BranchCommit::new(branch.trim(), head.trim()).map_err(RpcError::internal)?;
        let preview = bundle::preview(&checkout, &pin).map_err(RpcError::internal)?;
        let log = crate::store::log_path(session_id, tab_id).map_err(RpcError::internal)?;
        // A conversation over the limit is reported by the move itself.
        let messages = bundle::transcript_file(&log, MAX_TRANSCRIPT_BYTES)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Vec<Value>>(&bytes).ok())
            .map(|messages| messages.len());
        let _admission = self.collab.enter_admission();
        self.transfer_authorize(peer)?;
        self.visible_session(peer, session_id)?;
        // What the move leaves behind: the session's other agent tabs and
        // any notes on its tabs.
        let other_tabs = session.tabs.len().saturating_sub(1);
        let notes = session
            .tabs
            .iter()
            .any(|tab| !self.collab.notes(&tab.id, None, 1).0.is_empty());
        Ok(json!({
            "branch": pin.branch(), "commit": pin.commit(), "commits": preview.commits,
            "hasRemoteBase": preview.has_remote_base, "uncommittedFiles": preview.uncommitted_files,
            "messages": messages, "harness": tab.harness, "title": session.title,
            "otherTabs": other_tabs, "notes": notes,
        }))
    }

    fn open_transfer(
        self: &Arc<Self>,
        peer: &Arc<Peer>,
        session_id: &str,
        tab_id: &str,
        request: uuid::Uuid,
    ) -> Result<Value, RpcError> {
        let session = self.visible_session(peer, session_id)?;
        let tab = session
            .tabs
            .iter()
            .find(|tab| tab.id == tab_id)
            .ok_or_else(|| RpcError::not_found("No such conversation"))?;
        let (_, checkout) = self.session_checkout(&session)?;
        if session.worktree_removed
            || crate::paths::canonicalize(&session.cwd).ok().as_ref() != Some(&checkout)
        {
            return Err(RpcError::invalid("The session checkout is unavailable"));
        }
        let generation = self.generation();
        let permit = self
            .collab
            .runtime_policy
            .stamp_for_peer(peer.user_id.as_deref().unwrap_or(""), peer);
        let still_allowed = || {
            self.transfer_authorize(peer)?;
            if self.generation() != generation
                || self
                    .collab
                    .runtime_policy
                    .stamp_for_peer(peer.user_id.as_deref().unwrap_or(""), peer)
                    != permit
            {
                return Err(RpcError::forbidden("The workspace attachment changed"));
            }
            self.visible_session(peer, session_id)?
                .tabs
                .iter()
                .any(|tab| tab.id == tab_id)
                .then_some(())
                .ok_or_else(|| RpcError::not_found("No such conversation"))
        };
        let _preparing = self.transfer_preparing.try_lock().map_err(|_| {
            RpcError::new("backpressure", "Another workspace export is being prepared")
        })?;
        {
            let mut transfers = self.transfers.lock().unwrap();
            transfers.retain(|_, entry| entry.expires > Instant::now());
            if let Some(entry) = transfers
                .get(&peer.id())
                .filter(|entry| entry.request == request)
            {
                still_allowed()?;
                if entry.session != session_id
                    || entry.tab != tab_id
                    || entry.generation != generation
                    || entry.stamp != permit
                {
                    return Err(RpcError::forbidden("The workspace export scope changed"));
                }
                return Ok(entry.manifest.clone());
            }
            if transfers.len() >= MAX_EXPORTS && !transfers.contains_key(&peer.id()) {
                return Err(RpcError::new("backpressure", "Too many workspace exports"));
            }
        }
        let branch = bundle::git(&checkout, &["symbolic-ref", "--quiet", "--short", "HEAD"])
            .map_err(RpcError::internal)?;
        let head = bundle::git(&checkout, &["rev-parse", "--verify", "HEAD"])
            .map_err(RpcError::internal)?;
        let pin = BranchCommit::new(branch.trim(), head.trim()).map_err(RpcError::internal)?;
        let log = crate::store::log_path(session_id, tab_id).map_err(RpcError::internal)?;
        crate::store::unsaved::save_log(&log).map_err(RpcError::internal)?;
        let transcript = bundle::transcript_file(&log, MAX_TRANSCRIPT_BYTES).map_err(|error| {
            if error.is::<bundle::TransferTooLarge>() {
                RpcError::new(
                    "transfer_too_large",
                    "This conversation is too large to transfer",
                )
            } else {
                RpcError::internal(error)
            }
        })?;
        still_allowed()?;
        let bundle = bundle::export(&checkout, &pin).map_err(|error| {
            if error.is::<bundle::TransferTooLarge>() {
                RpcError::new("transfer_too_large", "This Git history is too large to transfer")
            } else {
                RpcError::internal(error)
            }
        })?;
        if bundle
            .as_ref()
            .is_some_and(|bundle| bundle.size() > bundle::MAX_BUNDLE_BYTES)
        {
            return Err(RpcError::new(
                "transfer_too_large",
                "This Git bundle is too large to transfer",
            ));
        }
        let _admission = self.collab.enter_admission();
        still_allowed()?;
        let id = uuid::Uuid::new_v4().to_string();
        let result = json!({
            "transferId": id, "branch": pin.branch(), "commit": pin.commit(),
            "bundleBytes": bundle.as_ref().map(TransferBundle::size),
            "transcriptBytes": transcript.len(), "harness": tab.harness, "title": session.title,
        });
        let created = Instant::now();
        self.transfers.lock().unwrap().insert(
            peer.id(),
            Export {
                id: id.clone(),
                request,
                manifest: result.clone(),
                session: session_id.into(),
                tab: tab_id.into(),
                generation,
                stamp: permit,
                expires: created + EXPORT_TTL,
                hard_expires: created + EXPORT_MAX_AGE,
                bundle,
                transcript,
            },
        );
        self.schedule_export_expiry(peer.id(), id, created + EXPORT_TTL);
        Ok(result)
    }

    fn schedule_export_expiry(self: &Arc<Self>, peer: u64, id: String, mut deadline: Instant) {
        let rpc = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)).await;
                let Some(rpc) = rpc.upgrade() else { return };
                let mut transfers = rpc.transfers.lock().unwrap();
                let Some(entry) = transfers.get(&peer).filter(|entry| entry.id == id) else {
                    return;
                };
                if entry.expires <= Instant::now() {
                    transfers.remove(&peer);
                    return;
                }
                deadline = entry.expires;
            }
        });
    }
}

fn renew_expiry(now: Instant, hard_expires: Instant) -> Instant {
    (now + EXPORT_TTL).min(hard_expires)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn expired_exports_are_reclaimed_without_an_rpc() {
        let directory = tempfile::tempdir().unwrap();
        let server = WorkspaceRpc::new(
            directory.path(),
            1,
            Arc::new(crate::sink::BroadcastSink::new(8)),
            Arc::new(Terminals::new()),
            None,
        )
        .unwrap();
        let expires = Instant::now() + Duration::from_millis(25);
        server.transfers.lock().unwrap().insert(
            1,
            Export {
                id: "expiry-test".into(),
                request: uuid::Uuid::new_v4(),
                manifest: Value::Null,
                session: "session".into(),
                tab: "tab".into(),
                generation: 1,
                stamp: None,
                expires,
                hard_expires: expires,
                bundle: None,
                transcript: vec![],
            },
        );
        server.schedule_export_expiry(1, "expiry-test".into(), expires);
        tokio::time::timeout(Duration::from_secs(3), async {
            while !server.transfers.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[test]
    fn a_read_renews_the_idle_deadline_only_to_the_hard_limit() {
        let now = Instant::now();
        let end = now + EXPORT_MAX_AGE;
        assert_eq!(renew_expiry(now, end), now + EXPORT_TTL);
        assert_eq!(renew_expiry(end - Duration::from_secs(1), end), end);
    }
}
