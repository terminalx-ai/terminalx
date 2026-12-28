//! Native desktop client for Grok Build Cloud Agents (`cloud.agents.grok-build.v1`).
//!
//! All calls target `/v1/desktop/orgs/:orgId/cloud-agent-providers/...` on the
//! TerminalX account service with the signed-in desktop access token. Provider
//! API keys are captured in a native secure dialog and never cross into the
//! WebView. Only allowlisted error codes are forwarded to the UI.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;
use zeroize::Zeroizing;

use crate::account::{AccountContext, AccountManager};

/// Capability flag advertised by `terminalx-server` when Grok Build Cloud
/// Agents routes are mounted.
pub const CAPABILITY: &str = "cloud.agents.grok-build.v1";

/// Tauri event name carrying live SSE chunks from a Grok Build run stream.
pub const STREAM_EVENT: &str = "grok_build_stream";

pub const DISCLOSURE_VERSION: &str = "cloud-provider-connections-2026-08-13";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const RESPONSE_LIMIT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_RETRY_AFTER_SECONDS: u64 = 60 * 60;
const MAX_SSE_LINE_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildError {
    pub code: String,
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_seconds: Option<u64>,
    #[serde(default)]
    pub retry_with_same_idempotency_key: bool,
}

impl GrokBuildError {
    pub fn local(code: &str) -> Self {
        Self {
            code: code.to_string(),
            status: None,
            retry_after_seconds: None,
            retry_with_same_idempotency_key: false,
        }
    }

    pub fn task_failed(retry_same_key: bool) -> Self {
        Self {
            code: "cloud_provider_unavailable".to_string(),
            status: None,
            retry_after_seconds: None,
            retry_with_same_idempotency_key: retry_same_key,
        }
    }
}

fn known_error_code(code: &str) -> bool {
    matches!(
        code,
        "invalid_access_token"
            | "unauthorized"
            | "access_revoked"
            | "organization_admin_required"
            | "cloud_provider_permission_denied"
            | "grok_build_platform_unavailable"
            | "cloud_workspace_not_found"
            | "grok_build_agent_not_found"
            | "grok_build_run_not_found"
            | "grok_build_artifact_not_found"
            | "cloud_provider_connection_required"
            | "cloud_provider_connection_attention_required"
            | "idempotency_key_reused"
            | "grok_build_launch_in_progress"
            | "grok_build_agent_busy"
            | "grok_build_agent_archived"
            | "grok_build_run_not_cancellable"
            | "grok_build_environment_conflict"
            | "cloud_provider_operation_in_progress"
            | "grok_build_stream_expired"
            | "cloud_workspace_request_invalid"
            | "cloud_provider_credential_invalid"
            | "grok_build_model_invalid"
            | "grok_build_repository_not_accessible"
            | "grok_build_branch_unsupported"
            | "cloud_provider_rate_limited"
            | "cloud_provider_invalid_response"
            | "cloud_provider_billing_required"
            | "cloud_provider_unavailable"
            | "sso_required"
            | "sso_reauth_required"
            | "sso_session_expired"
    )
}

#[derive(Deserialize)]
struct ErrorEnvelope {
    error: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildCredentialField {
    pub name: String,
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub help_url: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildPlatformDescriptor {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub beta: bool,
    #[serde(default)]
    pub branch_selection: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildProviderCapabilities {
    #[serde(default)]
    pub follow_up: bool,
    #[serde(default)]
    pub cancel: bool,
    #[serde(default)]
    pub archive: bool,
    #[serde(default)]
    pub stream: bool,
    #[serde(default)]
    pub artifacts: bool,
    #[serde(default)]
    pub auto_create_pr: bool,
    #[serde(default)]
    pub web_desktop: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildProviderConnection {
    pub state: String,
    pub connected_at: i64,
    #[serde(default)]
    pub last_validated_at: Option<i64>,
    pub credential_fingerprint: String,
    #[serde(default)]
    pub key_name: Option<String>,
    #[serde(default)]
    pub key_owner: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildProviderSummary {
    pub id: String,
    pub display_name: String,
    pub kind: String,
    pub availability: String,
    pub can_manage: bool,
    #[serde(default)]
    pub connection: Option<GrokBuildProviderConnection>,
    #[serde(default)]
    pub credential_fields: Vec<GrokBuildCredentialField>,
    #[serde(default)]
    pub platforms: Vec<GrokBuildPlatformDescriptor>,
    pub capabilities: GrokBuildProviderCapabilities,
    pub web_url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildProviderListResponse {
    pub providers: Vec<GrokBuildProviderSummary>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildDisclosureInput {
    pub version: String,
    pub provider_billing_accepted: bool,
    pub organization_use_accepted: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildModel {
    pub id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildModelsResponse {
    pub models: Vec<GrokBuildModel>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildManagedEnvironment {
    pub repository: String,
    pub platform: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildEnvironment {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub owner: String,
    #[serde(default)]
    pub repositories: Vec<String>,
    #[serde(default)]
    pub managed: Option<GrokBuildManagedEnvironment>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildEnvironmentsResponse {
    #[serde(default)]
    pub platforms: Vec<GrokBuildPlatformDescriptor>,
    #[serde(default)]
    pub environments: Vec<GrokBuildEnvironment>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildEnsureEnvironmentInput {
    pub repository: String,
    pub platform: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildEnsureEnvironmentResponse {
    pub environment: GrokBuildEnvironment,
    pub created: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildAgent {
    pub id: String,
    pub provider_agent_id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub status: String,
    pub repository: String,
    #[serde(default)]
    pub branch: Option<String>,
    pub platform: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub auto_create_pr: bool,
    #[serde(default)]
    pub latest_run_id: Option<String>,
    #[serde(default)]
    pub pushed_branch: Option<String>,
    #[serde(default)]
    pub pr_url: Option<String>,
    pub web_url: String,
    #[serde(default)]
    pub launched_by: Option<String>,
    #[serde(default)]
    pub launched_by_me: bool,
    #[serde(default)]
    pub can_manage: bool,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub synced_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildRunBranch {
    pub repository: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub pr_url: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildRun {
    pub id: String,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub result: Option<String>,
    #[serde(default)]
    pub branches: Vec<GrokBuildRunBranch>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildLaunchInput {
    pub repository: String,
    pub platform: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_create_pr: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildLaunchResponse {
    pub agent: GrokBuildAgent,
    pub run: GrokBuildRun,
    pub created: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildAgentsListResponse {
    pub agents: Vec<GrokBuildAgent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildAgentDetailResponse {
    pub agent: GrokBuildAgent,
    #[serde(default)]
    pub latest_run: Option<GrokBuildRun>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildFollowUpInput {
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildFollowUpResponse {
    pub agent: GrokBuildAgent,
    pub run: GrokBuildRun,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildRunsListResponse {
    pub runs: Vec<GrokBuildRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildRunDetailResponse {
    pub run: GrokBuildRun,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildCancelResponse {
    pub agent: GrokBuildAgent,
    #[serde(default)]
    pub run: Option<GrokBuildRun>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildArchiveResponse {
    pub agent: GrokBuildAgent,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildArtifact {
    pub path: String,
    pub size_bytes: u64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildArtifactsResponse {
    pub artifacts: Vec<GrokBuildArtifact>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildArtifactDownloadResponse {
    pub url: String,
    pub expires_at: i64,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrokBuildStreamPayload {
    pub stream_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retention_seconds: Option<u64>,
    #[serde(default)]
    pub done: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<GrokBuildError>,
}

pub fn validate_disclosure(disclosure: &GrokBuildDisclosureInput) -> Result<(), GrokBuildError> {
    if disclosure.version != DISCLOSURE_VERSION
        || !disclosure.provider_billing_accepted
        || !disclosure.organization_use_accepted
    {
        return Err(GrokBuildError::local("cloud_workspace_request_invalid"));
    }
    Ok(())
}

fn validate_path_segment(value: &str) -> Result<&str, GrokBuildError> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > 160
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err(GrokBuildError::local("cloud_workspace_request_invalid"));
    }
    Ok(trimmed)
}

fn validate_idempotency_key(value: &str) -> Result<&str, GrokBuildError> {
    if value.is_empty()
        || value.len() > 128
        || !value.bytes().all(|b| (0x21..=0x7e).contains(&b))
    {
        return Err(GrokBuildError::local("cloud_workspace_request_invalid"));
    }
    Ok(value)
}

pub struct GrokBuildService {
    account: Arc<AccountManager>,
    api_base_override: Option<String>,
    active_streams: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl GrokBuildService {
    pub fn new(account: Arc<AccountManager>) -> Self {
        Self {
            account,
            api_base_override: None,
            active_streams: Mutex::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    fn with_base_url(account: Arc<AccountManager>, base_url: String) -> Self {
        Self {
            account,
            api_base_override: Some(base_url),
            active_streams: Mutex::new(HashMap::new()),
        }
    }

    fn base_url(&self) -> Result<Url, GrokBuildError> {
        let raw = self
            .api_base_override
            .clone()
            .unwrap_or_else(crate::account::api_base_url);
        Url::parse(&raw).map_err(|_| GrokBuildError::local("cloud_provider_unavailable"))
    }

    fn resolve_context(&self, org_id: Option<&str>) -> Result<AccountContext, GrokBuildError> {
        let resolved_org = match org_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(explicit) => explicit.to_string(),
            None => self
                .account
                .context()
                .ok_or_else(|| GrokBuildError::local("invalid_access_token"))?
                .organization_id,
        };
        let (ctx, _) = self
            .account
            .context_in(&resolved_org)
            .map_err(GrokBuildError::local)?;
        Ok(ctx)
    }

    /// Returns the resolved organization id so the native secret dialog can
    /// display the organization name before prompting the user.
    pub(crate) fn authorize_connect(&self, org_id: Option<&str>) -> Result<AccountContext, GrokBuildError> {
        self.resolve_context(org_id)
    }

    fn url(&self, org_id: &str, segments: &[&str], query: &[(&str, &str)]) -> Result<Url, GrokBuildError> {
        let org_id = validate_path_segment(org_id)?;
        let mut url = self.base_url()?;
        {
            let mut path = url
                .path_segments_mut()
                .map_err(|_| GrokBuildError::local("cloud_provider_unavailable"))?;
            path.extend(["v1", "desktop", "orgs", org_id, "cloud-agent-providers"]);
            for segment in segments {
                path.push(segment);
            }
        }
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (k, v) in query {
                pairs.append_pair(k, v);
            }
        }
        Ok(url)
    }

    fn http_agent(&self, timeout: Duration) -> ureq::Agent {
        crate::data_privacy::http_agent()
            .timeout(timeout)
            .redirects(0)
            .build()
    }

    fn parse_retry_after(header: Option<&str>) -> Option<u64> {
        header
            .and_then(|value| value.trim().parse::<u64>().ok())
            .map(|secs| secs.min(MAX_RETRY_AFTER_SECONDS))
    }

    fn map_http_error(
        status: u16,
        retry_after: Option<&str>,
        body: &str,
        idempotent_launch: bool,
    ) -> GrokBuildError {
        let parsed = serde_json::from_str::<ErrorEnvelope>(body)
            .ok()
            .map(|env| env.error)
            .filter(|code| known_error_code(code));
        let fallback = match status {
            401 => "invalid_access_token",
            403 => "cloud_provider_permission_denied",
            404 => "grok_build_agent_not_found",
            409 => "cloud_provider_connection_required",
            410 => "grok_build_stream_expired",
            422 => "cloud_workspace_request_invalid",
            429 => "cloud_provider_rate_limited",
            502 => "cloud_provider_invalid_response",
            _ => "cloud_provider_unavailable",
        };
        GrokBuildError {
            code: parsed.unwrap_or_else(|| fallback.to_string()),
            status: Some(status),
            retry_after_seconds: Self::parse_retry_after(retry_after),
            retry_with_same_idempotency_key: idempotent_launch && matches!(status, 502 | 503),
        }
    }

    fn send_json<T: DeserializeOwned>(
        &self,
        method: &str,
        url: Url,
        token: &str,
        idempotency_key: Option<&str>,
        body: Option<Value>,
    ) -> Result<T, GrokBuildError> {
        let idempotent_launch = idempotency_key.is_some();
        let mut req = self
            .http_agent(REQUEST_TIMEOUT)
            .request(method, url.as_str())
            .set("authorization", &format!("Bearer {token}"))
            .set("accept", "application/json");
        if let Some(key) = idempotency_key {
            req = req.set("idempotency-key", key);
        }
        let outcome = match body {
            Some(payload) => req
                .set("content-type", "application/json")
                .send_string(&payload.to_string()),
            None => req.call(),
        };
        match outcome {
            Ok(response) => {
                let mut buf = String::new();
                response
                    .into_reader()
                    .take(RESPONSE_LIMIT_BYTES)
                    .read_to_string(&mut buf)
                    .map_err(|_| GrokBuildError::task_failed(idempotent_launch))?;
                serde_json::from_str::<T>(&buf).map_err(|_| GrokBuildError {
                    code: "cloud_provider_invalid_response".to_string(),
                    status: None,
                    retry_after_seconds: None,
                    retry_with_same_idempotency_key: idempotent_launch,
                })
            }
            Err(ureq::Error::Status(status, response)) => {
                let retry_after = response.header("retry-after").map(str::to_string);
                let mut buf = String::new();
                let _ = response
                    .into_reader()
                    .take(64 * 1024)
                    .read_to_string(&mut buf);
                Err(Self::map_http_error(
                    status,
                    retry_after.as_deref(),
                    &buf,
                    idempotent_launch,
                ))
            }
            Err(ureq::Error::Transport(_)) => Err(GrokBuildError::task_failed(idempotent_launch)),
        }
    }

    pub fn list_providers(
        &self,
        org_id: Option<&str>,
    ) -> Result<GrokBuildProviderListResponse, GrokBuildError> {
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(&ctx.organization_id, &[], &[])?;
        self.send_json("GET", url, &ctx.access_token, None, None)
    }

    pub fn get_provider(
        &self,
        org_id: Option<&str>,
    ) -> Result<GrokBuildProviderSummary, GrokBuildError> {
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(&ctx.organization_id, &["grok-build"], &[])?;
        self.send_json("GET", url, &ctx.access_token, None, None)
    }

    pub(crate) fn connect_authorized(
        &self,
        ctx: AccountContext,
        credential: Zeroizing<String>,
        disclosure: GrokBuildDisclosureInput,
    ) -> Result<GrokBuildProviderSummary, GrokBuildError> {
        validate_disclosure(&disclosure)?;
        if credential.trim().is_empty() {
            return Err(GrokBuildError::local("cloud_provider_credential_invalid"));
        }
        let url = self.url(&ctx.organization_id, &["grok-build", "connect"], &[])?;
        let body = json!({
            "credential": credential.trim(),
            "disclosure": disclosure,
        });
        self.send_json("POST", url, &ctx.access_token, None, Some(body))
    }

    pub fn revalidate(
        &self,
        org_id: Option<&str>,
    ) -> Result<GrokBuildProviderSummary, GrokBuildError> {
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(&ctx.organization_id, &["grok-build", "revalidate"], &[])?;
        self.send_json("POST", url, &ctx.access_token, None, Some(json!({})))
    }

    pub fn disconnect(
        &self,
        org_id: Option<&str>,
    ) -> Result<GrokBuildProviderSummary, GrokBuildError> {
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(&ctx.organization_id, &["grok-build", "disconnect"], &[])?;
        self.send_json("POST", url, &ctx.access_token, None, Some(json!({})))
    }

    pub fn list_models(
        &self,
        org_id: Option<&str>,
    ) -> Result<GrokBuildModelsResponse, GrokBuildError> {
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(&ctx.organization_id, &["grok-build", "models"], &[])?;
        self.send_json("GET", url, &ctx.access_token, None, None)
    }

    pub fn list_environments(
        &self,
        org_id: Option<&str>,
        repository: Option<&str>,
    ) -> Result<GrokBuildEnvironmentsResponse, GrokBuildError> {
        let ctx = self.resolve_context(org_id)?;
        let mut query = Vec::new();
        if let Some(repo) = repository.map(str::trim).filter(|s| !s.is_empty()) {
            query.push(("repository", repo));
        }
        let url = self.url(&ctx.organization_id, &["grok-build", "environments"], &query)?;
        self.send_json("GET", url, &ctx.access_token, None, None)
    }

    pub fn ensure_environment(
        &self,
        org_id: Option<&str>,
        input: GrokBuildEnsureEnvironmentInput,
    ) -> Result<GrokBuildEnsureEnvironmentResponse, GrokBuildError> {
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(&ctx.organization_id, &["grok-build", "environments"], &[])?;
        let payload = serde_json::to_value(input)
            .map_err(|_| GrokBuildError::local("cloud_workspace_request_invalid"))?;
        self.send_json("POST", url, &ctx.access_token, None, Some(payload))
    }

    pub fn launch_agent(
        &self,
        org_id: Option<&str>,
        idempotency_key: &str,
        input: GrokBuildLaunchInput,
    ) -> Result<GrokBuildLaunchResponse, GrokBuildError> {
        let key = validate_idempotency_key(idempotency_key)?;
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(&ctx.organization_id, &["grok-build", "agents"], &[])?;
        let mut obj = serde_json::Map::new();
        obj.insert("repository".into(), Value::String(input.repository));
        obj.insert("platform".into(), Value::String(input.platform));
        obj.insert("prompt".into(), Value::String(input.prompt));
        if let Some(branch) = input.branch.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("branch".into(), Value::String(branch.to_string()));
        }
        if let Some(model) = input.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("model".into(), Value::String(model.to_string()));
        }
        if let Some(auto_create_pr) = input.auto_create_pr {
            obj.insert("autoCreatePr".into(), Value::Bool(auto_create_pr));
        }
        self.send_json(
            "POST",
            url,
            &ctx.access_token,
            Some(key),
            Some(Value::Object(obj)),
        )
    }

    pub fn list_agents(
        &self,
        org_id: Option<&str>,
        limit: Option<u32>,
        cursor: Option<&str>,
    ) -> Result<GrokBuildAgentsListResponse, GrokBuildError> {
        let ctx = self.resolve_context(org_id)?;
        let limit_str = limit.map(|v| v.to_string());
        let mut query = Vec::new();
        if let Some(ref value) = limit_str {
            query.push(("limit", value.as_str()));
        }
        if let Some(c) = cursor.map(str::trim).filter(|s| !s.is_empty()) {
            query.push(("cursor", c));
        }
        let url = self.url(&ctx.organization_id, &["grok-build", "agents"], &query)?;
        self.send_json("GET", url, &ctx.access_token, None, None)
    }

    pub fn get_agent(
        &self,
        org_id: Option<&str>,
        agent_id: &str,
    ) -> Result<GrokBuildAgentDetailResponse, GrokBuildError> {
        let agent_id = validate_path_segment(agent_id)?;
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(&ctx.organization_id, &["grok-build", "agents", agent_id], &[])?;
        self.send_json("GET", url, &ctx.access_token, None, None)
    }

    pub fn send_follow_up(
        &self,
        org_id: Option<&str>,
        agent_id: &str,
        input: GrokBuildFollowUpInput,
    ) -> Result<GrokBuildFollowUpResponse, GrokBuildError> {
        let agent_id = validate_path_segment(agent_id)?;
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(
            &ctx.organization_id,
            &["grok-build", "agents", agent_id, "runs"],
            &[],
        )?;
        let mut obj = serde_json::Map::new();
        obj.insert("prompt".into(), Value::String(input.prompt));
        if let Some(model) = input.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("model".into(), Value::String(model.to_string()));
        }
        self.send_json("POST", url, &ctx.access_token, None, Some(Value::Object(obj)))
    }

    pub fn list_runs(
        &self,
        org_id: Option<&str>,
        agent_id: &str,
        cursor: Option<&str>,
    ) -> Result<GrokBuildRunsListResponse, GrokBuildError> {
        let agent_id = validate_path_segment(agent_id)?;
        let ctx = self.resolve_context(org_id)?;
        let mut query = Vec::new();
        if let Some(c) = cursor.map(str::trim).filter(|s| !s.is_empty()) {
            query.push(("cursor", c));
        }
        let url = self.url(
            &ctx.organization_id,
            &["grok-build", "agents", agent_id, "runs"],
            &query,
        )?;
        self.send_json("GET", url, &ctx.access_token, None, None)
    }

    pub fn get_run(
        &self,
        org_id: Option<&str>,
        agent_id: &str,
        run_id: &str,
    ) -> Result<GrokBuildRunDetailResponse, GrokBuildError> {
        let agent_id = validate_path_segment(agent_id)?;
        let run_id = validate_path_segment(run_id)?;
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(
            &ctx.organization_id,
            &["grok-build", "agents", agent_id, "runs", run_id],
            &[],
        )?;
        self.send_json("GET", url, &ctx.access_token, None, None)
    }

    pub fn cancel_agent(
        &self,
        org_id: Option<&str>,
        agent_id: &str,
    ) -> Result<GrokBuildCancelResponse, GrokBuildError> {
        let agent_id = validate_path_segment(agent_id)?;
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(
            &ctx.organization_id,
            &["grok-build", "agents", agent_id, "cancel"],
            &[],
        )?;
        self.send_json("POST", url, &ctx.access_token, None, Some(json!({})))
    }

    pub fn archive_agent(
        &self,
        org_id: Option<&str>,
        agent_id: &str,
    ) -> Result<GrokBuildArchiveResponse, GrokBuildError> {
        let agent_id = validate_path_segment(agent_id)?;
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(
            &ctx.organization_id,
            &["grok-build", "agents", agent_id, "archive"],
            &[],
        )?;
        self.send_json("POST", url, &ctx.access_token, None, Some(json!({})))
    }

    pub fn list_artifacts(
        &self,
        org_id: Option<&str>,
        agent_id: &str,
    ) -> Result<GrokBuildArtifactsResponse, GrokBuildError> {
        let agent_id = validate_path_segment(agent_id)?;
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(
            &ctx.organization_id,
            &["grok-build", "agents", agent_id, "artifacts"],
            &[],
        )?;
        self.send_json("GET", url, &ctx.access_token, None, None)
    }

    pub fn download_artifact(
        &self,
        org_id: Option<&str>,
        agent_id: &str,
        path: &str,
    ) -> Result<GrokBuildArtifactDownloadResponse, GrokBuildError> {
        let agent_id = validate_path_segment(agent_id)?;
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err(GrokBuildError::local("cloud_workspace_request_invalid"));
        }
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(
            &ctx.organization_id,
            &["grok-build", "agents", agent_id, "artifacts", "download"],
            &[("path", trimmed)],
        )?;
        self.send_json("GET", url, &ctx.access_token, None, None)
    }

    pub fn stop_stream(&self, stream_id: &str) {
        if let Ok(mut guard) = self.active_streams.lock() {
            if let Some(flag) = guard.remove(stream_id) {
                flag.store(true, Ordering::SeqCst);
            }
        }
    }

    /// Open the SSE stream for a run and forward parsed frames to `emit` until
    /// the stream completes, errors, or is cancelled via `stop_stream`.
    pub fn stream_run<F>(
        &self,
        org_id: Option<&str>,
        agent_id: &str,
        run_id: &str,
        last_event_id: Option<&str>,
        stream_id: String,
        mut emit: F,
    ) -> Result<(), GrokBuildError>
    where
        F: FnMut(GrokBuildStreamPayload),
    {
        let agent_id = validate_path_segment(agent_id)?;
        let run_id = validate_path_segment(run_id)?;
        let ctx = self.resolve_context(org_id)?;
        let url = self.url(
            &ctx.organization_id,
            &["grok-build", "agents", agent_id, "runs", run_id, "stream"],
            &[],
        )?;

        let cancel = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.active_streams.lock() {
            guard.insert(stream_id.clone(), cancel.clone());
        }

        let agent = crate::data_privacy::http_agent()
            .timeout_connect(STREAM_CONNECT_TIMEOUT)
            .redirects(0)
            .build();
        let mut req = agent
            .get(url.as_str())
            .set("authorization", &format!("Bearer {}", ctx.access_token))
            .set("accept", "text/event-stream");
        if let Some(last_id) = last_event_id.map(str::trim).filter(|s| !s.is_empty()) {
            req = req.set("last-event-id", last_id);
        }

        let outcome = req.call();
        match outcome {
            Ok(response) => {
                let retention_seconds = response
                    .header("x-terminalx-stream-retention-seconds")
                    .and_then(|v| v.trim().parse::<u64>().ok());
                let mut reader = BufReader::new(response.into_reader());
                let mut line = String::new();
                let mut cur_id: Option<String> = None;
                let mut cur_event: Option<String> = None;
                let mut cur_data: Vec<String> = Vec::new();
                let mut first = true;

                while !cancel.load(Ordering::SeqCst) {
                    line.clear();
                    let read = match reader.read_line(&mut line) {
                        Ok(n) => n,
                        Err(_) => {
                            if !cancel.load(Ordering::SeqCst) {
                                emit(GrokBuildStreamPayload {
                                    stream_id: stream_id.clone(),
                                    event_id: None,
                                    event: None,
                                    data: None,
                                    retention_seconds: None,
                                    done: true,
                                    error: Some(GrokBuildError::local("cloud_provider_unavailable")),
                                });
                            }
                            break;
                        }
                    };
                    if read == 0 {
                        if !cur_data.is_empty() || cur_event.is_some() {
                            emit(GrokBuildStreamPayload {
                                stream_id: stream_id.clone(),
                                event_id: cur_id.take(),
                                event: cur_event.take().or_else(|| Some("message".to_string())),
                                data: Some(cur_data.join("\n")),
                                retention_seconds: if first { retention_seconds } else { None },
                                done: false,
                                error: None,
                            });
                            cur_data.clear();
                        }
                        emit(GrokBuildStreamPayload {
                            stream_id: stream_id.clone(),
                            event_id: None,
                            event: Some("done".to_string()),
                            data: None,
                            retention_seconds: None,
                            done: true,
                            error: None,
                        });
                        break;
                    }
                    if line.len() > MAX_SSE_LINE_BYTES {
                        continue;
                    }
                    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                    if trimmed.is_empty() {
                        if !cur_data.is_empty() || cur_event.is_some() || cur_id.is_some() {
                            let event_name = cur_event.take().unwrap_or_else(|| "message".to_string());
                            let is_done = event_name == "done";
                            emit(GrokBuildStreamPayload {
                                stream_id: stream_id.clone(),
                                event_id: cur_id.take(),
                                event: Some(event_name),
                                data: Some(cur_data.join("\n")),
                                retention_seconds: if first { retention_seconds } else { None },
                                done: is_done,
                                error: None,
                            });
                            first = false;
                            cur_data.clear();
                            if is_done {
                                break;
                            }
                        }
                        continue;
                    }
                    if trimmed.starts_with(':') {
                        continue;
                    }
                    let (field, raw_val) = match trimmed.split_once(':') {
                        Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
                        None => (trimmed, ""),
                    };
                    match field {
                        "id" => cur_id = Some(raw_val.to_string()),
                        "event" => cur_event = Some(raw_val.to_string()),
                        "data" => cur_data.push(raw_val.to_string()),
                        _ => {}
                    }
                }
                self.stop_stream(&stream_id);
                Ok(())
            }
            Err(ureq::Error::Status(status, response)) => {
                self.stop_stream(&stream_id);
                let retry_after = response.header("retry-after").map(str::to_string);
                let mut buf = String::new();
                let _ = response
                    .into_reader()
                    .take(64 * 1024)
                    .read_to_string(&mut buf);
                let err = Self::map_http_error(status, retry_after.as_deref(), &buf, false);
                emit(GrokBuildStreamPayload {
                    stream_id,
                    event_id: None,
                    event: None,
                    data: None,
                    retention_seconds: None,
                    done: true,
                    error: Some(err.clone()),
                });
                Err(err)
            }
            Err(ureq::Error::Transport(_)) => {
                self.stop_stream(&stream_id);
                let err = GrokBuildError::local("cloud_provider_unavailable");
                emit(GrokBuildStreamPayload {
                    stream_id,
                    event_id: None,
                    event: None,
                    data: None,
                    retention_seconds: None,
                    done: true,
                    error: Some(err.clone()),
                });
                Err(err)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    fn signed_in_account(org_id: &str) -> Arc<AccountManager> {
        let manager = AccountManager::default();
        manager.set_context_for_test(Some(AccountContext {
            user_id: "user_1".into(),
            profile_id: "prof_1".into(),
            organization_id: org_id.into(),
            email: "user@example.test".into(),
            display_name: "Test User".into(),
            access_token: "desktop-token-1".into(),
            generation: 1,
            relay_entitled: true,
        }));
        manager.set_memberships_for_test(&[org_id], true);
        Arc::new(manager)
    }

    fn spawn_server(
        handler: impl Fn(String, String, Vec<(String, String)>, String) -> (String, Vec<(String, String)>, String)
            + Send
            + Sync
            + 'static,
    ) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let path = parts.next().unwrap_or("").to_string();
                let mut headers = Vec::new();
                let mut content_len = 0usize;
                loop {
                    let mut h = String::new();
                    if reader.read_line(&mut h).unwrap_or(0) == 0 {
                        break;
                    }
                    let t = h.trim();
                    if t.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = t.split_once(':') {
                        let k = k.trim().to_ascii_lowercase();
                        let v = v.trim().to_string();
                        if k == "content-length" {
                            content_len = v.parse().unwrap_or(0);
                        }
                        headers.push((k, v));
                    }
                }
                let mut body_bytes = vec![0u8; content_len];
                if content_len > 0 {
                    let _ = reader.read_exact(&mut body_bytes);
                }
                let body = String::from_utf8_lossy(&body_bytes).to_string();
                let (status_line, resp_headers, resp_body) = handler(method, path, headers, body);
                let mut resp = format!("HTTP/1.1 {status_line}\r\n");
                let mut has_len = false;
                for (k, v) in resp_headers {
                    if k.eq_ignore_ascii_case("content-length") {
                        has_len = true;
                    }
                    resp.push_str(&format!("{k}: {v}\r\n"));
                }
                if !has_len {
                    resp.push_str(&format!("Content-Length: {}\r\n", resp_body.len()));
                }
                resp.push_str("Connection: close\r\n\r\n");
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.write_all(resp_body.as_bytes());
                let _ = stream.flush();
            }
        });
        format!("http://{addr}")
    }

    #[test]
    fn grok_build_client_handles_provider_connect_launch_and_artifacts() {
        let seen_requests = Arc::new(Mutex::new(Vec::<(String, String, Option<String>)>::new()));
        let seen_clone = seen_requests.clone();
        let base = spawn_server(move |method, path, headers, body| {
            let idem = headers
                .iter()
                .find(|(k, _)| k == "idempotency-key")
                .map(|(_, v)| v.clone());
            seen_clone.lock().unwrap().push((method.clone(), path.clone(), idem));
            let auth = headers
                .iter()
                .find(|(k, _)| k == "authorization")
                .map(|(_, v)| v.as_str());
            assert_eq!(auth, Some("Bearer desktop-token-1"));

            match (method.as_str(), path.as_str()) {
                ("POST", "/v1/desktop/orgs/org_1/cloud-agent-providers/grok-build/connect") => {
                    let v: Value = serde_json::from_str(&body).unwrap();
                    assert_eq!(v["credential"], "key_secret_123");
                    (
                        "200 OK".into(),
                        vec![("Content-Type".into(), "application/json".into())],
                        json!({
                            "id": "grok-build",
                            "displayName": "Grok Build",
                            "kind": "cloud-agent",
                            "availability": "available",
                            "canManage": true,
                            "connection": {
                                "state": "connected",
                                "connectedAt": 1000,
                                "lastValidatedAt": 1000,
                                "credentialFingerprint": "sha256:1a2b3c4d",
                                "keyName": "Team key",
                                "keyOwner": "service-account"
                            },
                            "credentialFields": [],
                            "platforms": [
                                { "id": "ubuntu", "label": "Ubuntu", "beta": false, "branchSelection": true },
                                { "id": "windows", "label": "Windows", "beta": true, "branchSelection": false },
                                { "id": "macos", "label": "macOS", "beta": true, "branchSelection": false }
                            ],
                            "capabilities": {
                                "followUp": true, "cancel": true, "archive": true,
                                "stream": true, "artifacts": true, "autoCreatePr": true, "webDesktop": true
                            },
                            "webUrl": "https://cursor.com/agents"
                        })
                        .to_string(),
                    )
                }
                ("POST", "/v1/desktop/orgs/org_1/cloud-agent-providers/grok-build/agents") => {
                    let v: Value = serde_json::from_str(&body).unwrap();
                    if v["platform"] == "macos" && v.get("branch").is_some() {
                        return (
                            "422 Unprocessable Entity".into(),
                            vec![("Content-Type".into(), "application/json".into())],
                            json!({ "error": "grok_build_branch_unsupported" }).to_string(),
                        );
                    }
                    (
                        "201 Created".into(),
                        vec![("Content-Type".into(), "application/json".into())],
                        json!({
                            "agent": {
                                "id": "gbagent_1",
                                "providerAgentId": "bc-111",
                                "name": "Test macOS",
                                "status": "creating",
                                "repository": "https://github.com/acme/widgets",
                                "branch": null,
                                "platform": "macos",
                                "model": "composer-2",
                                "autoCreatePr": true,
                                "latestRunId": "run-1",
                                "pushedBranch": null,
                                "prUrl": null,
                                "webUrl": "https://cursor.com/agents/bc-111",
                                "launchedBy": "user_1",
                                "launchedByMe": true,
                                "canManage": true,
                                "createdAt": 2000,
                                "updatedAt": 2000,
                                "syncedAt": 2000
                            },
                            "run": {
                                "id": "run-1",
                                "status": "creating",
                                "createdAt": 2000,
                                "updatedAt": 2000,
                                "durationMs": null,
                                "result": null,
                                "branches": []
                            },
                            "created": true
                        })
                        .to_string(),
                    )
                }
                ("GET", "/v1/desktop/orgs/org_1/cloud-agent-providers/grok-build/agents/gbagent_1/artifacts") => (
                    "200 OK".into(),
                    vec![("Content-Type".into(), "application/json".into())],
                    json!({ "artifacts": [{ "path": "recording.mp4", "sizeBytes": 4096, "updatedAt": 3000 }] }).to_string(),
                ),
                ("GET", "/v1/desktop/orgs/org_1/cloud-agent-providers/grok-build/agents/gbagent_1/runs/run-1/stream") => (
                    "200 OK".into(),
                    vec![
                        ("Content-Type".into(), "text/event-stream; charset=utf-8".into()),
                        ("X-TerminalX-Stream-Retention-Seconds".into(), "3600".into()),
                    ],
                    "id: 1\nevent: status\ndata: {\"status\":\"RUNNING\"}\n\nid: 2\nevent: assistant\ndata: {\"delta\":\"Booting macOS VM\"}\n\nevent: done\ndata: {}\n\n".into(),
                ),
                _ => (
                    "404 Not Found".into(),
                    vec![("Content-Type".into(), "application/json".into())],
                    json!({ "error": "grok_build_agent_not_found" }).to_string(),
                ),
            }
        });

        let account = signed_in_account("org_1");
        let service = GrokBuildService::with_base_url(account, base);

        let ctx = service.authorize_connect(Some("org_1")).unwrap();
        let connected = service
            .connect_authorized(
                ctx,
                Zeroizing::new("key_secret_123".into()),
                GrokBuildDisclosureInput {
                    version: DISCLOSURE_VERSION.into(),
                    provider_billing_accepted: true,
                    organization_use_accepted: true,
                },
            )
            .unwrap();
        assert_eq!(connected.availability, "available");
        assert_eq!(connected.platforms.len(), 3);

        let refused = service
            .launch_agent(
                Some("org_1"),
                "idem-bad",
                GrokBuildLaunchInput {
                    repository: "https://github.com/acme/widgets".into(),
                    platform: "macos".into(),
                    prompt: "Build".into(),
                    branch: Some("main".into()),
                    model: None,
                    auto_create_pr: None,
                },
            )
            .unwrap_err();
        assert_eq!(refused.code, "grok_build_branch_unsupported");
        assert_eq!(refused.status, Some(422));

        let launched = service
            .launch_agent(
                Some("org_1"),
                "idem-ok-1",
                GrokBuildLaunchInput {
                    repository: "https://github.com/acme/widgets".into(),
                    platform: "macos".into(),
                    prompt: "Run end-to-end tests".into(),
                    branch: None,
                    model: Some("composer-2".into()),
                    auto_create_pr: Some(true),
                },
            )
            .unwrap();
        assert!(launched.created);
        assert_eq!(launched.agent.platform, "macos");
        assert_eq!(launched.agent.web_url, "https://cursor.com/agents/bc-111");

        let artifacts = service.list_artifacts(Some("org_1"), "gbagent_1").unwrap();
        assert_eq!(artifacts.artifacts.len(), 1);
        assert_eq!(artifacts.artifacts[0].path, "recording.mp4");

        let mut streamed = Vec::new();
        service
            .stream_run(Some("org_1"), "gbagent_1", "run-1", None, "s1".into(), |chunk| {
                streamed.push(chunk);
            })
            .unwrap();
        assert_eq!(streamed.len(), 3);
        assert_eq!(streamed[0].retention_seconds, Some(3600));
        assert_eq!(streamed[1].event.as_deref(), Some("assistant"));
        assert!(streamed[2].done);
    }

    #[test]
    fn grok_build_errors_mark_502_and_503_for_same_idempotency_retry() {
        let err = GrokBuildService::map_http_error(
            503,
            None,
            r#"{"error":"cloud_provider_unavailable"}"#,
            true,
        );
        assert_eq!(err.code, "cloud_provider_unavailable");
        assert!(err.retry_with_same_idempotency_key);

        let unknown = GrokBuildService::map_http_error(
            500,
            None,
            r#"{"error":"internal_raw_stacktrace_leak"}"#,
            false,
        );
        assert_eq!(unknown.code, "cloud_provider_unavailable");
        assert!(!unknown.retry_with_same_idempotency_key);
    }
}
