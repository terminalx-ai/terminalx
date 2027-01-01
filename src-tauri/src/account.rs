//! Optional TerminalX account authentication.
//!
//! OAuth state and every credential stay in the native process. The webview
//! receives only the identity it needs to draw the account surfaces.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Context, Result};
use base64::Engine;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
use thiserror::Error;
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::desktop_links::DesktopLinks;
use crate::keychain::{Keychain, SecretStore};

pub(crate) mod organization_delete;
mod profile;

pub const STATUS_EVENT: &str = "account_status";

/// The server authorizes desktop cloud routes by membership in the path
/// Organization rather than by the active one (PRO-70, CS-17). Without it a
/// desktop reaches only its active Organization, as before.
pub const MULTI_ORG_CAPABILITY: &str = "cloud.desktop.multi-org.v1";

/// The server lists every member Organization's cloud workspaces in one
/// request (`GET /v1/desktop/cloud-catalog`, PRO-74). Without it the desktop
/// lists each Organization on its own.
pub const CATALOG_FEED_CAPABILITY: &str = "cloud.desktop.catalog-feed.v1";
/// Any member creates a cloud workspace and manages their own (PRO-73).
pub const MEMBER_WORKSPACES_CAPABILITY: &str = "cloud.workspaces.member-managed.v1";
/// Agent-command enqueue takes `wake: false` and refuses a workspace that is
/// not running (`cloud_workspace_stopped`, PRO-89). An older server rejects
/// the key, so it is sent only when this is offered.
pub const AGENT_COMMAND_WAKE_CAPABILITY: &str = "cloud.workspaces.agent-command-wake.v1";

const API_BASE_URL: &str = "https://login.terminalx.ai";
/// Debug builds only: point the account service (and everything built on it,
/// such as cloud workspaces) at a local stack, e.g. terminalx-saas
/// `bun run cloud:local:up` at `http://127.0.0.1:42220`.
pub const DEV_API_BASE_URL_ENV: &str = "TERMINALX_DEV_API_BASE_URL";

/// The account service origin. A release build always uses production; a
/// debug build honors [`DEV_API_BASE_URL_ENV`] when it is an HTTPS origin or
/// a loopback HTTP one.
pub(crate) fn api_base_url() -> String {
    dev_api_base_url(cfg!(debug_assertions), std::env::var(DEV_API_BASE_URL_ENV).ok().as_deref())
        .unwrap_or_else(|| API_BASE_URL.to_string())
}

fn dev_api_base_url(debug_build: bool, value: Option<&str>) -> Option<String> {
    dev_origin(debug_build, DEV_API_BASE_URL_ENV, value)
}

/// A debug-only override origin read from `name`: an HTTPS origin or a
/// loopback HTTP one. A release build never takes one.
pub(crate) fn dev_origin(debug_build: bool, name: &str, value: Option<&str>) -> Option<String> {
    if !debug_build {
        return None;
    }
    let url = Url::parse(value?.trim()).ok()?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    let allowed = url.scheme() == "https" || (url.scheme() == "http" && loopback);
    if !allowed || url.path() != "/" || url.query().is_some() || !url.username().is_empty() {
        log::warn!("ignoring {name}: expected an HTTPS or loopback HTTP origin");
        return None;
    }
    Some(url.origin().ascii_serialization())
}
const AUTHORIZE_PATH: &str = "/v1/desktop/auth/authorize";
const SSO_START_PATH: &str = "/auth/sso/start";
/// The account service redirects this to the organization's page in its web
/// console (PRO-40), the way the sign-in page is handed to the console: the
/// service owns the console's address, so the app never hard-codes one.
const CONSOLE_ORGANIZATION_PATH: &str = "/v1/desktop/console/organizations";
const SESSION_PATH: &str = "/v1/desktop/auth/session";
const REFRESH_PATH: &str = "/v1/desktop/auth/refresh";
/// The session body (identity, organizations with roles, capabilities) with no
/// tokens: what keeps a role or membership change from waiting for the access
/// token to near its expiry.
const CAPABILITIES_PATH: &str = "/v1/desktop/auth/capabilities";
const LOGOUT_PATH: &str = "/v1/desktop/auth/logout";
const ORGANIZATIONS_PATH: &str = "/v1/desktop/orgs";
const ACTIVE_ORGANIZATION_PATH: &str = "/v1/desktop/auth/org";
const CLIENT_ID: &str = "terminalx-desktop";
const SCOPE: &str = "openid profile email offline_access";
const LOCAL_PROFILE_ID: &str = "local-default";
const KEYCHAIN_ACCOUNT: &str = "desktop-session";
const AUTH_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const REFRESH_SKEW_MS: i64 = 60_000;
/// A routine re-read of organizations and roles (window focus) asks the server
/// at most this often.
const ROLES_REFRESH_INTERVAL: Duration = Duration::from_secs(60);
/// A forced re-read (launch, an explicit refresh, a refusal for lack of role)
/// asks at once, unless an answer arrived this recently: a burst of refusals
/// is one question.
const ROLES_REFRESH_FLOOR: Duration = Duration::from_secs(2);
/// Minimum interval between retries after a transient secret-store read error.
const LOAD_ERROR_RETRY_INTERVAL: Duration = Duration::from_secs(2);
/// Minimum interval between background retries of an unsaved secret-store write.
const STORE_RETRY_INTERVAL: Duration = Duration::from_secs(10);
/// Maximum time [`AccountManager::flush_pending`] / [`AccountManager::shutdown`]
/// waits for an in-flight token refresh to finish before flushing the store.
const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
/// Where the account session is kept, as a message names it.
#[cfg(target_os = "macos")]
macro_rules! secret_store { () => { "macOS Keychain" } }
#[cfg(windows)]
macro_rules! secret_store { () => { "the Windows encrypted store" } }
#[cfg(not(any(target_os = "macos", windows)))]
macro_rules! secret_store { () => { "the system keyring" } }

const REFRESH_NOT_SAVED: &str = concat!("The account session refreshed, but ", secret_store!(), " could not save it.");
const SIGN_IN_NOT_SAVED: &str = concat!("Signed in for this run, but ", secret_store!(), " could not save the session.");
const SESSION_UNREADABLE_ERROR: &str = concat!("The saved TerminalX account session could not be read from ", secret_store!(), ".");

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    state: AccountPhase,
    identity: Option<AccountIdentity>,
    expires_at: Option<i64>,
    last_error: Option<String>,
    /// Set when the server revoked the user's session because their membership
    /// in an organization ended (PRO-126 / PRO-129).
    #[serde(skip_serializing_if = "Option::is_none")]
    access_revoked_org: Option<String>,
    /// The saved session could not be read (a Keychain failure): `state` is
    /// signed-out because nothing could be loaded, not because anyone signed
    /// out. Nothing that belongs to the account may be removed on the
    /// strength of it.
    session_unreadable: bool,
    context: Option<OnboardingContext>,
    organizations: Vec<OrganizationSummary>,
    /// The server lets this desktop work in every member Organization at once (CS-18).
    multi_org: bool,
    /// The server lists every member Organization in one request (PRO-74).
    catalog_feed: bool,
    /// The server lets any member create a cloud workspace and manage the
    /// ones they created (PRO-73). Without it, creating stays with owners
    /// and admins, as that server enforces.
    member_workspaces: bool,
    /// The server takes `wake: false` on an agent command (PRO-89).
    agent_command_wake: bool,
    /// The account service implements shared issue work status.
    work_claims: bool,
    /// The account service exposes Grok Build Cloud Agents (`cloud.agents.grok-build.v1`).
    grok_build_cloud_agents: bool,
    phase2_readiness: BTreeMap<String, Vec<&'static str>>,
    /// The agents that can finish a ticket with nobody there, by
    /// organization. The server's list, so another agent needs no new app.
    ticket_agents: BTreeMap<String, Vec<String>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnboardingContext {
    scope: String,
    revision: String,
    /// The signed-in user and profile, without the Organization: what cloud
    /// state belongs to when every member Organization is live (CS-18).
    account: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OrganizationPlan {
    plan: OrganizationPlanTier,
    seats_used: u32,
    #[serde(deserialize_with = "required_member_limit")]
    member_limit: Option<u32>,
    catalog: OrganizationPlanCatalog,
    upgrade_target: OrganizationUpgradeTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    links: Option<OrganizationPlanLinks>,
}

fn required_member_limit<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Option<u32>, D::Error> {
    Option::<u32>::deserialize(decoder)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum OrganizationPlanTier { Free, Pro, Teams }

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum OrganizationUpgradeTarget { Plans }

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct OrganizationPlanCatalog {
    teams: OrganizationTeamsPrice,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pro: Option<OrganizationProPrice>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OrganizationProPrice {
    currency: OrganizationProCurrency,
    unit_amount_minor: u32,
    interval: OrganizationPlanInterval,
}

#[derive(Clone, Deserialize, Serialize)]
enum OrganizationProCurrency {
    #[serde(rename = "USD")]
    Usd,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct OrganizationPlanLinks {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_console_plan_url")]
    upgrade: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_console_plan_url")]
    manage: Option<String>,
}

fn optional_console_plan_url<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Option<String>, D::Error> {
    Ok(Option::<String>::deserialize(decoder)?.and_then(|raw| {
        let url = Url::parse(&raw).ok()?;
        (raw.starts_with("https://")
            && url.scheme() == "https"
            && url.host_str() == Some("console.terminalx.ai")
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none())
            .then(|| url.to_string())
    }))
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OrganizationTeamsPrice {
    currency: String,
    unit_amount_minor: u32,
    interval: OrganizationPlanInterval,
    member_limit: u32,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum OrganizationPlanInterval { Month }

fn null_to_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + serde::Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationSso {
    #[serde(default, deserialize_with = "null_to_default")]
    pub enabled: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    pub required: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    pub provider_name: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub connection_id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub protocol: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub can_bypass: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationSummary {
    pub id: String,
    pub name: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    /// The user's personal organization (PRO-69); absent from older servers.
    #[serde(default)]
    pub is_personal: bool,
    /// What the cloud offers in this organization (PRO-69); absent from older servers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud: Option<OrganizationCloud>,
    /// The organization's cloud computer name and colour (PRO-370); absent from older servers and when not chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<OrganizationPlan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sso: Option<OrganizationSso>,
}

/// What creating an organization did (PRO-16): the organization, and whether
/// it is now the selected one. `selected: false` is "created, not selected":
/// the organization exists and must only be selected, never created again.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationCreated {
    #[serde(flatten)]
    pub organization: OrganizationSummary,
    pub selected: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationSlugAvailability {
    pub slug: String,
    pub available: bool,
    pub reason: String,
}

/// Per-organization cloud capabilities, as the desktop session reports them.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationCloud {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub flags: BTreeMap<String, bool>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "kebab-case")]
enum AccountPhase {
    SignedOut,
    SigningIn,
    SignedIn,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountIdentity {
    name: Option<String>,
    email: String,
    organization: Option<String>,
    /// The active (default) organization's id, so the webview need not match by name.
    organization_id: Option<String>,
    /// The person's picture from the sign-in service, when it sends one: an
    /// `https:` image URL, shown in place of their initial.
    picture: Option<String>,
    /// Authentication method used for the active session ("sso" or "firebase").
    #[serde(skip_serializing_if = "Option::is_none")]
    auth_method: Option<String>,
}

#[derive(Clone)]
pub(crate) struct AccountContext {
    pub access_token: String,
    pub user_id: String,
    pub email: String,
    pub display_name: String,
    pub profile_id: String,
    pub organization_id: String,
    pub relay_entitled: bool,
    pub generation: u64,
}

/// How a cloud call's Organization was authorized, which decides what keeps
/// its answer current (CS-18).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OrgAccess {
    /// The active Organization, on a server without [`MULTI_ORG_CAPABILITY`]:
    /// the call is stale once the active Organization changes (as before).
    Active,
    /// A member Organization on a server with the capability: the call stays
    /// current while the user is still a member, whatever the default is.
    Member,
}

/// Who the cloud state on this desktop belongs to: the user and profile, and
/// the Organizations it may reach. Cheap to read (no Keychain load or token
/// refresh), so connection watchers can poll it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CloudScope {
    pub user_id: String,
    pub profile_id: String,
    pub active_org_id: String,
    pub multi_org: bool,
    /// Every Organization the user is a member of, the active one included.
    pub members: BTreeSet<String>,
}

impl CloudScope {
    /// Whether a cloud call or connection in `organization_id` is allowed:
    /// the active Organization always; another one only by membership, on a
    /// server with the capability.
    pub fn allows(&self, organization_id: &str) -> bool {
        !organization_id.is_empty()
            && (organization_id == self.active_org_id
                || (self.multi_org && self.members.contains(organization_id)))
    }

    /// The Organizations whose cloud data (keys, outbox, transcript cache)
    /// this desktop keeps: every member Organization, whether or not the
    /// server authorizes by membership right now. Only a lost membership (or
    /// another user) drops an Organization's data; an Organization that is not
    /// reachable (no capability, not the default) keeps it, inactive.
    pub fn kept_orgs(&self) -> BTreeSet<String> {
        let mut kept = self.members.clone();
        if !self.active_org_id.is_empty() {
            kept.insert(self.active_org_id.clone());
        }
        kept
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopSession {
    access_token: String,
    refresh_token: String,
    expires_at: i64,
    cloud: CloudIdentity,
    #[serde(default)]
    organizations: Vec<Organization>,
    capabilities: Capabilities,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudIdentity {
    cloud_profile_id: String,
    user_id: String,
    email: String,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    active_org_id: Option<String>,
    #[serde(default)]
    active_org_name: Option<String>,
    /// The person's picture, as the sign-in service names it.
    #[serde(default, alias = "image", alias = "avatarUrl", alias = "picture", skip_serializing_if = "Option::is_none")]
    image_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auth_method: Option<String>,
    linked_at: i64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Organization {
    org_id: String,
    name: String,
    role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    avatar_url: Option<String>,
    #[serde(default)]
    is_personal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cloud: Option<OrganizationCloud>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    computer_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    computer_color: Option<String>,
    #[serde(default, skip_serializing)]
    plan: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sso: Option<OrganizationSso>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Capabilities {
    // Readiness is process-local and must be refreshed after launch.
    #[serde(default, skip_serializing)]
    phase2_readiness: serde_json::Value,
    #[serde(default)]
    flags: BTreeMap<String, bool>,
    refreshed_at: i64,
}

pub(crate) const PHASE2_EVENTS: &str = "team.events.v1";
pub(crate) const PHASE2_PRESENCE: &str = "team.presence.v1";
pub(crate) const PHASE2_FOLLOW_REASSIGN: &str = "team.follow-reassign.v1";
/// Chat @mentions (PRO-141): ids to the server, the quote read from the local transcript.
pub(crate) const PHASE2_MENTIONS: &str = "team.mentions.v1";
pub(crate) const PHASE2_RESTART_DETAILS: &str = "cloud.workspaces.restart-details.v1";
pub(crate) const PHASE2_FRESH_WORKSPACE: &str = "cloud.automations.fresh-workspace.v1";
pub(crate) const PHASE2_GITHUB_TRIGGER: &str = "cloud.automations.github-trigger.v1";
pub(crate) const PHASE2_WEBHOOK_TRIGGER: &str = "cloud.automations.webhook-trigger.v1";
/// A ticket starts a cloud workspace of its own, with Autopilot on.
pub(crate) const PHASE2_TICKET_RUNS: &str = "cloud.automations.tickets.v1";
pub(crate) const PHASE2_WORKSPACE_GROUPS: &str = "cloud.workspace-groups.v1";
pub(crate) const PHASE2_AFFECTED_WORKSPACES: &str = "cloud.agent-logins.affected-workspaces.v1";
pub(crate) const PHASE2_GENERAL_ACCESS: &str = "cloud.workspaces.general-access.v1";
pub(crate) const PHASE2_PRECREATE_USAGE: &str = "cloud.workspaces.precreate-usage.v1";
pub(crate) const PHASE2_ADMIN_SHARE: &str = "cloud.workspaces.admin-share.v1";
pub(crate) const PHASE2_ORGANIZATION_AUTOMATIONS: &str = "cloud.automations.organization.v1";
const PHASE2_TEAMS_PLAN: &str = "organization.teams-plan.v1";
pub(crate) const PHASE2_NUDGES: &str = "team.nudges.v1";
pub(crate) const PHASE2_SHARED_SETUPS: &str = "team.shared-setups.v1";
/// Settings → MCP servers and its shared servers (PRO-239).
pub(crate) const PHASE2_MCP_SERVERS: &str = "organization.mcp-servers.v1";
pub(crate) const PHASE2_DESKTOP_BILLING: &str = "organization.desktop-billing.v1";
pub(crate) const PHASE2_WORKSPACE_SSH: &str = "cloud.workspaces.ssh.v1";
/// Amazon Bedrock as an organization's Claude Code login (PRO-200).
pub(crate) const PHASE2_AGENT_LOGIN_BEDROCK: &str = "cloud.agent-logins.bedrock.v1";
/// The usage-limit card over a cloud tab on an organization's login (PRO-200).
pub(crate) const PHASE2_AGENT_USAGE_LIMIT_CARD: &str = "cloud.agent-logins.usage-limit-card.v1";
/// The workspace switch for agents using Chrome on the cloud desktop (PRO-209).
pub(crate) const PHASE2_AGENT_BROWSER: &str = "cloud.desktop.agent-browser.v1";
/// Team artifacts and templates (PRO-158).
pub(crate) const PHASE2_TEAM_ARTIFACTS: &str = "team.artifacts.v1";
/// Organization model routes (PRO-310): custom providers owners set for everyone.
pub(crate) const PHASE2_ORGANIZATION_ROUTES: &str = "cloud.agent-routes.organization.v1";
/// Invitations in Settings and the invite-and-welcome card (PRO-175).
pub(crate) const PHASE2_INVITES_WELCOME: &str = "organization.invites-welcome.v1";
/// PRO-241: the sidebar's announcement card.
pub(crate) const PHASE2_ANNOUNCEMENTS: &str = "desktop.announcements.v1";
const PHASE2_FEATURES: [&str; 35] = [
    PHASE2_AGENT_LOGIN_BEDROCK,
    PHASE2_AGENT_USAGE_LIMIT_CARD,
    PHASE2_ORGANIZATION_ROUTES,
    PHASE2_TEAMS_PLAN,
    PHASE2_TEAM_ARTIFACTS,
    PHASE2_INVITES_WELCOME,
    PHASE2_DESKTOP_BILLING,
    PHASE2_ANNOUNCEMENTS,
    PHASE2_SHARED_SETUPS,
    PHASE2_MCP_SERVERS,
    PHASE2_ORGANIZATION_AUTOMATIONS,
    PHASE2_NUDGES,
    PHASE2_WORKSPACE_SSH,
    PHASE2_EVENTS, PHASE2_PRESENCE, PHASE2_FOLLOW_REASSIGN, PHASE2_MENTIONS, PHASE2_RESTART_DETAILS,
    PHASE2_FRESH_WORKSPACE, PHASE2_GITHUB_TRIGGER, PHASE2_WEBHOOK_TRIGGER, PHASE2_TICKET_RUNS,
    "cloud.environment-info.v1",
    "cloud.workspaces.start-progress.v1",
    "cloud.workspaces.start-recovery.v1",
    PHASE2_WORKSPACE_GROUPS,
    "cloud.workspaces.access-request-copy.v1",
    PHASE2_AFFECTED_WORKSPACES,
    PHASE2_GENERAL_ACCESS,
    PHASE2_ADMIN_SHARE,
    "cloud.workspaces.session-placement.v1",
    "cloud.workspaces.transfer-to-local.v1",
    PHASE2_PRECREATE_USAGE,
    "cloud.desktop.v1",
    PHASE2_AGENT_BROWSER,
];

fn phase2_organizations(session: &DesktopSession) -> Option<&serde_json::Map<String, serde_json::Value>> {
    let readiness = &session.capabilities.phase2_readiness;
    if readiness.get("version")?.as_u64()? != 1 { return None; }
    readiness.get("organizations")?.as_object()
}

/// The agents listed beside a server's ticket runs; none where it has no
/// ticket runs or names no agent.
fn ticket_agents(session: &DesktopSession, org: &str) -> Vec<String> {
    if !phase2_enabled(session, PHASE2_TICKET_RUNS, Some(org)) { return Vec::new(); }
    phase2_organizations(session)
        .and_then(|organizations| organizations.get(org)?.get("ticketAgents")?.as_array())
        .map(|agents| {
            agents.iter().filter_map(serde_json::Value::as_str)
                .filter(|agent| (1..=32).contains(&agent.len()) && agent.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'))
                .take(16).map(str::to_owned).collect()
        })
        .unwrap_or_default()
}

fn phase2_enabled(session: &DesktopSession, feature: &str, org: Option<&str>) -> bool {
    let Some(organizations) = phase2_organizations(session) else { return false };
    session.organizations.iter().any(|member| {
        org.is_none_or(|org| org == member.org_id)
            && organizations.get(&member.org_id).and_then(|flags| flags.get(feature)).and_then(serde_json::Value::as_bool) == Some(true)
    })
}

/// What `POST /v1/desktop/auth/capabilities` answers: a session without tokens.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionBody {
    cloud: CloudIdentity,
    #[serde(default)]
    organizations: Vec<Organization>,
    capabilities: Capabilities,
}

#[derive(Deserialize)]
struct SelectionBody {
    cloud: CloudIdentity,
    #[serde(default)]
    organizations: Vec<Organization>,
}

/// The account status after [`AccountManager::refresh_roles`], and whether the
/// server answered for it just now (false when throttled, signed out or unreachable).
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RolesRefresh {
    status: AccountStatus,
    fresh: bool,
}

struct PendingAuth {
    generation: u64,
    code_verifier: String,
    nonce: String,
    state: String,
    started_at: Instant,
}

/// What the Keychain held for the account session.
enum Stored {
    Session(Option<Box<DesktopSession>>),
    /// Something is stored, and it does not decode or is not a valid session.
    Unusable(anyhow::Error),
}

#[derive(Default)]
struct Inner {
    loaded: bool,
    session: Option<DesktopSession>,
    pending: Option<PendingAuth>,
    signing_in: bool,
    generation: u64,
    last_error: Option<String>,
    access_revoked_org: Option<String>,
    /// The saved session could not be read at launch. Cleared by a successful
    /// retry, a sign-in, or a sign-out.
    session_unreadable: bool,
    /// When the last transient Keychain load error occurred, for retry throttling.
    last_load_error: Option<Instant>,
    /// Sign-outs whose Keychain delete has not answered yet. Until it does
    /// the session is out of memory but may be put back (a refused delete).
    ending: u32,
    /// Counts changes to `session` that the Keychain should follow.
    revision: u64,
    /// The `revision` the Keychain holds.
    stored_revision: u64,
    /// Whether the most recent Keychain save failed and should be retried.
    store_failed: bool,
    /// When the last Keychain save failure or retry occurred, for throttling.
    last_store_retry: Option<Instant>,
    /// The save-failure message shown in `last_error` so a later retry clears it.
    store_failed_message: Option<String>,
    /// The access token the server last refused and its recent renewal backoff
    /// ([`AccountManager::note_refused`]). Kept under `inner` so checks against
    /// `session` and session-ending clears are atomic.
    refused: Option<RefusedToken>,
}

impl Inner {
    /// Change the session in memory. The Keychain follows in
    /// [`AccountManager::store`], after the account lock is released.
    fn set_session(&mut self, session: Option<DesktopSession>) {
        match &session {
            None => self.refused = None,
            Some(next) => {
                if let Some(refused) = self.refused.as_mut() {
                    if refused.token.as_ref().is_some_and(|token| token.as_str() != next.access_token) {
                        refused.token = None;
                    }
                }
            }
        }
        self.session = session;
        self.revision = self.revision.wrapping_add(1);
    }

    fn refused_renewal_due(&self, token: &str, now: Instant) -> bool {
        self.refused.as_ref().is_some_and(|refused| {
            refused.token.as_ref().is_some_and(|known| known.as_str() == token) && refused.renew_at <= now
        })
    }
}

/// Why [`AccountManager::store`] failed.
enum StoreError {
    Save(anyhow::Error),
    Delete(anyhow::Error),
}

impl StoreError {
    fn into_error(self) -> anyhow::Error {
        match self {
            Self::Save(error) | Self::Delete(error) => error,
        }
    }
}

#[derive(Default)]
pub struct AccountManager {
    service: OnceLock<String>,
    /// Where status changes are announced. A token refresh can happen inside
    /// any service call (`context()`), not only a status read, so the webview
    /// is told from here whenever what it sees changed.
    app: OnceLock<AppHandle>,
    /// The account as held in memory. Locked only to read or change it, and
    /// never across a Keychain or network call: the main thread and every
    /// cheap read (`current_scope`, `is_current`, ...) take this lock, so
    /// whatever holds it must be done at once.
    inner: Mutex<Inner>,
    /// Where the session is kept between runs: the Keychain, unless a test set another.
    secrets: OnceLock<Arc<dyn SecretStore>>,
    /// Held across a read or write of the stored session, so writes land in
    /// order. Taken before `inner`, never while holding it.
    store_gate: Mutex<()>,
    refresh_gate: Mutex<()>,
    // Serialize display-name writes without blocking session refresh during the request.
    display_name_gate: Mutex<()>,
    /// When the server last answered with organizations and roles. Held while
    /// asking, so concurrent callers share one answer.
    roles_refreshed: Mutex<Option<Instant>>,
    /// When the runtime's copy of the session last changed, as last checked
    /// (see "The runtime's copy" below).
    runtime_copy_seen: Mutex<Option<SystemTime>>,
    /// Set by [`Self::shutdown`] to stop new token refreshes before exit.
    shutting_down: AtomicBool,
    /// Tracks an in-flight token refresh and active pause guards so
    /// [`Self::flush_pending`], [`Self::shutdown`], and
    /// [`Self::pause_refreshes_and_flush`] coordinate cleanly.
    refresh_activity: (Mutex<RefreshActivity>, Condvar),
    #[cfg(test)]
    store_root: OnceLock<PathBuf>,
    /// Tests: how the account service answers a renewal. Without one it is
    /// unreachable: no test asks the real one.
    #[cfg(test)]
    renewals: Mutex<Option<Renewals>>,
    /// Tests: notified whenever [`Self::announce`] would emit [`STATUS_EVENT`].
    #[cfg(test)]
    on_announce: Mutex<Option<AnnounceHook>>,
}

#[cfg(test)]
type Renewals = Box<dyn FnMut(&DesktopSession) -> Result<DesktopSession, CloudError> + Send>;

#[cfg(test)]
type AnnounceHook = Arc<dyn Fn(AccountStatus) + Send + Sync>;

/// An access token the server refused before it was due to expire: its
/// session ended there. Nothing is sent with it any more; it is renewed, or
/// the renewal is refused too and the person is signed out.
struct RefusedToken {
    /// The currently refused access token, cleared as soon as rotation replaces
    /// it so superseded bearer tokens are not retained in memory while backoff
    /// history (`at`, `tries`) remains active for the same session.
    token: Option<Zeroizing<String>>,
    at: Instant,
    /// Renewals tried for it and for the refused ones just before it.
    tries: u32,
    renew_at: Instant,
}

/// The first renewal waits this long, so that the call that was refused still
/// ends as itself and not as one whose session changed under it.
const REFUSED_RENEW_FIRST: Duration = Duration::from_secs(1);
/// Then twice as long each time, from this to [`REFUSED_RENEW_MAX`]: an account
/// service that cannot answer, or that gives out tokens it refuses again.
const REFUSED_RENEW_NEXT: Duration = Duration::from_secs(30);
const REFUSED_RENEW_MAX: Duration = Duration::from_secs(10 * 60);

fn refused_renew_wait(tries: u32) -> Duration {
    match tries {
        0 => REFUSED_RENEW_FIRST,
        tries => REFUSED_RENEW_NEXT.saturating_mul(1 << (tries - 1).min(8)).min(REFUSED_RENEW_MAX),
    }
}

#[derive(Default)]
struct RefreshActivity {
    active: bool,
    bg_scheduled: bool,
    pauses: usize,
}

/// Clears [`RefreshActivity::bg_scheduled`] when a background status refresh
/// finishes, panics, or fails to spawn.
struct BackgroundRefreshSlot {
    manager: Arc<AccountManager>,
}

impl Drop for BackgroundRefreshSlot {
    fn drop(&mut self) {
        let mut state = self
            .manager
            .refresh_activity
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        state.bg_scheduled = false;
    }
}

/// Keeps new token refreshes paused while held (for example, while an updater
/// installs a replacement binary). Resumes refreshes on drop.
pub struct RefreshPauseGuard {
    manager: Arc<AccountManager>,
}

impl Drop for RefreshPauseGuard {
    fn drop(&mut self) {
        let mut state = self
            .manager
            .refresh_activity
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        state.pauses = state.pauses.saturating_sub(1);
    }
}

struct RefreshGuard<'a> {
    activity: &'a (Mutex<RefreshActivity>, Condvar),
}

impl Drop for RefreshGuard<'_> {
    fn drop(&mut self) {
        let mut state = self
            .activity
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        state.active = false;
        self.activity.1.notify_all();
    }
}

enum CallbackAction {
    Ignore,
    Failed,
    Exchange { pending: PendingAuth, code: String },
}

#[derive(Debug, Error)]
enum CloudError {
    #[error("account service returned HTTP {0}")]
    Http(u16),
    #[error("account session was rejected")]
    SessionRejected,
    #[error("access to organization ended")]
    AccessRevoked(Option<String>),
    #[error("organization requires single sign-on")]
    SsoRequired {
        organization_name: Option<String>,
        provider_name: Option<String>,
    },
    #[error("account service request failed")]
    Transport,
    #[error("account service returned an invalid session")]
    InvalidSession,
}

impl AccountManager {
    #[cfg(test)]
    pub(crate) fn set_context_for_test(&self, context: Option<AccountContext>) {
        let mut inner = self.inner.lock().unwrap();
        inner.loaded = true;
        inner.refused = None;
        inner.generation = context.as_ref().map_or_else(
            || inner.generation.wrapping_add(1),
            |context| context.generation,
        );
        inner.session = context.map(|context| DesktopSession {
            access_token: context.access_token,
            refresh_token: "drt_test-family.test-refresh".into(),
            expires_at: 4_000_000_000_000,
            cloud: CloudIdentity {
                cloud_profile_id: context.profile_id,
                user_id: context.user_id,
                email: context.email,
                display_name: Some(context.display_name),
                active_org_id: Some(context.organization_id),
                active_org_name: Some("Test Organization".into()),
                image_url: None,
                auth_method: None,
                linked_at: 1,
            },
            organizations: vec![],
            capabilities: Capabilities {
                flags: BTreeMap::from([("relay.use".into(), context.relay_entitled)]),
                refreshed_at: 1,
                phase2_readiness: serde_json::Value::Null,
            },
        });
    }

    /// Tests: the account service gives out each of `tokens` in turn, then refuses the session for good. How often it was asked.
    #[cfg(test)]
    pub(crate) fn renew_with_for_test(&self, tokens: &[&str]) -> Arc<std::sync::atomic::AtomicUsize> {
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (seen, mut tokens) = (asked.clone(), tokens.iter().map(|token| token.to_string()).collect::<std::collections::VecDeque<_>>());
        *self.renewals.lock().unwrap() = Some(Box::new(move |session| {
            seen.fetch_add(1, Ordering::SeqCst);
            let access_token = tokens.pop_front().ok_or(CloudError::SessionRejected)?;
            Ok(DesktopSession { access_token, ..session.clone() })
        }));
        asked
    }

    /// Tests: the wait before the next renewal of a refused token is over.
    #[cfg(test)]
    pub(crate) fn renewal_due_for_test(&self) {
        if let Some(refused) = self.inner.lock().unwrap().refused.as_mut() { refused.renew_at = Instant::now(); }
    }

    /// Tests: the member Organizations and whether the server authorizes by membership.
    #[cfg(test)]
    pub(crate) fn set_memberships_for_test(&self, organizations: &[&str], multi_org: bool) {
        let mut inner = self.inner.lock().unwrap();
        let session = inner.session.as_mut().expect("signed in");
        session.organizations = organizations
            .iter()
            .map(|id| Organization { org_id: (*id).into(), name: (*id).into(), role: "member".into(), slug: None, avatar_url: None, is_personal: false, cloud: None, computer_name: None, computer_color: None, plan: None, sso: None })
            .collect();
        session.capabilities.flags.insert(MULTI_ORG_CAPABILITY.into(), multi_org);
    }

    /// Tests: whether the server lets members create workspaces (PRO-73).
    #[cfg(test)]
    pub(crate) fn set_member_workspaces_for_test(&self, offered: bool) {
        let mut inner = self.inner.lock().unwrap();
        inner.session.as_mut().expect("signed in").capabilities.flags.insert(MEMBER_WORKSPACES_CAPABILITY.into(), offered);
    }

    /// Tests: whether the server reports a capability flag.
    #[cfg(test)]
    pub(crate) fn set_capability_for_test(&self, flag: &str, on: bool) {
        let mut inner = self.inner.lock().unwrap();
        inner.session.as_mut().expect("signed in").capabilities.flags.insert(flag.into(), on);
    }

    /// Tests: whether the server advertises the catalog feed.
    #[cfg(test)]
    pub(crate) fn set_catalog_feed_for_test(&self, offered: bool) {
        let mut inner = self.inner.lock().unwrap();
        inner.session.as_mut().expect("signed in").capabilities.flags.insert(CATALOG_FEED_CAPABILITY.into(), offered);
    }

    /// Tests: another client changed the default (active) Organization.
    #[cfg(test)]
    pub(crate) fn set_active_org_for_test(&self, organization_id: &str) {
        let mut inner = self.inner.lock().unwrap();
        inner.session.as_mut().expect("signed in").cloud.active_org_id = Some(organization_id.into());
    }

    /// Tests: keep the session in `store` instead of the Keychain.
    #[cfg(test)]
    pub(crate) fn use_secrets_for_test(&self, store: Arc<dyn SecretStore>) {
        let _ = self.service.set(TEST_SERVICE.into());
        assert!(self.secrets.set(store).is_ok(), "the store is chosen before its first use");
    }

    /// Tests: isolate the cross-process session lock and runtime copy in `root`.
    #[cfg(test)]
    pub(crate) fn use_store_root_for_test(&self, root: PathBuf) {
        assert!(self.store_root.set(root).is_ok(), "store root is chosen before its first use");
    }

    /// Tests: sign out on this Mac; true when the Keychain let the session go.
    #[cfg(test)]
    pub(crate) fn sign_out_for_test(&self) -> bool {
        self.end_session().0.is_some()
    }

    /// Tests: run local removal with an injected secret store, without logout HTTP.
    #[cfg(test)]
    pub(crate) fn end_session_generation_for_test(&self) -> u64 {
        self.end_session().1
    }

    /// Tests: a forced role refresh the server answers with `role` in the
    /// active organization, saved like any other.
    #[cfg(test)]
    pub(crate) fn refresh_roles_for_test(&self, role: &str) -> bool {
        let body = test_session_body(role);
        self.refresh_roles_with(true, Instant::now(), |_| Ok(body))
    }

    #[cfg(test)]
    pub(crate) fn apply_phase2_readiness_for_test(&self, readiness: serde_json::Value) {
        let (generation, session) = {
            let inner = self.inner.lock().unwrap();
            (inner.generation, inner.session.clone().expect("signed in"))
        };
        let mut capabilities = session.capabilities.clone();
        capabilities.phase2_readiness = readiness;
        let body = SessionBody {
            cloud: session.cloud.clone(),
            organizations: session.organizations.clone(),
            capabilities,
        };
        assert!(self.apply_session_body(generation, &session, body).0);
    }

    pub fn configure(&self, app_identifier: &str) -> Result<()> {
        let wanted = keychain_service_name(app_identifier);
        if let Some(current) = self.service.get() {
            if current == &wanted {
                return Ok(());
            }
            return Err(anyhow!("account service was already configured"));
        }
        self.service
            .set(wanted)
            .map_err(|_| anyhow!("account service was already configured"))
    }

    /// Announce status changes (a silent token refresh with new organizations) to this app.
    pub fn attach_app(&self, app: &AppHandle) {
        let _ = self.app.set(app.clone());
    }

    /// Return the current account status immediately without blocking on a
    /// network token refresh. When the loaded session needs renewal, a single
    /// deduplicated background refresh is started and announces the updated
    /// snapshot via [`STATUS_EVENT`] once it completes.
    pub fn status(self: &Arc<Self>, app: &AppHandle) -> AccountStatus {
        self.attach_app(app);
        self.read_status()
    }

    fn read_status(self: &Arc<Self>) -> AccountStatus {
        self.ensure_loaded();
        self.adopt_runtime_rotation();
        self.retry_unsaved_store_if_needed(true);
        self.spawn_refresh_if_needed();
        self.snapshot()
    }

    /// Read the organizations, the role in each and the capabilities again
    /// from the account service, so a role or membership changed elsewhere (an
    /// owner demoting this admin) shows here without waiting for the access
    /// token to near its expiry. The answer is saved, so the next launch
    /// starts from it, and announced when it changes what the webview sees.
    ///
    /// A routine call is throttled. `force` uses the shorter refresh interval.
    pub fn refresh_roles(&self, app: &AppHandle, force: bool) -> RolesRefresh {
        self.attach_app(app);
        self.ensure_loaded();
        self.adopt_runtime_rotation();
        let fresh = self.refresh_roles_with(force, Instant::now(), fetch_session_body);
        RolesRefresh { status: self.snapshot(), fresh }
    }

    fn refresh_roles_after_context_change(&self) {
        *self.roles_refreshed.lock().unwrap() = None;
        self.refresh_roles_with(true, Instant::now(), fetch_session_body);
    }

    /// True when the server answered with the current organizations and roles.
    fn refresh_roles_with(&self, force: bool, now: Instant, fetch: impl FnOnce(&DesktopSession) -> Result<SessionBody, CloudError>) -> bool {
        if crate::data_privacy::enabled() { return false; }
        let rotated = self.refresh_if_needed();
        let (fresh, generation, changed) = {
            let mut refreshed = self.roles_refreshed.lock().unwrap();
            if rotated { *refreshed = None; }
            // Keep the capability snapshot/request/application in the same
            // gate as explicit selection. Otherwise a delayed no-selection
            // response after deletion can overwrite a newer selection.
            // roles_refreshed is always acquired before refresh_gate.
            let _selection_gate = self.refresh_gate.lock().unwrap();
            if !roles_refresh_due(*refreshed, now, force) {
                return false;
            }
            let Some((generation, session)) = ({
                let inner = self.inner.lock().unwrap();
                inner.session.clone().map(|session| (inner.generation, session))
            }) else {
                return false;
            };
            match fetch(&session) {
                Ok(body) => {
                    let (applied, changed) = self.apply_session_body(generation, &session, body);
                    if applied {
                        *refreshed = Some(now);
                    }
                    // A relaunch that starts from the roles at sign-in is
                    // corrected by its first read: not an error to show.
                    (applied, generation, changed)
                }
                Err(CloudError::AccessRevoked(org)) => {
                    let changed = {
                        let mut inner = self.inner.lock().unwrap();
                        if inner.generation != generation {
                            false
                        } else {
                            let before = serde_json::to_value(snapshot(&inner)).ok();
                            inner.set_session(None);
                            inner.access_revoked_org = org.clone();
                            inner.last_error = Some(access_revoked_message(org.as_deref()));
                            serde_json::to_value(snapshot(&inner)).ok() != before
                        }
                    };
                    (false, generation, changed)
                }
                Err(error) => {
                    // Not a sign-out and not an error to show: the roles shown are
                    // the last known ones, and the token refresh owns expiry.
                    log::debug!("could not refresh TerminalX organizations and roles: {error}");
                    return false;
                }
            }
        };
        // The Keychain write waits for no lock a caller of this holds: a slow
        // one delays neither the next refresh nor any read of the account.
        self.settle(generation, changed, None);
        fresh
    }

    /// Take a tokenless session body for the session it was asked with.
    /// Returns (applied, what the webview sees changed). A body for another
    /// account, or one that arrives after a sign-out or a token rotation (which
    /// brought a newer body of its own), is dropped. In memory only: the
    /// caller saves it with [`Self::settle`].
    fn apply_session_body(&self, generation: u64, asked_with: &DesktopSession, body: SessionBody) -> (bool, bool) {
        let mut inner = self.inner.lock().unwrap();
        let Some(current) = inner.session.as_ref() else { return (false, false) };
        if inner.generation != generation || current.access_token != asked_with.access_token || current.refresh_token != asked_with.refresh_token {
            return (false, false);
        }
        let candidate = DesktopSession {
            access_token: current.access_token.clone(),
            refresh_token: current.refresh_token.clone(),
            expires_at: current.expires_at,
            cloud: body.cloud,
            organizations: body.organizations,
            capabilities: body.capabilities,
        };
        let Ok(candidate) = normalize_session(candidate) else { return (false, false) };
        if candidate.cloud.user_id != current.cloud.user_id || candidate.cloud.cloud_profile_id != current.cloud.cloud_profile_id {
            return (false, false);
        }
        let before = serde_json::to_value(snapshot(&inner)).ok();
        let stored_changed = serde_json::to_value(&candidate).ok() != serde_json::to_value(current).ok()
            || candidate.capabilities.phase2_readiness != current.capabilities.phase2_readiness
            || candidate.organizations.iter().map(|org| &org.plan)
                .ne(current.organizations.iter().map(|org| &org.plan));
        if stored_changed {
            // Saved so a relaunch starts from the current roles, not the ones at sign-in.
            inner.set_session(Some(candidate));
        }
        let changed = serde_json::to_value(snapshot(&inner)).ok() != before;
        (true, changed)
    }

    /// Return a native-only snapshot suitable for account-bound services.
    /// Access tokens never cross the Tauri command boundary.
    pub(crate) fn context(&self) -> Option<AccountContext> {
        self.ensure_loaded();
        self.adopt_runtime_rotation();
        self.refresh_if_needed();
        self.cached_context()
    }

    /// Force a token rotation after an upstream HTTP 401 rejected `rejected`,
    /// returning the refreshed context if a newer access token is available.
    pub(crate) fn refresh_rejected(&self, rejected: &AccountContext) -> Option<AccountContext> {
        if crate::data_privacy::enabled() {
            return None;
        }
        self.ensure_loaded();
        self.adopt_runtime_rotation();
        if let Some((_, changed)) =
            self.rotate_if_needed(Some((rejected.generation, &rejected.access_token)))
        {
            if changed {
                self.announce();
            }
        }
        self.cached_context()
            .filter(|next| next.access_token != rejected.access_token)
    }

    /// The server refused `token` with a 401 before it was due to expire.
    /// Asks nothing itself: the next [`Self::context`] renews it when due.
    pub(crate) fn note_refused(&self, token: &str) {
        self.note_refused_at(token, Instant::now());
    }

    fn note_refused_at(&self, token: &str, now: Instant) {
        let mut inner = self.inner.lock().unwrap();
        if inner.session.as_ref().is_none_or(|session| session.access_token != token) {
            return;
        }
        let tries = match inner.refused.as_ref() {
            Some(known) if known.token.as_ref().is_some_and(|known| known.as_str() == token) => return,
            // The token that took the place of a refused one is refused too.
            Some(before) if now.saturating_duration_since(before.at) < REFUSED_RENEW_MAX => before.tries,
            _ => 0,
        };
        log::info!("the account service refused this session before it expired; renewing it");
        inner.refused = Some(RefusedToken {
            token: Some(Zeroizing::new(token.into())),
            at: now,
            tries,
            renew_at: now + refused_renew_wait(tries),
        });
    }

    /// Whether the server refused `token`: nothing is sent with it.
    pub(crate) fn is_refused(&self, token: &str) -> bool {
        self.inner
            .lock()
            .unwrap()
            .refused
            .as_ref()
            .is_some_and(|refused| refused.token.as_ref().is_some_and(|known| known.as_str() == token))
    }

    #[cfg(test)]
    fn refused_renewal_due(&self, token: &str, now: Instant) -> bool {
        self.inner.lock().unwrap().refused_renewal_due(token, now)
    }

    /// `token` is about to be renewed. Under the refresh gate, so whoever
    /// waited for it finds the next one not due yet.
    fn note_renewal_try(&self, token: &str, now: Instant) {
        if let Some(refused) = self
            .inner
            .lock()
            .unwrap()
            .refused
            .as_mut()
            .filter(|refused| refused.token.as_ref().is_some_and(|known| known.as_str() == token))
        {
            refused.tries += 1;
            refused.at = now;
            refused.renew_at = now + refused_renew_wait(refused.tries);
        }
    }

    fn cached_context(&self) -> Option<AccountContext> {
        let inner = self.inner.lock().unwrap();
        inner.session.as_ref().map(|session| AccountContext {
            access_token: session.access_token.clone(),
            user_id: session.cloud.user_id.clone(),
            email: session.cloud.email.clone(),
            display_name: session
                .cloud
                .display_name
                .clone()
                .unwrap_or_else(|| session.cloud.email.clone()),
            profile_id: session.cloud.cloud_profile_id.clone(),
            organization_id: session.cloud.active_org_id.clone().unwrap_or_default(),
            relay_entitled: session.capabilities.flags.get("relay.use") == Some(&true),
            generation: inner.generation,
        })
    }

    /// The signed-in user, profile and the Organizations cloud work may
    /// reach, as last loaded, without a Keychain load or token refresh:
    /// cheap enough to poll, and never waiting on either (the account lock
    /// is not held across them).
    pub(crate) fn current_generation(&self) -> u64 { self.inner.lock().unwrap().generation }

    pub(crate) fn current_scope(&self) -> Option<CloudScope> {
        let inner = self.inner.lock().unwrap();
        inner.session.as_ref().map(cloud_scope)
    }

    /// [`Self::current_scope`] for whoever drops what a previous identity
    /// left behind (connections, keys, the outbox, the transcript cache):
    /// `None` while a sign-out waits for the Keychain, because the session
    /// is then out of memory but comes back if the Keychain refuses. Nothing
    /// is dropped until the sign-out is confirmed. Read in one step with the
    /// outcome, so a refused sign-out is never seen as signed out.
    pub(crate) fn settled_scope(&self) -> Option<Option<CloudScope>> {
        let inner = self.inner.lock().unwrap();
        (inner.ending == 0).then(|| inner.session.as_ref().map(cloud_scope))
    }

    /// The context for a cloud call in `organization_id` (CS-18). The active
    /// Organization is always allowed; another one only when the server
    /// authorizes by membership and the user is a member. The access says
    /// what keeps the answer current (see [`Self::is_current_in`]).
    pub(crate) fn context_in(&self, organization_id: &str) -> Result<(AccountContext, OrgAccess), &'static str> {
        let mut context = self.context().ok_or("account_signed_out")?;
        let scope = self.current_scope().ok_or("account_signed_out")?;
        if scope.user_id != context.user_id || !scope.allows(organization_id) {
            return Err("cloud_organization_unavailable");
        }
        context.organization_id = organization_id.to_string();
        Ok((context, if scope.multi_org { OrgAccess::Member } else { OrgAccess::Active }))
    }

    /// The organizations reporting `feature`, for work that spans them.
    pub(crate) fn phase2_ready_orgs(&self, feature: &str) -> Vec<String> {
        if crate::data_privacy::enabled() || !PHASE2_FEATURES.contains(&feature) { return Vec::new(); }
        let inner = self.inner.lock().unwrap();
        inner.session.as_ref().map(|session| {
            session.organizations.iter().map(|org| org.org_id.clone())
                .filter(|org| phase2_enabled(session, feature, Some(org)))
                .collect()
        }).unwrap_or_default()
    }

    pub(crate) fn phase2_ready(&self, feature: &str, org: Option<&str>, context: Option<&AccountContext>) -> bool {
        if crate::data_privacy::enabled() || !PHASE2_FEATURES.contains(&feature) { return false; }
        let inner = self.inner.lock().unwrap();
        inner.session.as_ref().is_some_and(|session| {
            context.is_none_or(|context| {
                inner.generation == context.generation && session.access_token == context.access_token
            }) && phase2_enabled(session, feature, org)
        })
    }

    /// PRO-125 authorizes read markers by membership even on an inactive target.
    /// This does not widen the authorization of existing cloud APIs.
    pub(crate) fn inbox_member_context(&self, organization: &str) -> Result<AccountContext, &'static str> {
        let mut context = self.context().ok_or("account_signed_out")?;
        if !self.inbox_member_is_current(&context, organization) {
            return Err("cloud_organization_unavailable");
        }
        context.organization_id = organization.into();
        Ok(context)
    }

    pub(crate) fn inbox_member_is_current(&self, context: &AccountContext, organization: &str) -> bool {
        self.scope_if_same_account(context).is_some_and(|scope| scope.members.contains(organization))
    }

    /// [`Self::is_current`] for a context from [`Self::context_in`]: a
    /// member Organization's answer stays current across a change of the
    /// default Organization, and is fenced by the account and the membership.
    pub(crate) fn is_current_in(&self, context: &AccountContext, access: OrgAccess) -> bool {
        match access {
            OrgAccess::Active => self.is_current(context),
            OrgAccess::Member => {
                let inner = self.inner.lock().unwrap();
                inner.generation == context.generation
                    && inner.session.as_ref().is_some_and(|session| {
                        let scope = cloud_scope(session);
                        scope.user_id == context.user_id
                            && scope.profile_id == context.profile_id
                            && scope.multi_org
                            && scope.allows(&context.organization_id)
                    })
            }
        }
    }

    /// Whether the signed-in session's server reports this capability flag.
    pub(crate) fn has_capability(&self, flag: &str) -> bool {
        self.inner.lock().unwrap().session.as_ref().is_some_and(|session| session.capabilities.flags.get(flag) == Some(&true))
    }

    /// Whether the server offers the cross-organization catalog feed (PRO-74).
    pub(crate) fn catalog_feed(&self) -> bool {
        self.inner.lock().unwrap().session.as_ref().is_some_and(catalog_feed)
    }

    /// For an answer that spans Organizations (the catalog feed): the scope of
    /// now, if the account that asked is still the one signed in. The caller
    /// keeps only the Organizations this scope allows.
    pub(crate) fn scope_if_same_account(&self, context: &AccountContext) -> Option<CloudScope> {
        let inner = self.inner.lock().unwrap();
        if inner.generation != context.generation {
            return None;
        }
        let scope = cloud_scope(inner.session.as_ref()?);
        (scope.user_id == context.user_id && scope.profile_id == context.profile_id).then_some(scope)
    }

    /// Fence native service responses against sign-out or account replacement.
    /// A request may finish after either event, but its Organization data must
    /// never be returned to the webview in the new account generation.
    pub(crate) fn is_current(&self, context: &AccountContext) -> bool {
        let inner = self.inner.lock().unwrap();
        inner.generation == context.generation
            && inner.session.as_ref().is_some_and(|session| {
                session.cloud.user_id == context.user_id
                    && session.cloud.cloud_profile_id == context.profile_id
                    && session.cloud.active_org_id.as_deref().unwrap_or_default()
                        == context.organization_id
            })
    }

    /// The signed-in user and the webview's context revision, as last loaded,
    /// without a Keychain load or token refresh. Writes of per-user files are
    /// fenced by the revision so a late write never lands in the next account.
    /// The signed-in account as the page knows it (`context.account`); `None` while signed out.
    pub(crate) fn current_account_key(&self) -> Option<String> {
        let inner = self.inner.lock().unwrap();
        inner.session.as_ref().map(|session| account_key(&session.cloud.user_id, &session.cloud.cloud_profile_id))
    }

    pub(crate) fn current_revision(&self) -> Option<(String, String)> {
        let inner = self.inner.lock().unwrap();
        inner.session.as_ref().map(|session| {
            let scope = context_scope(&session.cloud.user_id, &session.cloud.cloud_profile_id, session.cloud.active_org_id.as_deref().unwrap_or_default());
            (session.cloud.user_id.clone(), format!("{scope}:{}", inner.generation))
        })
    }

    pub(crate) fn support_scope(&self, revision: &str) -> Option<CloudScope> {
        let inner = self.inner.lock().unwrap();
        let session = inner.session.as_ref()?;
        let scope = cloud_scope(session);
        let key = context_scope(&scope.user_id, &scope.profile_id, &scope.active_org_id);
        (revision == format!("{key}:{}", inner.generation)).then_some(scope)
    }

    pub(crate) fn context_revision(context: &AccountContext) -> String {
        format!("{}:{}", context_scope(&context.user_id, &context.profile_id, &context.organization_id), context.generation)
    }

    /// Create an organization with a caller-owned idempotency key, then select
    /// it through the server-authoritative profile endpoint. The key is never
    /// persisted in the account session and is safe to reuse after a timeout.
    /// A create whose selection failed is still a create: it is returned with
    /// `selected: false`, so the caller keeps the organization's id and only
    /// selects it next time (PRO-16).
    pub(crate) fn create_organization(
        &self,
        name: &str,
        idempotency_key: &str,
        slug: Option<&str>,
    ) -> Result<OrganizationCreated> {
        let context = self
            .context()
            .ok_or_else(|| anyhow!("account is signed out"))?;
        let name = name.trim();
        if name.is_empty() || idempotency_key.trim().is_empty() {
            return Err(anyhow!("organization name and idempotency key are required"));
        }
        let body = match slug.map(str::trim).filter(|value| !value.is_empty()) {
            Some(slug) => json!({ "name": name, "slug": slug }),
            None => json!({ "name": name }),
        };
        let organization: OrganizationSummary = post_authenticated(
            ORGANIZATIONS_PATH,
            body,
            Some(&context.access_token),
            Some(idempotency_key),
        )?;
        // Why it failed stays in the log: the interface says what to do next.
        let selected = match self.select_organization(&organization.id, &context) {
            Ok(()) => true,
            Err(error) => {
                log::warn!("created organization {} but could not select it: {error:#}", organization.id);
                false
            }
        };
        Ok(OrganizationCreated { organization, selected })
    }

    pub(crate) fn check_organization_slug_availability(
        &self,
        slug: &str,
        organization_id: Option<&str>,
    ) -> Result<OrganizationSlugAvailability> {
        let context = self
            .context()
            .ok_or_else(|| anyhow!("account is signed out"))?;
        let mut request = cloud_agent()
            .get(&endpoint(&format!("{ORGANIZATIONS_PATH}/slug-availability")))
            .query("slug", slug.trim())
            .set("authorization", &format!("Bearer {}", context.access_token));
        if let Some(org_id) = organization_id.map(str::trim).filter(|v| !v.is_empty()) {
            request = request.query("organizationId", org_id);
        }
        let response = request
            .call()
            .map_err(|error| anyhow!("account service request failed: {error}"))?;
        response
            .into_json::<OrganizationSlugAvailability>()
            .map_err(|error| anyhow!("account service returned invalid JSON: {error}"))
    }

    fn select_organization(&self, organization_id: &str, context: &AccountContext) -> Result<()> {
        self.select_organization_with(organization_id, context, || post_authenticated(
            ACTIVE_ORGANIZATION_PATH,
            json!({ "orgId": organization_id }),
            Some(&context.access_token),
            None,
        ))?;
        self.refresh_roles_after_context_change();
        Ok(())
    }

    fn select_organization_with(&self, organization_id: &str, context: &AccountContext,
        request: impl FnOnce() -> Result<SelectionBody>) -> Result<()> {
        // Deletion uses this same gate: a selection response fetched before a
        // committed removal must not restore that organization's membership.
        let _gate = self.refresh_gate.lock().unwrap();
        if !self.is_current(context) { return Err(anyhow!("account context changed while selecting organization")); }
        let body = request()?;
        if !selection_matches(organization_id, body.cloud.active_org_id.as_deref()) {
            return Err(anyhow!("account service selected a different organization"));
        }
        {
            let mut inner = self.inner.lock().unwrap();
            let current = inner.session.as_ref();
            if inner.generation != context.generation
                || current.map(|session| session.cloud.user_id.as_str()) != Some(context.user_id.as_str())
                || current.map(|session| session.cloud.cloud_profile_id.as_str()) != Some(context.profile_id.as_str())
                || current.and_then(|session| session.cloud.active_org_id.as_deref())
                    != (!context.organization_id.is_empty()).then_some(context.organization_id.as_str())
            {
                return Err(anyhow!("account context changed while selecting organization"));
            }
            let mut session = inner.session.clone().ok_or_else(|| anyhow!("account is signed out"))?;
            session.capabilities.phase2_readiness = serde_json::Value::Null;
            session.cloud.active_org_id = body.cloud.active_org_id;
            session.cloud.active_org_name = body.cloud.active_org_name;
            if !body.organizations.is_empty() {
                session.organizations = body.organizations;
            }
            inner.set_session(Some(session));
        }
        drop(_gate);
        self.store().map_err(StoreError::into_error).context("save selected organization")
    }

    /// Save an organization's cloud computer name and colour (PRO-370), any
    /// organization the person manages, whichever is active. Fenced by the
    /// account context it was asked for; the saved values go into the
    /// account snapshot so every view shows them before the next refresh.
    pub(crate) fn save_computer_identity(&self, organization_id: &str, revision: &str, name: Option<&str>, color: Option<&str>) -> Result<()> {
        if let Some(name) = name {
            let valid = (1..=40).contains(&name.len())
                && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && !name.starts_with('-') && !name.ends_with('-') && !name.contains("--");
            if !valid { return Err(anyhow!("invalid_computer_name")); }
        }
        if color.is_some_and(|color| !COMPUTER_COLORS.contains(&color)) { return Err(anyhow!("invalid_computer_color")); }
        if organization_id.is_empty() || !organization_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
            return Err(anyhow!("invalid organization"));
        }
        let context = self.context().ok_or_else(|| anyhow!("account is signed out"))?;
        if Self::context_revision(&context) != revision { return Err(anyhow!("account context changed")); }
        let (target, access) = self.context_in(organization_id).map_err(|error| anyhow!(error))?;
        if target.user_id != context.user_id || target.profile_id != context.profile_id { return Err(anyhow!("account context changed")); }
        let saved: ComputerIdentity = send_authenticated(
            "PUT",
            &format!("{ORGANIZATIONS_PATH}/{organization_id}/computer"),
            json!({ "computerName": name, "computerColor": color }),
            Some(&target.access_token),
        )?;
        if !self.is_current_in(&target, access) { return Err(anyhow!("account context changed after saving the computer")); }
        let mut inner = self.inner.lock().unwrap();
        if inner.generation != target.generation || inner.session.as_ref().is_none_or(|session| session.cloud.user_id != target.user_id || session.cloud.cloud_profile_id != target.profile_id) {
            return Err(anyhow!("account context changed after saving the computer"));
        }
        if let Some(org) = inner.session.as_mut().and_then(|session| session.organizations.iter_mut().find(|org| org.org_id == organization_id)) {
            org.computer_name = saved.computer_name;
            org.computer_color = saved.computer_color;
        }
        Ok(())
    }

    pub(crate) fn select_organization_for_revision(&self, organization_id: &str, revision: &str) -> Result<()> {
        let context = self.context().ok_or_else(|| anyhow!("account is signed out"))?;
        if Self::context_revision(&context) != revision { return Err(anyhow!("account context changed")); }
        self.select_organization(organization_id, &context)
    }

    pub fn begin_sign_in(self: &Arc<Self>, app: &AppHandle) -> Result<AccountStatus> {
        crate::data_privacy::require_network()?;
        self.ensure_loaded();
        {
            let inner = self.inner.lock().unwrap();
            if inner.session.is_some() {
                return Ok(snapshot(&inner));
            }
        }

        let pending = PendingAuth {
            generation: 0,
            code_verifier: random_url_token(),
            nonce: random_url_token(),
            state: random_url_token(),
            started_at: Instant::now(),
        };
        let links = DesktopLinks::for_identifier(&app.config().identifier);
        let authorize_url = authorize_url(&pending, links)?;
        let generation = {
            let mut inner = self.inner.lock().unwrap();
            inner.generation = inner.generation.wrapping_add(1);
            let generation = inner.generation;
            inner.pending = Some(PendingAuth {
                generation,
                ..pending
            });
            inner.signing_in = true;
            inner.last_error = None;
            inner.access_revoked_org = None;
            generation
        };

        if let Err(error) = app.opener().open_url(authorize_url.as_str(), None::<&str>) {
            let mut inner = self.inner.lock().unwrap();
            if inner.generation == generation {
                inner.pending = None;
                inner.signing_in = false;
                inner.last_error = Some("The sign-in page could not be opened.".into());
            }
            return Err(error).context("open the TerminalX sign-in page");
        }

        let manager = self.clone();
        let timeout_app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(AUTH_TIMEOUT).await;
            let expired = {
                let mut inner = manager.inner.lock().unwrap();
                let current = inner.pending.as_ref().map(|pending| pending.generation);
                if current == Some(generation) {
                    inner.pending = None;
                    inner.signing_in = false;
                    inner.last_error = Some("Sign-in timed out. Try again.".into());
                    true
                } else {
                    false
                }
            };
            if expired {
                manager.emit(&timeout_app);
            }
        });

        let status = self.snapshot();
        self.emit(app);
        Ok(status)
    }

    pub fn begin_sso_sign_in(
        self: &Arc<Self>,
        app: &AppHandle,
        organization_id: &str,
        connection_id: Option<&str>,
    ) -> Result<AccountStatus> {
        crate::data_privacy::require_network()?;
        self.ensure_loaded();

        let pending = PendingAuth {
            generation: 0,
            code_verifier: random_url_token(),
            nonce: random_url_token(),
            state: random_url_token(),
            started_at: Instant::now(),
        };
        let links = DesktopLinks::for_identifier(&app.config().identifier);
        let authorize_url = sso_authorize_url(&pending, links, organization_id, connection_id)?;
        let generation = {
            let mut inner = self.inner.lock().unwrap();
            inner.generation = inner.generation.wrapping_add(1);
            let generation = inner.generation;
            inner.pending = Some(PendingAuth {
                generation,
                ..pending
            });
            inner.signing_in = true;
            inner.last_error = None;
            inner.access_revoked_org = None;
            generation
        };

        if let Err(error) = app.opener().open_url(authorize_url.as_str(), None::<&str>) {
            let mut inner = self.inner.lock().unwrap();
            if inner.generation == generation {
                inner.pending = None;
                inner.signing_in = false;
                inner.last_error = Some("The single sign-on page could not be opened.".into());
            }
            return Err(error).context("open the TerminalX SSO sign-in page");
        }

        let manager = self.clone();
        let timeout_app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(AUTH_TIMEOUT).await;
            let expired = {
                let mut inner = manager.inner.lock().unwrap();
                let current = inner.pending.as_ref().map(|pending| pending.generation);
                if current == Some(generation) {
                    inner.pending = None;
                    inner.signing_in = false;
                    inner.last_error = Some("Single sign-on timed out. Try again.".into());
                    true
                } else {
                    false
                }
            };
            if expired {
                manager.emit(&timeout_app);
            }
        });

        let status = self.snapshot();
        self.emit(app);
        Ok(status)
    }

    pub fn cancel_sign_in(&self, app: &AppHandle) -> AccountStatus {
        {
            let mut inner = self.inner.lock().unwrap();
            inner.pending = None;
            inner.signing_in = false;
        }
        let status = self.snapshot();
        self.emit(app);
        status
    }

    /// Return the removal generation as well as the UI status. A later sign-in
    /// may already own the account by the time the logout request finishes.
    pub fn sign_out(&self, app: &AppHandle) -> (AccountStatus, u64) {
        self.ensure_loaded();
        // Signed out with the token the runtime may have rotated meanwhile,
        // so the account service ends the session, not a superseded token.
        self.adopt_runtime_rotation();
        let (session, generation) = self.end_session();
        // The runtime ends its relay registration (PRO-368).
        self.sync_runtime_copy_after(session.as_ref());
        let status = self.snapshot();
        self.emit(app);

        if let Some(session) = session {
            if let Err(error) = logout(&session) {
                log::debug!("TerminalX account logout request failed: {error}");
            }
        }
        (status, generation)
    }

    /// Sign out on this Mac: at once in memory (everything made for the
    /// account is fenced by the new generation), then in the Keychain.
    /// Returns the session that ended and its removal generation, captured
    /// together under the account lock, for the server and publishers. When the
    /// Keychain keeps the session it is still signed in, as the next launch
    /// would find: the session is put back and no session is returned.
    fn end_session(&self) -> (Option<DesktopSession>, u64) {
        let (generation, session) = {
            let mut inner = self.inner.lock().unwrap();
            inner.loaded = true;
            inner.generation = inner.generation.wrapping_add(1);
            inner.pending = None;
            inner.signing_in = false;
            inner.last_error = None;
            inner.access_revoked_org = None;
            inner.session_unreadable = false;
            inner.last_load_error = None;
            inner.store_failed = false;
            inner.last_store_retry = None;
            inner.store_failed_message = None;
            let session = inner.session.take();
            // Counted even with no session in memory: one that could not be
            // read is removed too. Out of memory from here, so a save or a
            // refresh that is under way writes nothing of it back.
            inner.set_session(None);
            // Not confirmed until the Keychain answers (see `settled_scope`).
            inner.ending += 1;
            (inner.generation, session)
        };
        let stored = self.store();
        let mut inner = self.inner.lock().unwrap();
        // With the outcome, in one step: confirmed, or put back just below.
        inner.ending -= 1;
        let Err(error) = stored else { return (session, generation) };
        log::warn!("could not remove TerminalX account session from Keychain: {:#}", error.into_error());
        // A sign-in begun meanwhile owns the account now.
        if inner.generation == generation {
            inner.last_error = Some(concat!("Sign-out could not remove the account session from ", secret_store!(), ".").into());
            if inner.session.is_none() && session.is_some() {
                inner.set_session(session);
            }
        }
        (None, generation)
    }

    pub fn handle_deep_link(self: &Arc<Self>, app: &AppHandle, url: &Url) -> bool {
        let links = DesktopLinks::for_identifier(&app.config().identifier);
        if !links.is_auth_callback(url) {
            return false;
        }
        let action = self.claim_callback(url);
        self.act_on_callback(app, action, links);
        true
    }

    /// A sign-in link the reader pasted, for when the browser's button could
    /// not reach this app: a development build run as a bare binary has no
    /// URL scheme registered with macOS, so `terminalx-dev://` opens nothing.
    /// It is held to exactly what a delivered link is: this app's own
    /// callback, for the sign-in under way, within its time.
    pub fn paste_callback(self: &Arc<Self>, app: &AppHandle, link: &str) -> Result<()> {
        let url = Url::parse(link.trim()).map_err(|_| anyhow!("That isn't a link. Copy the whole link from the browser's Open button."))?;
        let links = DesktopLinks::for_identifier(&app.config().identifier);
        if !links.is_auth_callback(&url) {
            return Err(anyhow!("That isn't a sign-in link for this app. Copy the link from the Open {} button.", app.package_info().name));
        }
        match self.claim_callback(&url) {
            CallbackAction::Ignore => Err(anyhow!("That link belongs to another sign-in. Start signing in again, then paste the new link.")),
            action => {
                self.act_on_callback(app, action, links);
                Ok(())
            }
        }
    }

    fn act_on_callback(self: &Arc<Self>, app: &AppHandle, action: CallbackAction, links: DesktopLinks) {
        match action {
            CallbackAction::Ignore => {}
            CallbackAction::Failed => self.emit(app),
            CallbackAction::Exchange { pending, code } => {
                let manager = self.clone();
                let app = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let outcome = exchange_code(&pending, &code, links);
                    manager.finish_exchange(&app, pending.generation, outcome);
                });
            }
        }
    }

    fn claim_callback(&self, url: &Url) -> CallbackAction {
        let returned_state = url
            .query_pairs()
            .find_map(|(key, value)| (key == "state").then(|| value.into_owned()));
        let mut inner = self.inner.lock().unwrap();
        let Some(expected) = inner.pending.as_ref() else {
            return CallbackAction::Ignore;
        };
        if returned_state.as_deref() != Some(expected.state.as_str()) {
            return CallbackAction::Ignore;
        }

        let pending = inner
            .pending
            .take()
            .expect("pending authentication disappeared");
        if pending.started_at.elapsed() > AUTH_TIMEOUT {
            inner.signing_in = false;
            inner.last_error = Some("That sign-in link expired. Try again.".into());
            return CallbackAction::Failed;
        }
        if let Some(error_code) = url
            .query_pairs()
            .find_map(|(key, value)| (key == "error").then(|| value.into_owned()))
        {
            let description = url
                .query_pairs()
                .find_map(|(key, value)| (key == "error_description").then(|| value.into_owned()))
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            let provider = url
                .query_pairs()
                .find_map(|(key, value)| (key == "provider").then(|| value.into_owned()))
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            inner.signing_in = false;
            inner.last_error = Some(match (provider, description) {
                (Some(provider), Some(reason)) if !reason.starts_with(&provider) => {
                    format!("{provider}: {reason}")
                }
                (_, Some(reason)) => reason,
                (Some(provider), None) => format!("{provider} sign-in failed ({error_code})."),
                (None, None) => "Sign-in was cancelled.".into(),
            });
            return CallbackAction::Failed;
        }
        let code = url
            .query_pairs()
            .find_map(|(key, value)| (key == "code").then(|| value.into_owned()));
        let Some(code) = code.filter(|code| !code.trim().is_empty()) else {
            inner.signing_in = false;
            inner.last_error = Some("The sign-in response was incomplete. Try again.".into());
            return CallbackAction::Failed;
        };
        CallbackAction::Exchange { pending, code }
    }

    fn finish_exchange(
        &self,
        app: &AppHandle,
        generation: u64,
        outcome: Result<DesktopSession, CloudError>,
    ) {
        if !self.apply_exchange(generation, outcome) {
            return;
        }
        // Signed in as soon as the exchange answers; the Keychain follows.
        self.emit(app);
        if self.persist(generation, Some(SIGN_IN_NOT_SAVED)) {
            self.emit(app);
        }
        self.sync_runtime_copy();
        self.refresh_roles_after_context_change();
    }

    /// Take a sign-in's outcome, in memory. False when the sign-in it belongs
    /// to is no longer the pending one.
    fn apply_exchange(&self, generation: u64, outcome: Result<DesktopSession, CloudError>) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if inner.generation != generation || !inner.signing_in {
            return false;
        }
        inner.signing_in = false;
        match outcome {
            Ok(session) => {
                inner.loaded = true;
                inner.last_error = None;
                inner.last_load_error = None;
                inner.store_failed_message = None;
                inner.access_revoked_org = None;
                inner.session_unreadable = false;
                inner.refused = None;
                inner.set_session(Some(session));
            }
            Err(CloudError::SessionRejected) => {
                inner.last_error = Some("That sign-in link was invalid or expired. Try again.".into());
            }
            Err(error) => {
                if let CloudError::AccessRevoked(ref org) = error {
                    inner.access_revoked_org = org.clone();
                }
                inner.last_error = Some(friendly_cloud_error(&error));
            }
        }
        true
    }

    /// Take a refresh's outcome, in memory; true when what the webview sees
    /// changed (organizations and their cloud capabilities, identity,
    /// sign-out, the error, or the expiry the webview schedules its own
    /// refresh from). The caller stores it with [`Self::settle`].
    fn apply_refresh(&self, generation: u64, session: &DesktopSession, result: Result<DesktopSession, CloudError>) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let before = serde_json::to_value(snapshot(&inner)).ok();
        let Some(current) = inner.session.as_ref() else { return false };
        if inner.generation != generation || current.refresh_token != session.refresh_token {
            return false;
        }

        match result {
            Ok(mut refreshed) => {
                // Token rotation does not include the readiness snapshot. Keep
                // the latest capabilities read for this user and profile.
                if refreshed.cloud.user_id == current.cloud.user_id
                    && refreshed.cloud.cloud_profile_id == current.cloud.cloud_profile_id
                {
                    refreshed.capabilities.phase2_readiness = current.capabilities.phase2_readiness.clone();
                } else {
                    inner.refused = None;
                }
                inner.last_error = None;
                inner.access_revoked_org = None;
                inner.set_session(Some(refreshed));
            }
            Err(CloudError::AccessRevoked(org)) => {
                inner.set_session(None);
                inner.access_revoked_org = org.clone();
                inner.last_error = Some(access_revoked_message(org.as_deref()));
            }
            Err(CloudError::SsoRequired { organization_name, provider_name }) => {
                inner.set_session(None);
                inner.last_error = Some(friendly_cloud_error(&CloudError::SsoRequired {
                    organization_name,
                    provider_name,
                }));
            }
            Err(CloudError::SessionRejected) => {
                inner.set_session(None);
                inner.last_error = Some("Your TerminalX session expired. Sign in again.".into());
            }
            Err(CloudError::Http(_)) => {
                inner.last_error = Some("TerminalX could not reach the account service. Try again.".into());
            }
            Err(error) => {
                inner.last_error = Some(friendly_cloud_error(&error));
            }
        }
        serde_json::to_value(snapshot(&inner)).ok() != before
    }

    /// Wait briefly for any in-flight token refresh to finish and flush any
    /// unsaved session revision to the secret store off the caller's thread.
    /// Safe to call from `RunEvent::Exit` or right before an update install.
    pub fn flush_pending(self: &Arc<Self>) {
        self.flush_pending_within(SHUTDOWN_DRAIN_TIMEOUT);
    }

    fn flush_pending_within(self: &Arc<Self>, budget: Duration) {
        let deadline = Instant::now() + budget;
        let still_active = {
            let mut state = self
                .refresh_activity
                .0
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            while state.active {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    log::warn!("timed out waiting for in-flight account refresh during flush");
                    break;
                };
                let (guard, timeout) = self
                    .refresh_activity
                    .1
                    .wait_timeout(state, remaining)
                    .unwrap_or_else(PoisonError::into_inner);
                state = guard;
                if timeout.timed_out() && state.active {
                    log::warn!("timed out waiting for in-flight account refresh during flush");
                    break;
                }
            }
            state.active
        };
        if still_active {
            return;
        }
        let needs_store = {
            let inner = self.inner.lock().unwrap();
            inner.stored_revision != inner.revision
        };
        if !needs_store {
            return;
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            log::warn!("skipping pending account store flush: drain budget exhausted");
            return;
        };
        // Never invoke Security.framework / Secret Service / DPAPI synchronously
        // on the main thread (RunEvent::Exit) and never wait past `deadline`.
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let manager = Arc::clone(self);
        match std::thread::Builder::new()
            .name("account-store-flush".into())
            .spawn(move || {
                if let Err(error) = manager.store() {
                    log::warn!(
                        "could not flush pending TerminalX account session change to Keychain: {:#}",
                        error.into_error()
                    );
                }
                let _ = tx.send(());
            }) {
            Ok(_) => {
                if rx.recv_timeout(remaining).is_err() {
                    log::warn!("timed out flushing pending TerminalX account session change to Keychain");
                }
            }
            Err(error) => {
                log::warn!("could not spawn account-store-flush thread: {error}");
            }
        }
    }

    /// Pause new token refreshes while the returned guard is held, and drain
    /// any in-flight refresh or unsaved secret-store write before returning.
    pub fn pause_refreshes_and_flush(self: &Arc<Self>) -> RefreshPauseGuard {
        {
            let mut state = self
                .refresh_activity
                .0
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            state.pauses += 1;
        }
        let guard = RefreshPauseGuard {
            manager: Arc::clone(self),
        };
        self.flush_pending();
        guard
    }

    /// Stop new token refreshes from starting and flush any in-flight refresh
    /// or unsaved secret-store write before exit.
    pub fn shutdown(self: &Arc<Self>) {
        {
            let _state = self
                .refresh_activity
                .0
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            self.shutting_down.store(true, Ordering::Release);
        }
        self.flush_pending();
    }

    fn begin_refresh(&self) -> Option<RefreshGuard<'_>> {
        let mut state = self
            .refresh_activity
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if self.shutting_down.load(Ordering::Acquire) || state.pauses > 0 {
            return None;
        }
        state.active = true;
        Some(RefreshGuard {
            activity: &self.refresh_activity,
        })
    }

    /// Whether the loaded session currently needs a token renewal.
    fn needs_refresh(&self) -> bool {
        if crate::data_privacy::enabled() || self.shutting_down.load(Ordering::Acquire) {
            return false;
        }
        let inner = self.inner.lock().unwrap();
        inner.session.as_ref().is_some_and(|session| {
            should_refresh(session.expires_at, now_ms())
                || inner.refused_renewal_due(&session.access_token, Instant::now())
        })
    }

    /// Start at most one background token refresh when the loaded session is
    /// due for renewal, returning immediately so status reads never stall on
    /// slow or offline networks.
    fn spawn_refresh_if_needed(self: &Arc<Self>) -> bool {
        if !self.needs_refresh() {
            return false;
        }
        {
            let mut state = self
                .refresh_activity
                .0
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if self.shutting_down.load(Ordering::Acquire)
                || state.pauses > 0
                || state.active
                || state.bg_scheduled
            {
                return false;
            }
            state.bg_scheduled = true;
        }
        let slot = BackgroundRefreshSlot {
            manager: Arc::clone(self),
        };
        if let Err(error) = std::thread::Builder::new()
            .name("account-status-refresh".into())
            .spawn(move || {
                let manager = Arc::clone(&slot.manager);
                let changed = if crate::data_privacy::enabled() {
                    false
                } else {
                    manager.retry_unsaved_store_if_needed(false);
                    manager
                        .rotate_if_needed(None)
                        .is_some_and(|(_, changed)| changed)
                };
                // Clear the in-flight background flag before announcing so a
                // status read triggered by the event sees no stale slot.
                drop(slot);
                if changed {
                    manager.announce();
                }
            })
        {
            log::warn!("could not spawn account-status-refresh thread: {error}");
            return false;
        }
        true
    }

    /// Rotate the tokens when they are about to expire; true when it asked.
    fn refresh_if_needed(&self) -> bool {
        if crate::data_privacy::enabled() { return false; }
        self.retry_unsaved_store_if_needed(false);
        let Some((_, changed)) = self.rotate_if_needed(None) else { return false };
        if changed {
            self.announce();
        }
        true
    }

    /// Rotate expiring tokens or the exact token rejected by a profile save,
    /// then persist the answer before releasing the cross-process lock.
    /// Returns the generation it was asked for and whether what the webview
    /// sees changed; the caller announces outside the lock.
    fn rotate_if_needed(&self, rejected: Option<(u64, &str)>) -> Option<(u64, bool)> {
        self.rotate_if_needed_with(rejected, |session| self.ask_for_renewal(session))
    }

    #[cfg(not(test))]
    fn ask_for_renewal(&self, session: &DesktopSession) -> Result<DesktopSession, CloudError> {
        refresh(session)
    }

    #[cfg(test)]
    fn ask_for_renewal(&self, session: &DesktopSession) -> Result<DesktopSession, CloudError> {
        self.renewals.lock().unwrap().as_mut().map_or(Err(CloudError::Transport), |answer| answer(session))
    }

    fn rotate_if_needed_with(
        &self,
        rejected: Option<(u64, &str)>,
        do_refresh: impl FnOnce(&DesktopSession) -> Result<DesktopSession, CloudError>,
    ) -> Option<(u64, bool)> {
        if self.shutting_down.load(Ordering::Acquire) {
            return None;
        }
        // Refresh tokens rotate. Serializing this section prevents two status
        // reads from submitting the same token family at once.
        let _gate = self.refresh_gate.lock().unwrap();
        let due = || {
            let inner = self.inner.lock().unwrap();
            inner.session.as_ref().and_then(|session| {
                let due = match rejected {
                    Some((generation, token)) => {
                        inner.generation == generation && session.access_token == token
                    }
                    None => should_refresh(session.expires_at, now_ms()) || inner.refused_renewal_due(&session.access_token, Instant::now()),
                };
                due.then(|| (inner.generation, session.clone()))
            })
        };
        due()?;
        let _refresh_guard = self.begin_refresh()?;
        // Always hold the cross-process session lock during rotation, even when
        // no runtime copy is present: an exiting desktop process and a newly
        // launched one during an update must never submit the same refresh
        // token concurrently. Adopt any newer rotation from the runtime copy or
        // Keychain first, and persist the rotated tokens to Keychain and the
        // runtime copy before releasing the lock.
        let mut do_refresh = Some(do_refresh);
        let mut rotate = || -> Option<(u64, bool)> {
            let adopted_runtime = self.adopt_runtime_rotation_locked();
            let adopted_stored = self.adopt_stored_rotation_now();
            let adopted = match (adopted_runtime, adopted_stored) {
                (Some((gen_r, ch_r)), Some((gen_s, ch_s))) => Some((gen_s.max(gen_r), ch_r || ch_s)),
                (Some(r), None) => Some(r),
                (None, Some(s)) => Some(s),
                (None, None) => None,
            };
            let Some((generation, session)) = due() else { return adopted };
            self.note_renewal_try(&session.access_token, Instant::now());
            let result = do_refresh.take().expect("refresh closure runs once")(&session);
            let changed = self.apply_refresh(generation, &session, result);
            let persist_changed = self.persist(generation, Some(REFRESH_NOT_SAVED));
            self.write_runtime_copy(None);
            Some((generation, changed || persist_changed))
        };
        match self.store_root() {
            Ok(root) => match crate::machine_account::locked(&root, || Ok(rotate())) {
                Ok(rotated) => rotated,
                Err(error) => {
                    // Never rotate unlocked: a simultaneous rotation from the
                    // runtime or an overlapping desktop process during update
                    // can revoke the session on the server. Retry on the next tick.
                    log::warn!("deferring account refresh while the shared session lock is unavailable: {error:#}");
                    None
                }
            },
            Err(_) => rotate(),
        }
    }

    fn announce(&self) {
        if let Some(app) = self.app.get() {
            self.emit(app);
        }
        #[cfg(test)]
        {
            let hook = self.on_announce.lock().unwrap().clone();
            if let Some(hook) = hook {
                hook(self.snapshot());
            }
        }
    }

    /// After a change made in memory for `generation`: announce it, then
    /// bring the Keychain up to date. `save_failed` is what to show when the
    /// session could not be saved.
    fn settle(&self, generation: u64, changed: bool, save_failed: Option<&'static str>) {
        if changed {
            self.announce();
        }
        if self.persist(generation, save_failed) {
            self.announce();
        }
    }

    /// Bring the Keychain up to date with the session in memory. True when a
    /// failure changed what the webview sees: `save_failed` is shown when the
    /// session could not be saved and `generation` is still the account's.
    fn persist(&self, generation: u64, save_failed: Option<&'static str>) -> bool {
        match self.store() {
            Ok(()) => false,
            Err(StoreError::Delete(error)) => {
                log::warn!("could not remove the TerminalX account session from Keychain: {error:#}");
                false
            }
            Err(StoreError::Save(error)) => {
                log::warn!("could not save the TerminalX account session to Keychain: {error:#}");
                let Some(message) = save_failed else { return false };
                let mut inner = self.inner.lock().unwrap();
                if inner.generation != generation || inner.session.is_none() {
                    return false;
                }
                let changed = inner.last_error.as_deref() != Some(message);
                inner.last_error = Some(message.into());
                inner.store_failed_message = Some(message.into());
                changed
            }
        }
    }

    fn has_unsaved_session(&self) -> bool {
        let inner = self.inner.lock().unwrap();
        inner.session.is_some() && inner.stored_revision != inner.revision
    }

    fn retry_unsaved_store_if_needed(&self, force: bool) {
        self.retry_unsaved_store_at(Instant::now(), force);
    }

    fn retry_unsaved_store_at(&self, now: Instant, force: bool) -> bool {
        {
            let inner = self.inner.lock().unwrap();
            if inner.session.is_none()
                || inner.stored_revision == inner.revision
                || !inner.store_failed
            {
                return false;
            }
            if !force
                && inner
                    .last_store_retry
                    .is_some_and(|at| now.saturating_duration_since(at) < STORE_RETRY_INTERVAL)
            {
                return false;
            }
        }
        match self.store() {
            Ok(()) => {
                let cleared = {
                    let mut inner = self.inner.lock().unwrap();
                    let save_error = inner.store_failed_message.take();
                    let matches_save_error = save_error
                        .as_deref()
                        .is_some_and(|msg| inner.last_error.as_deref() == Some(msg))
                        || matches!(
                            inner.last_error.as_deref(),
                            Some(REFRESH_NOT_SAVED | SIGN_IN_NOT_SAVED)
                        );
                    if matches_save_error {
                        inner.last_error = None;
                        true
                    } else {
                        false
                    }
                };
                if cleared {
                    self.announce();
                }
                if self
                    .store_root()
                    .is_ok_and(|root| crate::machine_account::session_path(&root).exists())
                {
                    self.sync_runtime_copy();
                }
                true
            }
            Err(error) => {
                log::warn!(
                    "retry saving TerminalX account session to Keychain failed: {:#}",
                    error.into_error()
                );
                false
            }
        }
    }

    /// Write the session as it is in memory now to the Keychain (or remove it
    /// when signed out), unless the Keychain already has it.
    ///
    /// Every change to the session is made in memory first, under the account
    /// lock, and then stored from here with that lock released, so a Keychain
    /// call that is slow or never returns holds up nothing that reads the
    /// account. Writes are made one at a time and each writes the newest
    /// session rather than the one its caller made: a write that was waiting
    /// behind a slow one can therefore never put an older session back, or
    /// bring back one that was signed out meanwhile.
    fn store(&self) -> Result<(), StoreError> {
        let _store = self.store_gate.lock().unwrap_or_else(PoisonError::into_inner);
        let (revision, session) = {
            let inner = self.inner.lock().unwrap();
            if inner.stored_revision == inner.revision {
                return Ok(());
            }
            (inner.revision, inner.session.clone())
        };
        let result = match &session {
            Some(session) => self.save_session(session).map_err(StoreError::Save),
            None => self.delete_session().map_err(StoreError::Delete),
        };
        let mut inner = self.inner.lock().unwrap();
        match result {
            Ok(()) => {
                inner.stored_revision = revision;
                if inner.stored_revision == inner.revision {
                    inner.store_failed = false;
                    inner.last_store_retry = None;
                }
                Ok(())
            }
            Err(error) => {
                if matches!(error, StoreError::Save(_)) {
                    inner.store_failed = true;
                    inner.last_store_retry = Some(Instant::now());
                }
                Err(error)
            }
        }
    }

    // ------------------------------------------------ The runtime's copy
    //
    // While "Let other computers operate this Mac" is on, the runtime
    // registers this Mac with the relay from the account (PRO-368), with the
    // window closed too. It reads the session from
    // `<data dir>/account/session.json` (`machine_account`), which the window
    // keeps from here, mode 0600 in a 0700 folder, as a headless machine
    // keeps its own. Refresh tokens rotate, and presenting a superseded one
    // ends the whole session, so one process rotates at a time, under that
    // file's lock: the window while it is attached (the runtime asks it,
    // `account.refresh`), the runtime while it is not. Whichever rotated
    // writes the file before releasing the lock; the window takes a rotation
    // it finds there before it uses or refreshes its own tokens. With
    // neither computer hosting nor an approved phone, the file is removed
    // after any rotation in it is taken.

    /// Whether the runtime keeps a copy of the session under `root`.
    fn runtime_copy_wanted_in(root: &Path) -> bool {
        !crate::data_privacy::enabled()
            && (crate::store::settings::load_arc_in(root).machines.allow_operating
                || crate::phone::registry::has_paired_phone_in(root).unwrap_or(false))
    }

    fn store_root(&self) -> Result<PathBuf> {
        #[cfg(test)]
        {
            // Never fall back to global `crate::store::root()` in tests: an
            // unisolated AccountManager would otherwise overwrite a live
            // `$TERMINALX_HOME/account/session.json` (disconnecting a running
            // SSHHost/runtime from Relay) or race with parallel `temp_home()`
            // tests.
            self.store_root
                .get()
                .cloned()
                .ok_or_else(|| anyhow!("test AccountManager has no isolated store_root"))
        }
        #[cfg(not(test))]
        {
            crate::store::root()
        }
    }

    /// Take a rotation the runtime made, when its copy changed since the
    /// last look. Cheap enough for every [`Self::context`]: one `stat`.
    fn adopt_runtime_rotation(&self) {
        let Ok(root) = self.store_root() else { return };
        let path = crate::machine_account::session_path(&root);
        let modified = std::fs::metadata(&path).and_then(|metadata| metadata.modified()).ok();
        {
            let seen = self.runtime_copy_seen.lock().unwrap();
            if modified.is_none() || *seen == modified {
                return;
            }
        }
        let saved = match crate::machine_account::load(&root) {
            Ok(Some(saved)) => saved,
            Ok(None) => {
                *self.runtime_copy_seen.lock().unwrap() = None;
                return;
            }
            // Transient read error: do not advance `runtime_copy_seen`, so a
            // later call retries this file.
            Err(_) => return,
        };
        let (has_session, needs_adoption) = {
            let inner = self.inner.lock().unwrap();
            match inner.session.as_ref() {
                Some(current) => (
                    true,
                    crate::machine_account::rotated(
                        &current.refresh_token,
                        current.expires_at,
                        &saved,
                    ),
                ),
                None => (false, false),
            }
        };
        if !has_session {
            return;
        }
        if !needs_adoption {
            *self.runtime_copy_seen.lock().unwrap() = modified;
            return;
        }
        let adopted = match crate::machine_account::locked(&root, || {
            let adopted = self.adopt_runtime_rotation_locked();
            *self.runtime_copy_seen.lock().unwrap() =
                std::fs::metadata(&path).and_then(|metadata| metadata.modified()).ok();
            Ok(adopted)
        }) {
            Ok(adopted) => adopted,
            Err(error) => {
                log::warn!("could not lock account session to adopt runtime rotation: {error:#}");
                return;
            }
        };
        if let Some((_, true)) = adopted {
            self.announce();
        }
    }

    /// Take the runtime's copy when it is a later rotation of the session in
    /// memory, persist it to Keychain, and update/clean `session.json` once
    /// Keychain has saved it. Callers ALREADY hold `machine_account::locked`.
    /// Returns `(generation, ui_changed)` for the caller to announce outside
    /// the lock.
    fn adopt_runtime_rotation_locked(&self) -> Option<(u64, bool)> {
        let root = self.store_root().ok()?;
        let saved = crate::machine_account::load(&root).ok().flatten()?;
        let (generation, changed) = {
            let mut inner = self.inner.lock().unwrap();
            let before = serde_json::to_value(snapshot(&inner)).ok();
            let generation = inner.generation;
            let current = inner.session.as_ref()?;
            if !crate::machine_account::rotated(&current.refresh_token, current.expires_at, &saved) {
                return None;
            }
            let mut session = current.clone();
            session.access_token = saved.access_token;
            session.refresh_token = saved.refresh_token;
            session.expires_at = saved.expires_at;
            inner.last_error = None;
            inner.access_revoked_org = None;
            inner.set_session(Some(session));
            let changed = serde_json::to_value(snapshot(&inner)).ok() != before;
            (generation, changed)
        };
        log::info!("took the account session the runtime refreshed while this window was closed");
        let persist_changed = self.persist(generation, Some(REFRESH_NOT_SAVED));
        if !self.has_unsaved_session() {
            self.write_runtime_copy(None);
        }
        Some((generation, changed || persist_changed))
    }

    /// Re-read the Keychain under `store_gate` to pick up a newer token
    /// rotation written by another overlapping desktop process before
    /// submitting our in-memory refresh token.
    fn adopt_stored_rotation_now(&self) -> Option<(u64, bool)> {
        let stored = {
            let _store = self.store_gate.lock().unwrap_or_else(PoisonError::into_inner);
            match self.load_session() {
                Ok(Stored::Session(Some(saved))) => *saved,
                _ => return None,
            }
        };
        let mut inner = self.inner.lock().unwrap();
        let before = serde_json::to_value(snapshot(&inner)).ok();
        let generation = inner.generation;
        let current = inner.session.as_ref()?;
        let same_account = stored.cloud.user_id == current.cloud.user_id
            && stored.cloud.cloud_profile_id == current.cloud.cloud_profile_id;
        let same_family = crate::machine_account::family(&current.refresh_token).is_some()
            && crate::machine_account::family(&current.refresh_token)
                == crate::machine_account::family(&stored.refresh_token);
        if !same_account
            || !same_family
            || stored.refresh_token == current.refresh_token
            || stored.expires_at <= current.expires_at
        {
            return None;
        }
        let mut session = current.clone();
        session.access_token = stored.access_token;
        session.refresh_token = stored.refresh_token;
        session.expires_at = stored.expires_at;
        inner.last_error = None;
        inner.access_revoked_org = None;
        inner.store_failed = false;
        inner.last_store_retry = None;
        inner.store_failed_message = None;
        inner.set_session(Some(session));
        // Keychain already holds this rotation.
        inner.stored_revision = inner.revision;
        let changed = serde_json::to_value(snapshot(&inner)).ok() != before;
        log::info!("adopted a newer account token rotation saved in Keychain by another process");
        Some((generation, changed))
    }

    /// Bring the runtime's copy in line with the session in memory and the
    /// switch, under the file's lock. Blocking.
    pub(crate) fn sync_runtime_copy(&self) {
        self.sync_runtime_copy_after(None);
    }

    /// [`Self::sync_runtime_copy`]; `ended`: a session just signed out,
    /// whose copy goes too.
    fn sync_runtime_copy_after(&self, ended: Option<&DesktopSession>) {
        let Ok(root) = self.store_root() else { return };
        let adopted = match crate::machine_account::locked(&root, || {
            let adopted = self.adopt_runtime_rotation_locked();
            if adopted.is_none() || ended.is_some() {
                self.write_runtime_copy(ended);
            }
            Ok(adopted)
        }) {
            Ok(adopted) => adopted,
            Err(error) => {
                log::warn!("could not update the runtime's copy of the account session: {error:#}");
                None
            }
        };
        if let Some((_, true)) = adopted {
            self.announce();
        }
    }

    /// Write, keep or remove the copy, holding its lock. Keep this window's
    /// session while the runtime serves computers or an approved phone.
    /// A session that `terminalx-serve login` saved for another account stays.
    fn write_runtime_copy(&self, ended: Option<&DesktopSession>) {
        let Ok(root) = self.store_root() else { return };
        self.write_runtime_copy_in(&root, Self::runtime_copy_wanted_in(&root), ended);
    }

    fn write_runtime_copy_in(&self, root: &Path, wanted: bool, ended: Option<&DesktopSession>) {
        let (session, unsaved) = {
            let inner = self.inner.lock().unwrap();
            let unsaved = inner.session.is_some() && inner.stored_revision != inner.revision;
            (inner.session.clone(), unsaved)
        };
        let saved = crate::machine_account::load(root).ok().flatten();
        let ours = |session: &DesktopSession| {
            saved.as_ref().is_some_and(|saved| {
                crate::machine_account::family(&saved.refresh_token).is_some()
                    && crate::machine_account::family(&saved.refresh_token)
                        == crate::machine_account::family(&session.refresh_token)
            })
        };
        let result = if crate::data_privacy::enabled() {
            crate::machine_account::remove(root).map(|_| ())
        } else {
            match (&session, wanted) {
                (Some(session), true) => {
                    if saved.as_ref().is_some_and(|saved| {
                        crate::machine_account::rotated(
                            &session.refresh_token,
                            session.expires_at,
                            saved,
                        )
                    }) {
                        log::warn!("keeping newer runtime-rotated account session instead of overwriting with an older desktop copy");
                        Ok(())
                    } else if unsaved
                        && saved.as_ref().is_some_and(|saved| {
                            saved.rotated_by_runtime
                                && saved.refresh_token == session.refresh_token
                        })
                    {
                        // Keep `rotated_by_runtime = true` until Keychain saves this copy.
                        Ok(())
                    } else {
                        serde_json::to_value(session)
                            .and_then(serde_json::from_value::<crate::machine_account::Session>)
                            .map_err(anyhow::Error::from)
                            .and_then(|mut copy| {
                                copy.rotated_by_runtime = false;
                                crate::machine_account::save(root, &copy)
                            })
                    }
                }
                (Some(session), false) if ours(session) => {
                    let holding_unsaved_runtime_rotation = unsaved
                        && saved.as_ref().is_some_and(|saved| {
                            saved.rotated_by_runtime
                                && saved.refresh_token == session.refresh_token
                        });
                    if holding_unsaved_runtime_rotation
                        || saved.as_ref().is_some_and(|saved| {
                            crate::machine_account::rotated(
                                &session.refresh_token,
                                session.expires_at,
                                saved,
                            )
                        })
                    {
                        log::warn!("keeping runtime account session copy until desktop adopts and saves it to Keychain");
                        Ok(())
                    } else {
                        crate::machine_account::remove(root).map(|_| ())
                    }
                }
                _ => match ended {
                    Some(ended) if ours(ended) => crate::machine_account::remove(root).map(|_| ()),
                    _ => Ok(()),
                },
            }
        };
        if let Err(error) = result {
            log::warn!("could not keep the runtime's copy of the account session: {error:#}");
        }
        *self.runtime_copy_seen.lock().unwrap() =
            std::fs::metadata(crate::machine_account::session_path(root))
                .and_then(|metadata| metadata.modified())
                .ok();
    }

    fn ensure_loaded(&self) {
        self.ensure_loaded_at(Instant::now());
    }

    fn ensure_loaded_at(&self, now: Instant) {
        {
            let inner = self.inner.lock().unwrap();
            if inner.loaded || inner.signing_in {
                return;
            }
            if inner
                .last_load_error
                .is_some_and(|at| now.saturating_duration_since(at) < LOAD_ERROR_RETRY_INTERVAL)
            {
                return;
            }
        }
        // Read with the account lock released: until the Keychain answers the
        // account reads as not loaded (signed out), it does not wait.
        let changed = {
            let _store = self.store_gate.lock().unwrap_or_else(PoisonError::into_inner);
            {
                let inner = self.inner.lock().unwrap();
                if inner.loaded || inner.signing_in {
                    return;
                }
                if inner
                    .last_load_error
                    .is_some_and(|at| now.saturating_duration_since(at) < LOAD_ERROR_RETRY_INTERVAL)
                {
                    return;
                }
            }
            let stored = self.load_session();
            let mut inner = self.inner.lock().unwrap();
            if inner.loaded || inner.signing_in {
                return;
            }
            let before = serde_json::to_value(snapshot(&inner)).ok();
            match stored {
                // Nothing changes the session before it is loaded; if something
                // did, that is newer than what was stored.
                Ok(Stored::Session(session)) => {
                    inner.loaded = true;
                    inner.session_unreadable = false;
                    inner.last_load_error = None;
                    if inner.last_error.as_deref() == Some(SESSION_UNREADABLE_ERROR) {
                        inner.last_error = None;
                    }
                    if inner.revision == 0 {
                        inner.session = session.map(|session| *session);
                    }
                }
                // The Keychain answered, and what it holds is not a session this
                // app can use. It will be the same on every launch, so it is not
                // "unreadable for now": nobody is signed in.
                Ok(Stored::Unusable(error)) => {
                    log::warn!("the saved TerminalX account session is not usable: {error:#}");
                    inner.loaded = true;
                    inner.session_unreadable = false;
                    inner.last_load_error = None;
                    inner.last_error = Some("The saved TerminalX account session could not be used. Sign in again.".into());
                }
                // The Keychain did not answer (locked, access denied): there may
                // well be a session, and nothing is known about who is here.
                // Keep `loaded == false` so subsequent calls can retry after a
                // short cooldown.
                Err(error) => {
                    log::warn!("could not read TerminalX account session from Keychain: {error:#}");
                    inner.session_unreadable = true;
                    inner.last_load_error = Some(now);
                    inner.last_error = Some(SESSION_UNREADABLE_ERROR.into());
                }
            }
            serde_json::to_value(snapshot(&inner)).ok() != before
        };
        if changed {
            self.announce();
        }
    }

    fn snapshot(&self) -> AccountStatus {
        snapshot(&self.inner.lock().unwrap())
    }

    /// An organization's name, for a native dialog that must say which
    /// organization something is about to be shared with: the active one's,
    /// or a member organization's (PRO-107, agent logins are set for any of
    /// them). `None` when the user is not a member of `organization_id` or
    /// its name is not known.
    pub(crate) fn organization_name(&self, organization_id: &str) -> Option<String> {
        let status = self.snapshot();
        let active = status.identity.filter(|identity| identity.organization_id.as_deref() == Some(organization_id)).and_then(|identity| identity.organization);
        active
            .or_else(|| status.organizations.into_iter().find(|organization| organization.id == organization_id).map(|organization| organization.name))
            .filter(|name| !name.trim().is_empty())
    }

    fn emit(&self, app: &AppHandle) {
        let _ = app.emit(STATUS_EVENT, self.snapshot());
    }

    fn service(&self) -> Result<&str> {
        self.service
            .get()
            .map(String::as_str)
            .ok_or_else(|| anyhow!("account service is not configured"))
    }

    fn secrets(&self) -> &dyn SecretStore {
        self.secrets.get_or_init(|| Arc::new(Keychain)).as_ref()
    }

    /// Callers hold `store_gate` and not the account lock.
    /// `Err` only when the Keychain itself could not be read.
    fn load_session(&self) -> Result<Stored> {
        let Some(bytes) = self.secrets().get(self.service()?, KEYCHAIN_ACCOUNT).with_context(|| crate::platform_profile::localize("read account session from the Keychain"))? else {
            return Ok(Stored::Session(None));
        };
        let bytes = Zeroizing::new(bytes);
        let session = match serde_json::from_slice(bytes.as_slice()) {
            Ok(session) => session,
            Err(error) => return Ok(Stored::Unusable(anyhow::Error::from(error).context(crate::platform_profile::localize("decode account session from the Keychain")))),
        };
        Ok(match normalize_session(session) {
            Ok(session) => Stored::Session(Some(Box::new(session))),
            Err(error) => Stored::Unusable(anyhow::Error::from(error)),
        })
    }

    /// Callers hold `store_gate` and not the account lock.
    fn save_session(&self, session: &DesktopSession) -> Result<()> {
        let bytes = Zeroizing::new(serde_json::to_vec(session).context("encode account session")?);
        self.secrets()
            .set(self.service()?, KEYCHAIN_ACCOUNT, bytes.as_slice())
            .with_context(|| crate::platform_profile::localize("save account session to the Keychain"))
    }

    /// Callers hold `store_gate` and not the account lock.
    fn delete_session(&self) -> Result<()> {
        self.secrets().delete(self.service()?, KEYCHAIN_ACCOUNT).with_context(|| crate::platform_profile::localize("delete account session from the Keychain"))
    }
}

const DEV_KEYCHAIN_SERVICE_ENV: &str = "RACCOON_DEV_KEYCHAIN_SERVICE";

/// A debug build's own Keychain service, from `RACCOON_DEV_KEYCHAIN_SERVICE`:
/// two development instances on one Mac give themselves different ones, so
/// neither reads or overwrites the other's secrets. Release builds have none.
pub(crate) fn dev_keychain_service() -> Option<String> {
    dev_keychain_service_from(cfg!(debug_assertions), std::env::var(DEV_KEYCHAIN_SERVICE_ENV).ok().as_deref())
}

fn dev_keychain_service_from(debug_build: bool, value: Option<&str>) -> Option<String> {
    if !debug_build {
        return None;
    }
    let value = value?.trim();
    (value.starts_with("dev.terminalx.") && value.len() <= 120).then(|| value.to_owned())
}

fn keychain_service_name(app_identifier: &str) -> String {
    dev_keychain_service().unwrap_or_else(|| format!("{app_identifier}.account"))
}

fn selection_matches(requested: &str, selected: Option<&str>) -> bool {
    !requested.is_empty() && selected == Some(requested)
}

pub fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// A picture URL the webview may load: `https:` only, so a session never
/// points it at a local address or another scheme.
fn picture_url(url: &str) -> Option<String> {
    Url::parse(url.trim()).ok().filter(|url| url.scheme() == "https" && url.host_str().is_some()).map(String::from)
}

fn snapshot(inner: &Inner) -> AccountStatus {
    let (state, identity, expires_at) = if let Some(session) = inner.session.as_ref() {
        (
            AccountPhase::SignedIn,
            Some(AccountIdentity {
                name: session.cloud.display_name.clone(),
                email: session.cloud.email.clone(),
                organization: session.cloud.active_org_name.clone(),
                organization_id: session.cloud.active_org_id.clone(),
                picture: session.cloud.image_url.as_deref().and_then(picture_url),
                auth_method: session.cloud.auth_method.clone(),
            }),
            Some(session.expires_at),
        )
    } else if inner.signing_in {
        (AccountPhase::SigningIn, None, None)
    } else {
        (AccountPhase::SignedOut, None, None)
    };
    AccountStatus {
        state,
        identity,
        expires_at,
        last_error: inner.last_error.clone(),
        access_revoked_org: inner.access_revoked_org.clone(),
        session_unreadable: inner.session_unreadable && inner.session.is_none(),
        context: inner.session.as_ref().map(|session| {
            let scope = context_scope(&session.cloud.user_id, &session.cloud.cloud_profile_id, session.cloud.active_org_id.as_deref().unwrap_or_default());
            let account = account_key(&session.cloud.user_id, &session.cloud.cloud_profile_id);
            OnboardingContext { revision: format!("{scope}:{}", inner.generation), scope, account }
        }),
        organizations: inner.session.as_ref().map(|session| session.organizations.iter().map(|org| OrganizationSummary { id: org.org_id.clone(), name: org.name.clone(), role: org.role.clone(), slug: org.slug.clone(), avatar_url: org.avatar_url.clone(), is_personal: org.is_personal, cloud: org.cloud.clone(), computer_name: org.computer_name.clone(), computer_color: org.computer_color.clone(),
            plan: if phase2_enabled(session, PHASE2_TEAMS_PLAN, Some(&org.org_id)) {
                org.plan.clone().and_then(|plan| serde_json::from_value::<OrganizationPlan>(plan).ok())
                    .filter(|plan| plan.catalog.teams.currency == "USD" && plan.catalog.teams.member_limit > 0)
            } else {
                None
            },
            sso: org.sso.clone(),
        }).collect()).unwrap_or_default(),
        multi_org: inner.session.as_ref().is_some_and(multi_org),
        catalog_feed: inner.session.as_ref().is_some_and(catalog_feed),
        member_workspaces: inner.session.as_ref().is_some_and(|session| session.capabilities.flags.get(MEMBER_WORKSPACES_CAPABILITY) == Some(&true)),
        agent_command_wake: inner.session.as_ref().is_some_and(|session| session.capabilities.flags.get(AGENT_COMMAND_WAKE_CAPABILITY) == Some(&true)),
        phase2_readiness: inner.session.as_ref().and_then(|session| {
            let readiness = phase2_organizations(session)?;
            Some(session.organizations.iter().filter_map(|org| {
                let flags = readiness.get(&org.org_id)?;
                let features: Vec<_> = PHASE2_FEATURES.into_iter()
                    .filter(|key| flags.get(key).and_then(serde_json::Value::as_bool) == Some(true))
                    .collect();
                (!features.is_empty()).then(|| (org.org_id.clone(), features))
            }).collect())
        }).unwrap_or_default(),
        ticket_agents: inner.session.as_ref().map(|session| {
            session.organizations.iter()
                .map(|org| (org.org_id.clone(), ticket_agents(session, &org.org_id)))
                .filter(|(_, agents)| !agents.is_empty())
                .collect()
        }).unwrap_or_default(),
        work_claims: inner.session.as_ref().is_some_and(|session| session.capabilities.flags.get(crate::work_claims::CAPABILITY) == Some(&true)),
        grok_build_cloud_agents: inner.session.as_ref().is_some_and(|session| session.capabilities.flags.get(crate::grok_build::CAPABILITY) == Some(&true)),
    }
}

/// The feed spans Organizations, so it is only used where the server also
/// authorizes by membership.
fn catalog_feed(session: &DesktopSession) -> bool {
    multi_org(session) && session.capabilities.flags.get(CATALOG_FEED_CAPABILITY) == Some(&true)
}

fn multi_org(session: &DesktopSession) -> bool {
    session.capabilities.flags.get(MULTI_ORG_CAPABILITY) == Some(&true)
}

fn cloud_scope(session: &DesktopSession) -> CloudScope {
    let active_org_id = session.cloud.active_org_id.clone().unwrap_or_default();
    let mut members: BTreeSet<String> = session.organizations.iter().map(|org| org.org_id.clone()).filter(|id| !id.is_empty()).collect();
    if !active_org_id.is_empty() {
        members.insert(active_org_id.clone());
    }
    CloudScope {
        user_id: session.cloud.user_id.clone(),
        profile_id: session.cloud.cloud_profile_id.clone(),
        active_org_id,
        multi_org: multi_org(session),
        members,
    }
}

/// The account the page knows (`context.account`): the user and cloud profile, without the Organization.
fn account_key(user: &str, profile: &str) -> String {
    format!("{:x}", Sha256::digest(serde_json::to_vec(&(user, profile)).expect("serialize account")))
}

fn context_scope(user: &str, profile: &str, organization: &str) -> String {
    format!("{:x}", Sha256::digest(serde_json::to_vec(&(user, profile, organization)).expect("serialize context")))
}

fn random_url_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn code_challenge(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn authorize_url(pending: &PendingAuth, links: DesktopLinks) -> Result<Url> {
    let mut url = Url::parse(&format!("{}{AUTHORIZE_PATH}", api_base_url()))?;
    url.query_pairs_mut()
        .append_pair("client_id", CLIENT_ID)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", links.redirect_uri())
        .append_pair("scope", SCOPE)
        .append_pair("nonce", &pending.nonce)
        .append_pair("state", &pending.state)
        .append_pair("code_challenge", &code_challenge(&pending.code_verifier))
        .append_pair("code_challenge_method", "S256")
        .append_pair("local_profile_id", LOCAL_PROFILE_ID);
    if links == DesktopLinks::Dev {
        url.query_pairs_mut().append_pair("app", "dev");
    }
    Ok(url)
}

fn sso_authorize_url(
    pending: &PendingAuth,
    links: DesktopLinks,
    organization_id: &str,
    connection_id: Option<&str>,
) -> Result<Url> {
    let org_id = organization_id.trim();
    if org_id.is_empty() || org_id.len() > 128 {
        anyhow::bail!("invalid organization id");
    }
    let mut url = Url::parse(&format!("{}{SSO_START_PATH}", api_base_url()))?;
    {
        let mut pairs = url.query_pairs_mut();
        pairs
            .append_pair("orgId", org_id)
            .append_pair("client_id", CLIENT_ID)
            .append_pair("surface", "desktop")
            .append_pair("redirect_uri", links.redirect_uri())
            .append_pair("nonce", &pending.nonce)
            .append_pair("state", &pending.state)
            .append_pair("code_challenge", &code_challenge(&pending.code_verifier))
            .append_pair("code_challenge_method", "S256")
            .append_pair("local_profile_id", LOCAL_PROFILE_ID);
        if let Some(conn_id) = connection_id.map(str::trim).filter(|id| !id.is_empty()) {
            pairs.append_pair("connectionId", conn_id);
        }
        if links == DesktopLinks::Dev {
            pairs.append_pair("app", "dev");
        }
    }
    Ok(url)
}

/// The account-service link that opens one organization's page in the web
/// console. The id goes in as one percent-encoded path segment.
pub(crate) fn organization_console_url(organization_id: &str) -> Result<Url> {
    let id = organization_id.trim();
    if id.is_empty() || id.len() > 128 {
        anyhow::bail!("invalid organization id");
    }
    let mut url = Url::parse(&format!("{}{CONSOLE_ORGANIZATION_PATH}", api_base_url()))?;
    url.path_segments_mut().map_err(|_| anyhow::anyhow!("account service URL cannot take a path"))?.push(id);
    Ok(url)
}

fn endpoint(path: &str) -> String {
    format!("{}{path}", api_base_url())
}

/// The one HTTP client for the account service and the relay director.
/// ureq keeps idle connections in a pool per agent, so an agent built per
/// request paid for DNS, TCP and a TLS handshake every time (#671).
pub(crate) fn cloud_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| crate::data_privacy::http_agent().timeout(REQUEST_TIMEOUT).redirects(0).build())
}

/// Read and drop a body no one needs. A connection returns to the pool only
/// once its body has been read to the end; one dropped unread is closed.
pub(crate) fn discard_body(response: ureq::Response) {
    const LIMIT: u64 = 64 * 1024;
    let _ = std::io::copy(&mut std::io::Read::take(response.into_reader(), LIMIT), &mut std::io::sink());
}

fn exchange_code(pending: &PendingAuth, code: &str, links: DesktopLinks) -> Result<DesktopSession, CloudError> {
    post_json(
        SESSION_PATH,
        json!({
            "code": code,
            "codeVerifier": pending.code_verifier,
            "nonce": pending.nonce,
            "redirectUri": links.redirect_uri(),
            "state": pending.state,
            "localProfileId": LOCAL_PROFILE_ID,
        }),
        None,
    )
    .and_then(normalize_session)
}

#[cfg_attr(test, allow(dead_code))]
fn refresh(session: &DesktopSession) -> Result<DesktopSession, CloudError> {
    post_json(
        REFRESH_PATH,
        json!({ "refreshToken": session.refresh_token }),
        None,
    )
    .and_then(normalize_session)
}

fn fetch_session_body(session: &DesktopSession) -> Result<SessionBody, CloudError> {
    post_json(CAPABILITIES_PATH, json!({}), Some(&session.access_token))
}

/// Whether to ask the server for organizations and roles now.
fn roles_refresh_due(last: Option<Instant>, now: Instant, force: bool) -> bool {
    let Some(last) = last else { return true };
    now.saturating_duration_since(last) >= if force { ROLES_REFRESH_FLOOR } else { ROLES_REFRESH_INTERVAL }
}

fn logout(session: &DesktopSession) -> Result<(), CloudError> {
    post_json::<serde_json::Value>(
        LOGOUT_PATH,
        json!({ "refreshToken": session.refresh_token }),
        Some(&session.access_token),
    )
    .map(|_| ())
}

fn post_json<T: DeserializeOwned>(
    path: &str,
    body: serde_json::Value,
    access_token: Option<&str>,
) -> Result<T, CloudError> {
    request_json("POST", &endpoint(path), body, access_token)
}

fn request_json<T: DeserializeOwned>(
    method: &str,
    url: &str,
    body: serde_json::Value,
    access_token: Option<&str>,
) -> Result<T, CloudError> {
    let mut request = cloud_agent()
        .request(method, url)
        .set("content-type", "application/json");
    if let Some(token) = access_token {
        request = request.set("authorization", &format!("Bearer {token}"));
    }
    let response = match request.send_json(body) {
        Ok(response) => response,
        Err(ureq::Error::Status(status, response)) => {
            if matches!(status, 401 | 403) {
                let text = read_bounded_body(response, 4096);
                return Err(parse_cloud_error(status, text.as_deref()));
            }
            discard_body(response);
            return Err(CloudError::Http(status));
        }
        Err(ureq::Error::Transport(_)) => return Err(CloudError::Transport),
    };
    let value = response
        .into_json::<T>()
        .map_err(|_| CloudError::InvalidSession)?;
    Ok(value)
}

/// The colours an organization's cloud computer can have (PRO-370), as the server allows them.
const COMPUTER_COLORS: [&str; 6] = ["orange", "blue", "green", "violet", "red", "gray"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ComputerIdentity {
    #[serde(default)]
    computer_name: Option<String>,
    #[serde(default)]
    computer_color: Option<String>,
}

fn send_authenticated<T: DeserializeOwned>(method: &str, path: &str, body: serde_json::Value, access_token: Option<&str>) -> Result<T, anyhow::Error> {
    let mut request = cloud_agent().request(method, &endpoint(path)).set("content-type", "application/json");
    if let Some(token) = access_token {
        request = request.set("authorization", &format!("Bearer {token}"));
    }
    let response = request.send_json(body).map_err(|error| anyhow!("account service request failed: {error}"))?;
    response.into_json::<T>().map_err(|error| anyhow!("account service returned invalid JSON: {error}"))
}

fn post_authenticated<T: DeserializeOwned>(
    path: &str,
    body: serde_json::Value,
    access_token: Option<&str>,
    idempotency_key: Option<&str>,
) -> Result<T, anyhow::Error> {
    let mut request = cloud_agent()
        .post(&endpoint(path))
        .set("content-type", "application/json");
    if let Some(token) = access_token {
        request = request.set("authorization", &format!("Bearer {token}"));
    }
    if let Some(key) = idempotency_key {
        request = request.set("Idempotency-Key", key);
    }
    let response = request
        .send_json(body)
        .map_err(|error| anyhow!("account service request failed: {error}"))?;
    response
        .into_json::<T>()
        .map_err(|error| anyhow!("account service returned invalid JSON: {error}"))
}

fn normalize_session(mut session: DesktopSession) -> Result<DesktopSession, CloudError> {
    session.access_token = session.access_token.trim().into();
    session.refresh_token = session.refresh_token.trim().into();
    session.cloud.cloud_profile_id = session.cloud.cloud_profile_id.trim().into();
    session.cloud.user_id = session.cloud.user_id.trim().into();
    session.cloud.email = session.cloud.email.trim().into();
    session.cloud.display_name = trimmed(session.cloud.display_name);
    session.cloud.active_org_id = trimmed(session.cloud.active_org_id);
    session.cloud.active_org_name = trimmed(session.cloud.active_org_name);
    for organization in &mut session.organizations {
        organization.org_id = organization.org_id.trim().into();
        organization.name = organization.name.trim().into();
        organization.role = organization.role.trim().into();
    }
    let invalid = session.access_token.is_empty()
        || session.refresh_token.is_empty()
        || session.expires_at <= 0
        || session.cloud.cloud_profile_id.is_empty()
        || session.cloud.user_id.is_empty()
        || session.cloud.email.is_empty()
        || session.cloud.linked_at <= 0
        || session.capabilities.refreshed_at <= 0
        || session
            .organizations
            .iter()
            .any(|organization| organization.org_id.is_empty() || organization.name.is_empty());
    if invalid {
        return Err(CloudError::InvalidSession);
    }
    Ok(session)
}

fn trimmed(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let value = value.trim().to_string();
        (!value.is_empty()).then_some(value)
    })
}

fn read_bounded_body(response: ureq::Response, limit: u64) -> Option<String> {
    use std::io::Read as _;
    let mut text = String::new();
    let _ = response.into_reader().take(limit).read_to_string(&mut text);
    (!text.trim().is_empty()).then_some(text)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudErrorBody {
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    organization_name: Option<String>,
    #[serde(default)]
    provider_name: Option<String>,
}

fn parse_cloud_error(status: u16, body: Option<&str>) -> CloudError {
    if let Some(parsed) = body.and_then(|raw| serde_json::from_str::<CloudErrorBody>(raw).ok()) {
        if status == 401 && parsed.error.as_deref() == Some("access_revoked") {
            return CloudError::AccessRevoked(trimmed(parsed.organization_name));
        }
        if status == 403 && parsed.error.as_deref() == Some("SSO_REQUIRED") {
            return CloudError::SsoRequired {
                organization_name: trimmed(parsed.organization_name),
                provider_name: trimmed(parsed.provider_name),
            };
        }
        if parsed
            .error
            .as_deref()
            .is_some_and(|code| crate::machine_account::is_terminal_refresh_refusal(status, code))
        {
            return CloudError::SessionRejected;
        }
    }
    CloudError::Http(status)
}

fn access_revoked_message(org: Option<&str>) -> String {
    match org.map(str::trim).filter(|name| !name.is_empty()) {
        Some(name) => format!("Your access to {name} ended."),
        None => "Your access to this organization ended.".into(),
    }
}

fn friendly_cloud_error(error: &CloudError) -> String {
    match error {
        CloudError::AccessRevoked(org) => access_revoked_message(org.as_deref()),
        CloudError::SsoRequired { organization_name, provider_name } => {
            match (organization_name.as_deref(), provider_name.as_deref()) {
                (Some(org), Some(provider)) => {
                    format!("{org} requires single sign-on. Sign in with {provider}.")
                }
                (Some(org), None) => format!("{org} requires single sign-on."),
                _ => "This organization requires single sign-on.".into(),
            }
        }
        CloudError::SessionRejected => {
            "Your TerminalX session expired. Sign in again.".into()
        }
        CloudError::Http(400) => "That sign-in link was invalid or expired. Try again.".into(),
        CloudError::Http(401 | 403) => {
            "TerminalX could not authorize this account. Try signing in again.".into()
        }
        CloudError::Http(_) | CloudError::Transport => {
            "TerminalX could not reach the account service. Try again.".into()
        }
        CloudError::InvalidSession => "The account service returned an invalid session.".into(),
    }
}

#[cfg(test)]
pub(crate) const TEST_SERVICE: &str = "test.terminalx.account";

#[cfg(test)]
fn test_session_body(role: &str) -> SessionBody {
    serde_json::from_value(json!({
        "cloud": { "cloudProfileId": "profile", "userId": "user", "email": "a@example.com", "displayName": "A", "activeOrgId": "org-a", "activeOrgName": "Test Organization", "linkedAt": 1 },
        "organizations": [{ "orgId": "org-a", "name": "Acme", "role": role, "isPersonal": false, "cloud": { "enabled": true, "flags": {} } }],
        "capabilities": { "flags": { MULTI_ORG_CAPABILITY: true }, "refreshedAt": 5 }
    }))
    .unwrap()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(i64::MAX)
}

fn should_refresh(expires_at: i64, now: i64) -> bool {
    expires_at <= now + REFRESH_SKEW_MS
}

#[cfg(test)]
mod tests {

    /// The sign-in service's picture reaches the identity under any of its
    /// names, and only as an https: URL.
    #[test]
    fn a_session_picture_is_read_under_its_names_and_only_over_https() {
        for name in ["imageUrl", "image", "avatarUrl", "picture"] {
            let cloud: CloudIdentity = serde_json::from_value(serde_json::json!({
                "cloudProfileId": "p", "userId": "u", "email": "a@b.c", "linkedAt": 1, name: "https://img.example/a.png"
            })).unwrap();
            assert_eq!(cloud.image_url.as_deref(), Some("https://img.example/a.png"), "{name}");
        }
        assert_eq!(picture_url(" https://img.example/a.png ").as_deref(), Some("https://img.example/a.png"));
        assert_eq!(picture_url("http://img.example/a.png"), None);
        assert_eq!(picture_url("file:///etc/passwd"), None);
        assert_eq!(picture_url("javascript:alert(1)"), None);
    }

    use super::*;

    #[test]
    fn sso_authorize_url_includes_pkce_org_and_connection() {
        let pending = PendingAuth {
            generation: 1,
            code_verifier: "verifier-123".into(),
            nonce: "nonce-123".into(),
            state: "state-123".into(),
            started_at: Instant::now(),
        };
        let url = sso_authorize_url(&pending, DesktopLinks::Release, "org_acme", Some("conn_okta")).unwrap();
        let params: BTreeMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(url.path(), SSO_START_PATH);
        assert_eq!(params.get("orgId").map(String::as_str), Some("org_acme"));
        assert_eq!(params.get("connectionId").map(String::as_str), Some("conn_okta"));
        assert_eq!(params.get("code_challenge_method").map(String::as_str), Some("S256"));
        assert_eq!(params.get("state").map(String::as_str), Some("state-123"));
        assert!(sso_authorize_url(&pending, DesktopLinks::Release, " ", None).is_err());
    }

    #[test]
    fn claim_callback_preserves_sso_provider_error_description() {
        let manager = AccountManager::default();
        {
            let mut inner = manager.inner.lock().unwrap();
            inner.pending = Some(PendingAuth {
                generation: 1,
                code_verifier: "v".into(),
                nonce: "n".into(),
                state: "expected-state".into(),
                started_at: Instant::now(),
            });
            inner.signing_in = true;
        }
        let callback = Url::parse(
            "terminalx://auth/callback?state=expected-state&error=sso_provider_error&provider=Okta&error_description=User+is+not+assigned+in+Okta",
        )
        .unwrap();
        assert!(matches!(manager.claim_callback(&callback), CallbackAction::Failed));
        let status = manager.snapshot();
        assert_eq!(status.last_error.as_deref(), Some("Okta: User is not assigned in Okta"));
    }

    #[test]
    fn organization_console_url_is_on_the_account_service_with_the_id_as_one_segment() {
        let url = organization_console_url("org_123").unwrap();
        assert_eq!(url.as_str(), format!("{}/v1/desktop/console/organizations/org_123", api_base_url()));
        let encoded = organization_console_url("a/b?c#d").unwrap();
        assert!(encoded.as_str().ends_with("/v1/desktop/console/organizations/a%2Fb%3Fc%23d"), "{encoded}");
        assert_eq!(encoded.query(), None);
        assert_eq!(encoded.fragment(), None);
        assert!(organization_console_url(" ").is_err());
        assert!(organization_console_url(&"x".repeat(129)).is_err());
    }

    #[test]
    fn a_created_organization_says_whether_it_was_selected() {
        let organization = OrganizationSummary { id: "org-1".into(), name: "Team".into(), role: "owner".into(), slug: None, avatar_url: None, is_personal: false, cloud: None, computer_name: None, computer_color: None, plan: None, sso: None };
        let unselected = OrganizationCreated { organization: organization.clone(), selected: false };
        assert_eq!(
            serde_json::to_value(&unselected).unwrap(),
            serde_json::json!({ "id": "org-1", "name": "Team", "role": "owner", "isPersonal": false, "selected": false })
        );
        let selected = OrganizationCreated { organization, selected: true };
        assert_eq!(serde_json::to_value(&selected).unwrap()["selected"], true);
    }

    fn pending() -> PendingAuth {
        PendingAuth {
            generation: 7,
            code_verifier: "a".repeat(64),
            nonce: "nonce-value".into(),
            state: "state-value".into(),
            started_at: Instant::now(),
        }
    }

    #[test]
    fn authorize_url_matches_the_deployed_desktop_contract() {
        let pending = pending();
        let url = authorize_url(&pending, DesktopLinks::Release).unwrap();
        let params: BTreeMap<_, _> = url
            .query_pairs()
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();

        assert_eq!(
            url.as_str().split('?').next(),
            Some("https://login.terminalx.ai/v1/desktop/auth/authorize")
        );
        assert_eq!(
            params.get("client_id").map(String::as_str),
            Some("terminalx-desktop")
        );
        assert_eq!(
            params.get("redirect_uri").map(String::as_str),
            Some("terminalx://auth/callback")
        );
        assert_eq!(params.get("scope").map(String::as_str), Some(SCOPE));
        assert_eq!(
            params.get("code_challenge_method").map(String::as_str),
            Some("S256")
        );
        assert_eq!(
            params.get("code_challenge").map(String::as_str),
            Some(code_challenge(&pending.code_verifier).as_str())
        );
        assert_eq!(
            params.get("local_profile_id").map(String::as_str),
            Some("local-default")
        );
    }

    #[test]
    fn authorize_url_selects_the_build_redirect_and_only_requests_dev_for_dev() {
        for links in [DesktopLinks::Release, DesktopLinks::Dev] {
            let url = authorize_url(&pending(), links).unwrap();
            let params: BTreeMap<_, _> = url.query_pairs().collect();
            assert_eq!(params.get("redirect_uri").map(|v| v.as_ref()), Some(links.redirect_uri()));
            assert_eq!(params.get("app").map(|v| v.as_ref()), (links == DesktopLinks::Dev).then_some("dev"));
            assert!(!params.contains_key("legacy"));
        }
    }

    #[test]
    fn recognizes_only_the_expected_account_callback() {
        assert!(DesktopLinks::Release.is_auth_callback(
            &Url::parse("terminalx://auth/callback?code=secret&state=state").unwrap()
        ));
        assert!(!DesktopLinks::Release.is_auth_callback(
            &Url::parse("terminalx://launch?code=secret&state=state").unwrap()
        ));
        assert!(!DesktopLinks::Release.is_auth_callback(
            &Url::parse("https://auth/callback?code=secret&state=state").unwrap()
        ));
        assert!(DesktopLinks::Release.is_launch_link(&Url::parse("terminalx://launch").unwrap()));
    }

    #[test]
    fn ignores_a_callback_that_does_not_match_the_pending_state() {
        let manager = AccountManager::default();
        manager.inner.lock().unwrap().pending = Some(pending());

        let action = manager.claim_callback(
            &Url::parse("terminalx://auth/callback?code=one-time-code&state=another-state")
                .unwrap(),
        );

        assert!(matches!(action, CallbackAction::Ignore));
        assert!(manager.inner.lock().unwrap().pending.is_some());
    }

    #[test]
    fn consumes_a_matching_callback_once() {
        let manager = AccountManager::default();
        manager.inner.lock().unwrap().pending = Some(pending());

        let action = manager.claim_callback(
            &Url::parse("terminalx://auth/callback?code=one-time-code&state=state-value").unwrap(),
        );

        assert!(matches!(
            action,
            CallbackAction::Exchange { code, .. } if code == "one-time-code"
        ));
        assert!(manager.inner.lock().unwrap().pending.is_none());
    }

    #[test]
    fn normalizes_the_desktop_session_identity() {
        let session: DesktopSession = serde_json::from_value(json!({
            "accessToken": " access ",
            "refreshToken": " refresh ",
            "expiresAt": 1_800_000_000_000_i64,
            "cloud": {
                "cloudProfileId": " profile ",
                "userId": " user ",
                "email": " owner@example.com ",
                "displayName": " Owner ",
                "activeOrgId": " org ",
                "activeOrgName": " TerminalX ",
                "linkedAt": 1_700_000_000_000_i64
            },
            "organizations": [{ "orgId": " org ", "name": " TerminalX ", "role": "owner" }],
            "capabilities": { "flags": { "relay.use": true }, "refreshedAt": 1_700_000_000_000_i64 },
            "ignoredServerExtension": true
        }))
        .unwrap();

        let session = normalize_session(session).unwrap();
        assert_eq!(session.access_token, "access");
        assert_eq!(session.cloud.display_name.as_deref(), Some("Owner"));
        assert_eq!(session.cloud.active_org_name.as_deref(), Some("TerminalX"));
    }

    /// A Keychain that cannot be read: locked, or access denied.
    struct RefusingSecrets;

    impl SecretStore for RefusingSecrets {
        fn get(&self, _service: &str, _account: &str) -> Result<Option<Vec<u8>>> {
            anyhow::bail!("the user denied access to the keychain item")
        }

        fn set(&self, _service: &str, _account: &str, _secret: &[u8]) -> Result<()> {
            Ok(())
        }

        fn delete(&self, _service: &str, _account: &str) -> Result<()> {
            Ok(())
        }
    }

    #[test]
    fn only_a_keychain_that_cannot_be_read_is_unreadable_and_a_sign_in_or_sign_out_clears_it() {
        // The Keychain refuses the read at launch: nothing is known about who is here.
        let manager = AccountManager::default();
        manager.use_secrets_for_test(Arc::new(RefusingSecrets));
        manager.ensure_loaded();
        let status = serde_json::to_value(manager.snapshot()).unwrap();
        assert_eq!((status["state"].as_str(), status["sessionUnreadable"].as_bool()), (Some("signed-out"), Some(true)));

        // A sign-in is the person's own word on who is here.
        let saved = signed_in("org-a").inner.lock().unwrap().session.clone().unwrap();
        let generation = manager.inner.lock().unwrap().generation;
        manager.inner.lock().unwrap().signing_in = true;
        assert!(manager.apply_exchange(generation, Ok(saved)));
        assert_eq!(serde_json::to_value(manager.snapshot()).unwrap()["sessionUnreadable"], false);
        assert!(!manager.inner.lock().unwrap().session_unreadable);

        // So is a sign-out, including one made while it was unreadable.
        let refused = AccountManager::default();
        refused.use_secrets_for_test(Arc::new(RefusingSecrets));
        refused.ensure_loaded();
        assert!(refused.inner.lock().unwrap().session_unreadable);
        let _ = refused.end_session();
        let status = serde_json::to_value(refused.snapshot()).unwrap();
        assert_eq!((status["state"].as_str(), status["sessionUnreadable"].as_bool()), (Some("signed-out"), Some(false)));
    }

    #[test]
    fn a_stored_session_that_does_not_decode_is_signed_out_not_unreadable() {
        // It fails the same way on every launch, so it must not hold anything back for ever.
        for stored in [&b"not json at all"[..], &b"{\"cloud\":{}}"[..], &b"{}"[..]] {
            let store = MemorySecrets::default();
            store.set(TEST_SERVICE, KEYCHAIN_ACCOUNT, stored).unwrap();
            let manager = AccountManager::default();
            manager.use_secrets_for_test(Arc::new(store));
            manager.ensure_loaded();
            let status = serde_json::to_value(manager.snapshot()).unwrap();
            assert_eq!((status["state"].as_str(), status["sessionUnreadable"].as_bool()), (Some("signed-out"), Some(false)), "{}", String::from_utf8_lossy(stored));
            assert!(status["lastError"].as_str().unwrap().contains("could not be used"));
        }
        // Nothing stored at all: a clean signed-out with no error.
        let manager = AccountManager::default();
        manager.use_secrets_for_test(Arc::new(MemorySecrets::default()));
        manager.ensure_loaded();
        let status = serde_json::to_value(manager.snapshot()).unwrap();
        assert_eq!((status["sessionUnreadable"].as_bool(), status["lastError"].is_null()), (Some(false), true));
    }

    #[test]
    fn a_saved_session_that_could_not_be_read_is_reported_as_unreadable_not_as_a_sign_out() {
        // What `ensure_loaded` leaves when the Keychain read fails.
        let unreadable = Inner { loaded: true, session_unreadable: true, last_error: Some(concat!("The saved TerminalX account session could not be read from ", secret_store!(), ".").into()), ..Default::default() };
        let status = serde_json::to_value(snapshot(&unreadable)).unwrap();
        assert_eq!(status["state"], "signed-out");
        assert_eq!(status["sessionUnreadable"], true);
        // Nobody signed in, read cleanly: a real signed-out. So is one that only carries an error.
        assert_eq!(serde_json::to_value(snapshot(&Inner { loaded: true, ..Default::default() })).unwrap()["sessionUnreadable"], false);
        let timed_out = Inner { loaded: true, last_error: Some("Sign-in timed out. Try again.".into()), ..Default::default() };
        assert_eq!(serde_json::to_value(snapshot(&timed_out)).unwrap()["sessionUnreadable"], false);
    }

    #[test]
    fn carries_per_organization_cloud_capabilities_to_the_webview() {
        let session: DesktopSession = serde_json::from_value(json!({
            "accessToken": "access",
            "refreshToken": "refresh",
            "expiresAt": 1_800_000_000_000_i64,
            "cloud": { "cloudProfileId": "profile", "userId": "user", "email": "a@example.com", "activeOrgId": "org-a", "activeOrgName": "Acme", "linkedAt": 1 },
            "organizations": [
                { "orgId": "org-a", "name": "Acme", "role": "admin", "isPersonal": false, "cloud": { "enabled": true, "flags": { "cloud.session-runtimes.v1": true } } },
                { "orgId": "org-me", "name": "Me", "role": "owner", "isPersonal": true, "cloud": { "enabled": false, "flags": {} } },
                { "orgId": "org-old", "name": "Old", "role": "member" }
            ],
            "capabilities": { "flags": {}, "refreshedAt": 1 }
        }))
        .unwrap();
        let inner = Inner { loaded: true, session: Some(normalize_session(session).unwrap()), generation: 3, ..Default::default() };
        let status = serde_json::to_value(snapshot(&inner)).unwrap();
        assert_eq!(status["identity"]["organizationId"], "org-a");
        let orgs = status["organizations"].as_array().unwrap();
        assert_eq!(orgs[0]["isPersonal"], false);
        assert_eq!(orgs[0]["cloud"]["enabled"], true);
        assert_eq!(orgs[0]["cloud"]["flags"]["cloud.session-runtimes.v1"], true);
        assert_eq!(orgs[1]["isPersonal"], true);
        assert_eq!(orgs[1]["cloud"]["enabled"], false);
        // An older server's organization says nothing about the cloud.
        assert_eq!(orgs[2]["isPersonal"], false);
        assert!(orgs[2].get("cloud").is_none());
    }

    #[test]
    fn a_silent_refresh_that_brings_organization_capabilities_is_announced() {
        let manager = AccountManager::default();
        manager.set_context_for_test(Some(AccountContext {
            access_token: "old-access".into(),
            user_id: "user".into(),
            email: "a@example.com".into(),
            display_name: "A".into(),
            profile_id: "profile".into(),
            organization_id: "org-a".into(),
            relay_entitled: false,
            generation: 4,
        }));
        let stored = manager.inner.lock().unwrap().session.clone().unwrap();
        assert!(snapshot(&manager.inner.lock().unwrap()).organizations.is_empty());
        let refreshed: DesktopSession = serde_json::from_value(json!({
            "accessToken": "new-access",
            "refreshToken": "new-refresh",
            "expiresAt": 4_000_000_000_000_i64,
            "cloud": { "cloudProfileId": "profile", "userId": "user", "email": "a@example.com", "displayName": "A", "activeOrgId": "org-a", "activeOrgName": "Test Organization", "linkedAt": 1 },
            "organizations": [{ "orgId": "org-a", "name": "Acme", "role": "owner", "isPersonal": false, "cloud": { "enabled": true, "flags": {} } }],
            "capabilities": { "flags": {}, "refreshedAt": 1 }
        }))
        .unwrap();
        assert!(manager.apply_refresh(4, &stored, Ok(refreshed.clone())));
        let status = serde_json::to_value(snapshot(&manager.inner.lock().unwrap())).unwrap();
        assert_eq!(status["organizations"][0]["cloud"]["enabled"], true);
        // The same answer again changes nothing the webview sees, so nothing is announced.
        assert!(!manager.apply_refresh(4, &refreshed, Ok(refreshed.clone())));
        // A refresh for an older generation is dropped.
        assert!(!manager.apply_refresh(3, &refreshed, Ok(stored)));
    }

    #[test]
    fn work_claims_only_session_body_changes_are_announced_without_changing_account() {
        let manager = signed_in("org-a");
        let stored = manager.inner.lock().unwrap().session.clone().unwrap();
        let account = manager.current_account_key();
        assert!(!manager.snapshot().work_claims);
        let mut body: SessionBody = serde_json::from_value(serde_json::to_value(&stored).unwrap()).unwrap();
        body.capabilities.flags.insert(crate::work_claims::CAPABILITY.into(), true);
        assert_eq!(manager.apply_session_body(7, &stored, body.clone()), (true, true));
        assert!(manager.snapshot().work_claims);
        assert_eq!(manager.current_account_key(), account);
        assert_eq!(manager.apply_session_body(7, &stored, body.clone()), (true, false));
        body.capabilities.flags.remove(crate::work_claims::CAPABILITY);
        assert_eq!(manager.apply_session_body(7, &stored, body), (true, true));
        assert!(!manager.snapshot().work_claims);
    }

    #[test]
    fn work_claims_only_token_refresh_changes_are_announced() {
        let manager = signed_in("org-a");
        let stored = manager.inner.lock().unwrap().session.clone().unwrap();
        let mut refreshed = stored.clone();
        refreshed.capabilities.flags.insert(crate::work_claims::CAPABILITY.into(), true);
        assert!(manager.apply_refresh(7, &stored, Ok(refreshed.clone())));
        assert_eq!(serde_json::to_value(manager.snapshot()).unwrap()["workClaims"], true);
        assert!(!manager.apply_refresh(7, &refreshed, Ok(refreshed.clone())));
        refreshed.capabilities.flags.insert(crate::work_claims::CAPABILITY.into(), false);
        assert!(manager.apply_refresh(7, &stored, Ok(refreshed)));
        assert!(!manager.snapshot().work_claims);
    }

    #[test]
    fn the_webviews_default_organization_is_the_one_api_calls_use_even_after_a_silent_refresh() {
        let manager = AccountManager::default();
        manager.set_context_for_test(Some(AccountContext {
            access_token: "a".into(),
            user_id: "user".into(),
            email: "a@example.com".into(),
            display_name: "A".into(),
            profile_id: "profile".into(),
            organization_id: "org-demo".into(),
            relay_entitled: false,
            generation: 2,
        }));
        let stored = manager.inner.lock().unwrap().session.clone().unwrap();
        let mut refreshed = stored.clone();
        refreshed.refresh_token = "rotated".into();
        // The server moved the active organization (another client switched it).
        refreshed.cloud.active_org_id = Some("org-e2e-box".into());
        refreshed.cloud.active_org_name = Some("E2E Box".into());
        assert!(manager.apply_refresh(2, &stored, Ok(refreshed)));
        let status = serde_json::to_value(snapshot(&manager.inner.lock().unwrap())).unwrap();
        let context = manager.inner.lock().unwrap().session.as_ref().unwrap().cloud.active_org_id.clone();
        assert_eq!(status["identity"]["organizationId"], "org-e2e-box");
        assert_eq!(context.as_deref(), Some("org-e2e-box"));
    }

    fn signed_in(active: &str) -> AccountManager {
        let manager = AccountManager::default();
        manager.set_context_for_test(Some(AccountContext {
            access_token: "a".into(),
            user_id: "user".into(),
            email: "a@example.com".into(),
            display_name: "A".into(),
            profile_id: "profile".into(),
            organization_id: active.into(),
            relay_entitled: false,
            generation: 7,
        }));
        manager
    }

    #[test]
    fn without_the_capability_only_the_active_organization_is_reachable_and_kept() {
        let manager = signed_in("org-a");
        manager.set_memberships_for_test(&["org-a", "org-b"], false);
        let scope = manager.current_scope().unwrap();
        assert!(scope.allows("org-a") && !scope.allows("org-b"));
        // Reachable is the active organization only; kept is every member one.
        assert_eq!(scope.kept_orgs(), BTreeSet::from(["org-a".to_string(), "org-b".to_string()]));
        assert_eq!(manager.context_in("org-b").err(), Some("cloud_organization_unavailable"));
        let (context, access) = manager.context_in("org-a").unwrap();
        assert_eq!(access, OrgAccess::Active);
        // As before: a switch of the active organization fences the call.
        manager.set_active_org_for_test("org-b");
        assert!(!manager.is_current_in(&context, access));
        // Switching the active organization drops no member organization's data.
        assert_eq!(manager.current_scope().unwrap().kept_orgs(), scope.kept_orgs());
        assert_eq!(serde_json::to_value(manager.snapshot()).unwrap()["multiOrg"], false);
    }

    #[test]
    fn the_status_says_whether_the_server_lets_members_create_workspaces() {
        let manager = signed_in("org-a");
        // A server from before PRO-73 says nothing: creating stays with owners and admins.
        assert_eq!(serde_json::to_value(manager.snapshot()).unwrap()["memberWorkspaces"], false);
        manager.set_member_workspaces_for_test(true);
        assert_eq!(serde_json::to_value(manager.snapshot()).unwrap()["memberWorkspaces"], true);
        manager.set_member_workspaces_for_test(false);
        assert_eq!(serde_json::to_value(manager.snapshot()).unwrap()["memberWorkspaces"], false);
    }

    #[test]
    fn the_status_says_whether_the_server_takes_a_do_not_wake_command() {
        let manager = signed_in("org-a");
        // A server from before PRO-89 says nothing: `wake` is never sent to it.
        assert_eq!(serde_json::to_value(manager.snapshot()).unwrap()["agentCommandWake"], false);
        manager.inner.lock().unwrap().session.as_mut().expect("signed in").capabilities.flags.insert(AGENT_COMMAND_WAKE_CAPABILITY.into(), true);
        assert_eq!(serde_json::to_value(manager.snapshot()).unwrap()["agentCommandWake"], true);
    }

    #[test]
    fn with_the_capability_every_member_organization_is_reachable_and_a_default_change_keeps_them() {
        let manager = signed_in("org-a");
        manager.set_memberships_for_test(&["org-a", "org-b"], true);
        let before = manager.current_scope().unwrap();
        assert!(before.allows("org-a") && before.allows("org-b") && !before.allows("org-c"));
        assert_eq!(manager.context_in("org-c").err(), Some("cloud_organization_unavailable"));
        let (context, access) = manager.context_in("org-b").unwrap();
        assert_eq!((context.organization_id.as_str(), access), ("org-b", OrgAccess::Member));
        let status = serde_json::to_value(manager.snapshot()).unwrap();
        assert_eq!(status["multiOrg"], true);
        let account = status["context"]["account"].clone();

        // Changing the default organization: the same identity, the same kept
        // organizations, and calls in either stay current.
        manager.set_active_org_for_test("org-b");
        let after = manager.current_scope().unwrap();
        assert_eq!(before.kept_orgs(), after.kept_orgs());
        assert!(manager.is_current_in(&context, access));
        assert_eq!(serde_json::to_value(manager.snapshot()).unwrap()["context"]["account"], account);

        // Leaving an organization: only it stops being reachable and kept.
        let (in_a, access_a) = manager.context_in("org-a").unwrap();
        manager.set_memberships_for_test(&["org-b"], true);
        assert!(!manager.is_current_in(&in_a, access_a));
        assert!(manager.is_current_in(&context, access));
        assert!(manager.context_in("org-a").is_err());
        assert_eq!(manager.current_scope().unwrap().kept_orgs(), BTreeSet::from(["org-b".to_string()]));
    }

    #[test]
    fn a_capability_flap_keeps_every_member_organizations_data() {
        let manager = signed_in("org-a");
        manager.set_memberships_for_test(&["org-a", "org-b"], true);
        let with = manager.current_scope().unwrap().kept_orgs();
        manager.set_memberships_for_test(&["org-a", "org-b"], false);
        let scope = manager.current_scope().unwrap();
        assert_eq!(scope.kept_orgs(), with, "nothing of a still-member organization is purged");
        assert!(!scope.allows("org-b"), "but it is inactive: nothing reaches it");
    }

    fn body(role: &str) -> SessionBody {
        test_session_body(role)
    }

    fn role_of(manager: &AccountManager) -> Option<String> {
        snapshot(&manager.inner.lock().unwrap()).organizations.first().map(|org| org.role.clone())
    }

    #[test]
    fn phase2_teams_plan_is_scoped_and_never_persisted() {
        let manager = signed_in("org-a");
        let mut answer = body("member");
        let plan = json!({
            "plan": "teams", "seatsUsed": 4, "memberLimit": 7, "upgradeTarget": "plans",
            "catalog": { "teams": { "currency": "USD", "unitAmountMinor": 2300, "interval": "month", "memberLimit": 7 } }
        });
        answer.organizations[0].plan = Some(plan.clone());
        let mut other = answer.organizations[0].clone();
        other.org_id = "org-b".into();
        answer.organizations.push(other);
        answer.capabilities.phase2_readiness = json!({
            "version": 1, "organizations": {
                "org-a": { (PHASE2_TEAMS_PLAN): true },
                "org-b": { (PHASE2_TEAMS_PLAN): false }
            }
        });
        assert!(serde_json::to_value(&answer.organizations[0]).unwrap().get("plan").is_none());
        let start = Instant::now();
        assert!(manager.refresh_roles_with(true, start, |_| Ok(answer.clone())));
        let projected = serde_json::to_value(manager.snapshot()).unwrap();
        assert_eq!(projected["organizations"][0]["plan"], plan);
        assert!(projected["organizations"][1].get("plan").is_none());

        answer.organizations[0].plan.as_mut().unwrap()["payer"] = json!("sensitive");
        assert!(manager.refresh_roles_with(true, start + ROLES_REFRESH_FLOOR, |_| Ok(answer)));
        assert!(manager.snapshot().organizations[0].plan.is_none());
    }

    #[test]
    fn phase2_teams_plan_accepts_optional_pro_price_and_only_console_links() {
        let plan = json!({
            "plan": "free", "seatsUsed": 1, "memberLimit": null, "upgradeTarget": "plans",
            "catalog": {
                "teams": { "currency": "USD", "unitAmountMinor": 2300, "interval": "month", "memberLimit": 7 },
                "pro": { "currency": "USD", "unitAmountMinor": 1500, "interval": "month" }
            },
            "links": { "upgrade": "https://console.terminalx.ai/plans", "manage": "https://console.terminalx.ai/billing" }
        });
        let parse = |value| serde_json::to_value(serde_json::from_value::<OrganizationPlan>(value).unwrap()).unwrap();
        assert_eq!(parse(plan.clone()), plan);
        for unsafe_url in [
            "/plans", "http://console.terminalx.ai/plans", "https://console.terminalx.ai.evil.test/plans",
            "https://console.terminalx.ai@evil.test/plans", "https://user@console.terminalx.ai/plans",
            "https://console.terminalx.ai:444/plans",
        ] {
            let mut answer = plan.clone();
            answer["links"]["upgrade"] = json!(unsafe_url);
            let projected = parse(answer);
            assert!(projected["links"].get("upgrade").is_none(), "{unsafe_url}");
            assert_eq!(projected["links"]["manage"], plan["links"]["manage"]);
        }
    }

    #[test]
    fn phase2_readiness_is_independent_and_fails_closed_on_refresh() {
        let manager = signed_in("org-a");
        let start = Instant::now();
        assert!(manager.refresh_roles_with(true, start, |_| Ok(body("member"))));
        let context = manager.context().unwrap();
        for key in PHASE2_FEATURES {
            assert!(!manager.phase2_ready(key, Some("org-a"), Some(&context)));
        }

        for (index, enabled_key) in PHASE2_FEATURES.into_iter().enumerate() {
            let mut answer = body("member");
            let mut inactive = answer.organizations[0].clone();
            inactive.org_id = "org-b".into();
            answer.organizations.push(inactive);
            answer.capabilities.phase2_readiness = json!({
                "version": 1,
                "organizations": {
                    "org-a": { (enabled_key): "true" },
                    "org-b": { (enabled_key): true },
                    "org-nonmember": { (enabled_key): true }
                }
            });
            let now = start + ROLES_REFRESH_FLOOR * (index as u32 * 2 + 1);
            assert!(manager.refresh_roles_with(true, now, |_| Ok(answer.clone())));
            for key in PHASE2_FEATURES {
                assert_eq!(manager.phase2_ready(key, None, Some(&context)), key == enabled_key);
                assert_eq!(manager.phase2_ready(key, Some("org-b"), Some(&context)), key == enabled_key);
                assert!(!manager.phase2_ready(key, Some("org-a"), Some(&context)));
                assert!(!manager.phase2_ready(key, Some("org-nonmember"), Some(&context)));
            }
            assert_eq!(manager.snapshot().phase2_readiness["org-b"], [enabled_key]);
            answer.capabilities.phase2_readiness["organizations"]["org-b"][enabled_key] = json!(false);
            assert!(manager.refresh_roles_with(true, now + ROLES_REFRESH_FLOOR, |_| Ok(answer)));
            assert!(!manager.phase2_ready(enabled_key, None, Some(&context)));
            assert!(manager.snapshot().phase2_readiness.is_empty());
        }

        let mut answer = body("member");
        answer.capabilities.phase2_readiness = json!({
            "version": 2,
            "organizations": { "org-a": { (PHASE2_EVENTS): true } }
        });
        assert!(manager.refresh_roles_with(true, start + ROLES_REFRESH_FLOOR * (PHASE2_FEATURES.len() as u32 * 2 + 1), |_| Ok(answer)));
        assert!(!manager.phase2_ready(PHASE2_EVENTS, None, None));
    }

    #[test]
    fn the_agents_for_tickets_are_the_servers_list_and_only_where_ticket_runs_are_on() {
        let manager = signed_in("org-a");
        let mut answer = body("owner");
        let mut other = answer.organizations[0].clone();
        other.org_id = "org-b".into();
        answer.organizations.push(other);
        answer.capabilities.phase2_readiness = json!({"version": 1, "organizations": {
            "org-a": { (PHASE2_TICKET_RUNS): true, "ticketAgents": ["claude", "agent-2", 7, "Not An Agent", ""] },
            "org-b": { (PHASE2_TICKET_RUNS): false, "ticketAgents": ["claude"] }
        }});
        assert!(manager.refresh_roles_with(true, Instant::now(), |_| Ok(answer)));
        let status = serde_json::to_value(manager.snapshot()).unwrap();
        assert_eq!(status["ticketAgents"], json!({"org-a": ["claude", "agent-2"]}));
        assert_eq!(status["phase2Readiness"]["org-a"], json!([PHASE2_TICKET_RUNS]));
    }

    #[test]
    fn a_demoted_admins_role_is_read_again_without_rotating_the_token() {
        let manager = signed_in("org-a");
        let start = Instant::now();
        assert!(manager.refresh_roles_with(true, start, |session| {
            assert_eq!(session.access_token, "a", "asked with the access token");
            Ok(body("admin"))
        }));
        assert_eq!(role_of(&manager).as_deref(), Some("admin"));

        // The owner demotes this admin: the next forced read says so, and the
        // tokens and their expiry are the ones already held.
        let before = manager.inner.lock().unwrap().session.clone().unwrap();
        assert!(manager.refresh_roles_with(true, start + ROLES_REFRESH_FLOOR, |_| Ok(body("member"))));
        assert_eq!(role_of(&manager).as_deref(), Some("member"));
        let after = manager.inner.lock().unwrap().session.clone().unwrap();
        assert_eq!((after.access_token, after.refresh_token, after.expires_at), (before.access_token, before.refresh_token, before.expires_at));
        assert_eq!(serde_json::to_value(manager.snapshot()).unwrap()["multiOrg"], true);
        // The generation is the same account's: nothing built on it is torn down.
        assert_eq!(manager.inner.lock().unwrap().generation, 7);
    }

    #[test]
    fn a_role_refresh_is_announced_only_when_what_the_webview_sees_changed() {
        let manager = signed_in("org-a");
        let session = manager.inner.lock().unwrap().session.clone().unwrap();
        assert_eq!(manager.apply_session_body(7, &session, body("admin")), (true, true));
        assert_eq!(manager.apply_session_body(7, &session, body("admin")), (true, false));
        assert_eq!(manager.apply_session_body(7, &session, body("member")), (true, true));
    }

    #[test]
    fn a_role_refresh_for_another_account_or_an_older_session_is_dropped() {
        let manager = signed_in("org-a");
        let session = manager.inner.lock().unwrap().session.clone().unwrap();
        // Signed out and in again while the request ran.
        assert_eq!(manager.apply_session_body(6, &session, body("member")), (false, false));
        // The token rotated while the request ran: the rotation's body is newer.
        let mut older = session.clone();
        older.access_token = "previous".into();
        assert_eq!(manager.apply_session_body(7, &older, body("member")), (false, false));
        // A body for someone else.
        let mut other = body("member");
        other.cloud.user_id = "someone-else".into();
        assert_eq!(manager.apply_session_body(7, &session, other), (false, false));
        // A body that is not a valid session.
        let mut invalid = body("member");
        invalid.capabilities.refreshed_at = 0;
        assert_eq!(manager.apply_session_body(7, &session, invalid), (false, false));
        assert_eq!(role_of(&manager), None, "nothing was taken");
        // Signed out: nothing to refresh, and nothing is asked.
        manager.set_context_for_test(None);
        assert!(!manager.refresh_roles_with(true, Instant::now(), |_| panic!("signed out")));
    }

    #[test]
    fn a_routine_role_refresh_is_throttled_and_a_forced_one_is_not() {
        let start = Instant::now();
        assert!(roles_refresh_due(None, start, false), "the first read (launch) always asks");
        assert!(!roles_refresh_due(Some(start), start + Duration::from_secs(59), false));
        assert!(roles_refresh_due(Some(start), start + Duration::from_secs(60), false));
        assert!(roles_refresh_due(Some(start), start + Duration::from_secs(2), true));
        assert!(!roles_refresh_due(Some(start), start + Duration::from_secs(1), true), "a burst of refusals is one question");

        let manager = signed_in("org-a");
        assert!(manager.refresh_roles_with(false, start, |_| Ok(body("admin"))));
        assert!(!manager.refresh_roles_with(false, start + Duration::from_secs(30), |_| panic!("throttled")));
        assert!(manager.refresh_roles_with(true, start + Duration::from_secs(30), |_| Ok(body("member"))));
        assert_eq!(role_of(&manager).as_deref(), Some("member"));
    }

    #[test]
    fn a_failed_role_refresh_keeps_the_session_and_is_asked_again() {
        let manager = signed_in("org-a");
        let start = Instant::now();
        assert!(manager.refresh_roles_with(true, start, |_| Ok(body("admin"))));
        // Unreachable, or even refused: not a sign-out and not an error to show.
        assert!(!manager.refresh_roles_with(true, start + Duration::from_secs(5), |_| Err(CloudError::Http(401))));
        assert!(!manager.refresh_roles_with(true, start + Duration::from_secs(6), |_| Err(CloudError::Transport)));
        let status = serde_json::to_value(manager.snapshot()).unwrap();
        assert_eq!((status["state"].as_str(), status["lastError"].as_str()), (Some("signed-in"), None));
        assert_eq!(role_of(&manager).as_deref(), Some("admin"));
        // A failure does not count as an answer: the next routine read asks.
        assert!(manager.refresh_roles_with(false, start + Duration::from_secs(61), |_| Ok(body("member"))));
    }

    // ---- a slow or blocked Keychain (the freeze after a stop and wake) ----

    use crate::keychain::testing::{Call, MemorySecrets};
    use std::sync::mpsc;

    /// Signed in as "user" in "org-a" (generation 7), with the session kept in a store the test controls.
    fn signed_in_with_store() -> (Arc<AccountManager>, MemorySecrets) {
        let store = MemorySecrets::default();
        let manager = Arc::new(signed_in("org-a"));
        manager.use_secrets_for_test(Arc::new(store.clone()));
        (manager, store)
    }

    #[test]
    fn removal_returns_its_own_generation_when_a_sign_in_overtakes_the_store() {
        for fail in [false, true] {
            let (manager, store) = signed_in_with_store();
            let mut replacement = manager.context().unwrap();
            let removal_generation = replacement.generation + 1;
            replacement.generation += 2;
            store.block_writes();
            store.fail_writes(fail);
            let signing_out = manager.clone();
            let logout = std::thread::spawn(move || signing_out.end_session());
            store.wait_for_blocked(1);
            manager.set_context_for_test(Some(replacement.clone()));
            store.release();
            let (ended, generation) = logout.join().unwrap();
            assert_eq!(generation, removal_generation);
            assert_eq!(ended.is_none(), fail);
            assert_eq!(manager.current_generation(), replacement.generation);
            assert!(manager.context().is_some(), "the new sign-in survives the old removal");
        }
    }

    /// What `work` returns, or a failure when it does not return at once: a
    /// read that waits for the Keychain is the bug.
    fn promptly<T: Send + 'static>(what: &str, work: impl FnOnce() -> T + Send + 'static) -> T {
        let (done, result) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = done.send(work());
        });
        result.recv_timeout(Duration::from_secs(5)).unwrap_or_else(|_| panic!("{what} waited for the Keychain"))
    }

    fn eventually(what: &str, check: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !check() {
            assert!(Instant::now() < deadline, "{what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn stored_session(store: &MemorySecrets) -> Option<DesktopSession> {
        store.stored(TEST_SERVICE, KEYCHAIN_ACCOUNT).map(|bytes| serde_json::from_slice(&bytes).unwrap())
    }

    fn stored_role(store: &MemorySecrets) -> Option<String> {
        stored_session(store).and_then(|session| session.organizations.first().map(|org| org.role.clone()))
    }

    fn rotated(from: &DesktopSession, role: &str) -> DesktopSession {
        let mut session = from.clone();
        session.access_token = "rotated-access".into();
        session.refresh_token = "rotated-refresh".into();
        session.organizations = vec![Organization { org_id: "org-a".into(), name: "Acme".into(), role: role.into(), slug: None, avatar_url: None, is_personal: false, cloud: None, computer_name: None, computer_color: None, plan: None, sso: None }];
        session
    }

    #[test]
    fn token_rotation_preserves_readiness_only_for_the_same_user_and_profile() {
        for (user, profile, expected) in [
            ("user", "profile", true),
            ("other-user", "profile", false),
            ("user", "other-profile", false),
        ] {
            let manager = signed_in("org-a");
            manager.set_memberships_for_test(&["org-a"], true);
            manager.apply_phase2_readiness_for_test(json!({
                "version": 1,
                "organizations": { "org-a": { (PHASE2_EVENTS): true } }
            }));
            assert!(manager.phase2_ready(PHASE2_EVENTS, Some("org-a"), None));
            let current = manager.inner.lock().unwrap().session.clone().unwrap();
            let mut refreshed = rotated(&current, "member");
            refreshed.cloud.user_id = user.into();
            refreshed.cloud.cloud_profile_id = profile.into();
            // Model the actual response shape, which omits phase2Readiness.
            let refreshed = serde_json::from_value(serde_json::to_value(refreshed).unwrap()).unwrap();
            manager.apply_refresh(7, &current, Ok(refreshed));

            let context = manager.context().unwrap();
            assert_eq!(context.access_token, "rotated-access");
            assert_eq!(manager.phase2_ready(PHASE2_EVENTS, Some("org-a"), Some(&context)), expected);
        }
    }

    #[test]
    fn reading_the_account_never_waits_for_a_role_refresh_that_is_stuck_saving() {
        let (manager, store) = signed_in_with_store();
        store.block_writes();
        let refreshing = {
            let manager = manager.clone();
            std::thread::spawn(move || manager.refresh_roles_with(true, Instant::now(), |_| Ok(body("member"))))
        };
        // The role refresh is now inside the Keychain write and stays there.
        store.wait_for_blocked(1);

        // Everything the main thread, a cloud send or a poll reads returns at
        // once, and already with what the server answered.
        let scope = {
            let manager = manager.clone();
            promptly("current_scope", move || manager.current_scope())
        };
        assert!(scope.is_some_and(|scope| scope.user_id == "user" && scope.allows("org-a")));
        let context = {
            let manager = manager.clone();
            promptly("context", move || manager.context())
        }
        .expect("signed in");
        let reads = manager.clone();
        assert!(promptly("is_current, is_current_in, current_revision", move || {
            reads.is_current(&context) && reads.is_current_in(&context, OrgAccess::Member) && reads.current_revision().is_some()
        }));
        let status = manager.clone();
        assert_eq!(promptly("the status", move || role_of(&status)).as_deref(), Some("member"));
        // A second refresh (the window was focused again) does not queue up
        // behind the stuck one's throttle lock either: it is throttled.
        let again = manager.clone();
        assert!(!promptly("a second role refresh", move || again.refresh_roles_with(true, Instant::now(), |_| panic!("asked twice"))));
        assert_eq!(stored_role(&store), None, "still being written");

        store.release();
        assert!(refreshing.join().unwrap());
        assert_eq!(stored_role(&store).as_deref(), Some("member"));
    }

    #[test]
    fn a_sign_out_during_a_slow_save_is_not_undone_by_it() {
        let (manager, store) = signed_in_with_store();
        store.block_writes();
        let start = Instant::now();
        let stuck = {
            let manager = manager.clone();
            std::thread::spawn(move || manager.refresh_roles_with(true, start, |_| Ok(body("admin"))))
        };
        store.wait_for_blocked(1);
        // A second refresh has its answer in memory and waits to write it.
        let waiting = {
            let manager = manager.clone();
            std::thread::spawn(move || manager.refresh_roles_with(true, start + ROLES_REFRESH_FLOOR, |_| Ok(body("member"))))
        };
        eventually("the second answer is taken in memory", || role_of(&manager).as_deref() == Some("member"));

        // Sign out while both are outstanding: at once in memory...
        let signing_out = {
            let manager = manager.clone();
            std::thread::spawn(move || manager.end_session())
        };
        eventually("signed out in memory without waiting for the Keychain", || manager.current_scope().is_none());
        assert!(manager.settled_scope().is_none(), "but not confirmed: nothing of the account is dropped yet");
        assert_eq!(manager.inner.lock().unwrap().generation, 8, "and everything made for the account is fenced");

        // ...and in the Keychain once it answers, whichever write goes last.
        store.release();
        assert!(stuck.join().unwrap());
        assert!(waiting.join().unwrap());
        assert!(signing_out.join().unwrap().0.is_some(), "the ended session is returned for the server to be told");
        assert_eq!(manager.settled_scope(), Some(None), "confirmed");
        assert_eq!(stored_session(&store).map(|session| session.access_token), None, "the saved session is gone, not put back by a late write");
        let calls = store.calls();
        assert_eq!(calls.last(), Some(&Call::Delete));
        assert_eq!(calls.iter().filter(|call| matches!(call, Call::Set(_))).count(), 1, "the waiting write did not save its older session");
        assert!(manager.current_scope().is_none());
    }

    #[test]
    fn an_answer_that_arrives_after_a_sign_out_is_dropped() {
        let (manager, store) = signed_in_with_store();
        let (asked, was_asked) = mpsc::channel();
        let (answer, answered) = mpsc::channel::<()>();
        let refreshing = {
            let manager = manager.clone();
            std::thread::spawn(move || {
                manager.refresh_roles_with(true, Instant::now(), |_| {
                    asked.send(()).unwrap();
                    answered.recv().unwrap();
                    Ok(body("member"))
                })
            })
        };
        was_asked.recv_timeout(Duration::from_secs(10)).unwrap();
        // The request is out; reads do not wait for it, and neither does a sign-out.
        let reads = manager.clone();
        assert!(promptly("current_scope", move || reads.current_scope()).is_some());
        let signing_out = manager.clone();
        assert!(promptly("the sign-out", move || signing_out.end_session()).0.is_some());
        answer.send(()).unwrap();
        assert!(!refreshing.join().unwrap(), "the answer was for a session that ended");
        assert!(manager.current_scope().is_none());
        assert_eq!(stored_session(&store).map(|session| session.access_token), None);
        assert!(!store.calls().iter().any(|call| matches!(call, Call::Set(_))), "nothing of the ended session was saved");
    }

    #[test]
    fn a_slow_save_of_an_older_session_does_not_replace_a_newer_one() {
        let (manager, store) = signed_in_with_store();
        let before = manager.inner.lock().unwrap().session.clone().unwrap();
        store.block_writes();
        let stuck = {
            let manager = manager.clone();
            std::thread::spawn(move || manager.refresh_roles_with(true, Instant::now(), |_| Ok(body("admin"))))
        };
        store.wait_for_blocked(1);
        let asked_with = manager.inner.lock().unwrap().session.clone().unwrap();

        // The tokens rotate meanwhile (a status read): a newer session, in
        // memory at once, whose write waits behind the stuck one.
        let newer = rotated(&asked_with, "owner");
        assert!(manager.apply_refresh(7, &asked_with, Ok(newer)));
        let saving = {
            let manager = manager.clone();
            std::thread::spawn(move || manager.settle(7, true, Some(REFRESH_NOT_SAVED)))
        };
        let reads = manager.clone();
        assert_eq!(promptly("context", move || reads.context()).unwrap().access_token, "rotated-access");
        // A role answer asked with the tokens from before the rotation is dropped.
        assert_eq!(manager.apply_session_body(7, &before, body("member")), (false, false));

        store.release();
        assert!(stuck.join().unwrap());
        saving.join().unwrap();
        let stored = stored_session(&store).unwrap();
        assert_eq!((stored.access_token.as_str(), stored.refresh_token.as_str()), ("rotated-access", "rotated-refresh"));
        assert_eq!(stored_role(&store).as_deref(), Some("owner"));
        assert_eq!(manager.snapshot().last_error, None);
        // Nothing left to write: the Keychain has the session in memory.
        let writes = store.calls().len();
        manager.settle(7, false, None);
        assert_eq!(store.calls().len(), writes);
    }

    #[test]
    fn no_keychain_call_is_made_while_the_account_is_locked() {
        let store = MemorySecrets::default();
        let manager = Arc::new(AccountManager::default());
        manager.use_secrets_for_test(Arc::new(store.clone()));
        let watched = Arc::downgrade(&manager);
        store.on_call(move || {
            let manager = watched.upgrade().expect("the account outlives its store");
            assert!(manager.inner.try_lock().is_ok(), "a Keychain call was made with the account locked");
        });

        // Launch: the saved session is read.
        let saved = signed_in("org-a").inner.lock().unwrap().session.clone().unwrap();
        store.set(TEST_SERVICE, KEYCHAIN_ACCOUNT, &serde_json::to_vec(&saved).unwrap()).unwrap();
        assert!(manager.current_scope().is_none(), "not loaded yet, and not waited for");
        manager.ensure_loaded();
        assert!(manager.current_scope().is_some());
        // A role refresh, a token rotation, a rotation refused as expired, a
        // new sign-in, and a sign-out: each one writes.
        assert!(manager.refresh_roles_with(true, Instant::now(), |_| Ok(body("admin"))));
        let generation = manager.inner.lock().unwrap().generation;
        let current = manager.inner.lock().unwrap().session.clone().unwrap();
        let newer = rotated(&current, "member");
        assert!(manager.apply_refresh(generation, &current, Ok(newer.clone())));
        manager.settle(generation, true, Some(REFRESH_NOT_SAVED));
        assert_eq!(stored_role(&store).as_deref(), Some("member"));
        assert!(manager.apply_refresh(generation, &newer, Err(CloudError::SessionRejected)));
        manager.settle(generation, true, Some(REFRESH_NOT_SAVED));
        assert_eq!(stored_session(&store).map(|session| session.access_token), None, "an expired session is removed");
        manager.inner.lock().unwrap().signing_in = true;
        assert!(manager.apply_exchange(generation, Ok(saved)));
        assert!(!manager.persist(generation, Some("not saved")));
        assert!(stored_session(&store).is_some());
        assert!(manager.end_session().0.is_some());
        assert_eq!(stored_session(&store).map(|session| session.access_token), None);
        let calls = store.calls();
        assert_eq!(calls.iter().filter(|call| matches!(call, Call::Set(_))).count(), 4, "the seeded session, the roles, the rotation and the sign-in");
        assert_eq!(calls.iter().filter(|call| **call == Call::Delete).count(), 2, "the expiry and the sign-out");
        assert_eq!(calls.iter().filter(|call| **call == Call::Get).count(), 1, "the session is read once");
    }

    #[test]
    fn a_keychain_that_refuses_is_reported_and_never_signs_out_by_itself() {
        let (manager, store) = signed_in_with_store();
        store.fail_writes(true);
        // A role refresh that cannot be saved is still taken, and is not an error to show.
        assert!(manager.refresh_roles_with(true, Instant::now(), |_| Ok(body("admin"))));
        assert_eq!((role_of(&manager).as_deref(), manager.snapshot().last_error), (Some("admin"), None));
        // A token rotation that cannot be saved says so.
        let current = manager.inner.lock().unwrap().session.clone().unwrap();
        assert!(manager.apply_refresh(7, &current, Ok(rotated(&current, "admin"))));
        manager.settle(7, true, Some(REFRESH_NOT_SAVED));
        assert_eq!(manager.snapshot().last_error.as_deref(), Some(REFRESH_NOT_SAVED));
        // A sign-out that cannot remove the saved session stays signed in, as
        // the next launch would be.
        assert!(manager.end_session().0.is_none());
        assert!(manager.settled_scope().is_some_and(|scope| scope.is_some()), "settled, and signed in");
        let status = serde_json::to_value(manager.snapshot()).unwrap();
        assert_eq!(status["state"], "signed-in");
        assert_eq!(status["lastError"], concat!("Sign-out could not remove the account session from ", secret_store!(), "."));
        assert_eq!(manager.context().unwrap().access_token, "rotated-access");
        // Once the Keychain answers again the sign-out goes through.
        store.fail_writes(false);
        assert!(manager.end_session().0.is_some());
        assert!(manager.current_scope().is_none());
        assert_eq!(stored_session(&store).map(|session| session.access_token), None);
    }

    #[test]
    fn refreshes_before_expiry() {
        assert!(!should_refresh(1_000_061_000, 1_000_000_000));
        assert!(should_refresh(1_000_060_000, 1_000_000_000));
        assert!(should_refresh(999_999_999, 1_000_000_000));
    }

    #[test]
    fn rejects_service_completion_after_account_or_organization_changes() {
        let session = || {
            serde_json::from_value::<DesktopSession>(json!({
                "accessToken": "access-one",
                "refreshToken": "refresh-one",
                "expiresAt": 1_900_000_000_000_i64,
                "cloud": {
                    "cloudProfileId": "profile-one",
                    "userId": "user-one",
                    "email": "owner@example.com",
                    "activeOrgId": "org-one",
                    "linkedAt": 1_700_000_000_000_i64
                },
                "organizations": [{ "orgId": "org-one", "name": "One", "role": "owner" }],
                "capabilities": { "flags": {}, "refreshedAt": 1_700_000_000_000_i64 }
            }))
            .unwrap()
        };
        let manager = AccountManager::default();
        {
            let mut inner = manager.inner.lock().unwrap();
            inner.loaded = true;
            inner.generation = 9;
            inner.session = Some(session());
        }
        let request_context = manager.context().unwrap();
        assert!(manager.is_current(&request_context));

        manager.inner.lock().unwrap().generation = 10;
        assert!(!manager.is_current(&request_context));

        {
            let mut inner = manager.inner.lock().unwrap();
            inner.generation = request_context.generation;
            inner.session = Some(session());
            inner.session.as_mut().unwrap().cloud.active_org_id = Some("org-two".into());
        }
        assert!(!manager.is_current(&request_context));

        {
            let mut inner = manager.inner.lock().unwrap();
            inner.session = Some(session());
            inner.session.as_mut().unwrap().access_token = "refreshed-access".into();
        }
        assert!(manager.is_current(&request_context));

        manager
            .inner
            .lock()
            .unwrap()
            .session
            .as_mut()
            .unwrap()
            .cloud
            .cloud_profile_id = "profile-two".into();
        assert!(!manager.is_current(&request_context));
    }

    #[test]
    fn rejects_authoritative_selection_for_a_different_organization() {
        assert!(selection_matches("org-one", Some("org-one")));
        assert!(!selection_matches("org-one", Some("org-two")));
        assert!(!selection_matches("org-one", None));
    }

    #[test]
    fn default_keychain_service_is_application_scoped() {
        assert_eq!(keychain_service_name("com.example.test"), "com.example.test.account");
    }

    #[test]
    fn dev_keychain_service_is_debug_only_and_namespaced() {
        assert_eq!(dev_keychain_service_from(true, Some("dev.terminalx.alice")).as_deref(), Some("dev.terminalx.alice"));
        assert_eq!(dev_keychain_service_from(true, Some("  dev.terminalx.bob \n")).as_deref(), Some("dev.terminalx.bob"));
        assert_eq!(dev_keychain_service_from(false, Some("dev.terminalx.alice")), None, "release builds ignore it");
        assert_eq!(dev_keychain_service_from(true, Some("com.terminalx.next")), None, "only a dev.terminalx.* service");
        assert_eq!(dev_keychain_service_from(true, Some(&format!("dev.terminalx.{}", "x".repeat(120)))), None);
        assert_eq!(dev_keychain_service_from(true, None), None);
    }

    #[test]
    fn dev_api_base_url_is_debug_only_and_origin_only() {
        assert_eq!(dev_api_base_url(true, Some("http://127.0.0.1:42220")).as_deref(), Some("http://127.0.0.1:42220"));
        assert_eq!(dev_api_base_url(true, Some("https://staging.example/")).as_deref(), Some("https://staging.example"));
        assert_eq!(dev_api_base_url(false, Some("http://127.0.0.1:42220")), None, "release builds ignore it");
        assert_eq!(dev_api_base_url(true, Some("http://api.example")), None, "plain HTTP only on loopback");
        assert_eq!(dev_api_base_url(true, Some("https://api.example/v1")), None);
        assert_eq!(dev_api_base_url(true, None), None);
    }

    #[test]
    fn parses_access_revoked_and_sso_required_cloud_errors() {
        let revoked = parse_cloud_error(
            401,
            Some(r#"{"error":"access_revoked","reason":"member_removed","organizationName":"Acme Corp"}"#),
        );
        assert!(matches!(revoked, CloudError::AccessRevoked(Some(ref org)) if org == "Acme Corp"));
        assert_eq!(friendly_cloud_error(&revoked), "Your access to Acme Corp ended.");

        let sso = parse_cloud_error(
            403,
            Some(r#"{"error":"SSO_REQUIRED","organizationName":"Acme Corp","providerName":"Okta"}"#),
        );
        assert!(matches!(
            sso,
            CloudError::SsoRequired {
                organization_name: Some(ref org),
                provider_name: Some(ref provider)
            } if org == "Acme Corp" && provider == "Okta"
        ));
        assert_eq!(
            friendly_cloud_error(&sso),
            "Acme Corp requires single sign-on. Sign in with Okta."
        );
    }

    #[test]
    fn refresh_access_revoked_signs_out_with_org_ended_notice() {
        let session: DesktopSession = serde_json::from_value(json!({
            "accessToken": "access-one",
            "refreshToken": "refresh-one",
            "expiresAt": 1_900_000_000_000_i64,
            "cloud": {
                "cloudProfileId": "profile-one",
                "userId": "user-one",
                "email": "member@acme.com",
                "activeOrgId": "org-acme",
                "activeOrgName": "Acme Corp",
                "linkedAt": 1_700_000_000_000_i64
            },
            "organizations": [{ "orgId": "org-acme", "name": "Acme Corp", "role": "member" }],
            "capabilities": { "flags": {}, "refreshedAt": 1_700_000_000_000_i64 }
        }))
        .unwrap();
        let manager = AccountManager::default();
        {
            let mut inner = manager.inner.lock().unwrap();
            inner.loaded = true;
            inner.generation = 3;
            inner.session = Some(session.clone());
        }

        assert!(manager.apply_refresh(3, &session, Err(CloudError::AccessRevoked(Some("Acme Corp".into())))));
        let status = manager.snapshot();
        assert!(matches!(status.state, AccountPhase::SignedOut));
        assert_eq!(status.access_revoked_org.as_deref(), Some("Acme Corp"));
        assert_eq!(status.last_error.as_deref(), Some("Your access to Acme Corp ended."));
    }

    #[test]
    fn refresh_roles_access_revoked_signs_out_immediately() {
        let session: DesktopSession = serde_json::from_value(json!({
            "accessToken": "access-one",
            "refreshToken": "refresh-one",
            "expiresAt": 4_000_000_000_000_i64,
            "cloud": {
                "cloudProfileId": "profile-one",
                "userId": "user-one",
                "email": "member@acme.com",
                "activeOrgId": "org-acme",
                "activeOrgName": "Acme Corp",
                "linkedAt": 1_700_000_000_000_i64
            },
            "organizations": [{ "orgId": "org-acme", "name": "Acme Corp", "role": "member" }],
            "capabilities": { "flags": {}, "refreshedAt": 1_700_000_000_000_i64 }
        }))
        .unwrap();
        let manager = AccountManager::default();
        manager.configure(TEST_SERVICE).unwrap();
        manager.use_secrets_for_test(Arc::new(MemorySecrets::default()));
        {
            let mut inner = manager.inner.lock().unwrap();
            inner.loaded = true;
            inner.generation = 4;
            inner.session = Some(session);
        }

        assert!(!manager.refresh_roles_with(true, Instant::now(), |_| {
            Err(CloudError::AccessRevoked(Some("Acme Corp".into())))
        }));
        let status = manager.snapshot();
        assert!(matches!(status.state, AccountPhase::SignedOut));
        assert_eq!(status.access_revoked_org.as_deref(), Some("Acme Corp"));
        assert_eq!(status.last_error.as_deref(), Some("Your access to Acme Corp ended."));
    }

    #[test]
    fn refresh_keeps_session_on_unstructured_400_401_403_and_only_signs_out_on_terminal_refusal() {
        // Proxy/WAF HTML 403 or unstructured 400/401 during a server restart must never wipe the session.
        assert!(matches!(parse_cloud_error(403, Some("<html>403 Forbidden</html>")), CloudError::Http(403)));
        assert!(matches!(parse_cloud_error(401, None), CloudError::Http(401)));
        assert!(matches!(parse_cloud_error(400, Some(r#"{"error":"invalid_request"}"#)), CloudError::Http(400)));
        assert!(matches!(parse_cloud_error(401, Some(r#"{"error":"invalid_grant"}"#)), CloudError::SessionRejected));
        assert!(matches!(parse_cloud_error(401, Some(r#"{"error":"invalid_refresh_token"}"#)), CloudError::SessionRejected));

        let manager = signed_in("org-a");
        let generation = manager.inner.lock().unwrap().generation;
        let session = manager.inner.lock().unwrap().session.clone().unwrap();

        for status_code in [400, 401, 403, 502, 503] {
            let _ = manager.apply_refresh(generation, &session, Err(CloudError::Http(status_code)));
            let snap = manager.snapshot();
            assert!(
                matches!(snap.state, AccountPhase::SignedIn),
                "unstructured HTTP {status_code} must not sign out the desktop"
            );
            assert_eq!(
                snap.last_error.as_deref(),
                Some("TerminalX could not reach the account service. Try again."),
                "transient refresh HTTP {status_code} must report service-unreachable rather than sign-in-link failure"
            );
        }

        assert!(manager.apply_refresh(generation, &session, Err(CloudError::SessionRejected)));
        assert!(matches!(manager.snapshot().state, AccountPhase::SignedOut));
    }

    #[test]
    fn a_refused_token_is_renewed_after_growing_waits_while_the_service_cannot_answer() {
        assert_eq!([0, 1, 2, 3, 40].map(|tries| refused_renew_wait(tries).as_secs()), [1, 30, 60, 120, 600]);
        let manager = signed_in("org-a");
        let token = manager.context().unwrap().access_token;
        let start = Instant::now();
        manager.note_refused_at(&token, start);
        assert!(manager.is_refused(&token) && !manager.is_refused("another"));
        assert!(!manager.refused_renewal_due(&token, start) && manager.refused_renewal_due(&token, start + Duration::from_secs(1)));
        // Refused again meanwhile, by calls sent before it was known: the wait does not begin anew.
        manager.note_refused_at(&token, start + Duration::from_millis(900));
        assert!(manager.refused_renewal_due(&token, start + Duration::from_secs(1)));
        // The service cannot be reached: still signed in, and asked once for however many ask here.
        manager.renewal_due_for_test();
        for _ in 0..5 { assert_eq!(manager.context().unwrap().access_token, token); }
        assert_eq!(manager.inner.lock().unwrap().refused.as_ref().unwrap().tries, 1);
        // A new token that replaces the refused one drops the old bearer token from memory; if
        // refused as well, it goes on where the last one was, not from the start.
        manager.renew_with_for_test(&["next"]);
        manager.renewal_due_for_test();
        assert_eq!(manager.context().unwrap().access_token, "next");
        assert!(manager.inner.lock().unwrap().refused.as_ref().unwrap().token.is_none());
        manager.note_refused("next");
        let inner = manager.inner.lock().unwrap();
        let refused = inner.refused.as_ref().unwrap();
        assert_eq!(refused.tries, 2);
        assert!(refused.renew_at > Instant::now() + Duration::from_secs(50));
    }

    #[test]
    fn refused_token_state_clears_on_sign_out_revocation_and_fresh_sign_in() {
        let refuse_with_backoff = |manager: &AccountManager| -> (u64, DesktopSession) {
            let token = manager.context().unwrap().access_token;
            manager.note_refused(&token);
            manager.renewal_due_for_test();
            // Transport failure advances tries so a stale backoff would block for 30s instead of 1s.
            assert_eq!(manager.context().unwrap().access_token, token);
            assert!(manager.is_refused(&token));
            assert_eq!(manager.inner.lock().unwrap().refused.as_ref().unwrap().tries, 1);
            let inner = manager.inner.lock().unwrap();
            (inner.generation, inner.session.clone().unwrap())
        };

        // Sign-out drops the refused token and its backoff history.
        let (manager, _) = signed_in_with_store();
        let (_, session) = refuse_with_backoff(&manager);
        assert!(manager.sign_out_for_test());
        assert!(manager.inner.lock().unwrap().refused.is_none());
        assert!(!manager.is_refused(&session.access_token));

        // Direct fresh sign-in (such as SSO re-authentication) clears prior refused state so the
        // new session's first 401 renews after 1 second rather than inheriting the old backoff.
        let (manager, _) = signed_in_with_store();
        let (generation, session) = refuse_with_backoff(&manager);
        let mut fresh = session.clone();
        fresh.access_token = "fresh-sign-in-token".into();
        manager.inner.lock().unwrap().signing_in = true;
        assert!(manager.apply_exchange(generation, Ok(fresh)));
        assert!(manager.inner.lock().unwrap().refused.is_none());
        let start = Instant::now();
        manager.note_refused_at("fresh-sign-in-token", start);
        assert!(manager.refused_renewal_due("fresh-sign-in-token", start + REFUSED_RENEW_FIRST));
        assert_eq!(manager.inner.lock().unwrap().refused.as_ref().unwrap().tries, 0);

        // Session-ending refresh outcomes clear refused state too.
        for outcome in [
            CloudError::AccessRevoked(Some("Acme".into())),
            CloudError::SsoRequired { organization_name: Some("Acme".into()), provider_name: Some("Okta".into()) },
            CloudError::SessionRejected,
        ] {
            let (manager, _) = signed_in_with_store();
            let (generation, session) = refuse_with_backoff(&manager);
            assert!(manager.apply_refresh(generation, &session, Err(outcome)));
            assert!(manager.inner.lock().unwrap().refused.is_none());
            assert!(!manager.is_refused(&session.access_token));
        }

        // Revocation observed during a role refresh also clears refused state.
        let (manager, _) = signed_in_with_store();
        let (_, session) = refuse_with_backoff(&manager);
        assert!(!manager.refresh_roles_with(true, Instant::now(), |_| Err(CloudError::AccessRevoked(Some("Acme".into())))));
        assert!(manager.inner.lock().unwrap().refused.is_none());
        assert!(!manager.is_refused(&session.access_token));
    }

    #[test]
    fn a_stale_refusal_never_overwrites_a_newer_token_or_repopulates_after_sign_out() {
        let (manager, _) = signed_in_with_store();
        let first = manager.context().unwrap().access_token;
        let start = Instant::now();
        manager.note_refused_at(&first, start);
        manager.renew_with_for_test(&["second"]);
        manager.renewal_due_for_test();
        assert_eq!(manager.context().unwrap().access_token, "second");

        // A late 401 for the superseded token does not mark it refused while `second` is active.
        manager.note_refused_at(&first, start + Duration::from_secs(2));
        assert!(!manager.is_refused(&first));
        assert!(!manager.is_refused("second"));

        // Once `second` is refused, a late 401 for `first` must not overwrite or clear `second`.
        let second_refused_at = start + Duration::from_secs(3);
        manager.note_refused_at("second", second_refused_at);
        assert!(manager.is_refused("second"));
        manager.note_refused_at(&first, second_refused_at + Duration::from_millis(500));
        assert!(manager.is_refused("second"));
        assert!(!manager.is_refused(&first));
        assert!(manager.refused_renewal_due("second", second_refused_at + REFUSED_RENEW_NEXT));

        // After sign-out, a late 401 must not repopulate refused state.
        assert!(manager.sign_out_for_test());
        manager.note_refused_at("second", second_refused_at + Duration::from_secs(1));
        assert!(manager.inner.lock().unwrap().refused.is_none());
        assert!(!manager.is_refused("second"));
    }

    #[test]
    fn organization_sso_tolerates_missing_and_null_fields() {
        let from_missing: OrganizationSso = serde_json::from_value(json!({})).unwrap();
        assert_eq!(from_missing, OrganizationSso::default());

        let from_nulls: OrganizationSso = serde_json::from_value(json!({
            "enabled": null,
            "required": null,
            "providerName": null,
            "connectionId": null,
            "protocol": null,
            "canBypass": null
        }))
        .unwrap();
        assert_eq!(from_nulls, OrganizationSso::default());
    }

    #[test]
    fn apply_exchange_reports_invalid_sign_in_link_on_session_rejected() {
        let manager = AccountManager::default();
        {
            let mut inner = manager.inner.lock().unwrap();
            inner.generation = 2;
            inner.signing_in = true;
        }
        assert!(manager.apply_exchange(2, Err(CloudError::SessionRejected)));
        assert_eq!(
            manager.snapshot().last_error.as_deref(),
            Some("That sign-in link was invalid or expired. Try again.")
        );
    }

    #[test]
    fn transient_keychain_read_error_recovers_automatically_on_retry() {
        let store = MemorySecrets::default();
        let saved = signed_in("org-a").inner.lock().unwrap().session.clone().unwrap();
        store
            .set(TEST_SERVICE, KEYCHAIN_ACCOUNT, &serde_json::to_vec(&saved).unwrap())
            .unwrap();
        store.fail_reads(true);

        let manager = AccountManager::default();
        manager.use_secrets_for_test(Arc::new(store.clone()));

        let start = Instant::now();
        manager.ensure_loaded_at(start);
        let status = serde_json::to_value(manager.snapshot()).unwrap();
        assert_eq!(status["state"], "signed-out");
        assert_eq!(status["sessionUnreadable"], true);
        assert_eq!(status["lastError"], SESSION_UNREADABLE_ERROR);
        assert!(
            !manager.inner.lock().unwrap().loaded,
            "a transient Keychain read error must not latch loaded = true"
        );

        // Once the Keychain is readable again, retries inside the cooldown are
        // coalesced and the next retry after LOAD_ERROR_RETRY_INTERVAL recovers.
        store.fail_reads(false);
        let gets_before = store
            .calls()
            .iter()
            .filter(|call| **call == Call::Get)
            .count();
        manager.ensure_loaded_at(start + Duration::from_millis(500));
        assert_eq!(
            store
                .calls()
                .iter()
                .filter(|call| **call == Call::Get)
                .count(),
            gets_before,
            "cooldown coalesces rapid startup retries"
        );

        manager.ensure_loaded_at(start + LOAD_ERROR_RETRY_INTERVAL);
        let recovered = serde_json::to_value(manager.snapshot()).unwrap();
        assert_eq!(recovered["state"], "signed-in");
        assert_eq!(recovered["sessionUnreadable"], false);
        assert!(recovered["lastError"].is_null());
        assert!(manager.inner.lock().unwrap().loaded);
        assert_eq!(manager.context().unwrap().user_id, saved.cloud.user_id);
    }

    #[test]
    fn unsaved_keychain_write_retries_and_clears_last_error_once_writable() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, store) = signed_in_with_store();
        manager.use_store_root_for_test(dir.path().to_path_buf());
        store.fail_writes(true);

        let current = manager.inner.lock().unwrap().session.clone().unwrap();
        let newer = rotated(&current, "admin");
        assert!(manager.apply_refresh(7, &current, Ok(newer)));
        manager.settle(7, true, Some(REFRESH_NOT_SAVED));
        assert_eq!(manager.snapshot().last_error.as_deref(), Some(REFRESH_NOT_SAVED));
        assert!(stored_session(&store).is_none());
        assert!(manager.has_unsaved_session());

        store.fail_writes(false);
        // Unforced retry inside STORE_RETRY_INTERVAL is throttled.
        assert!(!manager.retry_unsaved_store_at(Instant::now(), false));
        assert!(manager.has_unsaved_session());

        // Forced retry (e.g. status / user clicking Retry save) persists immediately
        // and clears REFRESH_NOT_SAVED.
        assert!(manager.retry_unsaved_store_at(Instant::now(), true));
        assert!(!manager.has_unsaved_session());
        assert_eq!(manager.snapshot().last_error, None);
        assert_eq!(
            stored_session(&store).unwrap().refresh_token,
            "rotated-refresh"
        );
    }

    #[test]
    fn adopt_stored_rotation_picks_up_newer_keychain_token_and_skips_http_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, store) = signed_in_with_store();
        manager.use_store_root_for_test(dir.path().to_path_buf());

        let expired = now_ms() - 10_000;
        let fresh = now_ms() + 3_600_000;
        let mut stale = manager.inner.lock().unwrap().session.clone().unwrap();
        stale.access_token = "stale-access".into();
        stale.refresh_token = "drt_family123.token1".into();
        stale.expires_at = expired;
        {
            let mut inner = manager.inner.lock().unwrap();
            inner.session = Some(stale.clone());
            inner.revision = 1;
            inner.stored_revision = 1;
        }

        // An older or different-family token in Keychain must NOT be adopted.
        let mut wrong_family = stale.clone();
        wrong_family.refresh_token = "drt_other999.token2".into();
        wrong_family.expires_at = fresh;
        store
            .set(
                TEST_SERVICE,
                KEYCHAIN_ACCOUNT,
                &serde_json::to_vec(&wrong_family).unwrap(),
            )
            .unwrap();
        assert!(manager.adopt_stored_rotation_now().is_none());

        let mut older = stale.clone();
        older.refresh_token = "drt_family123.token0".into();
        older.expires_at = expired - 1_000;
        store
            .set(
                TEST_SERVICE,
                KEYCHAIN_ACCOUNT,
                &serde_json::to_vec(&older).unwrap(),
            )
            .unwrap();
        assert!(manager.adopt_stored_rotation_now().is_none());

        // An equal-expiry token in Keychain must NOT roll back an unsaved
        // equal-expiry rotation held in memory (Blocker #1).
        let mut equal_expiry = stale.clone();
        equal_expiry.refresh_token = "drt_family123.token_prev".into();
        equal_expiry.expires_at = expired;
        store
            .set(
                TEST_SERVICE,
                KEYCHAIN_ACCOUNT,
                &serde_json::to_vec(&equal_expiry).unwrap(),
            )
            .unwrap();
        assert!(manager.adopt_stored_rotation_now().is_none());

        // A newer same-family rotation saved by an overlapping desktop process
        // is adopted under session.lock and prevents replaying the old token.
        let mut rotated_by_peer = stale.clone();
        rotated_by_peer.access_token = "peer-access".into();
        rotated_by_peer.refresh_token = "drt_family123.token2".into();
        rotated_by_peer.expires_at = fresh;
        store
            .set(
                TEST_SERVICE,
                KEYCHAIN_ACCOUNT,
                &serde_json::to_vec(&rotated_by_peer).unwrap(),
            )
            .unwrap();

        let result = manager.rotate_if_needed_with(None, |_| {
            panic!("must not replay superseded refresh token over HTTP")
        });
        assert!(result.is_some());
        let current = manager.inner.lock().unwrap().session.clone().unwrap();
        assert_eq!(current.access_token, "peer-access");
        assert_eq!(current.refresh_token, "drt_family123.token2");
        assert_eq!(current.expires_at, fresh);
        assert!(
            !manager.has_unsaved_session(),
            "Keychain already holds the adopted rotation"
        );
    }

    #[test]
    fn shutdown_waits_for_in_flight_refresh_flushes_store_and_blocks_new_refreshes() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, store) = signed_in_with_store();
        manager.use_store_root_for_test(dir.path().to_path_buf());

        let expired = now_ms() - 10_000;
        let fresh = now_ms() + 3_600_000;
        {
            let mut inner = manager.inner.lock().unwrap();
            let session = inner.session.as_mut().unwrap();
            session.refresh_token = "drt_family123.token1".into();
            session.expires_at = expired;
        }

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let refreshing = {
            let manager = manager.clone();
            std::thread::spawn(move || {
                manager.rotate_if_needed_with(None, |session| {
                    entered_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    let mut next = session.clone();
                    next.access_token = "rotated-access".into();
                    next.refresh_token = "drt_family123.token2".into();
                    next.expires_at = fresh;
                    Ok(next)
                })
            })
        };
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();

        let (shutdown_done_tx, shutdown_done_rx) = mpsc::channel();
        let shutting = {
            let manager = manager.clone();
            std::thread::spawn(move || {
                manager.shutdown();
                shutdown_done_tx.send(()).unwrap();
            })
        };

        // Release the in-flight HTTP refresh; shutdown waits for it to persist
        // before returning.
        std::thread::sleep(Duration::from_millis(30));
        assert!(
            matches!(shutdown_done_rx.try_recv(), Err(mpsc::TryRecvError::Empty)),
            "shutdown must wait while refresh is still in flight"
        );
        release_tx.send(()).unwrap();
        shutdown_done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        shutting.join().unwrap();
        assert!(refreshing.join().unwrap().is_some());

        let saved = stored_session(&store).expect("rotated session persisted before shutdown returned");
        assert_eq!(saved.refresh_token, "drt_family123.token2");

        // After shutdown, even an expired session must not start a new refresh.
        {
            let mut inner = manager.inner.lock().unwrap();
            let session = inner.session.as_mut().unwrap();
            session.expires_at = expired;
        }
        assert!(
            manager
                .rotate_if_needed_with(None, |_| panic!("no new refresh after shutdown"))
                .is_none()
        );

        // Pending unsaved writes (e.g. after a transient write failure) are
        // flushed by flush_pending().
        store.fail_writes(true);
        let current = manager.inner.lock().unwrap().session.clone().unwrap();
        let mut next = current.clone();
        next.access_token = "flushed-access".into();
        next.refresh_token = "drt_family123.token3".into();
        next.expires_at = fresh + 60_000;
        assert!(manager.apply_refresh(7, &current, Ok(next)));
        manager.settle(7, true, Some(REFRESH_NOT_SAVED));
        assert_eq!(stored_session(&store).unwrap().refresh_token, "drt_family123.token2");

        store.fail_writes(false);
        manager.flush_pending();
        assert_eq!(stored_session(&store).unwrap().refresh_token, "drt_family123.token3");
    }

    #[test]
    fn write_runtime_copy_refuses_to_clobber_newer_or_runtime_rotated_session() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, _store) = signed_in_with_store();
        manager.use_store_root_for_test(dir.path().to_path_buf());

        let base_exp = now_ms() + 1_000_000;
        let mut desktop_session = manager.inner.lock().unwrap().session.clone().unwrap();
        desktop_session.refresh_token = "drt_family123.token1".into();
        desktop_session.expires_at = base_exp;
        {
            let mut inner = manager.inner.lock().unwrap();
            inner.session = Some(desktop_session.clone());
            inner.revision = 1;
            inner.stored_revision = 1;
        }

        // Seed session.json with a runtime-rotated token having the same expires_at.
        let mut runtime_copy: crate::machine_account::Session =
            serde_json::from_value(serde_json::to_value(&desktop_session).unwrap()).unwrap();
        runtime_copy.access_token = "runtime-access".into();
        runtime_copy.refresh_token = "drt_family123.token2".into();
        runtime_copy.expires_at = base_exp;
        runtime_copy.rotated_by_runtime = true;
        crate::machine_account::save(dir.path(), &runtime_copy).unwrap();

        // Neither wanted = true nor wanted = false may overwrite or delete the
        // newer runtime-rotated copy with desktop's older token.
        manager.write_runtime_copy_in(dir.path(), true, None);
        let after_wanted = crate::machine_account::load(dir.path()).unwrap().unwrap();
        assert_eq!(after_wanted.refresh_token, "drt_family123.token2");
        assert!(after_wanted.rotated_by_runtime);

        manager.write_runtime_copy_in(dir.path(), false, None);
        let after_unwanted = crate::machine_account::load(dir.path()).unwrap().unwrap();
        assert_eq!(after_unwanted.refresh_token, "drt_family123.token2");
        assert!(after_unwanted.rotated_by_runtime);

        // Once desktop holds token2 AND Keychain has saved it, writing clears
        // `rotated_by_runtime` (when wanted) or removes the copy (when unwanted).
        {
            let mut inner = manager.inner.lock().unwrap();
            let session = inner.session.as_mut().unwrap();
            session.access_token = "runtime-access".into();
            session.refresh_token = "drt_family123.token2".into();
            session.expires_at = base_exp;
            inner.revision = 2;
            inner.stored_revision = 2;
        }
        manager.write_runtime_copy_in(dir.path(), true, None);
        let cleared = crate::machine_account::load(dir.path()).unwrap().unwrap();
        assert_eq!(cleared.refresh_token, "drt_family123.token2");
        assert!(!cleared.rotated_by_runtime);

        manager.write_runtime_copy_in(dir.path(), false, None);
        assert!(crate::machine_account::load(dir.path()).unwrap().is_none());
    }

    #[test]
    fn pause_refreshes_and_flush_blocks_new_refreshes_until_guard_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, store) = signed_in_with_store();
        manager.use_store_root_for_test(dir.path().to_path_buf());

        let expired = now_ms() - 10_000;
        let fresh = now_ms() + 3_600_000;
        {
            let mut inner = manager.inner.lock().unwrap();
            let session = inner.session.as_mut().unwrap();
            session.refresh_token = "drt_family123.token1".into();
            session.expires_at = expired;
        }

        let pause = manager.pause_refreshes_and_flush();
        assert!(
            manager
                .rotate_if_needed_with(None, |_| panic!("refresh must not run while paused"))
                .is_none()
        );

        drop(pause);
        let resumed = manager.rotate_if_needed_with(None, |session| {
            let mut next = session.clone();
            next.access_token = "resumed-access".into();
            next.refresh_token = "drt_family123.token2".into();
            next.expires_at = fresh;
            Ok(next)
        });
        assert!(resumed.is_some());
        assert_eq!(stored_session(&store).unwrap().refresh_token, "drt_family123.token2");
    }

    #[test]
    fn flush_pending_is_bounded_when_store_is_blocked() {
        let (manager, store) = signed_in_with_store();
        store.block_writes();

        let current = manager.inner.lock().unwrap().session.clone().unwrap();
        assert!(manager.apply_refresh(7, &current, Ok(rotated(&current, "admin"))));
        assert!(manager.has_unsaved_session());

        let start = Instant::now();
        manager.flush_pending_within(Duration::from_millis(60));
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "flush_pending_within must bound waiting on a blocked Keychain write"
        );

        store.release();
        eventually("background flush completes once store unblocks", || {
            stored_session(&store).is_some_and(|s| s.refresh_token == "rotated-refresh")
        });
    }

    #[test]
    fn ensure_loaded_skips_retry_while_sign_in_is_in_progress() {
        let store = MemorySecrets::default();
        store.fail_reads(true);
        let manager = AccountManager::default();
        manager.use_secrets_for_test(Arc::new(store.clone()));

        let start = Instant::now();
        manager.ensure_loaded_at(start);
        assert!(manager.snapshot().session_unreadable);

        {
            let mut inner = manager.inner.lock().unwrap();
            inner.signing_in = true;
            inner.last_error = None;
        }
        let gets_before = store
            .calls()
            .iter()
            .filter(|call| **call == Call::Get)
            .count();
        manager.ensure_loaded_at(start + LOAD_ERROR_RETRY_INTERVAL);
        assert_eq!(
            store
                .calls()
                .iter()
                .filter(|call| **call == Call::Get)
                .count(),
            gets_before,
            "must not hit Keychain or overwrite last_error during active sign-in"
        );
        assert_eq!(manager.snapshot().last_error, None);
    }

    #[test]
    fn retry_unsaved_store_clears_custom_save_failure_message() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, store) = signed_in_with_store();
        manager.use_store_root_for_test(dir.path().to_path_buf());
        store.fail_writes(true);

        let custom = "Organization deleted, but the updated account could not be saved. Refresh the account before restarting.";
        let current = manager.inner.lock().unwrap().session.clone().unwrap();
        assert!(manager.apply_refresh(7, &current, Ok(rotated(&current, "admin"))));
        manager.settle(7, true, Some(custom));
        assert_eq!(manager.snapshot().last_error.as_deref(), Some(custom));

        store.fail_writes(false);
        assert!(manager.retry_unsaved_store_at(Instant::now(), true));
        assert_eq!(manager.snapshot().last_error, None);
        assert_eq!(stored_session(&store).unwrap().refresh_token, "rotated-refresh");
    }

    fn expired_manager_with_store() -> (Arc<AccountManager>, MemorySecrets, tempfile::TempDir, i64) {
        let dir = tempfile::tempdir().unwrap();
        let (manager, store) = signed_in_with_store();
        manager.use_store_root_for_test(dir.path().to_path_buf());
        let expired = now_ms() - 60_000;
        {
            let mut inner = manager.inner.lock().unwrap();
            let session = inner.session.as_mut().unwrap();
            session.access_token = "expired-access".into();
            session.refresh_token = "drt_bg.token1".into();
            session.expires_at = expired;
            store
                .set(TEST_SERVICE, KEYCHAIN_ACCOUNT, &serde_json::to_vec(session).unwrap())
                .unwrap();
            inner.revision = 1;
            inner.stored_revision = 1;
        }
        (manager, store, dir, expired)
    }

    fn capture_announcements(manager: &AccountManager) -> mpsc::Receiver<AccountStatus> {
        let (tx, rx) = mpsc::channel();
        *manager.on_announce.lock().unwrap() = Some(Arc::new(move |status| {
            let _ = tx.send(status);
        }));
        rx
    }

    #[test]
    fn status_returns_cached_snapshot_immediately_and_announces_background_refresh() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::AtomicUsize;

        let fresh = now_ms() + 3_600_000;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = Arc::clone(&hits);
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            hits_bg.fetch_add(1, Ordering::SeqCst);
            let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            // Simulate a slow network (2 s RTT) on the refresh endpoint.
            std::thread::sleep(Duration::from_secs(2));
            let body = serde_json::to_string(&json!({
                "accessToken": "refreshed-access",
                "refreshToken": "drt_bg.token2",
                "expiresAt": fresh,
                "cloud": {
                    "cloudProfileId": "profile",
                    "userId": "user",
                    "email": "a@example.com",
                    "displayName": "A",
                    "activeOrgId": "org-a",
                    "activeOrgName": "Test Organization",
                    "linkedAt": 1
                },
                "organizations": [{ "orgId": "org-a", "name": "Acme", "role": "owner" }],
                "capabilities": { "flags": {}, "refreshedAt": 1 }
            }))
            .unwrap();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let (manager, store, _dir, expired) = expired_manager_with_store();
        let announced = capture_announcements(&manager);
        let url = format!("http://{addr}{REFRESH_PATH}");
        let agent = ureq::AgentBuilder::new().timeout(REQUEST_TIMEOUT).redirects(0).build();
        *manager.renewals.lock().unwrap() = Some(Box::new(move |session| {
            match agent
                .post(&url)
                .set("content-type", "application/json")
                .send_json(json!({ "refreshToken": session.refresh_token }))
            {
                Ok(resp) => resp
                    .into_json::<DesktopSession>()
                    .map_err(|_| CloudError::InvalidSession)
                    .and_then(normalize_session),
                Err(ureq::Error::Status(code, _)) => Err(CloudError::Http(code)),
                Err(ureq::Error::Transport(_)) => Err(CloudError::Transport),
            }
        }));

        let start = Instant::now();
        let initial = manager.read_status();
        let elapsed = start.elapsed();
        assert!(
            elapsed < Duration::from_millis(50),
            "status() must return immediately on slow network, took {elapsed:?}"
        );
        assert!(matches!(initial.state, AccountPhase::SignedIn));
        assert_eq!(initial.expires_at, Some(expired));
        assert_eq!(initial.identity.as_ref().map(|i| i.email.as_str()), Some("a@example.com"));

        // Background refresh completes and emits STATUS_EVENT with the refreshed snapshot.
        let updated = announced
            .recv_timeout(Duration::from_secs(5))
            .expect("background refresh must announce refreshed status");
        assert!(matches!(updated.state, AccountPhase::SignedIn));
        assert_eq!(updated.expires_at, Some(fresh));
        assert_eq!(updated.last_error, None);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert_eq!(manager.context().unwrap().access_token, "refreshed-access");
        assert_eq!(stored_session(&store).unwrap().refresh_token, "drt_bg.token2");
        server.join().unwrap();

        // A dropped/failing refresh endpoint also returns immediately without signing out,
        // announces the transient error, and clears the background slot for later retry.
        let (failing_mgr, _store2, _dir2, _expired2) = expired_manager_with_store();
        let failing_announced = capture_announcements(&failing_mgr);
        let drop_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let drop_addr = drop_listener.local_addr().unwrap();
        let drop_server = std::thread::spawn(move || {
            let (stream, _) = drop_listener.accept().unwrap();
            drop(stream);
        });
        let drop_url = format!("http://{drop_addr}{REFRESH_PATH}");
        let drop_agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(2)).redirects(0).build();
        *failing_mgr.renewals.lock().unwrap() = Some(Box::new(move |session| {
            match drop_agent
                .post(&drop_url)
                .set("content-type", "application/json")
                .send_json(json!({ "refreshToken": session.refresh_token }))
            {
                Ok(resp) => resp
                    .into_json::<DesktopSession>()
                    .map_err(|_| CloudError::InvalidSession)
                    .and_then(normalize_session),
                Err(ureq::Error::Status(code, _)) => Err(CloudError::Http(code)),
                Err(ureq::Error::Transport(_)) => Err(CloudError::Transport),
            }
        }));
        let start = Instant::now();
        let snap = failing_mgr.read_status();
        assert!(start.elapsed() < Duration::from_millis(50));
        assert!(matches!(snap.state, AccountPhase::SignedIn));
        let errored = failing_announced
            .recv_timeout(Duration::from_secs(5))
            .expect("failed background refresh must announce transient error");
        assert!(matches!(errored.state, AccountPhase::SignedIn));
        assert!(errored.last_error.is_some());
        drop_server.join().unwrap();
        assert!(
            !failing_mgr.refresh_activity.0.lock().unwrap().bg_scheduled,
            "background slot must clear before announce so retries can run"
        );
    }

    #[test]
    fn rapid_status_calls_coalesce_into_a_single_background_refresh() {
        use std::sync::atomic::AtomicUsize;

        let (manager, _store, _dir, _expired) = expired_manager_with_store();
        let announced = capture_announcements(&manager);
        let hits = Arc::new(AtomicUsize::new(0));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let fresh = now_ms() + 3_600_000;
        let hits_bg = Arc::clone(&hits);
        *manager.renewals.lock().unwrap() = Some(Box::new(move |session| {
            hits_bg.fetch_add(1, Ordering::SeqCst);
            let _ = entered_tx.send(());
            let _ = release_rx.recv();
            let mut next = session.clone();
            next.access_token = "coalesced-access".into();
            next.refresh_token = "drt_bg.token2".into();
            next.expires_at = fresh;
            Ok(next)
        }));

        let barrier = Arc::new(std::sync::Barrier::new(20));
        let mut handles = Vec::new();
        for _ in 0..20 {
            let mgr = Arc::clone(&manager);
            let b = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                b.wait();
                let start = Instant::now();
                let status = mgr.read_status();
                let elapsed = start.elapsed();
                assert!(matches!(status.state, AccountPhase::SignedIn));
                elapsed
            }));
        }
        for h in handles {
            let elapsed = h.join().unwrap();
            assert!(
                elapsed < Duration::from_millis(50),
                "concurrent status() caller must not block, took {elapsed:?}"
            );
        }

        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        // Additional rapid calls while refresh is in flight also coalesce.
        for _ in 0..10 {
            let start = Instant::now();
            let status = manager.read_status();
            assert!(start.elapsed() < Duration::from_millis(50));
            assert!(matches!(status.state, AccountPhase::SignedIn));
        }

        release_tx.send(()).unwrap();
        let updated = announced.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(updated.expires_at, Some(fresh));
        assert_eq!(hits.load(Ordering::SeqCst), 1, "burst must coalesce to exactly one refresh");
        assert_eq!(manager.context().unwrap().access_token, "coalesced-access");
    }

    #[test]
    fn background_refresh_revocation_and_rejection_transition_to_signed_out() {
        use std::sync::atomic::AtomicUsize;

        for (outcome, expected_org, expected_msg) in [
            (
                CloudError::AccessRevoked(Some("Acme Corp".into())),
                Some("Acme Corp"),
                "Your access to Acme Corp ended.",
            ),
            (
                CloudError::SessionRejected,
                None,
                "Your TerminalX session expired. Sign in again.",
            ),
        ] {
            let (manager, store, _dir, _expired) = expired_manager_with_store();
            let announced = capture_announcements(&manager);
            let hits = Arc::new(AtomicUsize::new(0));
            let hits_bg = Arc::clone(&hits);
            // The answer comes only once the first status has been read.
            let (answer, answered) = mpsc::channel::<()>();
            let mut err = Some(outcome);
            *manager.renewals.lock().unwrap() = Some(Box::new(move |_| {
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let _ = answered.recv();
                Err(err.take().unwrap_or(CloudError::SessionRejected))
            }));

            let start = Instant::now();
            let initial = manager.read_status();
            assert!(start.elapsed() < Duration::from_millis(50));
            assert!(matches!(initial.state, AccountPhase::SignedIn));
            drop(answer);

            let revoked = announced
                .recv_timeout(Duration::from_secs(5))
                .expect("revocation/rejection must announce signed-out status");
            assert!(matches!(revoked.state, AccountPhase::SignedOut));
            assert_eq!(revoked.access_revoked_org.as_deref(), expected_org);
            assert_eq!(revoked.last_error.as_deref(), Some(expected_msg));
            assert!(stored_session(&store).is_none(), "revoked session must be removed from store");

            let after = manager.read_status();
            assert!(matches!(after.state, AccountPhase::SignedOut));
            assert_eq!(hits.load(Ordering::SeqCst), 1);
        }
    }

    #[test]
    fn status_respects_pause_and_shutdown_for_background_refresh() {
        use std::sync::atomic::AtomicUsize;

        let (manager, _store, _dir, expired) = expired_manager_with_store();
        let announced = capture_announcements(&manager);
        let hits = Arc::new(AtomicUsize::new(0));
        let fresh = now_ms() + 3_600_000;
        let hits_bg = Arc::clone(&hits);
        *manager.renewals.lock().unwrap() = Some(Box::new(move |session| {
            hits_bg.fetch_add(1, Ordering::SeqCst);
            let mut next = session.clone();
            next.access_token = "resumed-bg-access".into();
            next.refresh_token = "drt_bg.token2".into();
            next.expires_at = fresh;
            Ok(next)
        }));

        let pause = manager.pause_refreshes_and_flush();
        let paused_status = manager.read_status();
        assert!(matches!(paused_status.state, AccountPhase::SignedIn));
        assert!(!manager.refresh_activity.0.lock().unwrap().bg_scheduled);
        assert_eq!(hits.load(Ordering::SeqCst), 0);

        drop(pause);
        let _ = manager.read_status();
        let updated = announced.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(updated.expires_at, Some(fresh));
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Expire again and shut down: subsequent status reads must not spawn refreshes.
        {
            let mut inner = manager.inner.lock().unwrap();
            inner.session.as_mut().unwrap().expires_at = expired;
        }
        manager.shutdown();
        let after_shutdown = manager.read_status();
        assert!(matches!(after_shutdown.state, AccountPhase::SignedIn));
        assert!(!manager.refresh_activity.0.lock().unwrap().bg_scheduled);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    /// Regression eval for SSHHost Relay disconnect caused by `cargo test`
    /// running inside a live TerminalX agent session (`TERMINALX_HOME` set to
    /// the running host's data directory with `machines.allowOperating: true`).
    /// Verifies that unisolated `AccountManager` tests never overwrite or
    /// delete the host's live `account/session.json`, both with and without
    /// inherited parent runtime socket env vars.
    #[test]
    fn eval_account_tests_never_clobber_live_ssh_host_session() {
        let dir = tempfile::tempdir().unwrap();
        let canary = dir.path().join("ssh-host-data");
        std::fs::create_dir_all(canary.join("account")).unwrap();
        std::fs::create_dir_all(canary.join("run")).unwrap();
        std::fs::write(
            canary.join("settings.json"),
            r#"{"machines":{"allowOperating":true,"listen":"loopback"}}"#,
        )
        .unwrap();
        let live_session = concat!(
            r#"{"accessToken":"dat_live_ssh_host","refreshToken":"drt_live_family.1","#,
            r#""expiresAt":1900000000000,"cloud":{"cloudProfileId":"live-profile","#,
            r#""userId":"live-host-owner","email":"owner@example.invalid","#,
            r#""displayName":"Live Owner","linkedAt":1},"capabilities":{"flags":{"relay.use":true}}}"#,
        );
        let session_file = canary.join("account/session.json");
        let lock_file = canary.join("account/session.lock");
        std::fs::write(&session_file, live_session).unwrap();
        let canary_socket = canary.join("run/hooks-12345.sock");
        std::fs::write(&canary_socket, b"").unwrap();

        let exe = std::env::current_exe().unwrap();
        let culprit_tests = [
            "account::tests::a_refused_token_is_renewed_after_growing_waits_while_the_service_cannot_answer",
            "account::tests::refused_token_state_clears_on_sign_out_revocation_and_fresh_sign_in",
            "account::tests::refresh_keeps_session_on_unstructured_400_401_403_and_only_signs_out_on_terminal_refusal",
        ];

        for with_live_sockets in [true, false] {
            for test_name in culprit_tests {
                let mut cmd = std::process::Command::new(&exe);
                cmd.arg("--exact")
                    .arg(test_name)
                    .env("TERMINALX_HOME", &canary)
                    .env_remove("RACCOON_HOME")
                    .env_remove(crate::hooks::CONTROL_SOCKET_ENV)
                    .env_remove(crate::hooks::SOCKET_ENV);
                if with_live_sockets {
                    cmd.env(crate::hooks::CONTROL_SOCKET_ENV, &canary_socket)
                        .env(crate::hooks::SOCKET_ENV, &canary_socket)
                        .env("RACCOON_SESSION_ID", "eval-session")
                        .env("RACCOON_TAB_ID", "eval-tab");
                }
                let output = cmd.output().unwrap();
                let stdout = String::from_utf8_lossy(&output.stdout);
                assert!(
                    output.status.success(),
                    "{test_name} (with_live_sockets={with_live_sockets}) failed:\nstdout:\n{stdout}\nstderr:\n{}",
                    String::from_utf8_lossy(&output.stderr)
                );
                assert!(
                    stdout.contains("1 passed;"),
                    "{test_name} (with_live_sockets={with_live_sockets}) ran 0 tests (missing or renamed):\nstdout:\n{stdout}"
                );
                let after = std::fs::read_to_string(&session_file)
                    .expect("live account/session.json must still exist");
                assert_eq!(
                    after, live_session,
                    "{test_name} (with_live_sockets={with_live_sockets}) clobbered live account/session.json"
                );
                assert!(
                    !lock_file.exists(),
                    "{test_name} (with_live_sockets={with_live_sockets}) must not lock or touch live account/session.lock"
                );
            }
        }
    }

    /// Regression eval ensuring `AccountManager::runtime_copy_wanted_in` reads
    /// `settings.json` and `devices.json` strictly from the manager's own
    /// `store_root`, never leaking hosting or paired-phone state from a live
    /// `$TERMINALX_HOME`.
    #[test]
    fn eval_isolated_account_manager_ignores_live_home_settings_and_devices() {
        const CHILD_ENV: &str = "TERMINALX_TEST_ACCOUNT_ISOLATED_ROOT";
        if let Ok(isolated) = std::env::var(CHILD_ENV) {
            let isolated = PathBuf::from(isolated);
            let (manager, _store) = signed_in_with_store();
            manager.use_store_root_for_test(isolated.clone());

            // Isolated root has default settings (`allowOperating: false`) and
            // no paired phones, even though global `TERMINALX_HOME` has both.
            manager.sync_runtime_copy();
            assert!(
                crate::machine_account::load(&isolated).unwrap().is_none(),
                "must not inherit allowOperating/devices from global TERMINALX_HOME"
            );

            // Turning hosting on inside the isolated root writes only there.
            std::fs::write(
                isolated.join("settings.json"),
                r#"{"machines":{"allowOperating":true}}"#,
            )
            .unwrap();
            manager.sync_runtime_copy();
            let written = crate::machine_account::load(&isolated)
                .unwrap()
                .expect("isolated root with allowOperating=true must receive runtime copy");
            assert_eq!(written.cloud.user_id, "user");
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let live_home = dir.path().join("live-home");
        let isolated = dir.path().join("isolated-root");
        std::fs::create_dir_all(live_home.join("account")).unwrap();
        std::fs::create_dir_all(&isolated).unwrap();
        std::fs::write(
            live_home.join("settings.json"),
            r#"{"machines":{"allowOperating":true}}"#,
        )
        .unwrap();
        std::fs::write(
            live_home.join("devices.json"),
            r#"{"devices":[{"id":"phone-1","label":"Phone","platform":"ios","token":"hash","scope":"driver","provenance":"explicit","bindingGeneration":0,"createdAt":"2026-11-01T00:00:00Z","approvedAt":"2026-11-01T00:00:00Z"}]}"#,
        )
        .unwrap();
        let live_session = r#"{"accessToken":"dat_live","refreshToken":"drt_live.1","expiresAt":1900000000000,"cloud":{"cloudProfileId":"p","userId":"live-owner","email":"owner@example.invalid"}}"#;
        std::fs::write(live_home.join("account/session.json"), live_session).unwrap();

        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg("account::tests::eval_isolated_account_manager_ignores_live_home_settings_and_devices")
            .env("TERMINALX_HOME", &live_home)
            .env(CHILD_ENV, &isolated)
            .env_remove("RACCOON_HOME")
            .env_remove(crate::hooks::CONTROL_SOCKET_ENV)
            .env_remove(crate::hooks::SOCKET_ENV)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "isolated root eval failed:\nstdout:\n{stdout}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            stdout.contains("1 passed;"),
            "isolated root eval ran 0 tests:\nstdout:\n{stdout}"
        );
        assert_eq!(
            std::fs::read_to_string(live_home.join("account/session.json")).unwrap(),
            live_session,
            "live home session.json must remain untouched"
        );
    }
}
