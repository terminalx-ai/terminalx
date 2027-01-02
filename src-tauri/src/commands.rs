//! Tauri commands. Thin: validate, call a module, map the error to a string.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::store::index::{self, SessionEntry, TabEntry, TabStatus};
use crate::store::projects::{self, Project};
use crate::{git, harness, names, store};

pub use crate::session_ops::{NewSession, NewTab};
use crate::session_ops::{available_worktree_name, rename_workspace_entries};
// The fork itself is shared with a runtime's `session.fork` (#1326).
pub use crate::session_fork::ForkInto;
use crate::session_fork::fork_session_contents;
#[cfg(test)]
use crate::session_fork::{fork_workspace, resolve_missing_path};

type CmdResult<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    format!("{e:#}")
}

/// Enforce that a privileged Tauri command was invoked by the `"main"` window
/// (matching `issue_confirmation`), so `floating` and `chat-*` windows cannot
/// bypass `capabilities/floating.json` isolation.
pub(crate) fn require_main_window_label(label: &str) -> CmdResult<()> {
    if label == "main" {
        Ok(())
    } else {
        Err("This action is only allowed from the main TerminalX window.".into())
    }
}

pub(crate) fn require_main_window(window: &tauri::WebviewWindow) -> CmdResult<()> {
    require_main_window_label(window.label())
}


// ------------------------------------------------------------------ account

#[tauri::command]
pub async fn account_status(
    app: AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::account::AccountStatus> {
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || account.status(&app)).await.map_err(err)
}

#[tauri::command]
pub async fn account_update_display_name(
    app: AppHandle,
    name: String,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::account::AccountStatus> {
    let account = state.account.clone();
    // PRO-305 follows the shared Phase 2 rollout.
    let enabled = state.cloud_workspaces.phase2_contracts_available();
    tauri::async_runtime::spawn_blocking(move || account.update_display_name(&app, enabled, &name, &context_revision))
        .await
        .map_err(err)?
        .map_err(str::to_owned)
}

/// Read the organizations and the role in each again from the account service.
#[tauri::command]
pub async fn account_refresh_roles(
    app: AppHandle,
    force: bool,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::account::RolesRefresh> {
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || account.refresh_roles(&app, force)).await.map_err(err)
}

/// Off the main thread: the first call reads the saved session from the Keychain.
#[tauri::command]
pub async fn account_sign_in(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::account::AccountStatus> {
    require_main_window(&window)?;
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || account.begin_sign_in(&app)).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn account_sign_in_sso(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    organization_id: String,
    connection_id: Option<String>,
) -> CmdResult<crate::account::AccountStatus> {
    require_main_window(&window)?;
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || {
        account.begin_sso_sign_in(&app, &organization_id, connection_id.as_deref())
    })
    .await
    .map_err(err)?
    .map_err(err)
}

#[tauri::command]
pub async fn account_cancel_sign_in(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::account::AccountStatus> {
    require_main_window(&window)?;
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || account.cancel_sign_in(&app))
        .await
        .map_err(err)
}

/// A sign-in link pasted in place of the browser's button opening the app
/// (a development build has no URL scheme for it to open): checked as a
/// delivered link is, then exchanged.
#[tauri::command]
pub async fn account_paste_callback(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    link: String,
) -> CmdResult<()> {
    require_main_window(&window)?;
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || account.paste_callback(&app, &link)).await.map_err(err)?.map_err(err)
}

/// Opens an organization's page in the web console in the system browser
/// (PRO-40: API keys and webhooks are managed there).
#[tauri::command]
pub fn organization_console_open(app: AppHandle, window: tauri::WebviewWindow, organization_id: String) -> CmdResult<()> {
    require_main_window(&window)?;
    use tauri_plugin_opener::OpenerExt;
    let url = crate::account::organization_console_url(&organization_id).map_err(err)?;
    app.opener().open_url(url.as_str(), None::<&str>).map_err(err)
}

#[tauri::command]
pub async fn account_sign_out(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::account::AccountStatus> {
    require_main_window(&window)?;
    state.pairing.sign_out().await;
    // Withdrawn while the token still works: this Mac's issues stop showing as worked on.
    let claims = state.work_claims.clone();
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || claims.sign_out(|| account.sign_out(&app))).await.map_err(err)
}

#[tauri::command]
pub async fn organization_create(
    window: tauri::WebviewWindow,
    name: String,
    idempotency_key: String,
    slug: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::account::OrganizationCreated> {
    require_main_window(&window)?;
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || account.create_organization(&name, &idempotency_key, slug.as_deref()))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub async fn organization_slug_availability(
    slug: String,
    organization_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::account::OrganizationSlugAvailability> {
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || account.check_organization_slug_availability(&slug, organization_id.as_deref()))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub async fn organization_select(
    app: AppHandle,
    organization_id: String,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::account::AccountStatus> {
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<crate::account::AccountStatus> {
        account.select_organization_for_revision(&organization_id, &context_revision)?;
        Ok(account.status(&app))
    }).await.map_err(err)?.map_err(err)
}

/// An organization's cloud computer name and colour (PRO-370); owners and admins of it.
#[tauri::command]
pub async fn organization_computer_save(
    app: AppHandle,
    organization_id: String,
    context_revision: String,
    computer_name: Option<String>,
    computer_color: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::account::AccountStatus> {
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<crate::account::AccountStatus> {
        account.save_computer_identity(&organization_id, &context_revision, computer_name.as_deref(), computer_color.as_deref())?;
        Ok(account.status(&app))
    }).await.map_err(err)?.map_err(err)
}

// ------------------------------------------------------ organization members

#[tauri::command]
pub async fn organization_delete(
    app: AppHandle,
    window: tauri::WebviewWindow,
    organization_id: String,
    context_revision: String,
    confirmation_name: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::account::RolesRefresh, crate::account::organization_delete::DeleteError> {
    if require_main_window(&window).is_err() {
        return Err(crate::account::organization_delete::DeleteError::local("main_window_required"));
    }
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || account.delete_organization(&app, &organization_id, &context_revision, &confirmation_name))
        .await.map_err(|_| crate::account::organization_delete::DeleteError::local("organization_delete_outcome_unknown"))?
}

type MembersResult = Result<crate::organization_members::OrganizationRoster, crate::organization_members::OrganizationMembersError>;

async fn members_call(
    state: tauri::State<'_, crate::AppState>,
    operation: impl FnOnce(&crate::organization_members::OrganizationMembersService) -> MembersResult + Send + 'static,
) -> MembersResult {
    let service = state.organization_members.clone();
    tauri::async_runtime::spawn_blocking(move || operation(&service))
        .await
        .map_err(|_| crate::organization_members::OrganizationMembersError::local("organization_members_unavailable"))?
}

#[tauri::command]
pub async fn organization_members(state: tauri::State<'_, crate::AppState>) -> MembersResult {
    members_call(state, |service| service.list()).await
}

/// The roster of a member organization other than the active one, read only
/// (the people a cloud workspace there can be shared with).
#[tauri::command]
pub async fn organization_members_in(org_id: String, state: tauri::State<'_, crate::AppState>) -> MembersResult {
    members_call(state, move |service| service.list_in(&org_id)).await
}

#[tauri::command]
pub async fn organization_member_invite(
    email: String,
    role: String,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> MembersResult {
    members_call(state, move |service| service.invite(&email, &role, &context_revision)).await
}

#[tauri::command]
pub async fn organization_invite_revoke(
    email: String,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> MembersResult {
    members_call(state, move |service| service.revoke_invite(&email, &context_revision)).await
}

#[tauri::command]
pub async fn organization_member_role_update(
    user_id: String,
    role: String,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> MembersResult {
    members_call(state, move |service| service.update_role(&user_id, &role, &context_revision)).await
}

#[tauri::command]
pub async fn organization_member_remove(
    user_id: String,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> MembersResult {
    members_call(state, move |service| service.remove(&user_id, &context_revision)).await
}

// ------------------------------------------------- invitations to the viewer

type InvitesResult = Result<serde_json::Value, crate::organization_invites::OrganizationInvitesError>;

async fn invites_call(
    state: tauri::State<'_, crate::AppState>,
    operation: impl FnOnce(&crate::organization_invites::OrganizationInvitesService) -> InvitesResult + Send + 'static,
) -> InvitesResult {
    let service = state.organization_invites.clone();
    tauri::async_runtime::spawn_blocking(move || operation(&service))
        .await
        .map_err(|_| crate::organization_invites::OrganizationInvitesError::local("organization_invites_unavailable"))?
}

/// Invitations addressed to the signed-in person (PRO-175).
#[tauri::command]
pub async fn my_invites(state: tauri::State<'_, crate::AppState>) -> InvitesResult {
    invites_call(state, |service| service.run(crate::organization_invites::InviteRequest::List)).await
}

/// What the inviting organization has ready, before joining (PRO-175).
#[tauri::command]
pub async fn my_invite_welcome(invite_id: String, state: tauri::State<'_, crate::AppState>) -> InvitesResult {
    invites_call(state, move |service| service.run(crate::organization_invites::InviteRequest::Welcome(&invite_id))).await
}

#[tauri::command]
pub async fn my_invite_accept(invite_id: String, state: tauri::State<'_, crate::AppState>) -> InvitesResult {
    invites_call(state, move |service| service.run(crate::organization_invites::InviteRequest::Accept(&invite_id))).await
}

#[tauri::command]
pub async fn my_invite_decline(invite_id: String, state: tauri::State<'_, crate::AppState>) -> InvitesResult {
    invites_call(state, move |service| service.run(crate::organization_invites::InviteRequest::Decline(&invite_id))).await
}

// ------------------------------------------------------ organization compute

type ComputeResult = Result<serde_json::Value, crate::organization_compute::OrganizationComputeError>;

async fn compute_call(
    state: tauri::State<'_, crate::AppState>,
    operation: impl FnOnce(&crate::organization_compute::OrganizationComputeService) -> ComputeResult + Send + 'static,
) -> ComputeResult {
    let service = state.organization_compute.clone();
    tauri::async_runtime::spawn_blocking(move || operation(&service))
        .await
        .map_err(|_| crate::organization_compute::OrganizationComputeError::local("organization_compute_unavailable"))?
}

#[tauri::command]
pub async fn organization_compute_policy(state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    compute_call(state, |service| service.policy()).await
}

#[tauri::command]
pub async fn organization_compute_usage(state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    compute_call(state, |service| service.usage()).await
}

#[tauri::command]
pub async fn organization_compute_policy_update(
    policy: serde_json::Value,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> ComputeResult {
    compute_call(state, move |service| service.update_policy(&policy, &context_revision)).await
}

#[tauri::command]
pub async fn organization_compute_provisioning_pause(
    expected_version: u64,
    paused: bool,
    reason: Option<String>,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> ComputeResult {
    compute_call(state, move |service| {
        service.set_provisioning_paused(expected_version, paused, reason.as_deref(), &context_revision)
    })
    .await
}

// -------------------------------------------------- organization GitHub App

type GithubAppResult<T> = Result<T, crate::organization_github_app::GithubAppError>;

async fn github_app_call<T: Send + 'static>(
    state: tauri::State<'_, crate::AppState>,
    operation: impl FnOnce(&crate::organization_github_app::OrganizationGithubAppService) -> GithubAppResult<T> + Send + 'static,
) -> GithubAppResult<T> {
    let service = state.organization_github_app.clone();
    tauri::async_runtime::spawn_blocking(move || operation(&service))
        .await
        .map_err(|_| crate::organization_github_app::GithubAppError::local("github_app_request_failed"))?
}

#[tauri::command]
pub async fn organization_github_app(
    state: tauri::State<'_, crate::AppState>,
) -> GithubAppResult<crate::organization_github_app::GithubAppSummary> {
    github_app_call(state, |service| service.summary()).await
}

#[tauri::command]
pub async fn organization_github_app_connect(
    context_revision: String,
    existing: Option<bool>,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> GithubAppResult<crate::organization_github_app::ConnectAttempt> {
    use tauri_plugin_opener::OpenerExt;
    github_app_call(state, move |service| {
        service.connect(&context_revision, existing.unwrap_or(false), |url| app.opener().open_url(url, None::<&str>).is_ok())
    })
    .await
}

#[tauri::command]
pub async fn organization_github_app_attempt(
    attempt_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> GithubAppResult<crate::organization_github_app::ConnectAttempt> {
    github_app_call(state, move |service| service.attempt(&attempt_id)).await
}

#[tauri::command]
pub async fn organization_github_app_attempt_cancel(
    attempt_id: String,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> GithubAppResult<crate::organization_github_app::ConnectAttempt> {
    github_app_call(state, move |service| service.cancel_attempt(&attempt_id, &context_revision)).await
}

#[tauri::command]
pub async fn organization_github_app_repositories(
    installation_id: String,
    query: String,
    refresh: bool,
    state: tauri::State<'_, crate::AppState>,
) -> GithubAppResult<crate::organization_github_app::LiveRepositories> {
    github_app_call(state, move |service| service.repositories(&installation_id, &query, refresh)).await
}

#[tauri::command]
pub async fn organization_github_app_repositories_save(
    repositories: Vec<crate::organization_github_app::RepositoryChoice>,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> GithubAppResult<()> {
    github_app_call(state, move |service| service.save_repositories(&repositories, &context_revision)).await
}

#[tauri::command]
pub async fn organization_github_app_disconnect(
    installation_id: String,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> GithubAppResult<()> {
    github_app_call(state, move |service| service.disconnect(&installation_id, &context_revision)).await
}

/// Open a GitHub page (an installation's settings) in the browser. Anything
/// that is not on https://github.com is refused.
#[tauri::command]
pub fn organization_github_app_open(url: String, app: tauri::AppHandle) -> GithubAppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    if !crate::organization_github_app::allowed_github_url(&url) {
        return Err(crate::organization_github_app::GithubAppError::local("invalid_request"));
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| crate::organization_github_app::GithubAppError::local("github_app_browser_failed"))
}

// ------------------------------------------------ organization environment

async fn environment_call(
    state: tauri::State<'_, crate::AppState>,
    operation: impl FnOnce(&crate::organization_environment::OrganizationEnvironmentService) -> ComputeResult + Send + 'static,
) -> ComputeResult {
    let service = state.organization_environment.clone();
    tauri::async_runtime::spawn_blocking(move || operation(&service))
        .await
        .map_err(|_| crate::organization_compute::OrganizationComputeError::local("cloud_environment_unavailable"))?
}

#[tauri::command]
pub async fn organization_environment_status(provider: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    environment_call(state, move |service| service.status(&provider)).await
}

#[tauri::command]
pub async fn organization_environment_update(
    provider: String,
    expected_revision: u64,
    definition: serde_json::Value,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> ComputeResult {
    environment_call(state, move |service| service.update(&provider, expected_revision, &definition, &context_revision)).await
}

#[tauri::command]
pub async fn organization_environment_build(
    provider: String,
    idempotency_key: String,
    confirm_provider_spend: bool,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> ComputeResult {
    environment_call(state, move |service| service.build(&provider, &idempotency_key, confirm_provider_spend, &context_revision)).await
}

#[tauri::command]
pub async fn organization_environment_version(version_id: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    environment_call(state, move |service| service.version(&version_id)).await
}

#[tauri::command]
pub async fn organization_environment_version_retry(
    version_id: String,
    confirm_provider_spend: bool,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> ComputeResult {
    environment_call(state, move |service| service.retry(&version_id, confirm_provider_spend, &context_revision)).await
}

#[tauri::command]
pub async fn organization_environment_version_cancel(version_id: String, context_revision: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    environment_call(state, move |service| service.cancel(&version_id, &context_revision)).await
}

#[tauri::command]
pub async fn organization_environment_version_rollback(version_id: String, context_revision: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    environment_call(state, move |service| service.rollback(&version_id, &context_revision)).await
}

#[tauri::command]
pub async fn organization_environment_recipes(provider: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    environment_call(state, move |service| service.recipes(&provider)).await
}

#[tauri::command]
pub async fn organization_environment_recipe_propose(
    provider: String,
    recipe: serde_json::Value,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> ComputeResult {
    environment_call(state, move |service| service.propose_recipe(&provider, &recipe, &context_revision)).await
}

#[tauri::command]
pub async fn organization_environment_recipe_apply(
    recipe_id: String,
    confirm_apply: bool,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> ComputeResult {
    environment_call(state, move |service| service.apply_recipe(&recipe_id, confirm_apply, &context_revision)).await
}

#[tauri::command]
pub async fn organization_environment_recipe_dismiss(recipe_id: String, context_revision: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    environment_call(state, move |service| service.dismiss_recipe(&recipe_id, &context_revision)).await
}

// ------------------------------------------- cloud workspace configuration

async fn config_call(
    state: tauri::State<'_, crate::AppState>,
    operation: impl FnOnce(&crate::organization_workspace_config::WorkspaceConfigService) -> ComputeResult + Send + 'static,
) -> ComputeResult {
    let service = state.workspace_config.clone();
    tauri::async_runtime::spawn_blocking(move || operation(&service))
        .await
        .map_err(|_| crate::organization_compute::OrganizationComputeError::local("cloud_workspace_config_unavailable"))?
}

#[tauri::command]
pub async fn workspace_config_organization(state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    config_call(state, |service| service.organization()).await
}

#[tauri::command]
pub async fn workspace_config_organization_update(layer: serde_json::Value, context_revision: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    config_call(state, move |service| service.update_organization(&layer, &context_revision)).await
}

#[tauri::command]
pub async fn workspace_config_repository_update(layer: serde_json::Value, context_revision: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    config_call(state, move |service| service.update_repository(&layer, &context_revision)).await
}

#[tauri::command]
pub async fn workspace_config_workspace(workspace_id: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    config_call(state, move |service| service.workspace(&workspace_id)).await
}

#[tauri::command]
pub async fn workspace_config_workspace_update(
    workspace_id: String,
    layer: serde_json::Value,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> ComputeResult {
    config_call(state, move |service| service.update_workspace(&workspace_id, &layer, &context_revision)).await
}

#[tauri::command]
pub async fn workspace_config_secrets(state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    config_call(state, |service| service.secrets()).await
}

#[tauri::command]
pub async fn workspace_config_secret_put(
    name: String,
    value: String,
    runtime_access: String,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> ComputeResult {
    let value = zeroize::Zeroizing::new(value);
    config_call(state, move |service| service.put_secret(&name, value, &runtime_access, &context_revision)).await
}

#[tauri::command]
pub async fn workspace_config_secret_delete(name: String, context_revision: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    config_call(state, move |service| service.delete_secret(&name, &context_revision)).await
}

#[tauri::command]
pub async fn workspace_config_secret_bind(
    name: String,
    scope: String,
    target: String,
    env_name: String,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> ComputeResult {
    config_call(state, move |service| service.bind_secret(&name, &scope, &target, &env_name, &context_revision)).await
}

#[tauri::command]
pub async fn workspace_config_secret_unbind(binding_id: String, context_revision: String, state: tauri::State<'_, crate::AppState>) -> ComputeResult {
    config_call(state, move |service| service.unbind_secret(&binding_id, &context_revision)).await
}

// --------------------------------------------------------- cloud workspaces

macro_rules! cloud_command {
    ($state:expr, $risk:expr, $operation:expr) => {{
        let service = $state.cloud_workspaces.clone();
        tauri::async_runtime::spawn_blocking(move || $operation(service))
            .await
            .map_err(|_| crate::cloud_workspaces::CloudWorkspaceClientError::task_failed($risk))?
    }};
}

#[tauri::command]
pub async fn cloud_providers(
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudProviderSummaryResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.providers())
}

#[tauri::command]
pub async fn cloud_provider(
    provider: crate::cloud_workspaces::CloudWorkspaceProviderId,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudProviderConnectionResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.provider(provider))
}

enum ProviderPromptError {
    // Only native macOS and Windows secure dialogs can be cancelled or submit an empty field.
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    Cancelled,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    Empty,
    Unavailable,
}

impl ProviderPromptError {
    fn client_error(self) -> crate::cloud_workspaces::CloudWorkspaceClientError {
        let code = match self {
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            Self::Cancelled => "cloud_provider_entry_cancelled",
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            Self::Empty => "cloud_provider_credential_required",
            Self::Unavailable => "cloud_provider_secure_input_unavailable",
        };
        crate::cloud_workspaces::CloudWorkspaceClientError::local(code, false)
    }
}

/// What the native dialog for a provider key says: the provider and the
/// organization by the names Settings shows.
fn provider_key_prompt(provider: &str, organization: &str) -> String {
    format!("Enter the {provider} provider key for organization {organization}. The key is sent to the account service only for validation and secure storage.")
}

/// The dialog text for one credential field of a described provider
/// (PRO-415): a provider with one field keeps the provider-key wording; one
/// with several names the field. A help link the server gives is shown when
/// it is an https URL.
fn credential_field_prompt(provider: &str, organization: &str, field: &crate::cloud_workspaces::CloudProviderCredentialField, only: bool) -> String {
    let label = dialog_text(&field.label);
    let mut text = if only || label.is_empty() {
        provider_key_prompt(provider, organization)
    } else {
        format!("Enter the {label} for {provider} in organization {organization}. It is sent to the account service only for validation and secure storage.")
    };
    if let Some(url) = field.help_url.as_deref().map(dialog_text).filter(|url| url.starts_with("https://")) {
        text.push_str(&format!(" Where to get it: {url}"));
    }
    text
}

/// What is sent as the credential: one field's value as typed, or several
/// as a JSON object keyed by field name. The object is written into a buffer
/// sized up front for the worst case (every character escaped as `\uXXXX`,
/// six bytes for at most four), so it never grows: a growing `String` would
/// free earlier partial copies of the secret without zeroing them. The only
/// copy is the zeroized one.
fn combined_credential(values: &[(String, zeroize::Zeroizing<String>)]) -> zeroize::Zeroizing<String> {
    if let [(_, only)] = values {
        return only.clone();
    }
    let fields: std::collections::BTreeMap<&str, &str> = values.iter().map(|(name, value)| (name.as_str(), value.as_str())).collect();
    // `{}` plus, per field, two quoted strings, a colon and a comma.
    let capacity = 2 + fields.iter().map(|(name, value)| 6 * (name.len() + value.len()) + 6).sum::<usize>();
    let mut buffer = zeroize::Zeroizing::new(Vec::with_capacity(capacity));
    let reserved = buffer.capacity();
    serde_json::to_writer(&mut *buffer, &fields).expect("serialize credential fields");
    debug_assert_eq!(buffer.capacity(), reserved, "the credential buffer grew");
    // The bytes move into the String without a copy; the emptied Vec left behind holds nothing.
    let bytes = std::mem::take(&mut *buffer);
    zeroize::Zeroizing::new(String::from_utf8(bytes).expect("JSON is UTF-8"))
}

/// A key typed into a native secure field: it never passes through the
/// webview, and the field is emptied whichever way the dialog ends.
#[cfg(target_os = "macos")]
fn secure_prompt(title: &str, text: &str, placeholder: &str) -> Result<zeroize::Zeroizing<String>, ProviderPromptError> {
    field_prompt(title, text, placeholder, true)
}

/// A value typed into a native field: a secure one for a secret, a plain one
/// for a provider's non-secret credential field (PRO-415). Either way it
/// never passes through the webview, and the field is emptied whichever way
/// the dialog ends.
#[cfg(target_os = "macos")]
fn field_prompt(title: &str, text: &str, placeholder: &str, secure: bool) -> Result<zeroize::Zeroizing<String>, ProviderPromptError> {
    use objc2::{MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSAlert, NSSecureTextField, NSAlertFirstButtonReturn};
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
    let mtm = MainThreadMarker::new().ok_or(ProviderPromptError::Unavailable)?;
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(text));
    let frame = NSRect::new(NSPoint::new(0., 0.), NSSize::new(360., 24.));
    let field: objc2::rc::Retained<objc2_app_kit::NSTextField> = if secure {
        objc2::rc::Retained::into_super(NSSecureTextField::initWithFrame(NSSecureTextField::alloc(mtm), frame))
    } else {
        objc2_app_kit::NSTextField::initWithFrame(objc2_app_kit::NSTextField::alloc(mtm), frame)
    };
    field.setPlaceholderString(Some(&NSString::from_str(placeholder)));
    alert.setAccessoryView(Some(&field));
    alert.addButtonWithTitle(&NSString::from_str("Validate"));
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    let response = alert.runModal();
    if response != NSAlertFirstButtonReturn {
        field.setStringValue(&NSString::from_str(""));
        return Err(ProviderPromptError::Cancelled);
    }
    let value = zeroize::Zeroizing::new(field.stringValue().to_string());
    field.setStringValue(&NSString::from_str(""));
    if value.trim().is_empty() { return Err(ProviderPromptError::Empty); }
    Ok(value)
}

#[tauri::command]
pub async fn cloud_provider_connect(
    app: AppHandle,
    provider: crate::cloud_workspaces::CloudWorkspaceProviderId,
    input: crate::cloud_workspaces::CloudProviderConnectInput,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudProviderConnectionResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    crate::cloud_workspaces::validate_disclosure(&input)?;
    static PROMPT_GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _prompt_guard = PROMPT_GUARD.try_lock().map_err(|_| crate::cloud_workspaces::CloudWorkspaceClientError::local("cloud_provider_operation_in_progress", true))?;
    let service = state.cloud_workspaces.clone();
    let (authorization, summary) = tauri::async_runtime::spawn_blocking(move || {
        let authorization = service.authorize_connect(provider)?;
        // Refused for a provider TerminalX itself provides (PRO-452): no dialog opens and nothing is sent.
        let summary = service.connectable_provider_summary(&authorization)?;
        Ok::<_, crate::cloud_workspaces::CloudWorkspaceClientError>((authorization, summary))
    })
    .await
    .map_err(|_| crate::cloud_workspaces::CloudWorkspaceClientError::task_failed(crate::cloud_workspaces::RequestRisk::Read))??;
    // What to call the provider and what to ask for come from its descriptor
    // (PRO-415); the provider's id stands in for a name the list does not give.
    let provider_name = dialog_name(summary.as_ref().map(|summary| summary.label()), authorization.provider().as_str());
    let organization = dialog_name(state.account.organization_name(authorization.organization_id()), authorization.organization_id());
    let fields = summary.map(|summary| summary.credential_fields()).unwrap_or_else(|| {
        vec![crate::cloud_workspaces::CloudProviderCredentialField { name: "credential".into(), kind: "secret".into(), label: "provider key".into(), help_url: None }]
    });
    let only = fields.len() == 1;
    let mut values = Vec::with_capacity(fields.len());
    for field in fields {
        let text = credential_field_prompt(&provider_name, &organization, &field, only);
        let placeholder = if only { "Provider key".to_owned() } else { dialog_name(Some(field.label.clone()), "Provider key") };
        let secret = field.secret();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || { let _ = sender.send(field_prompt("Provider connection", &text, &placeholder, secret)); })
            .map_err(|_| crate::cloud_workspaces::CloudWorkspaceClientError::local("cloud_provider_secure_input_unavailable", false))?;
        let prompt_result = tauri::async_runtime::spawn_blocking(move || receiver.recv())
            .await
            .map_err(|_| crate::cloud_workspaces::CloudWorkspaceClientError::local("cloud_provider_secure_input_unavailable", false))?
            .map_err(|_| crate::cloud_workspaces::CloudWorkspaceClientError::local("cloud_provider_secure_input_unavailable", false))?;
        values.push((field.name, prompt_result.map_err(ProviderPromptError::client_error)?));
    }
    let credential = combined_credential(&values);
    drop(values);
    let service = state.cloud_workspaces.clone();
    tauri::async_runtime::spawn_blocking(move || service.connect_authorized(authorization, input, credential))
        .await
        .map_err(|_| crate::cloud_workspaces::CloudWorkspaceClientError::task_failed(crate::cloud_workspaces::RequestRisk::Mutation))?
}

#[cfg(target_os = "windows")]
fn secure_prompt(title: &str, text: &str, placeholder: &str) -> Result<zeroize::Zeroizing<String>, ProviderPromptError> {
    field_prompt(title, text, placeholder, true)
}

#[cfg(target_os = "windows")]
fn field_prompt(title: &str, text: &str, placeholder: &str, secure: bool) -> Result<zeroize::Zeroizing<String>, ProviderPromptError> {
    crate::win::dialog::field_prompt(title, text, placeholder, secure).map_err(|error| match error {
        crate::win::dialog::DialogPromptError::Cancelled => ProviderPromptError::Cancelled,
        crate::win::dialog::DialogPromptError::Empty => ProviderPromptError::Empty,
        crate::win::dialog::DialogPromptError::Unavailable => ProviderPromptError::Unavailable,
    })
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn secure_prompt(_title: &str, _text: &str, _placeholder: &str) -> Result<zeroize::Zeroizing<String>, ProviderPromptError> {
    Err(ProviderPromptError::Unavailable)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn field_prompt(_title: &str, _text: &str, _placeholder: &str, _secure: bool) -> Result<zeroize::Zeroizing<String>, ProviderPromptError> {
    Err(ProviderPromptError::Unavailable)
}

// ------------------------------------------------- Grok Build Cloud Agents

#[tauri::command]
pub async fn grok_build_providers(
    org_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildProviderListResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.list_providers(org_id.as_deref()))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_provider(
    org_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildProviderSummary, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.get_provider(org_id.as_deref()))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_connect(
    app: AppHandle,
    org_id: Option<String>,
    disclosure: crate::grok_build::GrokBuildDisclosureInput,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildProviderSummary, crate::grok_build::GrokBuildError> {
    crate::grok_build::validate_disclosure(&disclosure)?;
    static PROMPT_GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = PROMPT_GUARD
        .try_lock()
        .map_err(|_| crate::grok_build::GrokBuildError::local("cloud_provider_operation_in_progress"))?;
    let service = state.grok_build.clone();
    let authorization = tauri::async_runtime::spawn_blocking(move || service.authorize_connect(org_id.as_deref()))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))??;
    let organization = dialog_name(
        state.account.organization_name(&authorization.context.organization_id),
        &authorization.context.organization_id,
    );
    let text = format!(
        "Paste a Grok Build Cloud Agents API key for {organization}. It is sent directly to TerminalX's encrypted organization store and never exposed to the webview."
    );
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = sender.send(field_prompt("Connect Grok Build", &text, "Grok Build Cloud Agents API key", true));
    })
    .map_err(|_| crate::grok_build::GrokBuildError::local("cloud_provider_secure_input_unavailable"))?;
    let prompt_result = tauri::async_runtime::spawn_blocking(move || receiver.recv())
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::local("cloud_provider_secure_input_unavailable"))?
        .map_err(|_| crate::grok_build::GrokBuildError::local("cloud_provider_secure_input_unavailable"))?;
    let credential = prompt_result.map_err(|error| match error {
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        ProviderPromptError::Cancelled => crate::grok_build::GrokBuildError::local("cloud_provider_entry_cancelled"),
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        ProviderPromptError::Empty => crate::grok_build::GrokBuildError::local("cloud_provider_credential_invalid"),
        ProviderPromptError::Unavailable => crate::grok_build::GrokBuildError::local("cloud_provider_secure_input_unavailable"),
    })?;
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.connect_authorized(authorization, credential, disclosure))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_revalidate(
    org_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildProviderSummary, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.revalidate(org_id.as_deref()))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_disconnect(
    org_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildProviderSummary, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.disconnect(org_id.as_deref()))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_models(
    org_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildModelsResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.list_models(org_id.as_deref()))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_environments(
    org_id: Option<String>,
    repository: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildEnvironmentsResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.list_environments(org_id.as_deref(), repository.as_deref()))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_ensure_environment(
    org_id: Option<String>,
    input: crate::grok_build::GrokBuildEnsureEnvironmentInput,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildEnsureEnvironmentResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.ensure_environment(org_id.as_deref(), input))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_launch_agent(
    org_id: Option<String>,
    idempotency_key: String,
    input: crate::grok_build::GrokBuildLaunchInput,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildLaunchResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.launch_agent(org_id.as_deref(), &idempotency_key, input))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(true))?
}

#[tauri::command]
pub async fn grok_build_list_agents(
    org_id: Option<String>,
    limit: Option<u32>,
    cursor: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildAgentsListResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.list_agents(org_id.as_deref(), limit, cursor.as_deref()))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_get_agent(
    org_id: Option<String>,
    agent_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildAgentDetailResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.get_agent(org_id.as_deref(), &agent_id))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_send_follow_up(
    org_id: Option<String>,
    agent_id: String,
    input: crate::grok_build::GrokBuildFollowUpInput,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildFollowUpResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.send_follow_up(org_id.as_deref(), &agent_id, input))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_list_runs(
    org_id: Option<String>,
    agent_id: String,
    cursor: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildRunsListResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.list_runs(org_id.as_deref(), &agent_id, cursor.as_deref()))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_get_run(
    org_id: Option<String>,
    agent_id: String,
    run_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildRunDetailResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.get_run(org_id.as_deref(), &agent_id, &run_id))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_cancel_agent(
    org_id: Option<String>,
    agent_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildCancelResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.cancel_agent(org_id.as_deref(), &agent_id))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_archive_agent(
    org_id: Option<String>,
    agent_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildArchiveResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.archive_agent(org_id.as_deref(), &agent_id))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_list_artifacts(
    org_id: Option<String>,
    agent_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildArtifactsResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.list_artifacts(org_id.as_deref(), &agent_id))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_download_artifact(
    org_id: Option<String>,
    agent_id: String,
    path: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::grok_build::GrokBuildArtifactDownloadResponse, crate::grok_build::GrokBuildError> {
    let service = state.grok_build.clone();
    tauri::async_runtime::spawn_blocking(move || service.download_artifact(org_id.as_deref(), &agent_id, &path))
        .await
        .map_err(|_| crate::grok_build::GrokBuildError::task_failed(false))?
}

#[tauri::command]
pub async fn grok_build_stream_start(
    app: AppHandle,
    org_id: Option<String>,
    agent_id: String,
    run_id: String,
    last_event_id: Option<String>,
    stream_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<String, crate::grok_build::GrokBuildError> {
    let stream_id = match stream_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(client_id) => crate::grok_build::validate_header_value(client_id)?.to_string(),
        None => uuid::Uuid::new_v4().to_string(),
    };
    let returned_id = stream_id.clone();
    // Register cancellation handle synchronously before spawning so an
    // immediate `grok_build_stream_stop` cannot race with thread startup.
    let handle = state.grok_build.register_stream(stream_id);
    let service = state.grok_build.clone();
    std::thread::spawn(move || {
        let _ = service.stream_run(
            org_id.as_deref(),
            &agent_id,
            &run_id,
            last_event_id.as_deref(),
            handle,
            |payload| {
                let _ = app.emit(crate::grok_build::STREAM_EVENT, payload);
            },
        );
    });
    Ok(returned_id)
}

#[tauri::command]
pub async fn grok_build_stream_stop(
    stream_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), crate::grok_build::GrokBuildError> {
    state.grok_build.stop_stream(&stream_id);
    Ok(())
}

// ------------------------------------------------- agent logins (PRO-79)

/// Where a login to store comes from. Either way it is collected here, in
/// Rust: the webview names the source and never holds the login.
#[derive(Clone, Copy, Debug, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AgentLoginSource {
    /// An API key typed into a native secure dialog.
    ApiKey,
    /// The agent's own login already on this computer.
    LocalLogin,
}

/// Whose subscription a sign-in for the agent runs on.
fn subscription_label(provider: crate::cloud_workspaces::AgentLoginProvider) -> &'static str {
    use crate::cloud_workspaces::AgentLoginProvider::*;
    match provider {
        Codex => "ChatGPT",
        Claude => "Claude",
        Cursor => "Cursor",
        Antigravity => "Antigravity",
    }
}

fn agent_label(provider: crate::cloud_workspaces::AgentLoginProvider) -> &'static str {
    use crate::cloud_workspaces::AgentLoginProvider::*;
    match provider {
        Codex => "Codex",
        Claude => "Claude Code",
        Cursor => "Cursor",
        Antigravity => "Antigravity",
    }
}

#[tauri::command]
pub async fn cloud_agent_logins(
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::AgentLoginList, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.agent_logins(org_id.as_deref()))
}

#[tauri::command]
pub async fn cloud_agent_login_affected_workspaces(
    provider: crate::cloud_workspaces::AgentLoginProvider,
    context_revision: String,
    org_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::AgentLoginAffectedWorkspaces, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| {
        service.agent_login_affected_workspaces(provider, &context_revision, org_id.as_deref())
    })
}

/// Store an agent's login for the organization's cloud workspaces. The
/// order matters: consent and the owner-or-admin check first, and only then
/// is a key asked for or this computer's login read.
#[tauri::command]
pub async fn cloud_agent_login_connect(
    app: AppHandle,
    provider: crate::cloud_workspaces::AgentLoginProvider,
    source: AgentLoginSource,
    consent: crate::cloud_workspaces::AgentLoginConsent,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::AgentLogin, crate::cloud_workspaces::CloudWorkspaceClientError> {
    use crate::cloud_workspaces::{AgentLoginKind, AgentLoginProvider, CloudWorkspaceClientError, RequestRisk};
    // Claude Code's and Codex's sign-ins can be lent without their refresh tokens; Cursor and Antigravity keep none to lend.
    if source == AgentLoginSource::LocalLogin && matches!(provider, AgentLoginProvider::Cursor | AgentLoginProvider::Antigravity) {
        return Err(CloudWorkspaceClientError::local("cloud_workspace_request_invalid", false));
    }
    static GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = GUARD.try_lock().map_err(|_| CloudWorkspaceClientError::local("cloud_provider_operation_in_progress", true))?;
    let service = state.cloud_workspaces.clone();
    let authorization = tauri::async_runtime::spawn_blocking(move || service.authorize_agent_login(provider, &consent))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Read))??;
    // The organization by name, the active one or another the person belongs to; its id when no name is known.
    let organization = dialog_name(state.account.organization_name(authorization.organization_id()), authorization.organization_id());
    let replaces = authorization.replaces();
    let unavailable = || CloudWorkspaceClientError::local("cloud_provider_secure_input_unavailable", false);
    let (kind, secret, identity) = match source {
        AgentLoginSource::ApiKey => {
            let (sender, receiver) = std::sync::mpsc::sync_channel(1);
            let title = format!("{} API key", agent_label(provider));
            let text = format!(
                "{}Enter the {} API key for organization {}. It is sent to the account service only for validation and encrypted storage, and is not shown again. {}",
                replacement_notice(agent_label(provider), &organization, replaces),
                agent_label(provider),
                organization,
                authorization.reach(AgentLoginKind::ApiKey).sentence()
            );
            app.run_on_main_thread(move || {
                let _ = sender.send(secure_prompt(&title, &text, "API key"));
            })
            .map_err(|_| unavailable())?;
            let entered = tauri::async_runtime::spawn_blocking(move || receiver.recv()).await.map_err(|_| unavailable())?.map_err(|_| unavailable())?;
            (AgentLoginKind::ApiKey, entered.map_err(ProviderPromptError::client_error)?, None)
        }
        AgentLoginSource::LocalLogin => {
            let reader = if provider == AgentLoginProvider::Codex { crate::agent_local_login::codex } else { crate::agent_local_login::claude };
            let read = tauri::async_runtime::spawn_blocking(reader)
                .await
                .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Read))?;
            let login = read.map_err(|error| CloudWorkspaceClientError::local(error.code(), false))?;
            // The confirmation that counts. What the webview says the person agreed to is only a
            // request: this dialog is drawn by the app itself, names the organization and the
            // account, and nothing is uploaded unless its own button is pressed. Every time.
            let expires = local_time(login.expires_at_ms);
            let agent = agent_label(provider);
            let account = login.account.clone().unwrap_or_else(|| crate::platform_profile::localize(&format!("the {agent} account signed in on this Mac (its name is not recorded here)")));
            let text = local_login_confirmation(provider, &organization, &account, &expires, replaces, &authorization.reach(AgentLoginKind::LoginDocument));
            let title = crate::platform_profile::localize(&format!("Lend this Mac's {agent} sign-in?"));
            let (sender, receiver) = std::sync::mpsc::sync_channel(1);
            app.run_on_main_thread(move || {
                let _ = sender.send(native_confirm(&title, &text, "Upload access token"));
            })
            .map_err(|_| unavailable())?;
            let confirmed = tauri::async_runtime::spawn_blocking(move || receiver.recv()).await.map_err(|_| unavailable())?.map_err(|_| unavailable())?;
            match confirmed {
                Some(true) => {}
                Some(false) => return Err(CloudWorkspaceClientError::local("cloud_agent_local_login_cancelled", false)),
                None => return Err(unavailable()),
            }
            // The dialog has no time limit: what was valid when it opened may not be now.
            if !crate::agent_local_login::still_worth_lending(login.expires_at_ms) {
                return Err(CloudWorkspaceClientError::local(crate::agent_local_login::LocalLoginError::Expired.code(), false));
            }
            // The expiry travels as a time (UTC), so whoever looks at the list sees it in their own zone.
            let identity = lent_identity(provider, login.account.as_deref(), login.expires_at_ms);
            (AgentLoginKind::LoginDocument, login.secret, Some(identity))
        }
    };
    let service = state.cloud_workspaces.clone();
    tauri::async_runtime::spawn_blocking(move || service.save_agent_login(authorization, provider, kind, secret, identity.as_deref()))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Mutation))?
}

/// Store Amazon Bedrock as Claude Code's login for the organization's cloud
/// workspaces (PRO-200). The page sends the region, test model, sign-in
/// way and the access key ID; the secret access key or Bedrock API key is
/// asked for here, in a native secure dialog, after consent and the
/// owner-or-admin check. The account service tests it with Bedrock before
/// storing it, and a refusal comes back with Bedrock's own error.
#[tauri::command]
pub async fn cloud_agent_bedrock_connect(
    app: AppHandle,
    settings: crate::cloud_workspaces::BedrockSettings,
    consent: crate::cloud_workspaces::AgentLoginConsent,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::AgentLogin, crate::cloud_workspaces::BedrockConnectError> {
    use crate::cloud_workspaces::{AgentLoginKind, AgentLoginProvider, BedrockAuth, CloudWorkspaceClientError, RequestRisk};
    if !settings.valid() {
        return Err(CloudWorkspaceClientError::local("cloud_workspace_request_invalid", false).into());
    }
    static GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = GUARD.try_lock().map_err(|_| CloudWorkspaceClientError::local("cloud_provider_operation_in_progress", true))?;
    let service = state.cloud_workspaces.clone();
    let authorization = tauri::async_runtime::spawn_blocking(move || service.authorize_agent_login(AgentLoginProvider::Claude, &consent))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Read))??;
    // Off until the account service says this organization takes Bedrock logins.
    if !state.account.phase2_ready(crate::account::PHASE2_AGENT_LOGIN_BEDROCK, Some(authorization.organization_id()), None) {
        return Err(CloudWorkspaceClientError::local("cloud_agent_bedrock_unavailable", false).into());
    }
    let organization = dialog_name(state.account.organization_name(authorization.organization_id()), authorization.organization_id());
    let unavailable = || CloudWorkspaceClientError::local("cloud_provider_secure_input_unavailable", false);
    let (title, field, what) = match settings.auth {
        BedrockAuth::AwsKeys => ("AWS secret access key", "Secret access key", format!("the secret access key for {}", settings.access_key_id.as_deref().unwrap_or_default())),
        BedrockAuth::ApiKey => ("Bedrock API key", "Bedrock API key", "the Amazon Bedrock API key".to_owned()),
    };
    let text = format!(
        "{}Enter {what} that Claude Code in organization {organization} uses for Amazon Bedrock in {}. The account service sends Bedrock one short test message with it, then stores it encrypted; it is not shown again. {}",
        replacement_notice("Claude Code", &organization, authorization.replaces()),
        settings.region,
        authorization.reach(AgentLoginKind::Bedrock).sentence()
    );
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = sender.send(secure_prompt(title, &text, field));
    })
    .map_err(|_| unavailable())?;
    let entered = tauri::async_runtime::spawn_blocking(move || receiver.recv()).await.map_err(|_| unavailable())?.map_err(|_| unavailable())?;
    let secret = entered.map_err(ProviderPromptError::client_error)?;
    let service = state.cloud_workspaces.clone();
    tauri::async_runtime::spawn_blocking(move || service.save_bedrock_login(authorization, &settings, secret))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Mutation))?
}

/// What the native dialog for the sign-in's code says: what it finishes,
/// what is replaced, and who the login reaches (a default for a new login,
/// the stored scope for one that is replaced).
fn claude_code_prompt(organization: &str, replaces: Option<crate::cloud_workspaces::AgentLoginKind>, reach: &crate::cloud_workspaces::AgentLoginReach) -> String {
    format!(
        "{}Paste the code the Claude page showed after you approved. It finishes the sign-in for organization {organization}: the account service keeps the login and renews it. {}",
        replacement_notice("Claude Code", organization, replaces),
        reach.sentence()
    )
}

/// What a native dialog says first when storing a login replaces one that
/// is there: every way of connecting says it, in the dialog as on the page.
/// Empty when nothing is stored for the agent.
fn replacement_notice(agent: &str, organization: &str, replaces: Option<crate::cloud_workspaces::AgentLoginKind>) -> String {
    use crate::cloud_workspaces::AgentLoginKind;
    match replaces {
        Some(AgentLoginKind::ApiKey) => format!("THIS REPLACES the API key now stored for {agent} in {organization}.\n\n"),
        Some(AgentLoginKind::LoginDocument) => format!("THIS REPLACES the login now stored for {agent} in {organization}.\n\n"),
        Some(AgentLoginKind::Bedrock) => format!("THIS REPLACES the Amazon Bedrock login now stored for {agent} in {organization}.\n\n"),
        None => String::new(),
    }
}

/// A name from the account service for a native dialog, cleaned like any
/// other text there; `fallback` when there is none.
fn dialog_name(name: Option<String>, fallback: &str) -> String {
    name.map(|name| dialog_text(&name)).filter(|name| !name.is_empty()).unwrap_or_else(|| fallback.to_owned())
}

/// Text for a native dialog: no control or direction-changing characters, bounded.
fn dialog_text(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_control() && !matches!(*c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}'))
        .take(120)
        .collect::<String>()
        .trim()
        .to_string()
}

/// What the stored login is called: whose sign-in it is, and when it stops
/// working as a UTC time the list can read back ("… · lent until
/// 2026-10-03T21:40:00Z").
fn lent_identity(provider: crate::cloud_workspaces::AgentLoginProvider, account: Option<&str>, expires_at_ms: i64) -> String {
    use chrono::TimeZone;
    let until = match chrono::Utc.timestamp_millis_opt(expires_at_ms) {
        chrono::LocalResult::Single(at) => at.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
        _ => "an unknown time".into(),
    };
    let fallback = format!("{} on a {}", agent_label(provider), crate::platform_profile::current().computer_word);
    format!("{} · lent until {until}", account.unwrap_or(&fallback))
}

/// When a lent sign-in stops working, in this computer's own time.
fn local_time(at_ms: i64) -> String {
    use chrono::TimeZone;
    match chrono::Local.timestamp_millis_opt(at_ms) {
        chrono::LocalResult::Single(at) => at.format("%-d %b %Y, %H:%M").to_string(),
        _ => "an unknown time".into(),
    }
}

/// What the native confirmation says before a local sign-in is uploaded:
/// which organization gets it, whose it is, what exactly leaves this Mac,
/// who can use it, and when and how it ends.
fn local_login_confirmation(
    provider: crate::cloud_workspaces::AgentLoginProvider,
    organization: &str,
    account: &str,
    expires: &str,
    replaces: Option<crate::cloud_workspaces::AgentLoginKind>,
    reach: &crate::cloud_workspaces::AgentLoginReach,
) -> String {
    use crate::cloud_workspaces::AgentLoginKind;
    let reach = reach.sentence();
    let agent = agent_label(provider);
    let subscription = subscription_label(provider);
    let what = match provider {
        // Codex reads the account and plan from the ID token; it signs nothing in.
        crate::cloud_workspaces::AgentLoginProvider::Codex => "this sign-in's short-lived access token, with its ID token (which names the account and plan),",
        _ => "this sign-in's short-lived access token",
    };
    let replacing = match replaces {
        Some(AgentLoginKind::ApiKey) => format!(
            "THIS REPLACES the API key now stored for {agent} in {organization}. The key is removed; when the lent sign-in expires, {agent} agents in every workspace of the organization stop until a login is connected again.\n\n"
        ),
        Some(AgentLoginKind::LoginDocument) => format!(
            "THIS REPLACES the login now stored for {agent} in {organization}. When the lent sign-in expires, {agent} agents in every workspace of the organization stop until a login is connected again.\n\n"
        ),
        Some(AgentLoginKind::Bedrock) => format!(
            "THIS REPLACES the Amazon Bedrock login now stored for {agent} in {organization}. When the lent sign-in expires, {agent} agents in every workspace of the organization stop until a login is connected again.\n\n"
        ),
        None => String::new(),
    };
    crate::platform_profile::localize(&format!(
        "Organization: {organization}\nAccount (as {agent} on this Mac records it): {account}\n\n{replacing}\
         TerminalX will upload {what} to the account service, for agents in the cloud workspaces of {organization}. \
         The refresh token stays on this Mac, so this Mac's sign-in keeps working and the uploaded token cannot be renewed: it stops working on {expires}.\n\n\
         Until then agents run on your {subscription} subscription. {reach} \
         Anyone who can drive one of those workspaces can read the token off its machine.\n\n\
         To end it sooner, disconnect it in Settings: that reaches every workspace of the organization, running ones included."
    ))
}

/// A yes-or-no question asked by the app itself, outside the webview.
/// `None` when it cannot be asked here.
#[cfg(target_os = "macos")]
fn native_confirm(title: &str, text: &str, confirm: &str) -> Option<bool> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSAlert, NSAlertSecondButtonReturn, NSAlertStyle};
    use objc2_foundation::NSString;
    let mtm = MainThreadMarker::new()?;
    let alert = NSAlert::new(mtm);
    alert.setAlertStyle(NSAlertStyle::Warning);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(text));
    // Cancel first: Return and the default button never upload anything.
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    alert.addButtonWithTitle(&NSString::from_str(confirm));
    // Only the confirm button is a yes. Cancel, and any way a modal can end
    // without a button (abort, stop), is a no.
    Some(alert.runModal() == NSAlertSecondButtonReturn)
}

#[cfg(target_os = "windows")]
fn native_confirm(title: &str, text: &str, confirm: &str) -> Option<bool> {
    crate::win::dialog::native_confirm(title, text, confirm)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn native_confirm(_title: &str, _text: &str, _confirm: &str) -> Option<bool> {
    None
}

// "Log in with Claude": the account service's own sign-in (PRO-82).

/// What the page needs after a sign-in has begun. The page address is kept
/// so "open the page again" can ask for the same one; it is not a secret.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLoginStarted {
    attempt_id: String,
    authorize_url: String,
    expires_in_seconds: u64,
    /// The browser was asked to open the page.
    opened: bool,
}

/// Begin a sign-in and open the provider's page in the browser. Consent,
/// the organization it names, the owner-or-admin check there and the explicit
/// choice to replace a stored login all come first, as for any other way to connect.
#[tauri::command]
pub async fn cloud_agent_claude_login_start(
    app: AppHandle,
    consent: crate::cloud_workspaces::AgentLoginConsent,
    state: tauri::State<'_, crate::AppState>,
) -> Result<ClaudeLoginStarted, crate::cloud_workspaces::CloudWorkspaceClientError> {
    use crate::cloud_workspaces::{AgentLoginProvider, CloudWorkspaceClientError, RequestRisk};
    use tauri_plugin_opener::OpenerExt;
    let service = state.cloud_workspaces.clone();
    let started = tauri::async_runtime::spawn_blocking(move || {
        let authorization = service.authorize_agent_login(AgentLoginProvider::Claude, &consent)?;
        service.start_claude_login(&authorization)
    })
    .await
    .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Mutation))??;
    let opened = app.opener().open_url(&started.authorize_url, None::<&str>).is_ok();
    Ok(ClaudeLoginStarted { attempt_id: started.attempt_id, authorize_url: started.authorize_url, expires_in_seconds: started.expires_in_seconds, opened })
}

/// Open a sign-in page again. Only a page of the provider is opened,
/// whatever the webview hands in.
#[tauri::command]
pub fn cloud_agent_claude_login_open(app: AppHandle, url: String) -> Result<(), crate::cloud_workspaces::CloudWorkspaceClientError> {
    use tauri_plugin_opener::OpenerExt;
    let refused = || crate::cloud_workspaces::CloudWorkspaceClientError::local("cloud_workspace_request_invalid", false);
    if !crate::cloud_workspaces::claude_login_page(&url) {
        return Err(refused());
    }
    app.opener().open_url(&url, None::<&str>).map_err(|_| refused())
}

/// Finish a sign-in: the code the provider's page showed is typed or pasted
/// into a native secure dialog, never into the webview, and sent once.
#[tauri::command]
pub async fn cloud_agent_claude_login_complete(
    app: AppHandle,
    attempt_id: String,
    consent: crate::cloud_workspaces::AgentLoginConsent,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::ClaudeLoginOutcome, crate::cloud_workspaces::CloudWorkspaceClientError> {
    use crate::cloud_workspaces::{AgentLoginKind, AgentLoginProvider, CloudWorkspaceClientError, RequestRisk};
    static GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = GUARD.try_lock().map_err(|_| CloudWorkspaceClientError::local("cloud_provider_operation_in_progress", true))?;
    let service = state.cloud_workspaces.clone();
    let authorization = tauri::async_runtime::spawn_blocking(move || service.authorize_agent_login(AgentLoginProvider::Claude, &consent))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Read))??;
    let organization = dialog_name(state.account.organization_name(authorization.organization_id()), authorization.organization_id());
    let unavailable = || CloudWorkspaceClientError::local("cloud_provider_secure_input_unavailable", false);
    let text = claude_code_prompt(&organization, authorization.replaces(), &authorization.reach(AgentLoginKind::LoginDocument));
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = sender.send(secure_prompt("Log in with Claude", &text, "Code from the Claude page"));
    })
    .map_err(|_| unavailable())?;
    let entered = tauri::async_runtime::spawn_blocking(move || receiver.recv()).await.map_err(|_| unavailable())?.map_err(|_| unavailable())?;
    let code = entered.map_err(ProviderPromptError::client_error)?;
    let service = state.cloud_workspaces.clone();
    tauri::async_runtime::spawn_blocking(move || service.complete_claude_login(authorization, &attempt_id, code))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Mutation))?
}

#[tauri::command]
pub async fn cloud_agent_claude_login_cancel(
    attempt_id: String,
    context_revision: String,
    org_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.cancel_claude_login(&attempt_id, context_revision, org_id.as_deref()))
}

// "Log in with ChatGPT" for Codex (PRO-79): Codex's own device-code login,
// run here in a throwaway home (`codex_device_login`). The code is shown in
// the page's dialog and nowhere else; the login the CLI writes is uploaded
// like any other and never reaches the webview.

/// The one sign-in that may be open: whose organization it is for, and
/// where its page is. Replaced (and so canceled) by a new start.
struct CodexSignIn {
    attempt_id: String,
    organization_id: String,
    verification_url: String,
    login: crate::codex_device_login::DeviceLogin,
}

static CODEX_SIGN_IN: std::sync::Mutex<Option<CodexSignIn>> = std::sync::Mutex::new(None);

/// What the dialog shows once the CLI has printed its code.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexLoginStarted {
    attempt_id: String,
    user_code: String,
    verification_url: String,
    expires_in_seconds: u64,
}

/// Where a sign-in is: `waiting`, `complete` (with the stored login's public
/// fields), `expired`, `cancelled`, `failed`, or `unconfirmed` (it was sent
/// once and the service did not confirm storing it; it is not sent again).
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexLoginStatus {
    pub(crate) status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) credential: Option<crate::cloud_workspaces::AgentLogin>,
    /// `unconfirmed`: why the service did not confirm storing it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error_code: Option<String>,
}

/// The `codex` to run, and anything a debug build adds for a local
/// stand-in issuer (`TERMINALX_DEV_CODEX_ISSUER`) or CLI (`TERMINALX_DEV_CODEX_BIN`).
fn codex_login_program() -> Option<(std::path::PathBuf, Vec<String>)> {
    let dev = |name: &str| if cfg!(debug_assertions) { std::env::var(name).ok().filter(|value| !value.is_empty()) } else { None };
    let program = dev("TERMINALX_DEV_CODEX_BIN").map(std::path::PathBuf::from).or_else(|| crate::binpath::resolve("codex"))?;
    let args = dev("TERMINALX_DEV_CODEX_ISSUER").map(|issuer| vec!["--experimental_issuer".to_string(), issuer]).unwrap_or_default();
    Some((program, args))
}

fn codex_sign_in_gone() -> crate::cloud_workspaces::CloudWorkspaceClientError {
    crate::cloud_workspaces::CloudWorkspaceClientError::local("cloud_agent_login_attempt_gone", false)
}

/// Begin "Log in with ChatGPT". Consent, the organization it names, the
/// owner-or-admin check there and the explicit choice to replace a stored
/// login come first, as for any other way to connect; only then does the CLI run.
#[tauri::command]
pub async fn cloud_agent_codex_login_start(
    consent: crate::cloud_workspaces::AgentLoginConsent,
    state: tauri::State<'_, crate::AppState>,
) -> Result<CodexLoginStarted, crate::cloud_workspaces::CloudWorkspaceClientError> {
    use crate::cloud_workspaces::{AgentLoginProvider, CloudWorkspaceClientError, RequestRisk};
    static GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = GUARD.try_lock().map_err(|_| CloudWorkspaceClientError::local("cloud_provider_operation_in_progress", true))?;
    let service = state.cloud_workspaces.clone();
    let authorization = tauri::async_runtime::spawn_blocking(move || service.authorize_agent_login(AgentLoginProvider::Codex, &consent))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Read))??;
    // Starting again abandons the sign-in that was open, and its code.
    drop(CODEX_SIGN_IN.lock().map_err(|_| codex_sign_in_gone())?.take());
    let (program, args) = codex_login_program().ok_or_else(|| CloudWorkspaceClientError::local(crate::codex_device_login::DeviceLoginError::CliMissing.code(), false))?;
    if !crate::codex_device_login::trusted_program(&program) {
        return Err(CloudWorkspaceClientError::local(crate::codex_device_login::DeviceLoginError::CliUntrusted.code(), false));
    }
    // Only directories no other account can write: `codex` from npm runs whichever `node` PATH finds first.
    let path = crate::codex_device_login::trusted_path(&crate::binpath::login_path());
    if !crate::codex_device_login::runs_trusted(&program, &path) {
        return Err(CloudWorkspaceClientError::local(crate::codex_device_login::DeviceLoginError::CliUntrusted.code(), false));
    }
    let (login, code) = tauri::async_runtime::spawn_blocking(move || {
        // No private folder for the sign-in's home: it does not begin anywhere else.
        let parent = crate::codex_device_login::homes_parent().map_err(|error| {
            log::warn!("no private folder for a Codex sign-in: {error}");
            crate::codex_device_login::DeviceLoginError::Unavailable
        })?;
        crate::codex_device_login::start(&program, &args, &path, &parent)
    })
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Mutation))?
        .map_err(|error| CloudWorkspaceClientError::local(error.code(), false))?;
    let attempt_id = format!("codex-login-{}", uuid::Uuid::new_v4());
    let started = CodexLoginStarted {
        attempt_id: attempt_id.clone(),
        user_code: code.user_code.to_string(),
        verification_url: code.verification_url.clone(),
        expires_in_seconds: crate::codex_device_login::CODE_LIFETIME.as_secs(),
    };
    *CODEX_SIGN_IN.lock().map_err(|_| codex_sign_in_gone())? =
        Some(CodexSignIn { attempt_id, organization_id: authorization.organization_id().to_owned(), verification_url: code.verification_url, login });
    Ok(started)
}

/// Open the sign-in's page: the one the CLI printed, whatever the webview says.
#[tauri::command]
pub fn cloud_agent_codex_login_open(app: AppHandle, attempt_id: String) -> Result<(), crate::cloud_workspaces::CloudWorkspaceClientError> {
    use tauri_plugin_opener::OpenerExt;
    let url = codex_sign_in_page(&attempt_id)?;
    app.opener().open_url(&url, None::<&str>).map_err(|_| crate::cloud_workspaces::CloudWorkspaceClientError::local("cloud_workspace_request_invalid", false))
}

/// The page of the open sign-in `attempt_id`, checked against OpenAI's own
/// pages again here, whatever was stored.
pub(crate) fn codex_sign_in_page(attempt_id: &str) -> Result<String, crate::cloud_workspaces::CloudWorkspaceClientError> {
    let url = {
        let open = CODEX_SIGN_IN.lock().map_err(|_| codex_sign_in_gone())?;
        let open = open.as_ref().filter(|open| open.attempt_id == attempt_id).ok_or_else(codex_sign_in_gone)?;
        open.verification_url.clone()
    };
    if !crate::codex_device_login::verification_page(&url) {
        return Err(crate::cloud_workspaces::CloudWorkspaceClientError::local("cloud_workspace_request_invalid", false));
    }
    Ok(url)
}

/// The app is quitting: the open sign-in's CLI is killed and its home
/// wiped before this returns.
pub(crate) fn shutdown_codex_sign_in() {
    let held = match CODEX_SIGN_IN.lock() {
        Ok(mut open) => open.take(),
        Err(poisoned) => poisoned.into_inner().take(),
    };
    if let Some(held) = held {
        held.login.shutdown();
    }
}

/// How the sign-in is going. Once the CLI has finished, this stores its
/// login for the organization: consent, the organization and the choice to
/// replace are checked again first, and a login stored by someone else in
/// the meantime needs that choice (`cloud_agent_login_replace_unconfirmed`;
/// the sign-in stays, so it can be stored once chosen).
#[tauri::command]
pub async fn cloud_agent_codex_login_status(
    attempt_id: String,
    consent: crate::cloud_workspaces::AgentLoginConsent,
    state: tauri::State<'_, crate::AppState>,
) -> Result<CodexLoginStatus, crate::cloud_workspaces::CloudWorkspaceClientError> {
    use crate::cloud_workspaces::{CloudWorkspaceClientError, RequestRisk};
    static GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = GUARD.try_lock().map_err(|_| CloudWorkspaceClientError::local("cloud_provider_operation_in_progress", true))?;
    let service = state.cloud_workspaces.clone();
    tauri::async_runtime::spawn_blocking(move || codex_sign_in_status(&service, &attempt_id, &consent))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Mutation))?
}

/// Where the open sign-in `attempt_id` is, storing its login once Codex has
/// finished. Blocking: it may talk to the account service.
pub(crate) fn codex_sign_in_status(
    service: &crate::cloud_workspaces::CloudWorkspaceService,
    attempt_id: &str,
    consent: &crate::cloud_workspaces::AgentLoginConsent,
) -> Result<CodexLoginStatus, crate::cloud_workspaces::CloudWorkspaceClientError> {
    use crate::cloud_workspaces::{AgentLoginKind, AgentLoginProvider, CloudWorkspaceClientError};
    use crate::codex_device_login::Phase;
    let (phase, organization_id) = {
        let mut open = CODEX_SIGN_IN.lock().map_err(|_| codex_sign_in_gone())?;
        let current = open.as_ref().filter(|open| open.attempt_id == attempt_id).ok_or_else(codex_sign_in_gone)?;
        let phase = current.login.phase();
        let organization_id = current.organization_id.clone();
        if !matches!(phase, Phase::Waiting | Phase::SignedIn) {
            // Over: nothing is held, and the next start begins afresh.
            open.take();
        }
        (phase, organization_id)
    };
    match phase {
        Phase::Waiting => return Ok(CodexLoginStatus { status: "waiting", credential: None, error_code: None }),
        Phase::SignedIn => {}
        over => return Ok(CodexLoginStatus { status: over.as_str(), credential: None, error_code: None }),
    }
    let authorization = service.authorize_agent_login(AgentLoginProvider::Codex, consent)?;
    if authorization.organization_id() != organization_id {
        // Signed in for one organization, now looking at another: it is stored for neither.
        drop(CODEX_SIGN_IN.lock().map_err(|_| codex_sign_in_gone())?.take());
        return Err(CloudWorkspaceClientError::local("account_context_changed", false));
    }
    // Sent at most once. Until here (a replace not yet chosen, another organization) the
    // sign-in is kept so it can still be stored. From here it is let go whatever the answer:
    // a PUT whose answer was lost may have been stored, and the service may since have renewed
    // the login, so sending this copy again could put back a refresh token already spent.
    let held = {
        let mut open = CODEX_SIGN_IN.lock().map_err(|_| codex_sign_in_gone())?;
        if !open.as_ref().is_some_and(|open| open.attempt_id == attempt_id) {
            return Err(codex_sign_in_gone());
        }
        open.take().ok_or_else(codex_sign_in_gone)?
    };
    let sign_in = held.login.sign_in().ok_or_else(codex_sign_in_gone)?;
    drop(held);
    match service.save_agent_login(authorization, AgentLoginProvider::Codex, AgentLoginKind::LoginDocument, sign_in.secret, sign_in.account.as_deref()) {
        Ok(stored) => Ok(CodexLoginStatus { status: "complete", credential: Some(stored), error_code: None }),
        Err(error) => Ok(CodexLoginStatus { status: "unconfirmed", credential: None, error_code: Some(error.code) }),
    }
}

/// Hold `login` as the open sign-in, as a start would.
/// Tests that use the one open sign-in take this first.
#[cfg(test)]
pub(crate) static CODEX_SIGN_IN_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
pub(crate) fn hold_codex_sign_in_for_test(attempt_id: &str, organization_id: &str, login: crate::codex_device_login::DeviceLogin) {
    hold_codex_sign_in_at_for_test(attempt_id, organization_id, "https://auth.openai.com/codex/device", login);
}

#[cfg(test)]
pub(crate) fn hold_codex_sign_in_at_for_test(attempt_id: &str, organization_id: &str, url: &str, login: crate::codex_device_login::DeviceLogin) {
    *CODEX_SIGN_IN.lock().unwrap() = Some(CodexSignIn { attempt_id: attempt_id.into(), organization_id: organization_id.into(), verification_url: url.into(), login });
}

#[cfg(test)]
pub(crate) fn codex_sign_in_held_for_test() -> bool {
    CODEX_SIGN_IN.lock().unwrap().is_some()
}

/// Cancel the sign-in: the CLI is stopped and its home wiped. Nothing was stored.
#[tauri::command]
pub fn cloud_agent_codex_login_cancel(attempt_id: String) -> Result<(), crate::cloud_workspaces::CloudWorkspaceClientError> {
    let mut open = CODEX_SIGN_IN.lock().map_err(|_| codex_sign_in_gone())?;
    if open.as_ref().is_some_and(|open| open.attempt_id == attempt_id) {
        open.take();
    }
    Ok(())
}

#[tauri::command]
pub async fn cloud_agent_login_remove(
    provider: crate::cloud_workspaces::AgentLoginProvider,
    context_revision: String,
    org_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.remove_agent_login(provider, context_revision, org_id.as_deref()))
}

// ------------------------------------------- personal model routes (PRO-18)

/// The caller's own model routes in an organization, with the template
/// catalog the service offers.
#[tauri::command]
pub async fn cloud_agent_routes(
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<serde_json::Value, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.agent_routes(org_id.as_deref()))
}

/// Save one of the caller's routes. In order: the request is checked
/// against the account, organization and catalog the page knew; only then
/// is a credential asked for, in a native secure dialog, and checked from
/// this Mac; it is saved when the check passed, could not reach the
/// endpoint's model list, or the member chose to save anyway.
#[tauri::command]
pub async fn cloud_agent_route_save(
    app: AppHandle,
    save: crate::cloud_workspaces::AgentRouteSave,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::AgentRouteSaved, crate::cloud_workspaces::CloudWorkspaceClientError> {
    use crate::cloud_workspaces::{AgentRouteSaved, CloudWorkspaceClientError, RequestRisk};
    static GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = GUARD.try_lock().map_err(|_| CloudWorkspaceClientError::local("cloud_provider_operation_in_progress", true))?;
    let save = std::sync::Arc::new(save);
    let service = state.cloud_workspaces.clone();
    let prepared = save.clone();
    let change = tauri::async_runtime::spawn_blocking(move || service.prepare_route_change(&prepared))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Read))??;
    let change = std::sync::Arc::new(change);
    let mut check = None;
    let credential = if save.enter_credential {
        let organization = dialog_name(state.account.organization_name(&change.organization_id), &change.organization_id);
        let agent = save.agent.label();
        let host = change.host().map(|host| dialog_text(&host)).unwrap_or_else(|| "your endpoint".into());
        let title = format!("{agent} endpoint credential");
        let text = crate::platform_profile::localize(&format!(
            "Enter the credential for {host} ({}). It is checked from this Mac, then sent to the account service, which encrypts it and hands it only to the cloud workspaces you create in organization {organization}, never to other members. It is not shown again.",
            dialog_text(&change.template.label)
        ));
        let unavailable = || CloudWorkspaceClientError::local("cloud_provider_secure_input_unavailable", false);
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let _ = sender.send(secure_prompt(&title, &text, "Credential"));
        })
        .map_err(|_| unavailable())?;
        let entered = tauri::async_runtime::spawn_blocking(move || receiver.recv()).await.map_err(|_| unavailable())?.map_err(|_| unavailable())?;
        let credential = entered.map_err(ProviderPromptError::client_error)?;
        let checking = change.clone();
        let (credential, checked) = tauri::async_runtime::spawn_blocking(move || {
            let checked = checking.check(&credential);
            (credential, checked)
        })
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Read))?;
        // Unverified is an endpoint without a model list: the workspace's own check decides.
        let blocks = checked.outcome == "failed" && !save.save_unchecked;
        check = Some(checked);
        if blocks {
            return Ok(AgentRouteSaved { saved: false, check, routes: None });
        }
        Some(credential)
    } else {
        None
    };
    let service = state.cloud_workspaces.clone();
    let routes = tauri::async_runtime::spawn_blocking(move || service.save_route(&change, &save, credential))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Mutation))??;
    Ok(AgentRouteSaved { saved: true, check, routes: Some(routes) })
}

/// Switch an agent back to the organization's login.
#[tauri::command]
pub async fn cloud_agent_route_remove(
    agent: crate::cloud_workspaces::AgentRouteAgent,
    context_revision: String,
    org_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<serde_json::Value, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.remove_agent_route(org_id.as_deref(), &context_revision, agent))
}

// ------------------------------------------- organization routes (PRO-310)

/// The organization's routes, set by owners and admins for everyone.
#[tauri::command]
pub async fn cloud_organization_routes(
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<serde_json::Value, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.organization_routes(org_id.as_deref()))
}

/// Add an organization route. In order: the request is checked (the key
/// is on, the caller manages the organization, the repository and the
/// template); only then is the credential asked for in a native secure
/// dialog and tested from this Mac; it is saved when the test passed,
/// could not read the endpoint's model list, or the owner chose to save
/// anyway. A failed test saves nothing.
#[tauri::command]
pub async fn cloud_organization_route_add(
    app: AppHandle,
    add: crate::cloud_workspaces::OrganizationRouteAdd,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::AgentRouteSaved, crate::cloud_workspaces::CloudWorkspaceClientError> {
    use crate::cloud_workspaces::{AgentRouteSaved, CloudWorkspaceClientError, RequestRisk};
    static GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = GUARD.try_lock().map_err(|_| CloudWorkspaceClientError::local("cloud_provider_operation_in_progress", true))?;
    let add = std::sync::Arc::new(add);
    let service = state.cloud_workspaces.clone();
    let prepared = add.clone();
    let change = tauri::async_runtime::spawn_blocking(move || service.prepare_organization_route(&prepared))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Read))??;
    let change = std::sync::Arc::new(change);
    let organization = dialog_name(state.account.organization_name(&change.organization_id), &change.organization_id);
    let agent = add.agent.label();
    let host = change.host().map(|host| dialog_text(&host)).unwrap_or_else(|| "the endpoint".into());
    let title = format!("{agent} custom provider credential");
    let text = crate::platform_profile::localize(&format!(
        "Enter the credential for {host} ({}). It is tested from this Mac, then sent to the account service, which encrypts it and hands it to {agent} in every cloud workspace on {} in organization {organization}. It is not shown again.",
        dialog_text(&change.template.label),
        dialog_text(add.repository.trim())
    ));
    let unavailable = || CloudWorkspaceClientError::local("cloud_provider_secure_input_unavailable", false);
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = sender.send(secure_prompt(&title, &text, "Credential"));
    })
    .map_err(|_| unavailable())?;
    let entered = tauri::async_runtime::spawn_blocking(move || receiver.recv()).await.map_err(|_| unavailable())?.map_err(|_| unavailable())?;
    let credential = entered.map_err(ProviderPromptError::client_error)?;
    let checking = change.clone();
    let (credential, checked) = tauri::async_runtime::spawn_blocking(move || {
        let checked = checking.check(&credential);
        (credential, checked)
    })
    .await
    .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Read))?;
    if checked.outcome == "failed" && !add.save_unchecked {
        return Ok(AgentRouteSaved { saved: false, check: Some(checked), routes: None });
    }
    let service = state.cloud_workspaces.clone();
    let routes = tauri::async_runtime::spawn_blocking(move || service.add_organization_route(&change, &add, credential))
        .await
        .map_err(|_| CloudWorkspaceClientError::task_failed(RequestRisk::Mutation))??;
    Ok(AgentRouteSaved { saved: true, check: Some(checked), routes: Some(routes) })
}

/// Remove an organization route: new sessions use each member's own login.
#[tauri::command]
pub async fn cloud_organization_route_remove(
    route_id: String,
    context_revision: String,
    org_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<serde_json::Value, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.remove_organization_route(org_id.as_deref(), &context_revision, &route_id))
}

#[tauri::command]
pub async fn cloud_provider_disconnect(
    provider: crate::cloud_workspaces::CloudWorkspaceProviderId,
    context_revision: String,
    disposition: crate::cloud_workspaces::DisconnectDisposition,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudProviderConnectionResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.disconnect_provider(provider, context_revision, disposition))
}

/// The organization's cloud teardown, or null when none was asked for.
#[tauri::command]
pub async fn cloud_teardown_status(
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<Option<crate::cloud_workspaces::CloudTeardown>, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.teardown_status(org_id.as_deref()))
}

/// How many workspaces a teardown of `organization_id` would take.
#[tauri::command]
pub async fn cloud_teardown_preview(
    organization_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudTeardownPreview, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.teardown_preview(&organization_id))
}

/// Archive or destroy every cloud workspace of `organization_id`. Only after
/// the person confirmed it: it cannot be undone. Refused, with nothing sent,
/// if that is no longer the active organization, the account context is not
/// the one the confirmation was given at, or the organization's workspaces
/// are no longer the ones `confirmed` counted.
#[tauri::command]
pub async fn cloud_teardown_request(
    organization_id: String,
    context_revision: String,
    disposition: crate::cloud_workspaces::TeardownDisposition,
    confirmed: crate::cloud_workspaces::ConfirmedTeardown,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudTeardown, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service
        .request_teardown(&organization_id, &context_revision, disposition, &confirmed))
}

#[tauri::command]
pub async fn cloud_provider_set_creation_enabled(
    provider: crate::cloud_workspaces::CloudWorkspaceProviderId,
    context_revision: String,
    enabled: bool,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudProviderSummary, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.set_provider_creation_enabled(provider, context_revision, enabled))
}

#[tauri::command]
pub async fn cloud_provider_revalidate(
    provider: crate::cloud_workspaces::CloudWorkspaceProviderId,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudProviderConnectionResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.revalidate_provider(provider, context_revision))
}

#[tauri::command]
pub async fn cloud_workspace_setup(
    provider: crate::cloud_workspaces::CloudWorkspaceProviderId,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSetup, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.setup(org_id.as_deref(), provider))
}

#[tauri::command]
pub async fn cloud_workspace_quote(
    input: crate::cloud_workspaces::CloudWorkspaceQuoteInput,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceQuote, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.quote(org_id.as_deref(), input))
}

#[tauri::command]
pub async fn cloud_workspace_create(
    input: crate::cloud_workspaces::CloudWorkspaceCreateInput,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Create, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.create(org_id.as_deref(), input))
}

#[tauri::command]
pub async fn cloud_workspace_preflight(
    repositories: Vec<crate::cloud_workspaces::CreateRepository>,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
    agent: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspacePreflight, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.preflight(org_id.as_deref(), repositories, agent))
}

#[tauri::command]
pub async fn cloud_workspace_repositories(
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::SelectedRepositories, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.selected_repositories(org_id.as_deref()))
}

#[tauri::command]
pub fn cloud_workspace_link_pending(state: tauri::State<'_, crate::AppState>) -> Option<crate::desktop_links::WorkspaceLink> {
    state.cloud_workspaces.pending_link()
}

#[tauri::command]
pub fn cloud_workspace_link_clear(link: crate::desktop_links::WorkspaceLink, state: tauri::State<'_, crate::AppState>) {
    state.cloud_workspaces.clear_pending_link(&link);
}

#[tauri::command]
pub async fn cloud_workspace_link_resolve(
    link: crate::desktop_links::WorkspaceLink,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::ResolvedWorkspaceLink, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.resolve_link(&link))
}

#[tauri::command]
pub async fn cloud_workspaces(
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceList, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.workspaces(org_id.as_deref()))
}

#[tauri::command]
pub async fn cloud_catalog_feed(
    state: tauri::State<'_, crate::AppState>,
    cursor: Option<String>,
) -> Result<crate::cloud_workspaces::CloudCatalogFeed, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.catalog_feed(cursor.as_deref()))
}

#[tauri::command]
pub fn phase2_desktop_contracts_available(state: tauri::State<'_, crate::AppState>) -> bool {
    state.cloud_workspaces.phase2_contracts_available()
}

// Internal PRO-137 transport only. Native validation and activation hold precede HTTP.
#[tauri::command]
pub async fn cloud_workspace_follow_put(org_id: String, workspace_id: String, input: serde_json::Value, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::WorkspaceFollowingResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.workspace_follow(&org_id, &workspace_id, true, input))
}

#[tauri::command]
pub async fn cloud_workspace_follow_delete(org_id: String, workspace_id: String, input: serde_json::Value, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::WorkspaceFollowingResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.workspace_follow(&org_id, &workspace_id, false, input))
}

#[tauri::command]
pub async fn cloud_workspace_reassign(org_id: String, workspace_id: String, input: serde_json::Value, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::WorkspaceReassignResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.workspace_reassign(&org_id, &workspace_id, input))
}

#[tauri::command]
pub async fn cloud_workspace_mentions(org_id: String, workspace_id: String, input: serde_json::Value, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::WorkspaceMentionsResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.workspace_mentions(&org_id, &workspace_id, input))
}

// Team artifacts (PRO-158).
#[tauri::command]
pub async fn team_artifacts_list(org_id: String, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::TeamArtifactList, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.team_artifacts(&org_id))
}

#[tauri::command]
pub async fn team_artifact_get(org_id: String, artifact_id: String, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::TeamArtifactDetail, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.team_artifact(&org_id, &artifact_id))
}

#[tauri::command]
pub async fn team_artifact_content(org_id: String, artifact_id: String, version: u32, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::TeamArtifactContent, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.team_artifact_content(&org_id, &artifact_id, version))
}

#[tauri::command]
pub async fn team_artifact_publish(org_id: String, input: crate::cloud_workspaces::TeamArtifactPublishInput, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::TeamArtifactPublished, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.publish_team_artifact(&org_id, input))
}

#[tauri::command]
pub async fn team_artifact_delete(org_id: String, artifact_id: String, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::TeamArtifactDeleted, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.delete_team_artifact(&org_id, &artifact_id))
}

#[tauri::command]
pub async fn team_artifact_version_delete(org_id: String, artifact_id: String, version: u32, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::TeamArtifactVersionDeleted, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.delete_team_artifact_version(&org_id, &artifact_id, version))
}

/// The file the person picks for Publish… (PRO-158). The picker is opened
/// here, so the window learns only the file chosen: its name and its text,
/// refused past the team artifact cap. `None` when nothing was picked.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamArtifactPickedFile {
    name: String,
    content: Option<String>,
    refused: Option<&'static str>,
}

#[tauri::command]
pub async fn team_artifact_pick_file(app: tauri::AppHandle, org_id: String, state: tauri::State<'_, crate::AppState>) -> Result<Option<TeamArtifactPickedFile>, String> {
    use std::io::Read;
    use tauri_plugin_dialog::DialogExt;
    // Nothing is picked or read for an organization without team artifacts.
    let service = state.cloud_workspaces.clone();
    let ready = tauri::async_runtime::spawn_blocking(move || service.team_artifacts_ready(&org_id)).await;
    if !matches!(ready, Ok(Ok(()))) { return Err("team_artifacts_unavailable".to_string()); }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(picked) = app.dialog().file().add_filter("Pages and notes", &["md", "markdown", "html", "htm", "txt"]).blocking_pick_file() else {
            return Ok(None);
        };
        let path = picked.into_path().map_err(|_| "unreadable".to_string())?;
        let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        let limit = crate::cloud_workspaces::TEAM_ARTIFACT_CONTENT_BYTES;
        let mut bytes = Vec::new();
        let read = std::fs::File::open(&path).and_then(|file| file.take(limit as u64 + 1).read_to_end(&mut bytes));
        let (content, refused) = match read {
            Err(_) => (None, Some("unreadable")),
            Ok(_) if bytes.len() > limit => (None, Some("too_large")),
            Ok(_) => match String::from_utf8(bytes) {
                Ok(text) => (Some(text), None),
                Err(_) => (None, Some("not_text")),
            },
        };
        Ok(Some(TeamArtifactPickedFile { name, content, refused }))
    }).await.map_err(|_| "unreadable".to_string())?
}

/// PRO-154: shared model slots, organization snippets and action prompts.
#[tauri::command]
pub async fn shared_setups(org_id: String, op: crate::cloud_workspaces::SharedSetupsOp, state: tauri::State<'_, crate::AppState>) -> Result<serde_json::Value, crate::cloud_workspaces::CloudWorkspaceClientError> {
    let risk = op.risk();
    cloud_command!(state, risk, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.shared_setups(&org_id, op))
}

/// PRO-241: the organization's current announcement for this build.
#[tauri::command]
pub async fn announcements_current(org_id: String, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::CurrentAnnouncement, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.current_announcement(&org_id))
}

#[tauri::command]
pub async fn nudge_preference(org_id: String, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::NudgePreference, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.nudge_preference(&org_id))
}

#[tauri::command]
pub async fn nudge_preference_set(org_id: String, enabled: bool, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::NudgePreference, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.set_nudge_preference(&org_id, enabled))
}

#[tauri::command]
pub async fn nudge_send(org_id: String, input: crate::cloud_workspaces::WorkspaceNudgeInput, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::NudgeReceipt, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.send_nudge(&org_id, input))
}

// Internal transport surface only; the service holds production activation.
#[tauri::command]
pub async fn desktop_presence_put(org_id: String, input: serde_json::Value, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::PresencePutResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.presence_put(&org_id, input))
}

#[tauri::command]
pub async fn desktop_presence_read(org_id: String, input: serde_json::Value, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::PresenceReadResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.presence_read(&org_id, input))
}

#[tauri::command]
pub async fn desktop_inbox(after: String, wait_ms: u32, state: tauri::State<'_, crate::AppState>) -> Result<crate::desktop_inbox::InboxPage, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.inbox(&after, wait_ms))
}

#[tauri::command]
pub async fn desktop_inbox_stream(after: String, last_event_id: Option<String>, state: tauri::State<'_, crate::AppState>) -> Result<crate::desktop_inbox::InboxStreamPage, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.inbox_stream(&after, last_event_id.as_deref()))
}

#[tauri::command]
pub async fn desktop_inbox_receipts(event_ids: Vec<String>, state: tauri::State<'_, crate::AppState>) -> Result<crate::desktop_inbox::InboxReceipt, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.inbox_receipts(event_ids))
}

#[tauri::command]
pub async fn cloud_workspace_read_marker(org_id: String, workspace_id: String, session_id: Option<String>, read_at: String, state: tauri::State<'_, crate::AppState>) -> Result<crate::desktop_inbox::ReadMarker, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.read_marker(&org_id, &workspace_id, session_id, read_at))
}

#[tauri::command]
pub async fn cloud_workspace_restart(workspace_id: String, org_id: Option<String>, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.restart(org_id.as_deref(), &workspace_id))
}

#[tauri::command]
pub async fn cloud_workspace_details(workspace_id: String, org_id: Option<String>, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::CloudWorkspaceDetailsResponse, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.details(org_id.as_deref(), &workspace_id))
}

#[tauri::command]
pub async fn cloud_workspace_agent_browser(workspace_id: String, org_id: Option<String>, enabled: Option<bool>, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::AgentBrowserState, crate::cloud_workspaces::CloudWorkspaceClientError> {
    let risk = if enabled.is_some() { crate::cloud_workspaces::RequestRisk::Mutation } else { crate::cloud_workspaces::RequestRisk::Read };
    cloud_command!(state, risk, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.agent_browser(org_id.as_deref(), &workspace_id, enabled))
}

#[tauri::command]
pub async fn organization_billing(org_id: String, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::OrganizationBilling, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.organization_billing(&org_id))
}

#[tauri::command]
pub async fn organization_billing_portal(org_id: String, view: crate::cloud_workspaces::BillingView, state: tauri::State<'_, crate::AppState>) -> Result<String, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.organization_billing_portal(&org_id, view))
}

#[tauri::command]
pub async fn cloud_workspace_precreate_usage(org_id: String, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::CloudPrecreateUsage, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.precreate_usage(&org_id))
}

#[tauri::command]
pub async fn cloud_workspace_start_progress(workspace_id: String, operation_id: String, org_id: String, state: tauri::State<'_, crate::AppState>) -> Result<crate::cloud_workspaces::CloudStartProgress, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.start_progress(&org_id, &workspace_id, &operation_id))
}

async fn cloud_workspace_lifecycle(
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
    workspace_id: String,
    action: crate::cloud_workspaces::OperationAction,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.lifecycle(org_id.as_deref(), &workspace_id, action))
}

#[tauri::command]
pub async fn cloud_workspace_suspend(
    workspace_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_workspace_lifecycle(state, org_id, workspace_id, crate::cloud_workspaces::OperationAction::Suspend).await
}

#[tauri::command]
pub async fn cloud_workspace_resume(
    workspace_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_workspace_lifecycle(state, org_id, workspace_id, crate::cloud_workspaces::OperationAction::Resume).await
}

#[tauri::command]
pub async fn cloud_workspace_release(
    workspace_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_workspace_lifecycle(state, org_id, workspace_id, crate::cloud_workspaces::OperationAction::Delete).await
}

/// Archive (30-day trash) or permanently delete; `force` only after the
/// person confirmed stopping running agent work.
#[tauri::command]
pub async fn cloud_workspace_archive(
    workspace_id: String,
    force: bool,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
    retention_days: Option<u32>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service
        .archive(org_id.as_deref(), &workspace_id, force, retention_days))
}

#[tauri::command]
pub async fn cloud_workspace_delete(
    workspace_id: String,
    force: bool,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service
        .lifecycle_with(org_id.as_deref(), &workspace_id, crate::cloud_workspaces::OperationAction::Delete, force))
}

#[tauri::command]
pub async fn cloud_workspace_unarchive(
    workspace_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.unarchive(org_id.as_deref(), &workspace_id))
}

#[tauri::command]
pub async fn cloud_workspace_disposition(
    workspace_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceDisposition, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.disposition(org_id.as_deref(), &workspace_id))
}

/// Who a cloud workspace is shared with, and the caller's own standing (PRO-30).
#[tauri::command]
pub async fn cloud_workspace_shares(
    workspace_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
    context_revision: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceShares, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.shares(org_id.as_deref(), &workspace_id, context_revision.as_deref()))
}

#[tauri::command]
pub async fn cloud_workspace_groups(
    org_id: String,
    query: String,
    cursor: Option<String>,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudGroupPage, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.workspace_groups(&org_id, &query, cursor.as_deref(), &context_revision))
}

#[tauri::command]
pub async fn cloud_workspace_shares_apply(
    workspace_id: String,
    org_id: String,
    request: crate::cloud_workspaces::CloudAccessApply,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudAccessApplied, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.apply_shares(&org_id, &workspace_id, request, &context_revision))
}

#[tauri::command]
pub async fn cloud_workspace_general_access_put(
    workspace_id: String,
    org_id: Option<String>,
    access_revision: String,
    general_access: crate::cloud_workspaces::GeneralAccess,
    context_revision: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::GeneralAccessChange, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>|
        service.general_access_put(org_id.as_deref(), &workspace_id, &access_revision, general_access, &context_revision))
}

#[tauri::command]
pub async fn cloud_workspace_share_put(
    workspace_id: String,
    user_id: String,
    role: crate::cloud_workspaces::ShareRole,
    can_approve: bool,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
    context_revision: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceShareChange, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service
        .share_put_in_context(org_id.as_deref(), &workspace_id, &user_id, role, can_approve, context_revision.as_deref()))
}

#[tauri::command]
pub async fn cloud_workspace_share_revoke(
    workspace_id: String,
    user_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceShareChange, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service
        .share_revoke(org_id.as_deref(), &workspace_id, &user_id))
}

#[tauri::command]
pub async fn cloud_workspace_preview_links(
    workspace_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspacePreviewLinks, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.preview_links(org_id.as_deref(), &workspace_id))
}

#[tauri::command]
pub async fn cloud_workspace_preview_link_create(
    workspace_id: String,
    port: u16,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspacePreviewLink, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.create_preview_link(org_id.as_deref(), &workspace_id, port))
}

#[tauri::command]
pub async fn cloud_workspace_preview_link_revoke(
    workspace_id: String,
    port: u16,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspacePreviewLinkRevoked, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.revoke_preview_link(org_id.as_deref(), &workspace_id, port))
}

/// The organization's scheduled cloud tasks, or one workspace's (PRO-37).
#[tauri::command]
pub async fn cloud_schedules(
    workspace_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudSchedules, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedules(org_id.as_deref(), workspace_id.as_deref()))
}

#[tauri::command]
pub async fn cloud_schedule(
    schedule_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudScheduleDetail, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule(org_id.as_deref(), &schedule_id))
}

/// What a schedule would cost, before it is saved. Writes nothing.
#[tauri::command]
pub async fn cloud_schedule_estimate(
    input: crate::cloud_workspaces::CloudScheduleEstimateInput,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudScheduleQuote, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule_estimate(org_id.as_deref(), &input))
}

#[tauri::command]
pub async fn cloud_schedule_create(
    input: crate::cloud_workspaces::CloudScheduleCreateInput,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudScheduleWriteResult, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule_create(org_id.as_deref(), &input))
}

#[tauri::command]
pub async fn cloud_schedule_webhook_rotate(
    schedule_id: String,
    org_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudScheduleWriteResult, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule_webhook_rotate(Some(&org_id), &schedule_id))
}

/// Pause a scheduled task (`active: false`) or resume a paused one.
#[tauri::command]
pub async fn cloud_schedule_set_active(
    schedule_id: String,
    active: bool,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudSchedule, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule_set_active(org_id.as_deref(), &schedule_id, active))
}

#[tauri::command]
pub async fn cloud_schedule_edit(
    org_id: String,
    schedule_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudScheduleEdit, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule_edit(&org_id, &schedule_id))
}

#[tauri::command]
pub async fn cloud_schedule_patch(
    org_id: String,
    schedule_id: String,
    expected_updated_at: u64,
    confirm_provider_spend: bool,
    input: crate::cloud_workspaces::CloudScheduleCreateInput,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudSchedule, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule_patch(&org_id, &schedule_id, expected_updated_at, confirm_provider_spend, &input))
}

#[tauri::command]
pub async fn cloud_schedule_run_now(
    org_id: String,
    schedule_id: String,
    confirm_provider_spend: bool,
    idempotency_key: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudScheduleRunNow, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule_run_now(&org_id, &schedule_id, confirm_provider_spend, &idempotency_key))
}

#[tauri::command]
pub async fn cloud_schedule_delete(
    schedule_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<(), crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule_delete(org_id.as_deref(), &schedule_id))
}

/// Pause every active scheduled task of the organization.
#[tauri::command]
pub async fn cloud_schedules_pause_all(
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudSchedulesPaused, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedules_pause_all(org_id.as_deref()))
}

/// Stop one ticket's run of a cloud automation.
#[tauri::command]
pub async fn cloud_schedule_run_stop(
    org_id: String,
    schedule_id: String,
    run_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudScheduleRun, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule_run_stop(&org_id, &schedule_id, &run_id))
}

/// Start a queued ticket's run now. It starts billed compute, which the person confirmed.
#[tauri::command]
pub async fn cloud_schedule_run_start_now(
    org_id: String,
    schedule_id: String,
    run_id: String,
    confirm_provider_spend: bool,
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::cloud_workspaces::CloudScheduleRun, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.schedule_run_start_now(&org_id, &schedule_id, &run_id, confirm_provider_spend))
}

/// Switch who may see a cloud workspace: `organization` so it can be shared,
/// `private` to hide it again (the server revokes every share with it).
#[tauri::command]
pub async fn cloud_workspace_set_access(
    workspace_id: String,
    access_mode: crate::cloud_workspaces::WorkspaceAccessMode,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
    context_revision: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspace, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service
        .set_access(org_id.as_deref(), &workspace_id, access_mode, context_revision.as_deref()))
}

#[tauri::command]
pub async fn cloud_workspace_idle_suspend(
    workspace_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::WorkspaceIdleSuspend, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service
        .idle_suspend(org_id.as_deref(), &workspace_id))
}

#[tauri::command]
pub async fn cloud_workspace_set_idle_suspend(
    workspace_id: String,
    idle_suspend_minutes: i64,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspace, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service
        .set_idle_suspend(org_id.as_deref(), &workspace_id, idle_suspend_minutes))
}

#[tauri::command]
pub async fn cloud_workspace_operation(
    operation_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Read, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.operation(org_id.as_deref(), &operation_id))
}

#[tauri::command]
pub async fn cloud_workspace_operation_cancel(
    operation_id: String,
    state: tauri::State<'_, crate::AppState>,
    org_id: Option<String>,
) -> Result<crate::cloud_workspaces::CloudWorkspaceSnapshot, crate::cloud_workspaces::CloudWorkspaceClientError> {
    cloud_command!(state, crate::cloud_workspaces::RequestRisk::Mutation, move |service: std::sync::Arc<crate::cloud_workspaces::CloudWorkspaceService>| service.cancel_operation(org_id.as_deref(), &operation_id))
}

/// Off the main thread: an expired pairing removes its device token from the Keychain.
#[tauri::command]
pub async fn pairing_status(state: tauri::State<'_, crate::AppState>) -> CmdResult<crate::pairing::PairingStatus> {
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.status()).await.map_err(err)
}

#[tauri::command]
pub async fn pairing_retry_relay(state: tauri::State<'_, crate::AppState>) -> CmdResult<crate::pairing::PairingStatus> {
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.retry_relay()).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn pairing_generate(
    window: tauri::WebviewWindow,
    connection_mode: Option<crate::pairing::PairingConnectionMode>,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::pairing::PairingStatus> {
    require_main_window(&window)?;
    state
        .pairing
        .clone()
        .generate_pairing(connection_mode.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn pairing_revoke(
    window: tauri::WebviewWindow,
    device_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::pairing::PairingStatus> {
    require_main_window(&window)?;
    state.pairing.revoke_device(&device_id).await.map_err(err)
}

/// The person approved the phone waiting with `request_id` (PRO-314).
#[tauri::command]
pub async fn pairing_approve(
    window: tauri::WebviewWindow,
    request_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::pairing::PairingStatus> {
    require_main_window(&window)?;
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.approve_pairing(&request_id)).await.map_err(err)?.map_err(err)
}

/// Off the main thread: declining removes the device token from the Keychain.
#[tauri::command]
pub async fn pairing_decline(
    window: tauri::WebviewWindow,
    request_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::pairing::PairingStatus> {
    require_main_window(&window)?;
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.decline_pairing(&request_id)).await.map_err(err)?.map_err(err)
}

/// End a phone's connections and keep its pairing.
#[tauri::command]
pub async fn pairing_disconnect(
    window: tauri::WebviewWindow,
    device_id: String,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::pairing::PairingStatus> {
    require_main_window(&window)?;
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.disconnect_device(&device_id)).await.map_err(err)?.map_err(err)
}

/// Keep this Mac awake while a phone is connected.
#[tauri::command]
pub async fn pairing_set_keep_awake(
    window: tauri::WebviewWindow,
    enabled: bool,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::pairing::PairingStatus> {
    require_main_window(&window)?;
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.set_keep_awake(enabled)).await.map_err(err)?.map_err(err)
}

/// Allow or disallow paired phones controlling this Mac (PRO-303).
#[tauri::command]
pub async fn pairing_set_remote_control(
    window: tauri::WebviewWindow,
    enabled: bool,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::pairing::PairingStatus> {
    require_main_window(&window)?;
    state.pairing.set_remote_control(enabled).await.map_err(err)
}

/// Default for "Guests may approve permissions" when sharing a session (PRO-303).
#[tauri::command]
pub async fn pairing_set_guests_may_approve(
    window: tauri::WebviewWindow,
    enabled: bool,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::pairing::PairingStatus> {
    require_main_window(&window)?;
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.set_guests_may_approve_permissions(enabled))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Automatically approve mobile devices signed in to the same TerminalX account.
#[tauri::command]
pub async fn pairing_set_auto_approve_account_devices(
    window: tauri::WebviewWindow,
    enabled: bool,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::pairing::PairingStatus> {
    require_main_window(&window)?;
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.set_auto_approve_account_devices(enabled))
        .await
        .map_err(err)?
        .map_err(err)
}

/// This Mac's name as the user's other devices show it (#686).
#[tauri::command]
pub async fn machine_name(state: tauri::State<'_, crate::AppState>) -> CmdResult<crate::pairing::MachineName> {
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.machine_name()).await.map_err(err)
}

/// Name this Mac, or with no name let it follow the computer's own again.
/// Work status sent from here carries the new name straight away.
#[tauri::command]
pub async fn set_machine_name(
    window: tauri::WebviewWindow,
    name: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> CmdResult<crate::pairing::MachineName> {
    require_main_window(&window)?;
    let named = state.pairing.set_host_name(name.as_deref()).await.map_err(err)?;
    state.work_claims.nudge();
    Ok(named)
}

// ------------------------------------------------------------------ projects

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsResponse {
    pub projects: Vec<Project>,
    pub last_selected: Option<String>,
}

#[tauri::command]
pub async fn list_projects() -> CmdResult<ProjectsResponse> {
    tauri::async_runtime::spawn_blocking(|| {
        let (projects, last_selected) = projects::list().map_err(err)?;
        let projects: Vec<Project> = projects.into_iter().map(projects::shown).collect();
        Ok(ProjectsResponse { projects, last_selected })
    })
    .await
    .map_err(err)?
}

/// Preview effective copy patterns, including unsaved edits. No file contents leave Rust.
#[tauri::command]
pub async fn repository_files_preview(path: String, patterns: Option<Vec<String>>, snapshot: Option<String>) -> CmdResult<crate::worktree_files::Preview> {
    tauri::async_runtime::spawn_blocking(move || crate::worktree_files::preview(Path::new(&path), patterns.as_deref(), snapshot.as_deref()).map_err(err))
        .await.map_err(err)?
}

/// The repository's folders at the primary checkout's HEAD, with descriptions
/// and, with `measure`, sizes, for choosing a sparse checkout (PRO-307).
#[tauri::command]
pub async fn repository_folders(path: String, measure: bool) -> CmdResult<crate::sparse_checkout::RepositoryFolders> {
    tauri::async_runtime::spawn_blocking(move || crate::sparse_checkout::folders(Path::new(&path), measure).map_err(err))
        .await.map_err(err)?
}

/// The project list changed: a window that did not make the change reads it again.
pub(crate) const PROJECTS_CHANGED_EVENT: &str = "projects_changed";

#[tauri::command]
pub async fn add_project(app: AppHandle, window: tauri::WebviewWindow, path: String) -> CmdResult<Project> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let project = projects::add(&path).map_err(err)?;
        let _ = app.emit(PROJECTS_CHANGED_EVENT, &());
        Ok(projects::shown(project))
    })
    .await
    .map_err(err)?
}

/// The folder the sidebar's New chat runs in: a plain directory in the store,
/// so a chat needs no project of the user's and no worktree.
#[tauri::command]
pub async fn chats_dir() -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(|| {
        let dir = store::ensure_dir(store::root().map_err(err)?.join("Chats")).map_err(err)?;
        // Its agents are told to start a branch as a worktree, not in the reader's checkout.
        if let Err(error) = crate::chat_link::ensure_instructions(&dir) {
            log::warn!("write the chats' agent note: {error:#}");
        }
        // Canonical, as a session's project path is, so the sidebar can match them.
        Ok(crate::paths::canonicalize(&dir).unwrap_or(dir).to_string_lossy().into_owned())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn remove_project(app: AppHandle, window: tauri::WebviewWindow, path: String) -> CmdResult<()> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        projects::remove(&path).map_err(err)?;
        let _ = app.emit(PROJECTS_CHANGED_EVENT, &());
        Ok(())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn select_project(path: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || projects::set_last_selected(&path).map_err(err))
        .await
        .map_err(err)?
}

/// The event a running local clone reports its progress on.
pub const PROJECT_CLONE_PROGRESS_EVENT: &str = "project_clone_progress";

type StartResult<T> = Result<T, crate::project_start::Failure>;

fn start_failure(error: impl std::fmt::Display) -> crate::project_start::Failure {
    crate::project_start::Failure { code: crate::project_start::FAILED, message: error.to_string() }
}

/// The reader's GitHub repositories through `gh`, or why there is no list.
#[tauri::command]
pub async fn github_repositories() -> CmdResult<crate::project_start::GithubRepositories> {
    github_work(crate::project_start::github_repositories).await.map_err(err)
}

/// Clone a repository under `parent`. Resolves when the clone is whole (or
/// was already there); `id` names it for progress events and for canceling.
#[tauri::command]
pub async fn project_clone(app: AppHandle, window: tauri::WebviewWindow, id: String, source: String, parent: String) -> StartResult<crate::project_start::CloneOutcome> {
    require_main_window(&window).map_err(start_failure)?;
    crate::project_start::clone_queued(id, source, parent, move |progress| {
        let _ = app.emit(PROJECT_CLONE_PROGRESS_EVENT, &progress);
    }).await
}

#[tauri::command]
pub fn project_clone_cancel(id: String) {
    crate::project_start::cancel_clone(&id);
}

#[tauri::command]
pub async fn project_start_defaults(parent: Option<String>) -> CmdResult<crate::project_start::StartDefaults> {
    tauri::async_runtime::spawn_blocking(move || crate::project_start::defaults(parent.as_deref()))
        .await
        .map_err(err)
}

/// The start screen's "Found on this computer": repositories Claude Code and
/// Codex record that are not projects yet. Read-only; see `found_projects`.
#[tauri::command]
pub async fn projects_found() -> CmdResult<Vec<crate::found_projects::FoundProject>> {
    tauri::async_runtime::spawn_blocking(crate::found_projects::found).await.map_err(err)
}

/// "Create a project": a new Git repository at `parent/name` holding `template`'s
/// files in one first commit on `main`, returned as a path to add.
#[tauri::command]
pub async fn project_create(window: tauri::WebviewWindow, parent: String, name: String, template: String) -> StartResult<String> {
    require_main_window(&window).map_err(start_failure)?;
    tauri::async_runtime::spawn_blocking(move || crate::project_start::create_project(&parent, &name, &template)).await.map_err(start_failure)?
}

/// The templates a project can start from: the built-in ones, then the reader's own.
#[tauri::command]
pub async fn project_templates() -> StartResult<Vec<crate::project_templates::TemplateInfo>> {
    tauri::async_runtime::spawn_blocking(crate::project_templates::list)
        .await
        .map_err(start_failure)?
}

/// Keep the folder at `path` as a template for new projects.
#[tauri::command]
pub async fn project_template_add(window: tauri::WebviewWindow, path: String) -> StartResult<crate::project_templates::TemplateInfo> {
    require_main_window(&window).map_err(start_failure)?;
    tauri::async_runtime::spawn_blocking(move || crate::project_templates::add(&path)).await.map_err(start_failure)?
}

/// Forget a template the reader added; its folder is left as it is.
#[tauri::command]
pub async fn project_template_remove(window: tauri::WebviewWindow, id: String) -> StartResult<()> {
    require_main_window(&window).map_err(start_failure)?;
    tauri::async_runtime::spawn_blocking(move || crate::project_templates::remove(&id))
        .await
        .map_err(start_failure)?
}

// ------------------------------------------------------------------ sessions

#[tauri::command]
pub async fn list_sessions(app: tauri::AppHandle) -> CmdResult<Vec<SessionEntry>> {
    tauri::async_runtime::spawn_blocking(move || {
        store::message_activity::backfill(std::sync::Arc::new(app));
        crate::session_ops::backfill_checkout_identities();
        let sessions = index::load().map_err(err)?;
        // Backfill unnamed conversation titles asynchronously off the UI thread (P-17).
        store::conversation_titles::spawn_backfill_if_needed(&sessions);
        Ok(sessions)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn session_row_statuses(state: State<'_, AppState>, ids: Vec<String>) -> CmdResult<serde_json::Value> {
    let sessions = state.sessions().map_err(err)?;
    github_work(move || sessions.row_statuses(ids).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn read_background_task_output(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: Option<String>,
    task_id: String,
    output_file: Option<String>,
    offset: Option<u64>,
) -> CmdResult<crate::background_tasks::BackgroundTaskOutput> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        sessions
            .read_background_task_output(&session_id, tab_id.as_deref(), &task_id, output_file.as_deref(), offset.unwrap_or(0))
            .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn kill_background_task(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: Option<String>,
    task_id: String,
    label: Option<String>,
    command: Option<String>,
    cwd: Option<String>,
    output_file: Option<String>,
    output: Option<String>,
    kind: Option<String>,
) -> CmdResult<crate::background_tasks::KillBackgroundTaskResult> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        sessions
            .kill_background_task(crate::background_tasks::KillBackgroundTaskRequest {
                session_id: &session_id,
                tab_id: tab_id.as_deref(),
                task_id: &task_id,
                label: label.as_deref(),
                command: command.as_deref(),
                cwd: cwd.as_deref(),
                output_file: output_file.as_deref(),
                output: output.as_deref(),
                kind: kind.as_deref(),
            })
            .map_err(err)
    })
    .await
    .map_err(err)?
}

/// Personal local section metadata, read independently of agent processes.
#[tauri::command]
pub async fn local_sections() -> CmdResult<index::local_sections::SectionState> {
    tauri::async_runtime::spawn_blocking(|| index::local_sections::load().map_err(err)).await.map_err(err)?
}

fn require_portfolio_cmd_enabled() -> CmdResult<()> {
    if !store::settings::portfolio_enabled_fresh().unwrap_or(false) {
        return Err("Portfolio & workstreams is turned off in Settings → Experimental.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn edit_local_section(
    app: AppHandle,
    window: tauri::WebviewWindow,
    edit: index::local_sections::SectionEdit,
) -> CmdResult<index::local_sections::SectionState> {
    let is_main_window = window.label() == "main";
    tauri::async_runtime::spawn_blocking(move || {
        let is_role_edit = matches!(
            edit,
            index::local_sections::SectionEdit::SetManagers { .. }
                | index::local_sections::SectionEdit::AddManager { .. }
                | index::local_sections::SectionEdit::RemoveManager { .. }
                | index::local_sections::SectionEdit::Revert { .. }
        );
        let has_remote_session_ids = match &edit {
            index::local_sections::SectionEdit::Create { session_ids, .. }
            | index::local_sections::SectionEdit::Move { session_ids, .. } => {
                session_ids.iter().any(|id| index::local_sections::is_remote_session_key(id))
            }
            _ => false,
        };
        let is_portfolio_edit = is_role_edit
            || has_remote_session_ids
            || matches!(
                edit,
                index::local_sections::SectionEdit::SetPriority { .. }
                    | index::local_sections::SectionEdit::SetState { .. }
                    | index::local_sections::SectionEdit::SetCompact { .. }
                    | index::local_sections::SectionEdit::SetQuotaShare { .. }
            );
        let saved = index::local_sections::edit_checked(edit, || {
            if is_role_edit && !is_main_window {
                anyhow::bail!("Workstream manager assignments and global reverts may only be run from the main window.");
            }
            if is_portfolio_edit && !store::settings::portfolio_enabled_fresh().unwrap_or(false) {
                anyhow::bail!("Portfolio & workstreams is turned off in Settings → Experimental.");
            }
            Ok(())
        })
        .map_err(err)?;
        let _ = app.emit("local_sections_changed", &saved);
        Ok(saved)
    }).await.map_err(err)?
}

// ---------------------------------------------------------------- workstreams

#[tauri::command]
pub async fn workstreams_reports_get() -> CmdResult<store::workstreams::WorkstreamReportsState> {
    tauri::async_runtime::spawn_blocking(|| {
        require_portfolio_cmd_enabled()?;
        let mut state = store::workstreams::load_reports().map_err(err)?;
        if let Some(ref pm_id) = state.portfolio_manager_session_id {
            if index::get(pm_id).is_ok_and(|entry| entry.archived) {
                state.portfolio_manager_session_id = None;
            }
        }
        Ok(state)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn workstreams_report_publish(
    app: AppHandle,
    input: store::workstreams::PublishReportInput,
) -> CmdResult<store::workstreams::WorkstreamReport> {
    tauri::async_runtime::spawn_blocking(move || {
        let saved = store::workstreams::publish_report_authorized::<anyhow::Error, _>(input, |_| {
            if !store::settings::portfolio_enabled_fresh().unwrap_or(false) {
                anyhow::bail!("Portfolio & workstreams is turned off in Settings → Experimental.");
            }
            Ok((None, None))
        })
        .map_err(err)?;
        let _ = app.emit(
            "workstreams_changed",
            &serde_json::json!({ "kind": "report_published", "sectionId": saved.section_id }),
        );
        Ok(saved)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn workstreams_changelog_list(
    query: Option<store::workstreams::ChangelogQuery>,
) -> CmdResult<store::workstreams::ChangelogPage> {
    tauri::async_runtime::spawn_blocking(move || {
        require_portfolio_cmd_enabled()?;
        store::workstreams::list_changelog(query.unwrap_or_default()).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn workstreams_changelog_append(
    app: AppHandle,
    input: store::workstreams::AppendChangelogInput,
) -> CmdResult<store::workstreams::ChangelogEntry> {
    tauri::async_runtime::spawn_blocking(move || {
        let entry = store::workstreams::append_changelog_authorized::<anyhow::Error, _>(input, |_| {
            if !store::settings::portfolio_enabled_fresh().unwrap_or(false) {
                anyhow::bail!("Portfolio & workstreams is turned off in Settings → Experimental.");
            }
            Ok((None, None))
        })
        .map_err(err)?;
        let _ = app.emit(
            "workstreams_changed",
            &serde_json::json!({ "kind": "changelog_appended", "sectionId": entry.section_id }),
        );
        Ok(entry)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn workstreams_portfolio_manager_set(
    app: AppHandle,
    window: tauri::WebviewWindow,
    session_id: Option<String>,
    only_if_no_live_manager: Option<bool>,
) -> CmdResult<store::workstreams::WorkstreamReportsState> {
    let is_main_window = window.label() == "main";
    tauri::async_runtime::spawn_blocking(move || {
        let saved = store::workstreams::set_portfolio_manager_cas_authorized::<anyhow::Error, _>(
            session_id,
            only_if_no_live_manager.unwrap_or(false),
            || {
                if !is_main_window {
                    anyhow::bail!("Portfolio Manager designation may only be changed from the main window.");
                }
                if !store::settings::portfolio_enabled_fresh().unwrap_or(false) {
                    anyhow::bail!("Portfolio & workstreams is turned off in Settings → Experimental.");
                }
                Ok(())
            },
        )
        .map_err(err)?;
        let _ = app.emit(
            "workstreams_changed",
            &serde_json::json!({ "kind": "portfolio_manager_set" }),
        );
        Ok(saved)
    })
    .await
    .map_err(err)?
}

// ---------------------------------------------------------------- automations

// Every command that asks the local runtime is a socket round trip that waits
// for the runtime's answer, so none of them runs on the main thread: a runtime
// that stops answering must not freeze the window with it (#661).

#[tauri::command]
pub async fn automations_list(state: State<'_, AppState>) -> CmdResult<Vec<crate::automations::Automation>> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.automations().map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn automation_runs(state: State<'_, AppState>, automation_id: String) -> CmdResult<Vec<crate::automations::AutomationRun>> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.automation_runs(&automation_id).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn automation_issue_states(state: State<'_, AppState>) -> CmdResult<Vec<crate::automations::AutomationIssueState>> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.automation_issues().map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn automation_issue_preview(project_path: String, repo: String, query: String) -> CmdResult<Vec<crate::issues::Issue>> {
    github_work(move || crate::issues::github_search(Path::new(&project_path), &repo, &query, 50).map_err(err))
        .await
        .map_err(err)?
}

/// What a Linear issue or pull request trigger would wake on now (PRO-485).
#[tauri::command]
pub async fn automation_source_preview(project_path: String, source: crate::automations::AutomationEventSource) -> CmdResult<Vec<crate::automations::SourceMatch>> {
    github_work(move || crate::automations::source_preview(Path::new(&project_path), &source).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn automation_create(window: tauri::WebviewWindow, state: State<'_, AppState>, input: crate::automations::AutomationInput) -> CmdResult<crate::automations::Automation> {
    require_main_window(&window)?;
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.save_automation(None, input).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn automation_update(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String, input: crate::automations::AutomationInput) -> CmdResult<crate::automations::Automation> {
    require_main_window(&window)?;
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.save_automation(Some(&id), input).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn automation_delete(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String) -> CmdResult<()> {
    require_main_window(&window)?;
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.delete_automation(&id).map_err(err)).await.map_err(err)?
}

/// What this computer still needs before the automation can be switched on.
#[tauri::command]
pub async fn automation_readiness(state: State<'_, AppState>, input: crate::automations::AutomationInput) -> CmdResult<serde_json::Value> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.automation_readiness(input).map_err(err)).await.map_err(err)?
}

/// The editor's Try it for an automation's first check (PRO-484). The owner
/// runs it, with the environment an automation session would get.
#[tauri::command]
pub async fn automation_precheck_try(window: tauri::WebviewWindow, state: State<'_, AppState>, input: serde_json::Value) -> CmdResult<crate::automations::precheck::PrecheckTrial> {
    require_main_window(&window)?;
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.try_automation_precheck(input).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn automation_run_now(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String) -> CmdResult<crate::automations::AutomationRun> {
    require_main_window(&window)?;
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.run_automation(&id).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn automation_list_pending_reviews(
    window: tauri::WebviewWindow,
    automation_id: String,
) -> CmdResult<Vec<crate::automations::PendingReviewEvent>> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::automations::sources::list_pending_reviews(&automation_id).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn automation_approve_pending_review(
    window: tauri::WebviewWindow,
    automation_id: String,
    review_id: String,
    expected_version: String,
) -> CmdResult<crate::automations::PendingReviewEvent> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::automations::sources::approve_pending_review_version(
            &automation_id,
            &review_id,
            &expected_version,
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn automation_reject_pending_review(
    window: tauri::WebviewWindow,
    automation_id: String,
    review_id: String,
    expected_version: String,
) -> CmdResult<bool> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::automations::sources::reject_pending_review_version(
            &automation_id,
            &review_id,
            &expected_version,
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

/// The snippets the agent dashboard draws on its cards. Reading tails off the
/// disk is blocking work, and the dashboard asks for every session at once, so
/// it runs off the UI thread.
#[tauri::command]
pub async fn session_summaries(session_ids: Option<Vec<String>>) -> CmdResult<Vec<crate::summaries::SessionSummary>> {
    tauri::async_runtime::spawn_blocking(move || crate::summaries::collect(session_ids).map_err(err))
        .await
        .map_err(err)?
}

/// Cached display/status reads never walk transcripts or wait for the scan.
#[tauri::command]
pub async fn app_activity_summary(state: State<'_, AppState>) -> CmdResult<crate::store::activity::Summary> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.activity_summary().map_err(err))
        .await.map_err(err)?
}

/// Activity comes from its one writer, the runtime (#767); without it, Stats
/// shows the saved counters and offers Retry.
#[tauri::command]
pub async fn stats_usage_snapshot(state: State<'_, AppState>) -> CmdResult<crate::stats::StatsUsageState> {
    let stats = state.stats_usage.clone();
    let sessions = state.sessions();
    tauri::async_runtime::spawn_blocking(move || stats.read(move || sessions?.activity_summary()).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn stats_usage_refresh(state: State<'_, AppState>, scope: String, generation: u64) -> CmdResult<crate::stats::StatsUsageState> {
    let stats = state.stats_usage.clone();
    let sessions = state.sessions();
    tauri::async_runtime::spawn_blocking(move || stats.refresh(&scope, generation, move || sessions?.activity_summary()).map_err(err))
        .await
        .map_err(err)?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudTransferImport {
    org_id: String,
    account_revision: String,
    project_path: String,
    title: String,
    harness: String,
    branch: String,
    commit: String,
    bundle: Option<String>,
    transcript: String,
}

#[derive(Serialize)]
pub struct CloudTransferImportError {
    code: &'static str,
    message: String,
}

impl From<String> for CloudTransferImportError {
    fn from(message: String) -> Self {
        Self { code: "transfer_import_failed", message }
    }
}

impl From<anyhow::Error> for CloudTransferImportError {
    fn from(error: anyhow::Error) -> Self {
        if let Some(missing) = error.downcast_ref::<crate::workspace_transfer_bundle::MissingPrerequisite>() {
            return Self { code: "transfer_fetch_first", message: missing.to_string() };
        }
        if error.is::<crate::workspace_transfer_bundle::TooManyPrerequisites>() {
            return Self { code: "transfer_too_many_prerequisites", message: error.to_string() };
        }
        if error.is::<crate::workspace_transfer_bundle::TransferSubmodules>() {
            return Self { code: "transfer_submodules", message: error.to_string() };
        }
        err(error).into()
    }
}

#[tauri::command]
pub async fn cloud_transfer_import(app: AppHandle, state: State<'_, AppState>, input: CloudTransferImport) -> Result<SessionEntry, CloudTransferImportError> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use crate::workspace_transfer_bundle as transfer;
    let account = state.account.clone();
    let authorized = |account: &crate::account::AccountManager, input: &CloudTransferImport| {
        account.current_revision().is_some_and(|(_, revision)| revision == input.account_revision)
            && account.phase2_ready("cloud.workspaces.transfer-to-local.v1", Some(&input.org_id), None)
    };
    if !authorized(&account, &input) { return Err("The cloud account changed.".to_owned().into()); }
    // A repository without a remote can also land in a new, empty folder:
    // it becomes a fresh repository that receives the whole history.
    let initialized = !git::is_repo(Path::new(&input.project_path));
    if initialized {
        let project = Path::new(&input.project_path);
        if !crate::workspace_transfer_bundle::is_empty_folder(project) {
            return Err("This folder is not a Git project. Choose a local Git project, or an empty folder.".to_owned().into());
        }
        if input.bundle.is_none() {
            return Err("This branch builds on commits from its remote. Choose a local clone of that repository.".to_owned().into());
        }
    }
    // An empty folder has no repository configuration to review.
    if !initialized && !crate::configuration_commands::review(&app, &input.project_path).await? {
        return Err("Repository configuration was not trusted.".to_owned().into());
    }
    let sessions = state.sessions().map_err(err)?;
    let ticket = crate::github_process::ticket();
    let input_path = input.project_path.clone();
    github_work(move || crate::github_process::with_ticket(ticket, || -> anyhow::Result<SessionEntry> {
        anyhow::ensure!(authorized(&account, &input), "The cloud account changed.");
        anyhow::ensure!(input.transcript.len() <= 6 * 1024 * 1024, "Conversation is too large.");
        let transcript = serde_json::from_slice::<Vec<transfer::TranscriptMessage>>(&STANDARD.decode(&input.transcript)?)?;
        let pin = transfer::BranchCommit::new(&input.branch, &input.commit)?;
        let project = Path::new(&input.project_path);
        if initialized {
            transfer::init_empty_destination(project, &pin)?;
        }
        transfer::check_branch_namespace(project, &pin)?;
        if let Some(encoded) = &input.bundle {
            anyhow::ensure!(encoded.len() as u64 <= transfer::MAX_BUNDLE_BYTES.div_ceil(3) * 4, "Git bundle is too large.");
            let bundle_directory = tempfile::tempdir()?;
            let bundle_path = bundle_directory.path().join("workspace.bundle");
            std::fs::write(&bundle_path, STANDARD.decode(encoded)?)?;
            let validated = transfer::validate_bundle(project, &bundle_path, &pin)?;
            anyhow::ensure!(authorized(&account, &input), "The cloud account changed.");
            validated.promote(project)?;
        } else {
            transfer::require_commit(project, &pin, pin.commit())?;
            transfer::validate_checkout(project, &pin)?;
        }
        anyhow::ensure!(authorized(&account, &input), "The cloud account changed.");
        let name = format!("transfer-{}", uuid::Uuid::now_v7().simple());
        let local_pin = transfer::choose_local_branch(project, &pin, &name)?;
        let created_branch = transfer::ensure_local_branch(project, &local_pin)?;
        let path = git::worktree_path(project, &name);
        let mut checkout_created = false;
        let mut session_created = None;
        let imported = (|| -> anyhow::Result<SessionEntry> {
            transfer::checkout(project, &path, &local_pin)?;
            checkout_created = true;
            anyhow::ensure!(authorized(&account, &input), "The cloud account changed.");
            let mut request: NewSession = serde_json::from_value(serde_json::json!({
                "projectPath": input.project_path, "title": input.title, "useWorktree": false,
                "cwd": path, "tab": { "harness": input.harness },
            }))?;
            crate::session_ops::select_non_pty_structured_or_native_codex_session(&mut request);
            let local = sessions.create_on(&request, None)?;
            session_created = Some(local.clone());
            transfer::save_transcript(&local, transcript)?;
            Ok(local)
        })();
        match imported {
            Ok(local) => Ok(local),
            Err(error) => {
                let cleanup = (|| -> anyhow::Result<()> {
                    if let Some(local) = session_created {
                        let tab = local.tabs.first().ok_or_else(|| anyhow::anyhow!("No transfer conversation"))?;
                        let log = crate::store::log_path(&local.id, &tab.id)?;
                        anyhow::ensure!(!log.exists(), "The local conversation acquired a transcript and was kept.");
                        sessions.delete_session(&local.id)?;
                    }
                    transfer::rollback_import_checkout(project, &path, &local_pin, checkout_created, created_branch)
                })();
                match cleanup {
                    Ok(()) => Err(error),
                    Err(cleanup) => Err(error.context(format!("Transfer rollback was incomplete: {cleanup}"))),
                }
            }
        }
    })).await.map_err(err)?.map_err(|error| {
        // A failed first move into an empty folder leaves it empty again.
        let error = match initialized.then(|| crate::workspace_transfer_bundle::discard_empty_destination(Path::new(&input_path))) {
            Some(Err(cleanup)) => error.context(format!("The new repository was kept: {cleanup}")),
            _ => error,
        };
        CloudTransferImportError::from(error)
    })
}

/// Create a session: an index entry around an existing checkout, or a new
/// worktree and its first tab. The index entry lands before anything else can
/// fail after it, so a session whose agent never starts is still visible and
/// deletable.
#[tauri::command]
pub async fn create_session(app: AppHandle, state: State<'_, AppState>, req: crate::session_ops::OnAccount<NewSession>) -> CmdResult<SessionEntry> {
    // `account`: the agent account its first tab starts on (#980).
    let crate::session_ops::OnAccount { mut req, account } = req;
    let account = crate::session_ops::requested_account(account.as_deref())?;
    let privacy = crate::github_process::ticket();
    let check_path = req.project_path.clone();
    let is_local_repo = if check_path.starts_with("cloud:") {
        false
    } else {
        tauri::async_runtime::spawn_blocking(move || crate::git::is_repo(std::path::Path::new(&check_path)))
            .await
            .map_err(err)?
    };
    if is_local_repo && !crate::configuration_commands::review(&app, &req.project_path).await? {
        return Err("Repository configuration was not trusted. No workspace was created.".into());
    }
    let sessions = state.sessions().map_err(err)?;
    github_work(move || crate::github_process::with_ticket(privacy, || {
        crate::session_ops::select_default_chat_transport_session(&mut req);
        sessions.create_on(&req, account.as_deref()).map_err(err)
    }))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn workspace_setup(state: State<'_, AppState>, operation: String, session_id: Option<String>, pane_id: Option<String>) -> CmdResult<serde_json::Value> {
    let sessions = state.sessions().map_err(err)?;
    github_work(move || sessions.workspace_setup(&operation, session_id.as_deref(), pane_id.as_deref()).map_err(err)).await.map_err(err)?
}

/// Start a project's saved action in a terminal tab of `session_id`, or hand
/// back the running tab of a non-concurrent one unless `restart` (PRO-363).
#[tauri::command]
pub async fn action_run(state: State<'_, AppState>, session_id: String, action_id: String, restart: Option<bool>) -> CmdResult<crate::action_runner::RunOutcome> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    let restart = restart.unwrap_or(false);
    // Decided by the runtime, which also starts Run after setup actions.
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.action_run(&session_id, &action_id, restart))
        .await.map_err(err)?.map_err(err)
}

/// Each saved action's open tab in a session: running, or exited with its code.
#[tauri::command]
pub async fn action_states(state: State<'_, AppState>, session_id: String) -> CmdResult<Vec<crate::action_runner::ActionRun>> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || crate::action_runner::states(&runtime.terminals()?, &session_id))
        .await.map_err(err)?.map_err(err)
}

/// A local session's workspace port block, first port first: what $PORT and
/// $PORT_1..$PORT_9 in a preview URL expand to (PRO-363).
#[tauri::command]
pub async fn workspace_ports(session_id: String) -> CmdResult<Vec<u16>> {
    tauri::async_runtime::spawn_blocking(move || {
        let entry = index::get(&session_id)?;
        index::workspace_ports::ports(&entry.cwd)
    }).await.map_err(err)?.map_err(err)
}

/// Tell every window what a session is now. The window that made a change
/// updates its own copy from the reply; another window showing the same
/// session (the floating one beside the main one) only learns of it here.
fn announce_session(app: &AppHandle, session_id: &str) {
    if let Ok(session) = index::get(session_id) {
        let _ = app.emit("session_updated", &session);
    }
}

#[tauri::command]
pub async fn add_tab(app: AppHandle, state: State<'_, AppState>, session_id: String, mut tab: NewTab, account: Option<String>) -> CmdResult<TabEntry> {
    let sessions = state.sessions().map_err(err)?;
    // The agent account it starts on (#980); none: its session's.
    let account = crate::session_ops::requested_account(account.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::session_ops::select_default_chat_transport(&mut tab, false);
        let tab = sessions.add_tab_on(&session_id, &tab, account.as_deref()).map_err(err)?;
        announce_session(&app, &session_id);
        Ok(tab)
    }).await.map_err(err)?
}

/// Tell every window how the workspaces' tabs are arranged now, and which closed tabs can be reopened.
fn announce_tabs(app: &AppHandle) {
    if let Ok(tabs) = index::tab_state() {
        let _ = app.emit("tab_state_changed", &tabs);
    }
}

/// Close an agent tab: its CLI is stopped and it leaves the session. A tab
/// that holds a conversation stays reopenable ([`reopen_tab`]), log and all.
#[tauri::command]
pub async fn remove_tab(app: AppHandle, session_id: String, tab_id: String) -> CmdResult<()> {
    let sessions = app.state::<crate::AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.close_tab(&session_id, &tab_id).map_err(err)).await.map_err(err)?
}

/// Bring a closed tab back into its session, with its conversation.
#[tauri::command]
pub async fn reopen_tab(app: AppHandle, session_id: String, tab_id: String) -> CmdResult<TabEntry> {
    tauri::async_runtime::spawn_blocking(move || {
        let tab = crate::session_ops::reopen_tab_entry(&session_id, &tab_id)?;
        announce_session(&app, &session_id);
        announce_tabs(&app);
        Ok(tab)
    })
    .await
    .map_err(err)?
}

/// Give an agent tab the reader's own title; `None` (or blank) takes it away,
/// and the tab goes by its first request again.
#[tauri::command]
pub async fn rename_tab(app: AppHandle, session_id: String, tab_id: String, title: Option<String>) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::session_ops::name_tab_by_person(&session_id, &tab_id, title)?;
        announce_session(&app, &session_id);
        Ok(())
    })
    .await
    .map_err(err)?
}

/// How every workspace's tabs are arranged, and the closed tabs that can be reopened.
#[tauri::command]
pub async fn tab_state() -> CmdResult<index::TabState> {
    tauri::async_runtime::spawn_blocking(|| index::tab_state().map_err(err))
        .await
        .map_err(err)?
}

/// What became of a damaged session list, told once: the window says it after the start.
#[tauri::command]
pub async fn take_session_list_notice() -> CmdResult<Option<index::ListNotice>> {
    tauri::async_runtime::spawn_blocking(index::take_notice).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn sidebar_order() -> CmdResult<index::SidebarOrder> {
    tauri::async_runtime::spawn_blocking(index::sidebar_order).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn set_sidebar_order(app: AppHandle, patch: index::SidebarOrderPatch) -> CmdResult<index::SidebarOrder> {
    let saved = tauri::async_runtime::spawn_blocking(move || index::set_sidebar_order(patch)).await.map_err(err)?.map_err(err)?;
    let _ = app.emit("sidebar_order_changed", &saved);
    Ok(saved)
}

/// The cloud projects pinned on this computer, per organization (#1403).
#[tauri::command]
pub async fn cloud_pins() -> CmdResult<store::cloud_pins::CloudPins> {
    tauri::async_runtime::spawn_blocking(store::cloud_pins::load).await.map_err(err)?.map_err(err)
}

/// A change to the cloud pins, told to every window and phone.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum CloudPinsEdit {
    /// Pin or unpin one project.
    Set { org_id: String, identity: String, pinned: bool },
    /// The window's old preferences, moved here once.
    Adopt { orgs: std::collections::BTreeMap<String, Vec<String>> },
    /// Organizations the account is no longer a member of.
    Forget { org_ids: Vec<String> },
}

#[tauri::command]
pub async fn edit_cloud_pins(app: AppHandle, edit: CloudPinsEdit) -> CmdResult<store::cloud_pins::CloudPins> {
    let saved = tauri::async_runtime::spawn_blocking(move || match edit {
        CloudPinsEdit::Set { org_id, identity, pinned } => store::cloud_pins::set(&org_id, &identity, pinned),
        CloudPinsEdit::Adopt { orgs } => store::cloud_pins::adopt(orgs),
        CloudPinsEdit::Forget { org_ids } => store::cloud_pins::forget_orgs(&org_ids),
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    let _ = app.emit(store::cloud_pins::CHANGED, &saved);
    Ok(saved)
}

/// Save one workspace's tab order, pins, mutes and titles, for every window and every device.
#[tauri::command]
pub async fn set_tab_layout(app: AppHandle, workspace: String, layout: index::TabLayout) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        for session in index::set_tab_layout(&workspace, layout).map_err(err)? {
            let _ = app.emit("session_updated", &session);
        }
        announce_tabs(&app);
        Ok(())
    })
    .await
    .map_err(err)?
}

fn patch_session(app: &AppHandle, session_id: &str, patch: crate::session_ops::SessionPatch) -> CmdResult<()> {
    let session = crate::session_ops::update_session_meta(session_id, &patch)?;
    let _ = app.emit("session_updated", &session);
    Ok(())
}

#[tauri::command]
pub async fn rename_session(app: AppHandle, session_id: String, title: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        patch_session(&app, &session_id, crate::session_ops::SessionPatch { title: Some(title), ..Default::default() })
    })
    .await
    .map_err(err)?
}

/// Put text on the system clipboard. The webview's own clipboard refuses a
/// write it does not count as the reader's gesture (a choice in a context
/// menu, say); the system's has no such rule.
#[tauri::command(async)]
pub fn copy_text(text: String) -> CmdResult<()> {
    use std::io::Write;
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("pbcopy");
    // System32's clip.exe, not whatever PATH or the current folder has, and no console window.
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut clip = std::process::Command::new(crate::binpath::system_tool("clip").ok_or("The clipboard could not be written: clip.exe is missing from System32.")?);
        crate::process_safety::configure_child(&mut clip);
        clip
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = if wayland {
        std::process::Command::new("wl-copy")
    } else {
        let mut xclip = std::process::Command::new("xclip");
        xclip.args(["-selection", "clipboard"]);
        xclip
    };
    let spawned = command.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    if spawned.as_ref().is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound) {
        return Err(clipboard_tool_missing(wayland));
    }
    let mut child = spawned.map_err(err)?;
    child.stdin.take().ok_or("The clipboard could not be written.")?.write_all(&clipboard_input(&text)).map_err(err)?;
    let status = child.wait().map_err(err)?;
    if !status.success() {
        return Err("The clipboard could not be written.".into());
    }
    Ok(())
}

/// What the clipboard program reads. clip.exe reads its input in the console's
/// code page unless it starts with a byte-order mark, so Windows gets UTF-16LE
/// with one and emoji, accents and CJK arrive as typed; pbcopy, wl-copy and
/// xclip read UTF-8.
fn clipboard_input(text: &str) -> Vec<u8> {
    if cfg!(windows) {
        [0xFF, 0xFE].into_iter().chain(text.encode_utf16().flat_map(u16::to_le_bytes)).collect()
    } else {
        text.as_bytes().to_vec()
    }
}

/// Said when Linux has no clipboard program to copy with.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn clipboard_tool_missing(wayland: bool) -> String {
    if wayland {
        "Copying needs wl-copy, which this system does not have. Install wl-clipboard, then try again.".into()
    } else {
        "Copying needs xclip, which this system does not have. Install xclip (or wl-clipboard under Wayland), then try again.".into()
    }
}

/// Windows PowerShell from System32, never one from PATH or the current
/// folder, with no console window and its output in UTF-8: by default it
/// writes the console's code page, which turns a name in another script into
/// question marks. Its standard output, or None when it failed.
#[cfg(windows)]
fn powershell_utf8(script: &str) -> Option<String> {
    let script = format!("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); {script}");
    let mut command = std::process::Command::new(crate::win::fs::system_powershell());
    command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", &script]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    crate::process_safety::configure_child(&mut command);
    let output = command.output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Read local file paths currently copied to the system clipboard (e.g. Finder ⌘C)
/// so ⌘⇧V can paste them as `@path` mentions (PRO-238).
#[tauri::command(async)]
pub fn read_clipboard_file_paths() -> CmdResult<Vec<String>> {
    #[cfg(target_os = "macos")]
    {
        let script = r#"ObjC.import('AppKit');
var pb = $.NSPasteboard.generalPasteboard;
var items = pb.pasteboardItems;
var out = [];
if (items) {
  var count = items.count;
  for (var i = 0; i < count; i++) {
    var raw = items.objectAtIndex(i).stringForType($.NSPasteboardTypeFileURL);
    if (raw) {
      var u = $.NSURL.URLWithString(raw);
      if (u && u.path) out.push(ObjC.unwrap(u.path));
    }
  }
}
out.join('\n');"#;
        let output = std::process::Command::new("osascript")
            .args(["-l", "JavaScript", "-e", script])
            .output();
        if let Ok(out) = output {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let paths: Vec<String> = text
                    .lines()
                    .map(str::trim)
                    .filter(|line| !line.is_empty())
                    .map(str::to_owned)
                    .collect();
                return Ok(paths);
            }
        }
        Ok(Vec::new())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let output = if std::env::var_os("WAYLAND_DISPLAY").is_some() {
            std::process::Command::new("wl-paste")
                .args(["-t", "text/uri-list"])
                .output()
        } else {
            std::process::Command::new("xclip")
                .args(["-o", "-selection", "clipboard", "-t", "text/uri-list"])
                .output()
        };
        if let Ok(out) = output {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let paths = text
                    .lines()
                    .map(str::trim)
                    .filter(|line| !line.is_empty() && !line.starts_with('#'))
                    .filter_map(|line| url::Url::parse(line).ok())
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                return Ok(paths);
            }
        }
        Ok(Vec::new())
    }
    #[cfg(target_os = "windows")]
    {
        let Some(text) = powershell_utf8("Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }") else { return Ok(Vec::new()) };
        Ok(text.lines().map(str::trim).filter(|line| !line.is_empty()).map(str::to_owned).collect())
    }
}

/// List local prompt snippets stored under `$TERMINALX_HOME/snippets` (PRO-238).
#[tauri::command(async)]
pub fn list_snippets() -> CmdResult<Vec<crate::store::snippets::PromptSnippetRecord>> {
    crate::store::snippets::list().map_err(err)
}

/// Create or update a local prompt snippet under `$TERMINALX_HOME/snippets` (PRO-238).
#[tauri::command(async)]
pub fn save_snippet(
    snippet: crate::store::snippets::PromptSnippetInput,
) -> CmdResult<crate::store::snippets::PromptSnippetRecord> {
    crate::store::snippets::save(snippet).map_err(err)
}

/// Delete a local prompt snippet by id (PRO-238).
#[tauri::command(async)]
pub fn delete_snippet(id: String) -> CmdResult<()> {
    crate::store::snippets::delete(&id).map_err(err)
}

/// A project at a glance: branches, contributors, the newest commits and pull requests.
#[tauri::command]
pub async fn project_overview(project_path: String) -> CmdResult<crate::project_overview::ProjectOverview> {
    github_work(move || crate::project_overview::overview(Path::new(&project_path)))
        .await
        .map_err(err)
}

/// Inspect a repository's run/test readiness, missing test keys, and proposed `AGENTS.md` diff.
#[tauri::command]
pub async fn repo_setup_status(project_path: String) -> CmdResult<crate::repo_setup::RepoSetupReport> {
    tauri::async_runtime::spawn_blocking(move || crate::repo_setup::inspect(Path::new(&project_path)))
        .await
        .map_err(err)
}

/// Save a missing test key to `<project>/.env.local` and return the refreshed setup report.
#[tauri::command]
pub async fn repo_setup_save_secret(
    project_path: String,
    key: String,
    value: String,
) -> CmdResult<crate::repo_setup::RepoSetupReport> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::repo_setup::save_env_secret(Path::new(&project_path), &key, &value).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Apply the synthesized `## How to run and verify` section to `AGENTS.md` (and optionally `.terminalx/verify.json`).
#[tauri::command]
pub async fn repo_setup_apply_agents_md(
    project_path: String,
    include_verify_json: bool,
) -> CmdResult<crate::repo_setup::RepoSetupApplyResult> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::repo_setup::apply_setup_files(Path::new(&project_path), include_verify_json).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Take the agent's title for a conversation that still has a made-up one,
/// and give its tabs the names made for them.
#[tauri::command]
pub async fn adopt_agent_title(app: AppHandle, session_id: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let named = crate::session_ops::adopt_agent_title(&session_id)?;
        // Then its tabs, so a lone tab takes the session's new name.
        let tabs = crate::session_ops::adopt_tab_titles(&session_id)?;
        if tabs.or(named).is_some() {
            // As it is by now: a turn may have ended or begun since it was named, and the window takes over its state.
            let _ = app.emit("session_updated", &index::get(&session_id).map_err(err)?);
        }
        Ok(())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn set_session_archived(app: AppHandle, session_id: String, archived: bool) -> CmdResult<()> {
    set_sessions_archived(app, vec![session_id], archived).await.map(drop)
}

/// Archive or bring back several sessions at once (the sidebar's bulk bar):
/// all of them, or none when one is not a session (#718).
#[tauri::command]
pub async fn set_sessions_archived(app: AppHandle, session_ids: Vec<String>, archived: bool) -> CmdResult<Vec<SessionEntry>> {
    let app_for_reclaim = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::session_archive::set_archived(&app, &session_ids, archived, crate::session_archive::By::Person).map_err(err)
    })
    .await
    .map_err(err)??;
    if archived && !result.is_empty() {
        let ids: Vec<String> = result.iter().filter(|s| s.archived).map(|s| s.id.clone()).collect();
        if !ids.is_empty() {
            tauri::async_runtime::spawn_blocking(move || {
                let state = app_for_reclaim.state::<crate::AppState>();
                if let Ok(sessions) = state.sessions() {
                    let _ = sessions.workspace::<serde_json::Value>("reclaimArchivedSwarms", serde_json::json!({ "sessionIds": ids }));
                }
            });
        }
    }
    Ok(result)
}

/// The session each window shows, by the window's label: the idle sweep
/// leaves them in the list (#718).
static SHOWN_SESSIONS: std::sync::LazyLock<std::sync::Mutex<std::collections::BTreeMap<String, String>>> = std::sync::LazyLock::new(Default::default);

/// A window shows `session_id` now, or no session.
#[tauri::command]
pub fn set_shown_session(window: tauri::Window, session_id: Option<String>) {
    let mut shown = SHOWN_SESSIONS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match session_id {
        Some(id) => shown.insert(window.label().to_string(), id),
        None => shown.remove(window.label()),
    };
}

/// What the windows show that a reader can see: `window` says of a label
/// whether that window is visible, or `None` once it is closed. A closed
/// window is forgotten. A hidden one (the floating window put away) keeps its
/// session for when it is shown again, but shows it to nobody meanwhile.
fn shown_in_windows(by_window: &mut BTreeMap<String, String>, window: impl Fn(&str) -> Option<bool>) -> Vec<String> {
    let mut shown = Vec::new();
    by_window.retain(|label, session| match window(label) {
        None => false,
        Some(visible) => {
            if visible {
                shown.push(session.clone());
            }
            true
        }
    });
    shown
}

/// Archive the sessions nobody has written in for the limit in Settings
/// (#718), in the runtime that knows what each one is doing. `keep`: what the
/// asking window shows, besides what every window still open and visible
/// said it shows. Returns the ids archived.
#[tauri::command]
pub async fn archive_idle_sessions(app: AppHandle, state: State<'_, AppState>, keep: Vec<String>) -> CmdResult<Vec<String>> {
    let sessions = state.sessions().map_err(err)?;
    // Each window is asked with nothing held: its answer comes from the main
    // thread, where `set_shown_session` waits for this lock.
    let labels: Vec<String> = SHOWN_SESSIONS.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).keys().cloned().collect();
    // Minimized still shows it (macOS says a minimized window is not
    // visible), and unknown counts as visible: not knowing is not put away.
    let windows: BTreeMap<String, Option<bool>> = labels
        .into_iter()
        .map(|label| {
            let visible = app.get_webview_window(&label).map(|window| window.is_visible().unwrap_or(true) || window.is_minimized().unwrap_or(false));
            (label, visible)
        })
        .collect();
    // A window that said what it shows since was there to say it.
    let mut shown = shown_in_windows(&mut SHOWN_SESSIONS.lock().unwrap_or_else(|poisoned| poisoned.into_inner()), |label| windows.get(label).copied().unwrap_or(Some(true)));
    shown.extend(keep);
    tauri::async_runtime::spawn_blocking(move || {
        let swept: serde_json::Value = sessions.workspace("archiveIdle", serde_json::json!({ "shown": shown })).map_err(err)?;
        serde_json::from_value(swept["archived"].clone()).map_err(err)
    })
    .await
    .map_err(err)?
}

/// When a finished conversation is archived (#718).
#[tauri::command]
pub async fn conversation_settings() -> CmdResult<crate::store::settings::ConversationSettings> {
    tauri::async_runtime::spawn_blocking(|| store::settings::load().conversations)
        .await
        .map_err(err)
}

/// The runtime reads the limit again at its next sweep.
#[tauri::command]
pub async fn set_archive_idle_days(window: tauri::WebviewWindow, days: u32) -> CmdResult<crate::store::settings::ConversationSettings> {
    require_main_window(&window)?;
    if !crate::store::settings::ARCHIVE_IDLE_DAYS.contains(&days) {
        return Err(format!("{days} days is not one of the idle limits offered."));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        settings.conversations.archive_idle_days = days;
        store::settings::save(&settings).map_err(err)?;
        Ok(settings.conversations)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn set_session_pinned(app: AppHandle, session_id: String, pinned: bool) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        patch_session(&app, &session_id, crate::session_ops::SessionPatch { pinned: Some(pinned), ..Default::default() })
    })
    .await
    .map_err(err)?
}

/// Set a session aside until `until` (RFC 3339; none: until it needs the person), or bring it back.
#[tauri::command]
pub async fn set_session_set_aside(app: AppHandle, session_id: String, aside: bool, until: Option<String>) -> CmdResult<()> {
    if until.as_deref().is_some_and(|until| chrono::DateTime::parse_from_rfc3339(until).is_err()) {
        return Err("That time could not be read.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let set_aside = aside.then(|| crate::store::index::SetAside { until, at: crate::store::index::now() });
        patch_session(&app, &session_id, crate::session_ops::SessionPatch { set_aside: Some(set_aside), ..Default::default() })
    })
    .await
    .map_err(err)?
}

/// What a person chose in a session's Auto PR menu; `choice` names what changes.
#[tauri::command]
pub async fn set_session_auto_pr(app: AppHandle, session_id: String, choice: crate::issue_pipeline::auto_pr::Choice) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        patch_session(&app, &session_id, crate::session_ops::SessionPatch { auto_pr: Some(choice), ..Default::default() })
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn set_session_status(state: State<'_, crate::AppState>, session_id: String, status: index::ManualStatus) -> CmdResult<()> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.set_manual_status(&session_id, status).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn set_active_tab(app: AppHandle, session_id: String, tab_id: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let session = index::update_session(&session_id, |s| {
            if s.tab(&tab_id).is_some() {
                s.active_tab = Some(tab_id);
            }
            Ok(s.clone())
        })
        .map_err(err)?;
        let _ = app.emit("session_updated", &session);
        Ok(())
    })
    .await
    .map_err(err)?
}

// ---------------------------------------------------------------- quick chats

/// Create a quick chat: a session with no project, in a scratch directory of
/// its own (or in `req.cwd`, which does not become a project).
#[tauri::command]
pub async fn create_quick_chat(app: AppHandle, req: crate::session_ops::OnAccount<crate::session_ops::NewQuickChat>) -> CmdResult<SessionEntry> {
    // `account`: the agent account its first tab starts on (#980). The
    // entry is written here; the runtime starts the tab, and one older than
    // accounts starts it on This Mac's login, which the reply says.
    let crate::session_ops::OnAccount { mut req, account } = req;
    let account = crate::session_ops::requested_account(account.as_deref())?;
    let older = match &account {
        Some(_) => !app.state::<AppState>().sessions().and_then(|sessions| sessions.supports_accounts()).map_err(err)?,
        None => false,
    };
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(tab) = &mut req.tab { crate::session_ops::select_default_chat_transport(tab, false) }
        let mut entry = crate::session_ops::create_quick_chat_blocking_on(&app, req, if older { None } else { account.as_deref() })?;
        if older {
            for tab in &mut entry.tabs { tab.unknown.insert(crate::session_ops::TAB_ACCOUNT_FALLBACK.into(), serde_json::json!("olderRuntime")); }
        }
        Ok(entry)
    })
        .await
        .map_err(err)?
}

/// Run a quick chat in another folder, or in its scratch directory again when
/// `cwd` is `None`. Its agents are stopped and start again there.
#[tauri::command]
pub async fn set_quick_chat_cwd(app: AppHandle, session_id: String, cwd: Option<String>) -> CmdResult<SessionEntry> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.workspace("quickCwd", serde_json::json!({"sessionId":session_id,"cwd":cwd})).map_err(err)
    }).await.map_err(err)?
}

/// Turn a quick chat into an ordinary session of a project, with its history.
#[tauri::command]
pub async fn move_quick_chat_to_project(app: AppHandle, session_id: String, project_path: String) -> CmdResult<SessionEntry> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.workspace("quickMove", serde_json::json!({"sessionId":session_id,"projectPath":project_path})).map_err(err)
    }).await.map_err(err)?
}

/// What a session's scratch directory holds, for the delete confirmation.
#[tauri::command]
pub async fn quick_chat_scratch(session_id: String) -> CmdResult<crate::session_ops::QuickChatScratch> {
    tauri::async_runtime::spawn_blocking(move || crate::session_ops::quick_chat_scratch(&session_id)).await.map_err(err)?
}

/// The sessions a workspace removal deleted or moved, and what became of
/// its branch.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRemoveReport {
    pub sessions: Vec<SessionEntry>,
    /// The workspace's branch, when it was kept because it holds commits
    /// nothing else has.
    pub kept_branch: Option<String>,
    /// A branch made to keep a detached HEAD's commits reachable.
    pub rescued_branch: Option<String>,
}

/// Delete one session, its logs and attachments. Its workspace stays, and so
/// does every other session: a workspace is removed with `remove_workspace`.
#[tauri::command]
pub async fn delete_session(app: AppHandle, session_id: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.delete_session(&session_id).map_err(err)
    })
    .await
    .map_err(err)?
}

/// The workspace this session could take along when it is deleted: its
/// worktree, when no other session runs there. `None` otherwise.
#[tauri::command]
pub async fn sole_workspace_of(session_id: String) -> CmdResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || crate::session_ops::sole_workspace_of(&session_id)).await.map_err(err)?
}

// ------------------------------------------------------------------ harnesses

#[tauri::command]
pub async fn list_harnesses(refresh: Option<bool>) -> CmdResult<Vec<harness::HarnessInfo>> {
    let refresh = refresh.unwrap_or(false);
    // Re-reads the login shell's PATH on explicit refresh, or scans PATH directories
    // on a cold cache, so run off the async runtime.
    tauri::async_runtime::spawn_blocking(move || {
        if refresh {
            crate::binpath::recheck_missing();
        }
        crate::binpath::warm_duplicate_candidates();
        harness::offered()
    })
    .await
    .map_err(err)
}

/// Install an agent's CLI or sign in to it (PRO-152) in setup pane `id`,
/// which the webview shows; its exit code says how the step ended
/// (`harness::setup::exit`).
#[tauri::command]
pub async fn agent_setup_start(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String, harness: String, step: String, cols: u16, rows: u16) -> CmdResult<()> {
    require_main_window(&window)?;
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.agent_setup(&id, &harness, &step, cols, rows)).await.map_err(err)?.map_err(err)
}

/// The setup step running for an agent, as `{pane, step}` or null: a window
/// that did not start it (another one, or this one before a reload) shows it
/// instead of starting another (PRO-152).
#[tauri::command]
pub async fn agent_setup_running(state: State<'_, AppState>, harness: String) -> CmdResult<serde_json::Value> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.agent_setup_running(&harness)).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn check_agent_readiness(harness: String) -> CmdResult<harness::readiness::Readiness> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(binary) = harness::binary_of(&harness) {
            crate::binpath::invalidate_binary(binary);
        } else {
            // Re-reads the login shell's PATH, so it runs off the async runtime.
            crate::binpath::recheck_missing();
        }
        harness::readiness::check(&harness)
    })
    .await
    .map_err(err)
}

/// The installed agents whose latest release is known, and how each that is
/// behind is updated. `fresh` asks for the releases again.
#[tauri::command]
pub async fn agent_updates_check(fresh: bool) -> CmdResult<Vec<harness::updates::AgentRelease>> {
    tauri::async_runtime::spawn_blocking(move || {
        if fresh {
            crate::binpath::recheck_missing();
        }
        harness::updates::check(fresh)
    })
    .await
    .map_err(err)
}

/// The last line an agent's updater printed, as `{harness, line}`.
const AGENT_UPDATE_PROGRESS_EVENT: &str = "agent_update_progress";

/// Update an agent's CLI the way it was installed. Answers when it has ended.
#[tauri::command]
pub async fn agent_update_run(window: tauri::WebviewWindow, harness: String) -> CmdResult<harness::updates::Outcome> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        harness::updates::run(&harness, |line| {
            let _ = window.emit(AGENT_UPDATE_PROGRESS_EVENT, serde_json::json!({ "harness": harness, "line": line }));
        })
    })
    .await
    .map_err(err)?
    .map_err(err)
}

// ------------------------------------------------------------------ skills

#[tauri::command]
pub async fn list_skills(project_path: Option<String>, refresh: bool) -> CmdResult<Vec<crate::skills::DiscoveredSkill>> {
    tauri::async_runtime::spawn_blocking(move || crate::skills::discover(project_path.as_deref(), refresh).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn skill_detail(dir_path: String) -> CmdResult<crate::skills::SkillDetail> {
    tauri::async_runtime::spawn_blocking(move || crate::skills::detail(Path::new(&dir_path)).map_err(err))
        .await
        .map_err(err)?
}

/// Download the repository at `url` (https only) and say which skills it
/// holds and where each would go. `id` names the download for a cancel.
#[tauri::command]
pub async fn skill_install_preview(window: tauri::WebviewWindow, id: String, url: String, folder: Option<String>) -> CmdResult<crate::skill_install::InstallPreview> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(crate::github_process::queued(move || crate::skill_install::preview(&id, &url, folder.as_deref()).map_err(err)))
        .await
        .map_err(err)?
}

#[tauri::command]
pub fn skill_install_cancel(id: String) {
    crate::skill_install::cancel(&id);
}

/// Put a preview away without installing; its download is removed.
#[tauri::command]
pub async fn skill_install_discard(token: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || crate::skill_install::discard(&token)).await.map_err(err)
}

/// Install the previewed skill in `folder` for `agents`, backing up a skill
/// of that name first. The download is removed afterwards either way.
#[tauri::command]
pub async fn skill_install_apply(window: tauri::WebviewWindow, token: String, folder: String, agents: Vec<crate::skill_install::Agent>) -> CmdResult<Vec<crate::agent_configs::Written>> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || crate::skill_install::apply(&token, &folder, &agents).map_err(err)).await.map_err(err)?
}

/// MCP servers, slash commands and skills in Claude Code's and Codex's own
/// homes, side by side (PRO-153).
#[tauri::command]
pub async fn agent_configs_compare() -> CmdResult<crate::agent_configs::Comparison> {
    tauri::async_runtime::spawn_blocking(|| crate::agent_configs::compare().map_err(err)).await.map_err(err)?
}

/// What copying these items would write, before anything is.
#[tauri::command]
pub async fn agent_configs_preview(changes: Vec<crate::agent_configs::Change>) -> CmdResult<crate::agent_configs::Preview> {
    tauri::async_runtime::spawn_blocking(move || crate::agent_configs::preview(&changes).map_err(err)).await.map_err(err)?
}

/// Write the previewed copies, backing each file up first. `token` is the
/// preview's: anything else (the files changed since) is refused.
#[tauri::command]
pub async fn agent_configs_apply(window: tauri::WebviewWindow, changes: Vec<crate::agent_configs::Change>, token: String) -> CmdResult<Vec<crate::agent_configs::Written>> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || crate::agent_configs::apply(&changes, &token).map_err(err)).await.map_err(err)?
}

// ------------------------------------------------------------------ git

/// The branch against its base, for the side panel's Branch tab.
#[tauri::command]
pub async fn branch_overview(cwd: String, base: Option<String>, local_only: Option<bool>) -> CmdResult<crate::branch_overview::BranchOverview> {
    tauri::async_runtime::spawn_blocking(move || crate::branch_overview::overview(Path::new(&cwd), base.as_deref(), local_only.unwrap_or(false))).await.map_err(err)
}

/// Whether this project can use GitHub pull requests.
#[tauri::command]
pub async fn project_forge(cwd: String) -> CmdResult<crate::github::ProjectForge> {
    github_work(move || crate::github::project_forge(Path::new(&cwd))).await.map_err(err)
}

/// Merges the checked-out branch into a local branch, for a project with no remote.
#[tauri::command]
pub async fn branch_merge_into(cwd: String, into: String) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || crate::branch_overview::merge_into(Path::new(&cwd), &into).map_err(err)).await.map_err(err)?
}

/// Brings the remote's branches up to date for the Branch tab; false when
/// there is no remote, and an error with the reason when it could not.
#[tauri::command]
pub async fn branch_fetch(cwd: String) -> CmdResult<bool> {
    github_work(move || crate::branch_overview::fetch_or_why(Path::new(&cwd))).await.map_err(err)?
}

#[tauri::command]
pub async fn work_status(cwd: String) -> CmdResult<git::WorkStatus> {
    tauri::async_runtime::spawn_blocking(move || git::work_status(Path::new(&cwd))).await.map_err(err)
}

#[tauri::command]
pub async fn list_branches(cwd: String) -> CmdResult<Vec<git::BranchInfo>> {
    tauri::async_runtime::spawn_blocking(move || git::list_branches(Path::new(&cwd)).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn list_remotes(cwd: String) -> CmdResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || git::list_remotes(Path::new(&cwd)).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn worktree_disposition(session_id: String) -> CmdResult<git::WorktreeDisposition> {
    tauri::async_runtime::spawn_blocking(move || {
        let s = index::get(&session_id).map_err(err)?;
        Ok(match s.worktree_name.as_deref() {
            Some(name) if !s.worktree_removed => git::worktree_disposition(Path::new(&s.project_path), name),
            _ => git::WorktreeDisposition::default(),
        })
    })
    .await
    .map_err(err)?
}

/// The titles of the other sessions that deleting this one with its worktree
/// would delete too, for the confirmation to name.
#[tauri::command]
pub async fn sessions_sharing_worktree(session_id: String) -> CmdResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(crate::session_ops::sessions_sharing_worktree(&session_id)?.into_iter().map(|session| session.title).collect())
    })
    .await
    .map_err(err)?
}

/// Keep a session's worktree on disk but run the session in the project
/// itself from now on. (Settling by removing the worktree is
/// `remove_workspace` with the sessions kept.)
#[tauri::command]
pub async fn relocate_session(app: AppHandle, session_id: String) -> CmdResult<SessionEntry> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.workspace("relocate", serde_json::json!({"sessionId":session_id})).map_err(err)
    }).await.map_err(err)?
}

/// Fork a tab into a new session: a fresh worktree at the source branch's
/// tip, the tab's log copied over so the history reads the same, and the
/// provider conversation forked on the first send.
#[tauri::command]
pub async fn fork_session(app: AppHandle, session_id: String, tab_id: String) -> CmdResult<SessionEntry> {
    github_work(move || fork_into_session(&app, &session_id, &tab_id, None).map(|(entry, _)| entry))
    .await
    .map_err(err)?
}


#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkedTurn {
    pub session: SessionEntry,
    pub tab_id: String,
    /// Said beside the fork when it went differently from what was asked: files left as they were.
    pub note: Option<String>,
    /// The 1-based turn number forked from, when forking from a specific turn (PRO-236).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<usize>,
}

/// Fork a tab into a new tab in the same workspace from its latest state, even
/// mid-turn (PRO-236, Cmd+Opt+Enter).
#[tauri::command]
pub async fn fork_tab(app: AppHandle, session_id: String, tab_id: String) -> CmdResult<ForkedTurn> {
    github_work(move || {
        let (session, new_tab_id) = crate::session_fork::fork_into_tab_latest_contents(&session_id, &tab_id)?;
        announce_session(&app, &session_id);
        announce_tabs(&app);
        Ok(ForkedTurn { session, tab_id: new_tab_id, note: None, turn: None })
    })
    .await
    .map_err(err)?
}

/// Fork a tab's conversation as it stood at the end of the turn `end_seq`
/// (PRO-236, PRO-379): later turns stay with the source only.
#[tauri::command]
pub async fn fork_turn(app: AppHandle, state: State<'_, AppState>, session_id: String, tab_id: String, end_seq: u64, into: ForkInto) -> CmdResult<ForkedTurn> {
    let sessions = state.sessions().ok();
    github_work(move || {
        if let Some(m) = sessions {
            let _ = m.flush_checkpoints();
        }
        match into {
            ForkInto::Session => fork_into_session(&app, &session_id, &tab_id, Some(end_seq))
                .map(|(session, note)| {
                    let new_tab_id = session.active_tab.clone().unwrap_or_default();
                    let turn = session.tab(&new_tab_id).and_then(|t| t.unknown.get("forkedFromTurn")).and_then(|v| v.as_u64()).map(|n| n as usize);
                    ForkedTurn { tab_id: new_tab_id, session, note, turn }
                }),
            ForkInto::Tab => fork_into_tab(&app, &session_id, &tab_id, end_seq),
        }
    })
    .await
    .map_err(err)?
}

fn fork_into_tab(app: &AppHandle, session_id: &str, tab_id: &str, end_seq: u64) -> Result<ForkedTurn, String> {
    let (session, new_tab_id) = crate::session_fork::fork_into_tab_contents(session_id, tab_id, end_seq)?;
    let turn = session.tab(&new_tab_id).and_then(|t| t.unknown.get("forkedFromTurn")).and_then(|v| v.as_u64()).map(|n| n as usize);
    announce_session(app, session_id);
    announce_tabs(app);
    Ok(ForkedTurn { session, tab_id: new_tab_id, note: None, turn })
}

/// Fork a tab into a new session; `at` cuts its conversation at a turn and
/// puts the new worktree's files at that turn's end where they were kept.
fn fork_into_session(app: &AppHandle, session_id: &str, tab_id: &str, at: Option<u64>) -> Result<(SessionEntry, Option<String>), String> {
    let (entry, note) = fork_session_contents(session_id, tab_id, at)?;
    let _ = app.emit("session_created", &entry);
    if entry.worktree_name.is_some() { let _ = app.emit(crate::workspace_setup::CREATED_EVENT, &entry); }
    Ok((entry, note))
}


#[tauri::command]
pub async fn snapshot_tree(cwd: String) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || git::snapshot_tree(Path::new(&cwd)).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn head_tree(cwd: String) -> CmdResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&cwd);
        if !git::is_repo(p) {
            return Ok(None);
        }
        git::head_tree(p).map(Some).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn review_range(cwd: String, target: Option<String>, uncommitted: bool) -> CmdResult<git::ReviewRange> {
    tauri::async_runtime::spawn_blocking(move || git::review_range(Path::new(&cwd), target.as_deref(), uncommitted).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn changes_between(cwd: String, base: String, head: Option<String>, hide_whitespace: Option<bool>) -> CmdResult<Vec<git::ChangedFile>> {
    tauri::async_runtime::spawn_blocking(move || git::changes_between_options(Path::new(&cwd), &base, head.as_deref(), hide_whitespace.unwrap_or(false)).map_err(err))
        .await
        .map_err(err)?
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FilePair {
    pub before_size: Option<u64>,
    pub after_size: Option<u64>,
    pub before: Option<String>,
    pub after: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContentsBatchItem {
    pub path: String,
    #[serde(default)]
    pub old_path: Option<String>,
}

const FILE_CONTENTS_LIMIT: usize = 4 * 1024 * 1024;

#[tauri::command]
pub async fn diff_media_content(cwd: String, path: String, tree: Option<String>) -> CmdResult<Option<crate::git_media::MediaContent>> {
    tauri::async_runtime::spawn_blocking(move || crate::git_media::read(Path::new(&cwd), &path, tree.as_deref(), 16 * 1024 * 1024).map_err(err)).await.map_err(err)?
}

/// Defense-in-depth containment check for working-tree diff reads (S-29):
/// refuses relative escapes (`..`), absolute paths, and leaf/parent symlinks
/// resolving outside the repository root.
fn working_tree_path_contained(root: &Path, rel: &str) -> bool {
    use std::path::Component;
    let rel_path = Path::new(rel);
    if rel_path.is_absolute()
        || rel_path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_)))
    {
        return false;
    }
    let full = root.join(rel_path);
    match std::fs::symlink_metadata(&full) {
        Ok(meta) if meta.file_type().is_symlink() => return false,
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return true,
        Err(_) => return false,
    }
    match (crate::paths::canonicalize(root), crate::paths::canonicalize(&full)) {
        (Ok(real_root), Ok(real_full)) => real_full.starts_with(&real_root),
        _ => false,
    }
}

fn file_contents_at_sync(cwd: &Path, path: &str, base: &str, head: Option<&str>) -> CmdResult<FilePair> {
    let (before, before_size) = git::blob_text_at(cwd, base, path, FILE_CONTENTS_LIMIT).map_err(err)?;
    let (after, after_size) = match head {
        Some(h) => git::blob_text_at(cwd, h, path, FILE_CONTENTS_LIMIT).map_err(err)?,
        None => {
            if !working_tree_path_contained(cwd, path) {
                return Err("Refusing to read working-tree path outside repository root.".into());
            }
            git::working_file_with_size(cwd, path)
        }
    };
    Ok(FilePair { before, after, before_size, after_size })
}

fn file_contents_batch_sync(cwd: &Path, items: &[FileContentsBatchItem], base: &str, head: Option<&str>) -> CmdResult<Vec<FilePair>> {
    let before_paths: Vec<&str> = items
        .iter()
        .map(|item| item.old_path.as_deref().unwrap_or(item.path.as_str()))
        .collect();
    let befores = git::blob_text_batch(cwd, base, &before_paths, FILE_CONTENTS_LIMIT).map_err(err)?;
    let afters = match head {
        Some(h) => {
            let after_paths: Vec<&str> = items.iter().map(|item| item.path.as_str()).collect();
            git::blob_text_batch(cwd, h, &after_paths, FILE_CONTENTS_LIMIT).map_err(err)?
        }
        None => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                if !working_tree_path_contained(cwd, &item.path) {
                    return Err("Refusing to read working-tree path outside repository root.".into());
                }
                out.push(git::working_file_with_size(cwd, &item.path));
            }
            out
        }
    };
    Ok(befores
        .into_iter()
        .zip(afters)
        .map(|((before, before_size), (after, after_size))| FilePair { before, after, before_size, after_size })
        .collect())
}

#[tauri::command]
pub async fn file_contents_at(cwd: String, path: String, base: String, head: Option<String>) -> CmdResult<FilePair> {
    tauri::async_runtime::spawn_blocking(move || file_contents_at_sync(Path::new(&cwd), &path, &base, head.as_deref()))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn file_contents_batch(cwd: String, items: Vec<FileContentsBatchItem>, base: String, head: Option<String>) -> CmdResult<Vec<FilePair>> {
    tauri::async_runtime::spawn_blocking(move || file_contents_batch_sync(Path::new(&cwd), &items, &base, head.as_deref()))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn log_commits(cwd: String, range: Option<String>, limit: Option<u32>) -> CmdResult<Vec<git::CommitInfo>> {
    tauri::async_runtime::spawn_blocking(move || git::log_commits(Path::new(&cwd), range.as_deref(), limit.unwrap_or(100)).map_err(err))
        .await
        .map_err(err)?
}

// ------------------------------------------------------------------ agents (tabs)

use crate::session::{ImageInput, QueuedMessage, SendOutcome};
use crate::AppState;
use tauri::State;

#[tauri::command]
pub async fn prepare_continuation(state: State<'_, AppState>, session_id: String, tab_id: String, portable: Option<bool>) -> CmdResult<crate::continuation::Context> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        m.prepare_continuation(&session_id, &tab_id, portable == Some(true)).map_err(err)
    }).await.map_err(err)?
}

#[tauri::command]
/// Answers a list of `AgentEvent`, as the JSON the runtime has already written.
pub async fn load_tab_events(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<tauri::ipc::Response> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.shown_history(&session_id, &tab_id).map(tauri::ipc::Response::new).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn load_tab_events_tail(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    before: Option<u64>,
    limit: Option<usize>,
) -> CmdResult<crate::session::EventsTailPage> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.load_events_tail(&session_id, &tab_id, before, limit).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn session_share_create(state: State<'_, AppState>, session_id: String, settings: crate::local_sharing::LinkSettings, direct_only: bool) -> CmdResult<serde_json::Value> {
    state.pairing.create_share(session_id, settings, direct_only).await.map_err(err)
}
// Sharing reads and changes are runtime round trips, so none waits on the main thread (#661).
#[tauri::command]
pub async fn session_share_status(state: State<'_, AppState>, session_id: String) -> CmdResult<serde_json::Value> {
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.share_status(&session_id).map_err(err)).await.map_err(err)?
}
#[tauri::command]
pub async fn session_share_change(state: State<'_, AppState>, session_id: String, action: String, params: serde_json::Value) -> CmdResult<serde_json::Value> {
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.change_share(&session_id, &action, params).map_err(err)).await.map_err(err)?
}
#[tauri::command]
pub fn session_join_pending(state: State<'_, AppState>) -> Option<String> { state.pairing.pending_join() }
#[tauri::command]
pub async fn session_guest_join(state: State<'_, AppState>, link: String) -> CmdResult<serde_json::Value> {
    state.pairing.join_guest(link).await.map_err(err)
}
#[tauri::command]
pub fn session_guest_send(state: State<'_, AppState>, connection_id: String, request: serde_json::Value) -> CmdResult<()> {
    state.pairing.guest_send(&connection_id, request).map_err(err)
}
#[tauri::command]
pub fn session_guest_leave(state: State<'_, AppState>, connection_id: Option<String>) { state.pairing.leave_guest_connection(connection_id.as_deref()); }

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn send_message(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    text: String,
    images: Option<Vec<ImageInput>>,
    confirm_delivery: Option<bool>,
    pressed_at: Option<i64>,
    files: Option<Vec<crate::events::FileRef>>,
    prompt_request_id: Option<uuid::Uuid>,
    require_live_portfolio_manager: Option<bool>,
) -> CmdResult<SendOutcome> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let files = files.unwrap_or_default();
        if confirm_delivery.unwrap_or(false) && require_live_portfolio_manager.unwrap_or(false) {
            return Err(err("Cannot combine confirmDelivery with requireLivePortfolioManager."));
        }
        if confirm_delivery.unwrap_or(false) {
            if !files.is_empty() { return Err(err("A handoff cannot carry attached files.")); }
            m.send_confirmed(&session_id, &tab_id, text).map_err(err)
        } else if require_live_portfolio_manager.unwrap_or(false) {
            m.send_portfolio_manager(&session_id, &tab_id, text, images.unwrap_or_default(), pressed_at, files, prompt_request_id).map_err(err)
        } else {
            m.send_pressed(&session_id, &tab_id, text, images.unwrap_or_default(), pressed_at, files, prompt_request_id).map_err(err)
        }
    })
        .await
        .map_err(err)?
}

/// Copy files into one new folder of the session's attachments folder
/// (PRO-290), for a message to carry. Refuses reserved names, files over the
/// size limit and more than ten.
#[tauri::command]
pub async fn store_attachments(session_id: String, files: Vec<crate::attachments::FileInput>) -> CmdResult<Vec<crate::events::FileRef>> {
    tauri::async_runtime::spawn_blocking(move || crate::attachments::store_confined(&session_id, &files).map_err(err)).await.map_err(err)?
}

/// Size and media type of dropped or picked paths, in the order given.
#[tauri::command]
pub async fn inspect_attachments(paths: Vec<String>) -> CmdResult<Vec<crate::attachments::FileFacts>> {
    tauri::async_runtime::spawn_blocking(move || Ok(crate::attachments::inspect_confined(&paths))).await.map_err(err)?
}

/// One part of a file attached to a message for a machine (PRO-407), read
/// here so only its bytes are uploaded, never its path.
#[tauri::command]
pub async fn read_attachment_part(path: String, offset: u64) -> CmdResult<crate::attachments::FilePart> {
    tauri::async_runtime::spawn_blocking(move || crate::attachments::read_part_confined(&path, offset).map_err(err)).await.map_err(err)?
}

/// A file tab's Download: a copy of a stored attachment, written where the
/// person chose in the save dialog.
#[tauri::command]
pub async fn save_attachment_copy(window: tauri::WebviewWindow, path: String, to: String) -> CmdResult<()> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || crate::attachments::save_copy(&path, &to).map_err(err)).await.map_err(err)?
}

/// The chat drew a message it sent (#727): its timings go into the tab's
/// diagnostics beside the runtime's, so a slow send can be traced to a step.
#[tauri::command]
pub async fn report_send_shown(state: State<'_, AppState>, session_id: String, tab_id: String, seq: u64, timings: crate::session::SendShown) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.note_shown(&session_id, &tab_id, seq, &timings).map_err(err)).await.map_err(err)?
}

/// Content-free view transition evidence, kept beside the tab's diagnostics.
#[tauri::command]
pub async fn report_terminal_view(state: State<'_, AppState>, session_id: String, tab_id: String, report: crate::session::TerminalViewReport) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.note_terminal_view(&session_id, &tab_id, &report).map_err(err)).await.map_err(err)?
}

/// What the window showed of a tab's warning, or what was done in it (#815).
/// The report is labels and numbers only (`recovery_log::UiReport` refuses
/// anything else); the app's own build is put on it here. Recording is best
/// effort: the window does not wait on it or show its failure.
#[tauri::command]
pub async fn report_recovery_ui(state: State<'_, AppState>, session_id: String, tab_id: String, report: crate::recovery_log::UiReport) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    let report = report.bounded(env!("CARGO_PKG_VERSION"));
    tauri::async_runtime::spawn_blocking(move || m.note_incident_ui(&session_id, &tab_id, &report).map_err(err)).await.map_err(err)?
}

/// The recovery banner's "Resend last prompt": the prompt the tab's agent
/// never received, sent again as it was (#663). Sending starts the CLI, so
/// it does not run on the main thread.
#[tauri::command]
pub async fn resend_unsent(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<SendOutcome> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.resend_unsent(&session_id, &tab_id).map_err(err)).await.map_err(err)?
}

/// "Send again" on a message the agent dropped unanswered, taking another
/// prompt in its place (#722): sent as a new message, as it was sent.
#[tauri::command]
pub async fn resend_message(state: State<'_, AppState>, session_id: String, tab_id: String, seq: u64) -> CmdResult<SendOutcome> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.resend_message(&session_id, &tab_id, seq).map_err(err)).await.map_err(err)?
}

/// Press Enter in a new session for the handoff left in its input (#662).
#[tauri::command]
pub async fn submit_waiting_prompt(state: State<'_, AppState>, session_id: String, tab_id: String, seq: u64) -> CmdResult<bool> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.submit_waiting(&session_id, &tab_id, seq).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn interrupt_turn(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<bool> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.interrupt(&session_id, &tab_id).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn tab_handoff(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<crate::session::HandoffInfo> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.handoff(&session_id, &tab_id).map_err(err)).await.map_err(err)?
}

/// Opening the terminal view of an experimental Codex tab: Codex continues in
/// its own terminal interface on the same thread, and the tab stays there.
/// It waits for admission and a confirmed exit, so never on the main thread.
#[tauri::command]
pub async fn tab_to_terminal(state: State<'_, AppState>, session_id: String, tab_id: String, transition_id: Option<uuid::Uuid>) -> CmdResult<bool> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.to_terminal(&session_id, &tab_id, transition_id).map_err(err)).await.map_err(err)?
}

/// The terminal pane a tab's CLI is running in, or nothing if it is not.
/// A window that opened after the CLI did never saw the pane announced.
#[tauri::command]
pub async fn tab_pane(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<Option<crate::session::TabPtyEvent>> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.pane_of(&session_id, &tab_id).map_err(err)).await.map_err(err)?
}

/// Start a tab's own CLI. PTY-first tabs are the CLI, so opening one starts
/// it; harnesses that still run headless do nothing here. `opened`: the tab
/// was only shown, which leaves the agent of a set-aside session, or one
/// stopped for sitting idle, for its next message to start (#696).
#[tauri::command]
pub async fn ensure_tab_started(state: State<'_, AppState>, session_id: String, tab_id: String, opened: Option<bool>) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        if opened == Some(true) { m.start_on_open(&session_id, &tab_id) } else { m.ensure_started(&session_id, &tab_id) }.map_err(err)
    })
    .await
    .map_err(err)?
}

/// Stopping and the three settings below all wait for the CLI in the pane to
/// really be gone before they answer, so none of them runs on the main thread.
#[tauri::command]
pub async fn stop_tab(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.stop(&session_id, &tab_id).map_err(err)).await.map_err(err)?
}

/// Start a tab's agent again with the secrets the person approved for it.
/// `false` where it gets them with the next message.
#[tauri::command]
pub async fn restart_tab_with_approvals(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<bool> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.restart_with_approvals(&session_id, &tab_id).map_err(err)).await.map_err(err)?
}

/// Change a reader-owned follow-up queue, persisting before acknowledging.
#[tauri::command]
pub async fn change_held_queue(state: State<'_, AppState>, session_id: String, tab_id: String, change: crate::session::held::Change) -> CmdResult<SendOutcome> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.change_held(&session_id, &tab_id, change).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn preview_reset_chat(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    end_seq: u64,
    boundary: Option<crate::checkpoints::ResetBoundary>,
) -> CmdResult<crate::session::ResetChatPreview> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.preview_reset_chat(&session_id, &tab_id, end_seq, boundary).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn reset_chat(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    end_seq: Option<u64>,
    reset_files: bool,
    confirm: Option<String>,
    boundary: Option<crate::checkpoints::ResetBoundary>,
) -> CmdResult<Option<String>> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.reset_chat(&session_id, &tab_id, end_seq, reset_files, confirm.as_deref(), boundary).map_err(err)).await.map_err(err)?
}

/// Send a message the CLI holds behind its running turn now: interrupt, then type it.
#[tauri::command]
pub async fn send_queued_now(state: State<'_, AppState>, session_id: String, tab_id: String, seq: u64) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.send_queued_now(&session_id, &tab_id, seq).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn cancel_queued(state: State<'_, AppState>, session_id: String, tab_id: String, message_id: String) -> CmdResult<Option<QueuedMessage>> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.cancel_queued(&session_id, &tab_id, &message_id).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn list_queued(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<Vec<QueuedMessage>> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.queued(&session_id, &tab_id).map_err(err)).await.map_err(err)?
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn respond_permission(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    request_id: String,
    option_id: String,
    message: Option<String>,
    secret_handle_id: Option<String>,
) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        m.respond_permission_with_secret(
            &session_id,
            &tab_id,
            &request_id,
            &option_id,
            message.as_deref(),
            secret_handle_id.as_deref(),
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn answer_questions(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    request_id: String,
    answers: std::collections::HashMap<String, String>,
) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.answer_questions(&session_id, &tab_id, &request_id, answers).map_err(err)).await.map_err(err)?
}

/// Answer a question the agent's CLI drew in its own terminal (PRO-460):
/// option `choice`, or with none, dismiss it as its Escape does.
#[tauri::command]
pub async fn answer_terminal_prompt(state: State<'_, AppState>, session_id: String, tab_id: String, prompt_id: String, choice: Option<usize>) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.answer_terminal_prompt(&session_id, &tab_id, &prompt_id, choice).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn set_tab_model(state: State<'_, AppState>, session_id: String, tab_id: String, model: String) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.set_model(&session_id, &tab_id, &model).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn set_tab_permission_mode(state: State<'_, AppState>, session_id: String, tab_id: String, mode: String) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.set_permission_mode(&session_id, &tab_id, &mode).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn set_tab_effort(state: State<'_, AppState>, session_id: String, tab_id: String, effort: Option<String>) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.set_effort(&session_id, &tab_id, effort.as_deref()).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn set_tab_unread(state: State<'_, AppState>, session_id: String, tab_id: String, unread: bool) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.set_tab_unread(&session_id, &tab_id, unread).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn set_tabs_unread(state: State<'_, AppState>, tabs: Vec<index::UnreadTab>, unread: bool) -> CmdResult<Vec<SessionEntry>> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.set_tabs_unread(&tabs, unread).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn mark_tab_read(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<()> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.mark_read(&session_id, &tab_id).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn tab_status(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<TabStatus> {
    let m = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || m.status_of(&session_id, &tab_id).map_err(err)).await.map_err(err)?
}

/// The picker's list. Claude, Codex and Antigravity depend on the signed-in
/// account and on the CLI installed here, so they are read from their CLIs and
/// cached; the rest is static. `refresh` is what the picker sends when it opens, so a
/// model added (or retired) mid-session shows up without a restart. Ordering
/// and the hidden-harness filter both live in `models::offered`.
#[tauri::command]
pub async fn list_models(state: State<'_, AppState>, refresh: Option<bool>) -> CmdResult<Vec<crate::models::Model>> {
    let cache = state.codex_models.clone();
    let refresh = refresh.unwrap_or(false);
    // Each asks its own CLI; neither waits on the other.
    let claude = tauri::async_runtime::spawn_blocking(move || crate::harness::claude::models::get(refresh));
    let codex = tauri::async_runtime::spawn_blocking(move || cache.get(refresh));
    let antigravity = tauri::async_runtime::spawn_blocking(crate::structured_chat::acp::read_for_pickers);
    let (claude, codex) = (claude.await.map_err(err)?, codex.await.map_err(err)?);
    antigravity.await.map_err(err)?;
    // Reads settings and OpenCode's files (whose key file is retried while
    // OpenCode rewrites it), so off the async workers too.
    tauri::async_runtime::spawn_blocking(move || crate::models::offered(claude, codex)).await.map_err(err)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelLoadoutSlotInput {
    pub agent: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default)]
    pub fast: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultLaunchInput {
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// Mirror desktop's 5 favourite/quick model slots and default launch choice to
/// `$TERMINALX_HOME/model-loadouts.json` so mobile `sessions.options` and
/// `models.loadouts` observe the same defaults.
#[tauri::command]
pub async fn save_model_loadouts(
    slots: Vec<Option<ModelLoadoutSlotInput>>,
    default_launch: Option<DefaultLaunchInput>,
) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = store::root()?;
        let normalized_slots: Vec<Option<ModelLoadoutSlotInput>> = (0..5)
            .map(|idx| {
                slots.get(idx).and_then(|item| item.as_ref()).and_then(|slot| {
                    let agent = slot.agent.trim();
                    let model = slot.model.trim();
                    if agent.is_empty() || model.is_empty() {
                        return None;
                    }
                    let effort = slot.effort.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
                    Some(ModelLoadoutSlotInput {
                        agent: agent.to_string(),
                        model: model.to_string(),
                        effort,
                        fast: agent == "claude" && slot.fast,
                    })
                })
            })
            .collect();
        let normalized_default = default_launch.and_then(|launch| {
            let agent = launch.agent.trim();
            if agent.is_empty() {
                return None;
            }
            let model = launch.model.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            let effort = launch.effort.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            Some(DefaultLaunchInput {
                agent: agent.to_string(),
                model,
                effort,
            })
        });
        let payload = serde_json::json!({
            "slots": normalized_slots,
            "defaultLaunch": normalized_default,
        });
        store::write_json(&root.join("model-loadouts.json"), &payload)
    })
    .await
    .map_err(err)?
    .map_err(err)
}

#[tauri::command]
pub fn frontend_log(level: String, message: String) {
    match level.as_str() {
        "error" => log::error!("[webview] {message}"),
        // Chatty by nature — a line per dictation result — so it sits at the
        // level a reader has to ask for.
        "debug" => log::debug!("[webview] {message}"),
        _ => log::info!("[webview] {message}"),
    }
}

// ------------------------------------------------------------------ status bar

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusBarPatch {
    pub visible: Option<bool>,
    pub usage: Option<bool>,
    pub resources: Option<bool>,
    pub percent: Option<crate::store::settings::StatusPercent>,
    pub usage_mode: Option<crate::store::settings::StatusUsageMode>,
    pub usage_refresh_minutes: Option<u32>,
}

#[tauri::command]
pub async fn status_bar_settings() -> CmdResult<crate::store::settings::StatusBarSettings> {
    tauri::async_runtime::spawn_blocking(|| store::settings::load().status_bar)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn set_status_bar_settings(app: AppHandle, window: tauri::WebviewWindow, patch: StatusBarPatch) -> CmdResult<crate::store::settings::StatusBarSettings> {
    require_main_window(&window)?;
    if let Some(value) = patch.usage_refresh_minutes {
        if !crate::store::settings::USAGE_REFRESH_MINUTES.contains(&value) {
            return Err(format!("Usage cannot refresh every {value} minutes."));
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        if let Some(value) = patch.visible {
            settings.status_bar.visible = value;
        }
        if let Some(value) = patch.usage {
            settings.status_bar.usage = value;
        }
        if let Some(value) = patch.resources {
            settings.status_bar.resources = value;
        }
        if let Some(value) = patch.percent {
            settings.status_bar.percent = value;
        }
        if let Some(value) = patch.usage_mode {
            settings.status_bar.usage_mode = value;
        }
        if let Some(value) = patch.usage_refresh_minutes {
            settings.status_bar.usage_refresh_minutes = value;
        }
        store::settings::save(&settings).map_err(err)?;
        crate::status::set_menu_checked(&app, settings.status_bar.visible);
        let _ = app.emit(crate::status::SETTINGS_EVENT, &settings.status_bar);
        Ok(settings.status_bar)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn status_usage_snapshot(state: State<'_, AppState>) -> CmdResult<crate::status::usage::UsageSnapshot> {
    let manager = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || manager.usage_snapshot().map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn status_usage_refresh(state: State<'_, AppState>, manual: Option<bool>) -> CmdResult<crate::status::usage::UsageSnapshot> {
    let manager = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || manager.refresh_usage(manual.unwrap_or(false)).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn quota_pace_get(
    state: State<'_, AppState>,
    range: Option<String>,
) -> CmdResult<crate::status::usage::pace::QuotaPaceSnapshot> {
    let manager = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        require_portfolio_cmd_enabled()?;
        manager.quota_pace(range.as_deref()).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn status_codex_reset(state: State<'_, AppState>) -> CmdResult<crate::status::usage::UsageSnapshot> {
    let manager = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || manager.reset_codex_usage().map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn status_resource_overview(state: State<'_, AppState>) -> CmdResult<serde_json::Value> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.resource_overview().map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn status_resource_sample(state: State<'_, AppState>) -> CmdResult<serde_json::Value> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.resource_sample().map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn status_resource_kill(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    pane_id: String,
    confirmed: Option<bool>,
) -> CmdResult<serde_json::Value> {
    require_main_window(&window)?;
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.resource_kill(&pane_id, confirmed.unwrap_or(false)).map_err(err))
        .await
        .map_err(err)?
}

// ------------------------------------------------------------------ files & commands

#[tauri::command]
pub async fn list_files(cwd: String, limit: Option<usize>) -> CmdResult<crate::files::FileList> {
    tauri::async_runtime::spawn_blocking(move || crate::files::list_all_confined(Path::new(&cwd), limit.unwrap_or(60_000)))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub async fn search_files(cwd: String, query: String, limit: Option<usize>, include_ignored: Option<bool>) -> CmdResult<Vec<crate::files::FileHit>> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::files::search_confined(Path::new(&cwd), &query, limit.unwrap_or(40), include_ignored.unwrap_or(false)).map_err(err)
    })
    .await
    .map_err(err)?
}

/// How many files `search_files` looks through in this checkout.
#[tauri::command]
pub async fn count_files(cwd: String, include_ignored: Option<bool>) -> CmdResult<crate::files::FileCount> {
    tauri::async_runtime::spawn_blocking(move || crate::files::count_confined(Path::new(&cwd), include_ignored.unwrap_or(false)).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub fn invalidate_file_index(cwd: String) {
    crate::files::invalidate(Path::new(&cwd));
}

#[tauri::command]
pub async fn list_slash_commands(cwd: String, harness: String) -> CmdResult<Vec<harness::claude::commands::SlashCommand>> {
    match harness.as_str() {
        "claude" => tauri::async_runtime::spawn_blocking(move || harness::claude::commands::list(Path::new(&cwd)).map_err(err))
            .await
            .map_err(err)?,
        "codex" => tauri::async_runtime::spawn_blocking(move || harness::codex::commands::list(Path::new(&cwd)).map_err(err))
            .await
            .map_err(err)?,
        _ => Ok(Vec::new()),
    }
}

#[tauri::command]
pub async fn mcp_status(cwd: String, harness: String, refresh: Option<bool>) -> CmdResult<crate::mcp::McpStatusSnapshot> {
    let force = refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || crate::mcp::status(Path::new(&cwd), &harness, force))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn read_subagent_transcript(
    session_id: String,
    tab_id: String,
    call_id: String,
    prompt_hint: Option<String>,
) -> CmdResult<harness::claude::sidechain::SidechainTranscript> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(session) = store::index::get(&session_id).ok() else {
            return harness::claude::sidechain::SidechainTranscript::unavailable(&call_id);
        };
        let Some(tab) = session.tabs.iter().find(|t| t.id == tab_id) else {
            return harness::claude::sidechain::SidechainTranscript::unavailable(&call_id);
        };
        if tab.harness != "claude" {
            return harness::claude::sidechain::SidechainTranscript::unavailable(&call_id);
        }
        let Some(provider_id) = tab.provider_session_id.as_deref().filter(|s| !s.is_empty()) else {
            return harness::claude::sidechain::SidechainTranscript::unavailable(&call_id);
        };
        let Some(projects) = harness::claude::transcript::projects_root() else {
            return harness::claude::sidechain::SidechainTranscript::unavailable(&call_id);
        };
        let main = harness::claude::transcript::locate_in(&projects, &session.cwd, provider_id);
        harness::claude::sidechain::read_sidechain_for_call(&main, &call_id, prompt_hint.as_deref())
    })
    .await
    .map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageFile {
    pub media_type: String,
    pub data: String,
    pub name: String,
}

/// Read an image the reader dropped or picked, as base64 for the wire.
#[tauri::command]
pub async fn read_image_file(path: String) -> CmdResult<Option<ImageFile>> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Read;
        const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
        let p = Path::new(&path);
        let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        let media = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            _ => return Ok(None),
        };
        let (canonical, file) = crate::files::open_confined_read_in(p, &crate::files::allowed_read_roots(), true, false).map_err(err)?;
        let meta = file.metadata().map_err(err)?;
        if !meta.is_file() || meta.len() > MAX_IMAGE_BYTES {
            return Ok(None);
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.take(MAX_IMAGE_BYTES + 1).read_to_end(&mut bytes).map_err(err)?;
        if bytes.len() as u64 > MAX_IMAGE_BYTES {
            return Ok(None);
        }
        use base64::Engine as _;
        Ok(Some(ImageFile {
            media_type: media.into(),
            data: base64::engine::general_purpose::STANDARD.encode(bytes),
            name: canonical.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        }))
    })
    .await
    .map_err(err)?
}

// ------------------------------------------------------------------ git actions & PRs

fn branch_neighbors(session: &index::SessionEntry) -> anyhow::Result<Vec<index::SessionEntry>> {
    let cwd = crate::paths::canonicalize(&session.cwd)?;
    Ok(index::stored()?.iter().filter(|neighbor| crate::paths::canonicalize(&neighbor.cwd).ok().as_ref() == Some(&cwd)).cloned().collect())
}

fn neighbors_working(sessions: &crate::local_runtime::sessions::Sessions, neighbors: &[index::SessionEntry]) -> anyhow::Result<bool> {
    // Several conversations may share one checkout. Use live runtime status,
    // reusing the index/canonical paths during a refresh's two status checks.
    for neighbor in neighbors {
        for tab in &neighbor.tabs {
            if matches!(sessions.status_of(&neighbor.id, &tab.id)?, index::TabStatus::InProgress | index::TabStatus::Waiting) { return Ok(true); }
        }
    }
    Ok(false)
}

fn branch_agent_working(sessions: &crate::local_runtime::sessions::Sessions, session: &index::SessionEntry) -> anyhow::Result<bool> {
    neighbors_working(sessions, &branch_neighbors(session)?)
}

#[tauri::command]
pub async fn branch_step_refresh(app: AppHandle, state: State<'_, AppState>, session_id: String, mode: crate::branch_step::Refresh) -> CmdResult<crate::branch_step::Snapshot> {
    let sessions = state.sessions().map_err(err)?;
    github_work(move || {
        let session = index::get(&session_id).map_err(err)?;
        let neighbors = branch_neighbors(&session).map_err(err)?;
        let working = neighbors_working(&sessions, &neighbors).map_err(err)?;
        let mut snapshot = crate::branch_step::preview(&session, working, mode).map_err(err)?;
        if snapshot.state != crate::branch_step::Step::Hidden && neighbors_working(&sessions, &neighbors).map_err(err)? {
            snapshot.state = crate::branch_step::Step::AgentWorking;
            snapshot.actions.clear();
        }
        let _ = app.emit(crate::branch_step::EVENT, &snapshot);
        Ok(snapshot)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn branch_step_account(session_id: String, action: crate::branch_step::Action, authority: Option<crate::data_privacy::Ticket>) -> CmdResult<crate::branch_step::Account> {
    github_action_work(authority, move || {
        let session = index::get(&session_id).map_err(err)?;
        crate::branch_step::account(&session, action).map_err(err)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn branch_step_action(state: State<'_, AppState>, session_id: String, request: crate::branch_step::Request, authority: Option<crate::data_privacy::Ticket>) -> CmdResult<String> {
    let sessions = state.sessions().map_err(err)?;
    github_action_work(authority, move || {
        let session = index::get(&session_id).map_err(err)?;
        let _guard = crate::branch_step::RunGuard::acquire(&session.cwd).map_err(err)?;
        let working = branch_agent_working(&sessions, &session).map_err(err)?;
        let now = crate::branch_step::read(&session, working, request.action).map_err(err)?;
        if branch_agent_working(&sessions, &session).map_err(err)? { return Err("Wait for the agent to finish before running a Git action.".into()); }
        match crate::branch_step::act(&session, &now, &request, || {
            anyhow::ensure!(!branch_agent_working(&sessions, &session)?, "Wait for the agent to finish before running a Git action.");
            Ok(())
        }).map_err(err)? {
            crate::branch_step::Outcome::Done(message) => Ok(message),
            crate::branch_step::Outcome::Prompt(prompt) => {
                let tab = request.tab_id.as_deref().and_then(|id| session.tab(id)).ok_or_else(|| "Select an agent tab first.".to_string())?;
                sessions.send_confirmed(&session.id, &tab.id, prompt).map_err(err)?;
                Ok("Sent to the agent. Progress and results appear in this conversation.".into())
            }
        }
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn git_commit(cwd: String, message: String, paths: Option<Vec<String>>) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        if paths.as_deref().is_some_and(|paths| !paths.is_empty()) {
            git::commit_all(Path::new(&cwd), &message, paths.as_deref())
        } else {
            git::commit_staged_or_all(Path::new(&cwd), &message)
        }
        .map_err(err)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn git_identity() -> CmdResult<Option<git::Identity>> {
    tauri::async_runtime::spawn_blocking(git::global_identity).await.map_err(err)
}

#[tauri::command]
pub async fn git_push(cwd: String) -> CmdResult<String> {
    github_work(move || git::push(Path::new(&cwd)).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn git_has_remote(cwd: String) -> CmdResult<bool> {
    tauri::async_runtime::spawn_blocking(move || git::has_remote(Path::new(&cwd)).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn git_add_remote(window: tauri::WebviewWindow, cwd: String, url: String) -> CmdResult<()> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || git::add_remote(Path::new(&cwd), &url).map_err(err)).await.map_err(err)?
}

/// The GitLab CLI's sign-in, for Settings → Connections while
/// Settings → Experimental → GitLab is on.
#[tauri::command]
pub async fn glab_connection_status() -> CmdResult<crate::github::ConnectionStatus> {
    use crate::forge::Forge;
    github_work(move || crate::forge::gitlab::GitlabForge.connection_status(None).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn gh_connection_status(cwd: Option<String>) -> CmdResult<crate::github::ConnectionStatus> {
    github_work(move || crate::forge::for_project(cwd.as_deref().map(Path::new)).and_then(|forge| forge.connection_status(cwd.as_deref().map(Path::new))).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn gh_login_start(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String, hostname: String) -> CmdResult<()> {
    require_main_window(&window)?;
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    github_work(move || runtime.terminals()?.github_login(&id, &hostname)).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn gh_create_repository(window: tauri::WebviewWindow, cwd: String, name: String, private: bool) -> CmdResult<()> {
    require_main_window(&window)?;
    github_work(move || crate::github::create_repository(Path::new(&cwd), &name, private).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn git_pull(cwd: String) -> CmdResult<String> {
    github_work(move || git::pull(Path::new(&cwd)).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn git_remote_url(cwd: String) -> CmdResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || git::remote_url(Path::new(&cwd))).await.map_err(err)
}

#[tauri::command]
pub async fn git_pull_rebase(cwd: String) -> CmdResult<bool> {
    tauri::async_runtime::spawn_blocking(move || git::pull_rebase_configured(Path::new(&cwd))).await.map_err(err)
}

#[tauri::command]
pub async fn git_discard(cwd: String, path: String, base: Option<String>, old_path: Option<String>) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || crate::checkpoints::discard(&cwd, &path, base.as_deref(), old_path.as_deref()).map_err(err)).await.map_err(err)?
}

/// The merge left in progress in a checkout, with what each of its
/// uncommitted files is; `None` when no merge is in progress.
#[tauri::command]
pub async fn unfinished_merge(cwd: String) -> CmdResult<Option<crate::unfinished_merge::UnfinishedMerge>> {
    tauri::async_runtime::spawn_blocking(move || crate::unfinished_merge::read(Path::new(&cwd)).map_err(err)).await.map_err(err)?
}

/// Commit the merge that was read (HEAD at `head`, merging `merge_head`).
#[tauri::command]
pub async fn commit_merge(cwd: String, head: String, merge_head: String) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || crate::unfinished_merge::commit(Path::new(&cwd), &head, &merge_head).map_err(err)).await.map_err(err)?
}

/// Abort the merge that was read (HEAD at `head`, merging `merge_head`).
#[tauri::command]
pub async fn abort_merge(cwd: String, head: String, merge_head: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || crate::unfinished_merge::abort(Path::new(&cwd), &head, &merge_head).map_err(err)).await.map_err(err)?
}

/// A conflicted file of the merge that was read, cut into its conflicts (PRO-293).
#[tauri::command]
pub async fn merge_conflict_file(cwd: String, head: String, merge_head: String, path: String) -> CmdResult<crate::merge_conflicts::ConflictFile> {
    tauri::async_runtime::spawn_blocking(move || crate::merge_conflicts::read(Path::new(&cwd), &head, &merge_head, &path).map_err(err)).await.map_err(err)?
}

/// Replace conflict `index` of a file with a side, or both, and the file as
/// written; refused when the file changed since `version`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn resolve_merge_conflict(
    cwd: String,
    head: String,
    merge_head: String,
    path: String,
    version: String,
    index: usize,
    choice: crate::merge_conflicts::ConflictChoice,
) -> CmdResult<crate::merge_conflicts::ConflictFile> {
    tauri::async_runtime::spawn_blocking(move || crate::merge_conflicts::resolve(Path::new(&cwd), &head, &merge_head, &path, &version, index, choice).map_err(err))
        .await
        .map_err(err)?
}

/// Stage a file with no conflict markers left; refused when it changed since
/// `version` or still has markers.
#[tauri::command]
pub async fn mark_conflict_resolved(cwd: String, head: String, merge_head: String, path: String, version: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || crate::merge_conflicts::mark_resolved(Path::new(&cwd), &head, &merge_head, &path, &version).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn git_checkout(cwd: String, name: String, create: bool) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || git::checkout_branch(Path::new(&cwd), &name, create).map_err(err)).await.map_err(err)?
}

/// "Create a branch here" on a detached HEAD (PRO-295): a branch at the
/// commit the checkout is on, named from `name` (the conversation's title)
/// as a new worktree is from its prompt, so the header can name it; a drawn
/// name when that has no letters or numbers, or is a branch already.
/// Returns the branch.
#[tauri::command]
pub async fn git_branch_here(app: AppHandle, project_path: String, cwd: String, name: Option<String>) -> CmdResult<String> {
    let project = project_path.clone();
    let branch = tauri::async_runtime::spawn_blocking(move || -> CmdResult<String> {
        let project = Path::new(&project_path);
        let cwd = Path::new(&cwd);
        let named = name.as_deref().map(names::from_prompt).filter(|name| !name.is_empty());
        let mut chosen = available_worktree_name(project, named.as_deref(), None)?;
        if named.is_some() && git::branch_exists(cwd, &git::worktree_branch_for(project, &chosen).map_err(err)?) {
            chosen = available_worktree_name(project, None, None)?;
        }
        git::branch_here(project, cwd, &chosen).map_err(err)
    }).await.map_err(err)??;
    let _ = app.emit(crate::session_ops::WORKSPACES_CHANGED_EVENT, project);
    Ok(branch)
}

/// Uncommitted changes: HEAD's tree against a snapshot of the checkout. The
/// snapshot (not `git diff <tree>`) is what makes untracked files count.
#[tauri::command]
pub async fn working_changes(cwd: String, hide_whitespace: Option<bool>) -> CmdResult<(String, Vec<git::ChangedFile>)> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git_limiter::with_lane(crate::git_limiter::GitLane::BackgroundPoll, || {
            let p = Path::new(&cwd);
            let head = git::head_tree(p).map_err(err)?;
            let snapshot = git::snapshot_tree(p).map_err(err)?;
            let files = if head == snapshot { Vec::new() } else { git::changes_between_options(p, &head, Some(&snapshot), hide_whitespace.unwrap_or(false)).map_err(err)? };
            Ok((head, files))
        })
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn working_change_sets(
    cwd: String,
    hide_whitespace: Option<bool>,
) -> CmdResult<(String, String, Vec<git::ChangedFile>, Vec<git::ChangedFile>)> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git_limiter::with_lane(crate::git_limiter::GitLane::BackgroundPoll, || {
            git::working_change_sets(Path::new(&cwd), hide_whitespace.unwrap_or(false)).map_err(err)
        })
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn git_stage_paths(cwd: String, paths: Vec<String>) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        git::stage_paths(Path::new(&cwd), &paths).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn git_unstage_paths(cwd: String, paths: Vec<String>) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        git::unstage_paths(Path::new(&cwd), &paths).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn git_unstage_all(cwd: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || git::unstage_all(Path::new(&cwd)).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn git_apply_hunk(
    cwd: String,
    path: String,
    old_path: Option<String>,
    index: usize,
    reverse: bool,
) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        git::apply_hunk(Path::new(&cwd), &path, old_path.as_deref(), index, reverse).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn git_hunk_count(
    cwd: String,
    path: String,
    old_path: Option<String>,
    staged: bool,
) -> CmdResult<usize> {
    tauri::async_runtime::spawn_blocking(move || {
        git::hunk_count(Path::new(&cwd), &path, old_path.as_deref(), staged).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn generate_commit_message(cwd: String, agent: String) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<String> {
        if !matches!(agent.as_str(), "claude" | "codex") {
            return Err("Choose Claude Code or Codex.".to_string());
        }
        let p = Path::new(&cwd);
        let diff = git::staged_diff(p, 48 * 1024).map_err(err)?;
        let prompt = format!("Write one concise conventional commit subject for these staged changes. Return only the subject, with no quotes or markdown.\n\n{diff}");
        let mut command = crate::binpath::command_for(crate::binpath::resolve(&agent).unwrap_or_else(|| std::path::PathBuf::from(&agent)));
        // Keep repository instructions and hooks out of this one-shot request;
        // the only repository content provided to the model is the staged diff.
        command.env("PATH", crate::binpath::login_path()).current_dir(std::env::temp_dir());
        if agent == "claude" {
            command.args(["-p", "--model", "haiku", "--output-format", "text", "--safe-mode", "--tools", ""]);
        } else {
            command.args(["exec", "--model", "gpt-5-mini", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "-"]);
        }
        // On stdin: a diff is too long for a command line, above all through a `.cmd` launcher.
        let output = crate::git::output_feeding(command, prompt.into_bytes(), std::time::Duration::from_secs(90))
            .map_err(|error| match error {
                crate::git::RunError::TimedOut => format!("{label} took too long. Try again.", label = if agent == "claude" { "Claude Code" } else { "Codex" }),
                crate::git::RunError::Failed(message) if is_agent_sign_in_error(&message) => format!("{} is signed out. Sign in to the agent, then try again.", if agent == "claude" { "Claude Code" } else { "Codex" }),
                crate::git::RunError::Failed(message) => format!("{} could not generate a commit message: {message}", if agent == "claude" { "Claude Code" } else { "Codex" }),
                _ => format!("{} could not start. Check that its CLI is installed.", if agent == "claude" { "Claude Code" } else { "Codex" }),
            })?;
        let subject = output.lines().map(str::trim).find(|line| !line.is_empty()).ok_or_else(|| "The agent returned an empty commit message.".to_string())?;
        Ok(subject.trim_matches(['`', '"', '\'']).to_string())
    }).await.map_err(err)?
}

fn is_agent_sign_in_error(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    [
        "not logged in",
        "sign in",
        "log in",
        "unauthorized",
        "authentication required",
        "api key",
    ]
    .iter()
    .any(|part| message.contains(part))
}

#[tauri::command]
pub async fn pr_associations(session_key: String, additions: Vec<crate::pr_associations::Association>) -> CmdResult<Vec<crate::pr_associations::Association>> {
    tauri::async_runtime::spawn_blocking(move || crate::pr_associations::for_session(&session_key, additions).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_search(cwd: String, query: String) -> CmdResult<Vec<crate::github::PullRequest>> {
    github_work(move || crate::github::search_prs(Path::new(&cwd), &query).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_attach(cwd: String, number: u64) -> CmdResult<String> {
    github_work(move || crate::github::attach_pr(Path::new(&cwd), number).map_err(err)).await.map_err(err)?
}

/// "Link pull request…" (PRO-294): the repository's open pull requests, and
/// which of them this session or another one already shows.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrLinkCandidates {
    #[serde(flatten)]
    open: crate::github::OpenPrs,
    /// Canonical URLs this session already shows (opened here or linked).
    here: Vec<String>,
    /// Canonical URLs another existing session shows.
    elsewhere: Vec<String>,
}

#[tauri::command]
pub async fn pr_link_candidates(cwd: String, session_key: String) -> CmdResult<PrLinkCandidates> {
    let open = github_work(move || crate::github::open_prs(Path::new(&cwd)).map_err(err)).await.map_err(err)??;
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<PrLinkCandidates> {
        let urls: Vec<String> = open.prs.iter().map(|row| row.pr.url.clone()).collect();
        let here = crate::pr_associations::for_session(&session_key, vec![])?.into_iter().map(|row| row.url).collect();
        let elsewhere = crate::pr_associations::linked_elsewhere(&session_key, &urls)?.into_keys().collect();
        Ok(PrLinkCandidates { open, here, elsewhere })
    }).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn pr_link(session_key: String, association: crate::pr_associations::Association) -> CmdResult<Vec<crate::pr_associations::Association>> {
    tauri::async_runtime::spawn_blocking(move || crate::pr_associations::link(&session_key, association).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_unlink(session_key: String, url: String) -> CmdResult<Vec<crate::pr_associations::Association>> {
    tauri::async_runtime::spawn_blocking(move || crate::pr_associations::unlink(&session_key, &url).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_associations_batch(session_keys: Vec<String>) -> CmdResult<std::collections::BTreeMap<String, Vec<crate::pr_associations::Association>>> {
    tauri::async_runtime::spawn_blocking(move || crate::pr_associations::for_sessions(&session_keys).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_overview(cwd: String, urls: Vec<String>) -> CmdResult<Vec<crate::github::BranchPr>> {
    github_work(move || crate::github::rows::overview(Path::new(&cwd), &urls).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_list(cwd: String, branch: String, authority: Option<crate::data_privacy::Ticket>) -> CmdResult<Vec<crate::github::PullRequest>> {
    github_action_work(authority, move || crate::forge::for_project(Some(Path::new(&cwd))).and_then(|forge| forge.prs_for_branch(Path::new(&cwd), &branch)).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_landed(cwd: String) -> CmdResult<crate::landed::Landed> {
    github_work(move || crate::landed::check(Path::new(&cwd), Path::new(&cwd), crate::landed::Fetch::Fresh)).await.map_err(err)
}

#[tauri::command]
pub async fn pr_details(cwd: String, number: u64, url: Option<String>, authority: Option<crate::data_privacy::Ticket>) -> CmdResult<crate::github::PullRequest> {
    github_action_work(authority, move || crate::forge::for_project(Some(Path::new(&cwd))).and_then(|forge| forge.pr_details(Path::new(&cwd), number, url.as_deref())).map_err(err)).await.map_err(err)?
}

/// Capture once at the start of a desktop Actions click/shortcut. The owner
/// incarnation and epoch survive delayed IPC replies; serialization transfers
/// no live lease. Every physical request still re-admits this original ticket.
#[tauri::command]
pub fn pr_check_authority() -> CmdResult<crate::data_privacy::Ticket> {
    let ticket = crate::github_process::ticket();
    ticket.enter().map_err(err)?;
    Ok(ticket)
}

#[tauri::command]
pub async fn pr_conversation(url: String) -> CmdResult<crate::github::conversation::Conversation> {
    github_work(move || crate::github::pr_conversation(&url).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_conversation_action(url: String, action: crate::github::conversation::Action) -> CmdResult<crate::github::conversation::Update> {
    github_work(move || crate::github::pr_conversation_action(&url, action).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_reviewer_search(url: String, query: String) -> CmdResult<Vec<String>> {
    github_work(move || crate::github::pr_reviewer_search(&url, &query).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_check_log(cwd: String, pr_url: String, check_url: String, failed: bool) -> CmdResult<crate::github::checks::CheckLog> {
    github_work(move || crate::github::checks::log(Path::new(&cwd), &pr_url, &check_url, failed).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_check_rerun(cwd: String, pr_url: String, check_url: String, failed: bool, authority: crate::data_privacy::Ticket) -> CmdResult<()> {
    github_action_work(Some(authority), move || crate::github::checks::rerun(Path::new(&cwd), &pr_url, &check_url, failed).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_check_fix_attachment(session_id: String, tab_id: String, pr_url: String, authority: crate::data_privacy::Ticket) -> CmdResult<crate::github::checks::FixAttachment> {
    github_action_work(Some(authority), move || crate::github::checks::prepare_fix(&session_id, &tab_id, &pr_url).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_review_threads(url: String) -> CmdResult<crate::github::reviews::ReviewThreads> {
    github_work(move || crate::github::reviews::list(&url).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_review_files(url: String, head: String, base: String) -> CmdResult<Vec<crate::github::reviews::ReviewFile>> {
    github_work(move || crate::github::reviews::files(&url, &head, &base).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_review_resolve(url: String, thread_id: String, resolved: bool) -> CmdResult<()> {
    github_work(move || crate::github::reviews::resolve(&url, &thread_id, resolved).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_review_reply(url: String, thread_id: String, body: String) -> CmdResult<()> {
    github_work(move || crate::github::reviews::reply(&url, &thread_id, &body).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_create(cwd: String, title: String, body: String, base: Option<String>, draft: bool, session_id: Option<String>) -> CmdResult<String> {
    github_work(move || {
        let forge = crate::forge::for_project(Some(Path::new(&cwd))).map_err(err)?;
        let url = forge.create_pr(Path::new(&cwd), &title, &body, base.as_deref(), draft).map_err(err)?;
        if let Some(session) = session_id {
            let record = match forge.kind() {
                crate::forge::ForgeKind::Github => crate::pr_associations::record_local,
                crate::forge::ForgeKind::Gitlab => crate::pr_associations::record_local_gitlab,
            };
            record(&session, Path::new(&cwd), &url, &crate::git::current_branch(Path::new(&cwd)).unwrap_or_default())
                .map_err(|error| format!("Created {url}, but saving its session association failed: {error:#}"))?;
        }
        Ok(url)
    })
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn pr_merge(cwd: String, number: u64, method: String, url: Option<String>, head_sha: Option<String>) -> CmdResult<()> {
    github_work(move || crate::forge::for_project(Some(Path::new(&cwd))).and_then(|forge| forge.merge(Path::new(&cwd), number, &method, url.as_deref(), head_sha.as_deref())).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_set_auto_merge(cwd: String, number: u64, enable: bool, method: Option<String>, url: Option<String>) -> CmdResult<()> {
    github_work(move || crate::forge::github_only(Path::new(&cwd)).and_then(|()| crate::github::set_auto_merge(Path::new(&cwd), number, enable, method.as_deref(), url.as_deref())).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_stack(cwd: String, number: u64) -> CmdResult<Option<crate::github::stack::PrStack>> {
    github_work(move || crate::github::stack::read_stack(Path::new(&cwd), number).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_merge_stack(
    cwd: String,
    entries: Vec<crate::github::stack::StackMergeEntry>,
    root_base: String,
    method: String,
) -> CmdResult<crate::github::stack::MergeStackResult> {
    github_work(move || crate::github::stack::merge_stack(Path::new(&cwd), &entries, &root_base, &method).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn graphite_state(cwd: String) -> CmdResult<crate::graphite::GraphiteState> {
    tauri::async_runtime::spawn_blocking(move || crate::graphite::state(Path::new(&cwd)).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn graphite_sync(cwd: String) -> CmdResult<crate::graphite::GraphiteSyncResult> {
    tauri::async_runtime::spawn_blocking(move || crate::graphite::sync(Path::new(&cwd)).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn pr_delete_branch(cwd: String, number: u64, url: Option<String>) -> CmdResult<()> {
    github_work(move || crate::forge::github_only(Path::new(&cwd)).and_then(|()| crate::github::delete_merged_branch(Path::new(&cwd), number, url.as_deref())).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pr_ready(cwd: String, number: u64, url: Option<String>) -> CmdResult<()> {
    github_work(move || crate::forge::github_only(Path::new(&cwd)).and_then(|()| crate::github::ready_associated_pr(Path::new(&cwd), number, url.as_deref())).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn gh_available() -> CmdResult<bool> {
    tauri::async_runtime::spawn_blocking(crate::github::available)
        .await
        .map_err(err)
}

// ------------------------------------------------------------------ terminals

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn pty_spawn(
    state: State<'_, AppState>,
    id: String,
    cwd: String,
    cols: u16,
    rows: u16,
    command: Option<String>,
    title: Option<String>,
    secret_handle_id: Option<String>,
) -> CmdResult<()> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || {
        runtime
            .terminals()?
            .spawn_with_secret(
                &id,
                &cwd,
                cols,
                rows,
                command.as_deref(),
                title.as_deref(),
                secret_handle_id.as_deref(),
            )
    })
    .await
    .map_err(err)?
    .map_err(err)
}

#[tauri::command]
pub async fn pty_local_links(state: State<'_, AppState>, id: String) -> CmdResult<serde_json::Value> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.local_links(&id)).await.map_err(err)?.map_err(err)
}


#[tauri::command]
pub async fn listening_sessions(sessions: Vec<crate::sidebar_activity::SessionDirectory>) -> CmdResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || crate::sidebar_activity::listening_sessions(sessions)).await.map_err(err)
}

/// Which of these shell tabs are running a command now, for a close that would end it.
#[tauri::command]
pub async fn pty_busy(state: State<'_, AppState>, ids: Vec<String>) -> CmdResult<Vec<String>> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.busy(&ids)).await.map_err(err)?.map_err(err)
}

/// The shell tabs that are open, in every session: a window loaded after
/// they were opened (the floating one, a reload) lists them from this.
#[tauri::command]
pub async fn pty_shells(state: State<'_, AppState>) -> CmdResult<Vec<crate::pty::ShellPane>> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.shells()).await.map_err(err)?.map_err(err)
}

/// The agents in front of terminals right now (#437), for a window that
/// loads after they were started.
#[tauri::command]
pub async fn pane_agents(state: State<'_, AppState>) -> CmdResult<Vec<crate::session::follow::PaneAgent>> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.pane_agents().map_err(err)).await.map_err(err)?
}

/// Start a tab's agent again on one of the tab's conversations (#437): the
/// one it holds, or one it held before another agent was run in its terminal.
///
/// `account` (#980): on that agent account instead — "Switch account" on a
/// tab, "Continue with …" at a usage limit. A running agent is restarted on
/// it and resumes the conversation it holds; one that is not running starts
/// on it with `provider_session_id`. The account stays the tab's.
#[tauri::command]
pub async fn tab_resume_conversation(app: AppHandle, session_id: String, tab_id: String, harness: String, provider_session_id: String, account: Option<String>) -> CmdResult<()> {
    let manager = app.state::<AppState>().sessions().map_err(err)?;
    let account = crate::session_ops::requested_account(account.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(account) = account.as_deref() {
            if manager.switch_account(&session_id, &tab_id, account).map_err(err)? {
                return Ok(());
            }
        }
        manager.resume_conversation(&session_id, &tab_id, &harness, &provider_session_id).map_err(err)
    }).await.map_err(err)?
}

/// The person is typing in a tab's composer (#981): automatic account
/// switching leaves the tab alone meanwhile. Best effort.
#[tauri::command]
pub async fn tab_note_typing(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<()> {
    let Ok(sessions) = state.sessions() else { return Ok(()) };
    tauri::async_runtime::spawn_blocking(move || sessions.note_typing(&session_id, &tab_id)).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn pty_rename(state: State<'_, AppState>, id: String, title: String) -> CmdResult<()> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.rename(&id, &title)).await.map_err(err)?.map_err(err)
}

/// Move an existing shell between the dock and tabs in every window.
#[tauri::command]
pub async fn pty_set_docked(state: State<'_, AppState>, id: String, docked: bool) -> CmdResult<crate::pty::ShellPane> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.set_docked(&id, docked)).await.map_err(err)?.map_err(err)
}

/// Save selected terminal output privately alongside this session's attachments.
#[tauri::command]
pub async fn save_terminal_selection(state: State<'_, AppState>, session_id: String, tab_id: String, text: String) -> CmdResult<String> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.save_terminal_selection(&session_id, &tab_id, &text)).await.map_err(err)?.map_err(err)
}

/// Dump a shell pane's recent vt100 scrollback to a private session attachment file (PRO-213).
#[tauri::command]
pub async fn dump_terminal_output(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    pane_id: String,
    max_lines: Option<usize>,
) -> CmdResult<crate::session::TerminalOutputDump> {
    let sessions = state.sessions().map_err(err)?;
    let max = max_lines.unwrap_or(400);
    tauri::async_runtime::spawn_blocking(move || sessions.dump_terminal_output(&session_id, &tab_id, &pane_id, max))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Discover Claude Code sub-agents in `<cwd>/.claude/agents` and `~/.claude/agents` (PRO-213).
#[tauri::command]
pub async fn list_claude_subagents(cwd: String) -> CmdResult<Vec<harness::claude::subagents::ClaudeSubagent>> {
    tauri::async_runtime::spawn_blocking(move || Ok(harness::claude::subagents::list(Path::new(&cwd))))
        .await
        .map_err(err)?
}

/// Link an extra directory to an agent tab (PRO-213).
#[tauri::command]
pub async fn add_tab_directory(state: State<'_, AppState>, session_id: String, tab_id: String, path: String) -> CmdResult<Vec<String>> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.add_tab_directory(&session_id, &tab_id, &path))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Remove a linked directory from an agent tab (PRO-213).
#[tauri::command]
pub async fn remove_tab_directory(state: State<'_, AppState>, session_id: String, tab_id: String, path: String) -> CmdResult<Vec<String>> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.remove_tab_directory(&session_id, &tab_id, &path))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Cycle permission mode live via Shift+Tab on Claude (restart fallback on Codex) (PRO-216).
#[tauri::command]
pub async fn cycle_tab_permission_mode(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<()> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.cycle_permission_mode(&session_id, &tab_id))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Toggle Claude Fast mode live via `/fast` (PRO-216).
#[tauri::command]
pub async fn set_tab_fast_mode(state: State<'_, AppState>, session_id: String, tab_id: String, enabled: bool) -> CmdResult<()> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.set_fast_mode(&session_id, &tab_id, enabled))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Dismiss a Fast mode credit/availability warning notice on a tab (PRO-216).
#[tauri::command]
pub async fn dismiss_tab_fast_mode_notice(state: State<'_, AppState>, session_id: String, tab_id: String) -> CmdResult<()> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.dismiss_fast_mode_notice(&session_id, &tab_id))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub async fn pty_write(state: State<'_, AppState>, id: String, data: String) -> CmdResult<()> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.write(&id, data.as_bytes())).await.map_err(err)?.map_err(err)
}

/// The window shows this pane: send it the pane's output as raw bytes, the
/// scrollback so far first. No base64, no JSON, and no other listener hears it.
/// `token` names this attachment in the acknowledgements and the detach that follow.
#[tauri::command]
pub async fn pty_attach(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String, token: String, channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>) -> CmdResult<()> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || runtime.attach(&label, &id, &token, Box::new(move |bytes| channel.send(tauri::ipc::InvokeResponseBody::Raw(bytes.to_vec())).is_ok())))
        .await.map_err(err)?.map_err(err)
}

/// Sized output: two little-endian u16 dimensions followed by raw PTY bytes.
/// Zero dimensions mean replay, or an owner predating output size metadata.
#[tauri::command]
pub async fn pty_attach_sized(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String, token: String, channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>) -> CmdResult<()> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || runtime.attach_sized_framed(&label, &id, &token, Box::new(move |frame| {
        channel.send(tauri::ipc::InvokeResponseBody::Raw(frame)).is_ok()
    }))).await.map_err(err)?.map_err(err)
}

/// The window has drawn `drawn` bytes of the pane's output since it attached (flow control).
/// Acknowledgements and detaches are written to the window's runtime
/// connection, which waits when the runtime stops reading it.
#[tauri::command]
pub async fn pty_ack(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String, token: String, drawn: u64) -> CmdResult<()> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || runtime.ack(&label, &id, &token, drawn)).await.map_err(err)?.map_err(err)
}

/// A freshly loaded window: whatever its previous page was shown is gone.
/// Only this window's views: another window goes on showing its terminals.
#[tauri::command]
pub async fn pty_detach_all(window: tauri::WebviewWindow, state: State<'_, AppState>) -> CmdResult<()> {
    let Some(runtime) = state.runtime() else { return Ok(()) };
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || runtime.detach_window(&label)).await.map_err(err)
}

#[tauri::command]
pub async fn pty_detach(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String, token: String) -> CmdResult<()> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || runtime.detach(&label, &id, &token)).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn pty_resize(state: State<'_, AppState>, id: String, cols: u16, rows: u16) -> CmdResult<()> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.resize(&id, cols, rows)).await.map_err(err)?.map_err(err)
}

/// Asked by every window as it loads: a runtime round trip, off the main thread.
#[tauri::command]
pub async fn mobile_terminal_drivers(state: State<'_, AppState>) -> CmdResult<Vec<String>> {
    let pairing = state.pairing.clone();
    tauri::async_runtime::spawn_blocking(move || pairing.mobile_driven_tabs().map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn pty_kill(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    let runtime = state.runtime().ok_or_else(|| state.runtime_error.lock().unwrap().clone())?;
    tauri::async_runtime::spawn_blocking(move || runtime.terminals()?.kill(&id)).await.map_err(err)?.map_err(err)
}

/// The webview's answer to a `terminal_perf_request` event.
#[tauri::command]
pub fn terminal_perf_reply(id: String, result: serde_json::Value) {
    crate::terminal_perf::reply(&id, result);
}

/// Whether the person lets the command line use cloud workspaces (PRO-40).
#[tauri::command]
pub async fn cloud_control_setting() -> CmdResult<bool> {
    tauri::async_runtime::spawn_blocking(crate::cloud_control::enabled)
        .await
        .map_err(err)
}

/// What became of a request to change the switch: what it is now and, when
/// it did not turn on, why (`declined`, `backoff:<seconds>`, `busy`, `expired`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudControlSettingChange {
    enabled: bool,
    refused: Option<String>,
}

/// Turn the switch on or off. Turning it on asks the person in a native
/// dialog first, which neither the window nor computer use can answer.
#[tauri::command]
pub async fn cloud_control_set_setting(app: tauri::AppHandle, enabled: bool) -> Result<CloudControlSettingChange, String> {
    if enabled && !crate::cloud_control::enabled() {
        let answer = cloud_control_question(
            app,
            "Let agents in local sessions control cloud VMs?".to_string(),
            "Agents in local sessions will be able to list your organizations' cloud VMs, read conversations, send messages, launch sessions, and wake or create VMs within your permissions. This authorizes billed compute without another confirmation. Agents can stop and wake VMs without asking again. Stopping still requires the caller to acknowledge that running agent turns end.".to_string(),
            "Turn on".to_string(),
        )
        .await;
        if answer != crate::cloud_control::Answer::Accepted {
            return Ok(CloudControlSettingChange { enabled: crate::cloud_control::enabled(), refused: Some(answer.wire()) });
        }
    }
    crate::cloud_control::set_enabled(enabled)?;
    Ok(CloudControlSettingChange { enabled: crate::cloud_control::enabled(), refused: None })
}

/// Whether agents may publish team artifacts (PRO-158).
#[tauri::command]
pub fn team_artifacts_publish_setting() -> bool {
    crate::team_artifact_control::enabled()
}

/// Turn "Let agents publish team artifacts" on (after the person agrees in a native dialog) or off.
#[tauri::command]
pub async fn team_artifacts_publish_set_setting(app: tauri::AppHandle, enabled: bool) -> Result<CloudControlSettingChange, String> {
    if enabled && !crate::team_artifact_control::enabled() {
        let answer = cloud_control_question(
            app,
            "Let agents publish team artifacts?".to_string(),
            "Agents in local sessions will be able to publish files from their session's folder to everyone in your organization. Tabs that ask before acting still ask you each time; tabs that run without asking publish without another question.".to_string(),
            "Turn on".to_string(),
        )
        .await;
        if answer != crate::cloud_control::Answer::Accepted {
            return Ok(CloudControlSettingChange { enabled: crate::team_artifact_control::enabled(), refused: Some(answer.wire()) });
        }
    }
    crate::team_artifact_control::set_enabled(enabled)?;
    Ok(CloudControlSettingChange { enabled: crate::team_artifact_control::enabled(), refused: None })
}

/// Ask the person about a cloud request that came from the command line.
/// Answers `accepted`, `declined`, `expired` (not answered in time),
/// `busy` (another question is on screen) or `backoff:<seconds>` (they
/// refused or left one unanswered a moment ago and are not asked again yet).
#[tauri::command]
pub async fn cloud_control_confirm(app: tauri::AppHandle, what: String, ok_label: String) -> String {
    let message = format!("A terminalx command (run by you or by an agent in a local session) asks to {what}");
    cloud_control_question(app, "Cloud VM request".to_string(), message, ok_label).await.wire()
}

/// One native question, one at a time.
///
/// - **Only the agree button agrees.** The dialog has three buttons (see
///   [`cloud_control_buttons`]): "Refuse" first and default, so Return
///   refuses; the agree button; and "Close", which is where the platform
///   reports every dismissal (Escape, the window's close box). Anything but
///   the agree button is a refusal.
/// - **It expires.** The caller is answered after [`QUESTION_TTL`] whether or
///   not the person has answered. An expired request is dropped: the dialog
///   may still be on screen (it cannot be closed from here), and pressing
///   anything on it later does nothing. No other question is shown until it
///   is gone, and the back-off starts when it expired.
/// - Computer-use actions are refused for as long as the dialog is on screen.
///
/// [`QUESTION_TTL`]: crate::cloud_control::QUESTION_TTL
pub(crate) async fn cloud_control_question(app: tauri::AppHandle, title: String, message: String, ok_label: String) -> crate::cloud_control::Answer {
    cloud_control_question_with_details(app, title, message, None, ok_label).await
}

/// Optional reveal stays inside the native consent boundary. It never grants
/// consent or extends the deadline; only the explicit agreement button does.
pub(crate) async fn cloud_control_question_with_details(app: tauri::AppHandle, title: String, message: String, revealed: Option<String>, ok_label: String) -> crate::cloud_control::Answer {
    use crate::cloud_control::{question_answered, question_begin, question_closed, question_expired, Confirming, QUESTION_TTL};
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    // Kept short and on one line: the label comes from this app, but never trust its length.
    let ok_label: String = ok_label.chars().filter(|c| !c.is_control()).take(40).collect();
    if let Err(answer) = question_begin(std::time::Instant::now()) {
        return answer;
    }
    let message = format!("{message}\n\nIf this is not answered within {} seconds the request is dropped, and answering later does nothing.", QUESTION_TTL.as_secs());
    let revealed = revealed.map(|text| format!("{text}\n\nThis request expires after {} seconds, including time spent reviewing values.", QUESTION_TTL.as_secs()));
    let deadline = std::time::Instant::now() + QUESTION_TTL;
    let agree = ok_label.clone();
    let mut dialog = tauri::async_runtime::spawn_blocking(move || {
        let _open = Confirming::begin();
        let mut show_values = false;
        loop {
            if std::time::Instant::now() >= deadline { return false; }
            let toggle = if show_values { "Hide values" } else { "Reveal values" };
            let buttons = if revealed.is_some() {
                cloud_control_review_buttons(toggle, &ok_label)
            } else { cloud_control_buttons(&ok_label) };
            let pressed = app.dialog()
                .message(if show_values { revealed.as_ref().unwrap_or(&message) } else { &message })
                .title(&title).kind(MessageDialogKind::Warning).buttons(buttons)
                .blocking_show_with_result();
            if revealed.is_some() && matches!(&pressed, tauri_plugin_dialog::MessageDialogResult::Custom(label) if label == toggle) {
                show_values = !show_values;
                continue;
            }
            return cloud_control_agreed(&pressed, &agree);
        }
    });
    match tokio::time::timeout(QUESTION_TTL, &mut dialog).await {
        Ok(pressed) => question_answered(pressed.unwrap_or(false), std::time::Instant::now()),
        Err(_) => {
            let answer = question_expired(std::time::Instant::now());
            // The dialog is still up. Wait for it to go, ignoring what was pressed.
            tauri::async_runtime::spawn(async move {
                let _ = dialog.await;
                question_closed();
            });
            answer
        }
    }
}

const CLOUD_CONTROL_REFUSE: &str = "Refuse";
const CLOUD_CONTROL_CLOSE: &str = "Close";

/// The question's buttons. Which slot each label sits in matters, because
/// the dialog layer reports a dismissal as its *cancel* slot and then renames
/// the result to that slot's label (tauri-plugin-dialog `desktop.rs`: rfd
/// answers `Cancel` for Escape and the close box on Linux and Windows):
///
/// - yes: "Refuse" (first, so it is the default and Return refuses);
/// - no: the agree label;
/// - cancel: "Close". A dismissal lands here and nowhere else.
///
/// With two buttons the agree label would have to take the cancel slot, and
/// every dismissal would come back as agreement.
pub(crate) fn cloud_control_buttons(agree: &str) -> tauri_plugin_dialog::MessageDialogButtons {
    tauri_plugin_dialog::MessageDialogButtons::YesNoCancelCustom(CLOUD_CONTROL_REFUSE.to_string(), agree.to_string(), CLOUD_CONTROL_CLOSE.to_string())
}

/// The review uses the default slot to toggle visibility, with the same
/// explicit agreement and dismissal slots as ordinary native questions.
fn cloud_control_review_buttons(toggle: &str, agree: &str) -> tauri_plugin_dialog::MessageDialogButtons {
    tauri_plugin_dialog::MessageDialogButtons::YesNoCancelCustom(toggle.into(), agree.into(), CLOUD_CONTROL_CLOSE.into())
}

/// Whether the dialog's result is the explicit agree button, and nothing else.
pub(crate) fn cloud_control_agreed(pressed: &tauri_plugin_dialog::MessageDialogResult, agree: &str) -> bool {
    matches!(pressed, tauri_plugin_dialog::MessageDialogResult::Custom(label)
        if label == agree && label != CLOUD_CONTROL_REFUSE && label != CLOUD_CONTROL_CLOSE)
}

/// The window's answer to a `cloud_control_request` event (PRO-40).
#[tauri::command]
pub fn cloud_control_reply(id: String, result: serde_json::Value) {
    crate::cloud_control::reply(&id, result);
}

// ------------------------------------------------------------------ files & editor

#[tauri::command]
pub async fn list_dir(root: String, rel: String) -> CmdResult<Vec<crate::files::DirEntry>> {
    tauri::async_runtime::spawn_blocking(move || crate::files::list_dir_confined(Path::new(&root), &rel)).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn read_text_file(window: tauri::WebviewWindow, path: String, to_edit: Option<bool>) -> CmdResult<crate::files::TextFile> {
    let allow_link_grants = require_main_window(&window).is_ok();
    let read = if to_edit == Some(true) { crate::files::read_to_edit_confined } else { crate::files::read_text_confined };
    tauri::async_runtime::spawn_blocking(move || read(Path::new(&path), allow_link_grants))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub async fn write_text_file(path: String, content: String, base_mtime_ms: Option<u64>, encoding: Option<String>) -> CmdResult<u64> {
    tauri::async_runtime::spawn_blocking(move || crate::files::write_text_confined(Path::new(&path), &content, base_mtime_ms, encoding.as_deref())).await.map_err(err)?.map_err(err)
}

/// Exclusive create: refused when the path already exists.
#[tauri::command]
pub async fn create_text_file(path: String, content: String, encoding: Option<String>) -> CmdResult<u64> {
    tauri::async_runtime::spawn_blocking(move || crate::files::create_text_confined(Path::new(&path), &content, encoding.as_deref())).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn read_whole_text_file(window: tauri::WebviewWindow, path: String) -> CmdResult<String> {
    let allow_link_grants = require_main_window(&window).is_ok();
    tauri::async_runtime::spawn_blocking(move || crate::files::read_whole_text_confined(Path::new(&path), allow_link_grants))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Local-main-window only: the file tab's Download, to a path the person chose in a save dialog.
#[tauri::command]
pub async fn export_file(window: tauri::WebviewWindow, to: String, from: Option<String>, content: Option<String>) -> CmdResult<u64> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || crate::files::export_file_confined(Path::new(&to), from.as_deref().map(Path::new), content.as_deref()))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub async fn file_mtime(window: tauri::WebviewWindow, path: String) -> CmdResult<Option<u64>> {
    let allow_link_grants = require_main_window(&window).is_ok();
    tauri::async_runtime::spawn_blocking(move || crate::files::stat_mtime_confined(Path::new(&path), allow_link_grants))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn inspect_local_path(window: tauri::WebviewWindow, base: String, path: String) -> CmdResult<crate::files::LocalPathInfo> {
    let allow_outside = require_main_window(&window).is_ok();
    tauri::async_runtime::spawn_blocking(move || {
        if allow_outside {
            crate::files::inspect_local_path_for_main(Path::new(&base), Path::new(&path))
        } else {
            crate::files::inspect_local_path_confined(Path::new(&base), Path::new(&path))
        }
    })
    .await
    .map_err(err)?
    .map_err(err)
}

/// Local-main-window only (not ACP/paired RPC): grant read-only access to one
/// exact canonical regular file explicitly opened from a chat/markdown link so
/// TerminalX's file/media pane can display it without opening writes or folder listing.
#[tauri::command]
pub async fn authorize_local_file_read(window: tauri::WebviewWindow, path: String) -> CmdResult<()> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || crate::files::authorize_local_link_file(Path::new(&path)))
        .await
        .map_err(err)?
        .map_err(err)?;
    Ok(())
}

/// Local-main-window only (not ACP/paired RPC): open an existing filesystem
/// object with the OS default application, blocking executables, scripts,
/// bundles, disk images, shortcuts, HTML, and SVG files.
#[tauri::command]
pub async fn open_local_path(app: AppHandle, window: tauri::WebviewWindow, path: String) -> CmdResult<()> {
    require_main_window(&window)?;
    let path = tauri::async_runtime::spawn_blocking(move || crate::files::validate_open_local_path(Path::new(&path)))
        .await
        .map_err(err)?
        .map_err(err)?;
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(err)
}

#[tauri::command]
pub async fn search_text(
    root: String,
    query: String,
    regex: bool,
    case_sensitive: bool,
    whole_word: Option<bool>,
    limit: Option<usize>,
    replacement: Option<String>,
) -> CmdResult<crate::files::TextSearch> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::files::search_text_confined(Path::new(&root), &query, regex, case_sensitive, whole_word.unwrap_or(false), limit.unwrap_or(500), replacement.as_deref())
    })
    .await
    .map_err(err)?
    .map_err(err)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn replace_text(
    root: String,
    query: String,
    replacement: String,
    regex: bool,
    case_sensitive: bool,
    whole_word: Option<bool>,
    targets: Option<Vec<crate::files::ReplaceTarget>>,
    skip: Option<Vec<String>>,
) -> CmdResult<crate::files::ReplaceReport> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::files::replace_text_confined(Path::new(&root), &query, &replacement, regex, case_sensitive, whole_word.unwrap_or(false), targets, &skip.unwrap_or_default())
    })
    .await
    .map_err(err)?
    .map_err(err)
}

// ------------------------------------------------------------------ notifications

/// What macOS says about TerminalX's banners: "granted", "denied", "ask" or
/// "unknown" (see `notification_permission`). Asking waits on the system, so
/// it runs on the blocking pool, off the webview's IPC thread.
#[tauri::command]
pub async fn notification_permission() -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(|| crate::notification_permission::permission().to_string()).await.map_err(err)
}

/// Combined OS notification status: real permission (`alertSetting` + `alertStyle` on macOS),
/// Focus / Do Not Disturb state, and whether 1-click OS Notification Settings deep-linking is available (PRO-607).
#[tauri::command]
pub async fn notification_os_status() -> CmdResult<crate::notifications_native::NotificationOsStatus> {
    tauri::async_runtime::spawn_blocking(crate::notifications_native::os_status).await.map_err(err)
}

/// Dispatch a native OS notification carrying `{ sessionId, tabId, paneId }` for click-to-focus (PRO-607).
/// Returns `true` when delivered natively, or `false` when running in a non-bundled dev binary / fallback OS.
#[tauri::command]
pub async fn show_native_notification(
    app: AppHandle,
    request: crate::notifications_native::NativeNotificationRequest,
) -> CmdResult<bool> {
    crate::notifications_native::show_native(&app, request).await
}

/// Open the OS notification settings pane for TerminalX (PRO-607).
#[tauri::command]
pub fn open_notification_settings(app: AppHandle) -> CmdResult<()> {
    crate::notifications_native::open_notification_settings(Some(&app.config().identifier))
}

/// Clear delivered native OS notifications belonging to `session_id` (PRO-607).
#[tauri::command]
pub fn dismiss_session_notifications(session_id: String) {
    crate::notifications_native::dismiss_session_notifications(&session_id);
}

/// Whether TerminalX desktop notifications are enabled (`settings.json#notifications`, PRO-147).
#[tauri::command]
pub fn get_notifications_enabled() -> bool {
    crate::store::settings::load().notifications
}

/// Persist `settings.json#notifications` and broadcast the new value to every window (PRO-147).
#[tauri::command]
pub async fn set_notifications_enabled(app: AppHandle, window: tauri::WebviewWindow, enabled: bool) -> CmdResult<bool> {
    require_main_window(&window)?;
    let saved = tauri::async_runtime::spawn_blocking(move || {
        let mut settings = crate::store::settings::load();
        settings.notifications = enabled;
        crate::store::settings::save(&settings)?;
        Ok::<bool, anyhow::Error>(settings.notifications)
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    let _ = app.emit("notifications_setting_changed", saved);
    let _ = app.emit("settings_file_changed", ());
    Ok(saved)
}

/// Which notifications this Mac is allowed to push to mobile devices (`settings.json#mobilePush`).
#[tauri::command]
pub fn get_mobile_push_settings() -> crate::store::settings::MobilePushSettings {
    crate::store::settings::load().mobile_push
}

/// Persist `settings.json#mobilePush` and broadcast the new value to every window.
#[tauri::command]
pub async fn set_mobile_push_settings(
    app: AppHandle,
    window: tauri::WebviewWindow,
    mobile_push: crate::store::settings::MobilePushSettings,
) -> CmdResult<crate::store::settings::MobilePushSettings> {
    require_main_window(&window)?;
    let saved = tauri::async_runtime::spawn_blocking(move || {
        let mut settings = crate::store::settings::load();
        settings.mobile_push = mobile_push;
        crate::store::settings::save(&settings)?;
        Ok::<crate::store::settings::MobilePushSettings, anyhow::Error>(settings.mobile_push)
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    let _ = app.emit("mobile_push_settings_changed", &saved);
    let _ = app.emit("settings_file_changed", ());
    Ok(saved)
}

// ------------------------------------------------------------------ dictation

#[tauri::command]
pub fn dictation_available() -> bool {
    crate::dictation::Dictation::available()
}

// Opening a microphone means talking to CoreAudio, which walks every audio
// device on the system and can block for a second or more. A synchronous
// command runs on the thread that services the webview's IPC — the main thread
// — so these hop onto the blocking pool and return as soon as the work is
// handed over.
#[tauri::command]
pub async fn dictation_start(app: AppHandle, state: State<'_, AppState>, personalization: Option<crate::transcription::context::ContextRequest>) -> CmdResult<()> {
    let (dictation, transcription) = (state.dictation.clone(), state.transcription.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let context = crate::transcription::context::RunContext::prepare(personalization.unwrap_or_default());
        dictation.start(app, transcription, context)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn dictation_stop(app: AppHandle, state: State<'_, AppState>) -> CmdResult<()> {
    let dictation = state.dictation.clone();
    tauri::async_runtime::spawn_blocking(move || dictation.stop(app)).await.map_err(err)?
}

// ------------------------------------------------------------------ transcription models

#[tauri::command]
pub async fn transcription_models(state: State<'_, AppState>) -> CmdResult<Vec<crate::transcription::ModelRow>> {
    let transcription = state.transcription.clone();
    tauri::async_runtime::spawn_blocking(move || transcription.models())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn transcription_download(app: AppHandle, state: State<'_, AppState>, id: String) -> CmdResult<()> {
    let transcription = state.transcription.clone();
    tauri::async_runtime::spawn_blocking(move || transcription.downloads.start(app, &id).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub fn transcription_cancel_download(state: State<'_, AppState>, id: String) {
    state.transcription.downloads.cancel(&id);
}

#[tauri::command]
pub async fn transcription_delete(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    let transcription = state.transcription.clone();
    tauri::async_runtime::spawn_blocking(move || transcription.delete(&id).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn transcription_set_model(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    let transcription = state.transcription.clone();
    tauri::async_runtime::spawn_blocking(move || transcription.set_model(&id).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn transcription_preferences(state: State<'_, AppState>) -> CmdResult<crate::transcription::TranscriptionPreferences> {
    let transcription = state.transcription.clone();
    tauri::async_runtime::spawn_blocking(move || transcription.preferences())
        .await
        .map_err(err)
}

/// Enumerates input devices, so it must stay off the IPC thread and must only
/// be invoked in response to an explicit input-picker or dictation action.
#[tauri::command]
pub async fn transcription_inputs(state: State<'_, AppState>) -> CmdResult<Vec<crate::transcription::audio::InputDevice>> {
    let transcription = state.transcription.clone();
    tauri::async_runtime::spawn_blocking(move || transcription.inputs()).await.map_err(err)
}

#[tauri::command]
pub async fn transcription_set_input(state: State<'_, AppState>, device: Option<String>) -> CmdResult<()> {
    let transcription = state.transcription.clone();
    tauri::async_runtime::spawn_blocking(move || transcription.set_input(device).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn transcription_set_mute(state: State<'_, AppState>, mute: bool) -> CmdResult<()> {
    let transcription = state.transcription.clone();
    tauri::async_runtime::spawn_blocking(move || transcription.set_mute(mute).map_err(err))
        .await
        .map_err(err)?
}

// GitHub work captures privacy authority before entering the blocking queue.
fn github_work<F, R>(work: F) -> tauri::async_runtime::JoinHandle<R>
where F: FnOnce() -> R + Send + 'static, R: Send + 'static {
    tauri::async_runtime::spawn_blocking(crate::github_process::queued(work))
}

// An explicit Actions authority must never fall back to the current epoch,
// even when it has expired. Ordinary single-request reads capture before queueing.
fn github_action_work<F, R>(authority: Option<crate::data_privacy::Ticket>, work: F) -> tauri::async_runtime::JoinHandle<R>
where F: FnOnce() -> R + Send + 'static, R: Send + 'static {
    let ticket = authority.unwrap_or_else(crate::github_process::ticket);
    tauri::async_runtime::spawn_blocking(move || crate::github_process::with_ticket(ticket, work))
}

// ------------------------------------------------------------------ issues

pub type LinearStatus = crate::linear_oauth::LinearStatus;

fn linear_key() -> CmdResult<String> {
    crate::linear_oauth::require_auth_header().map_err(err)
}

#[tauri::command]
pub async fn issues_list(project_path: String, provider: String, filter: crate::issues::IssueFilter) -> CmdResult<Vec<crate::issues::Issue>> {
    github_work(move || match provider.as_str() {
        "github" => crate::issues::github_list(Path::new(&project_path), &filter).map_err(err),
        "linear" => crate::issues::linear_list(&linear_key()?, &filter).map_err(err),
        // The Jira project's key is named where Linear's team is.
        "jira" => {
            let project_key = filter.team_id.clone().filter(|key| !key.trim().is_empty()).ok_or_else(|| "Name the Jira project to list, such as ENG.".to_string())?;
            crate::issues::jira::jira_list(&project_key, &filter).map_err(err)
        }
        other => Err(format!("unknown issue provider {other}")),
    })
    .await
    .map_err(err)?
}

// Managing one issue: the contract is `crate::issue_ops` (mirrored in
// src/lib/issueOps.ts). A failure is an `IssueOpError` with a kind and a fixed
// message, and every write answers with the issue as re-read from the provider.

type IssueOpResult<T> = Result<T, crate::issue_ops::IssueOpError>;

async fn issue_op<T: Send + 'static>(
    project_path: String,
    provider: crate::issue_ops::Provider,
    op: impl FnOnce(&crate::issue_ops::Target) -> IssueOpResult<T> + Send + 'static,
) -> IssueOpResult<T> {
    github_work(move || op(&crate::issue_ops::Target::resolve(Path::new(&project_path), provider)?))
        .await
        .map_err(|_| crate::issue_ops::IssueOpError::new(crate::issue_ops::IssueOpErrorKind::Other, provider))?
}

#[tauri::command]
pub async fn issue_details(project_path: String, provider: crate::issue_ops::Provider, id: String) -> IssueOpResult<crate::issue_ops::IssueDetails> {
    issue_op(project_path, provider, move |target| crate::issue_ops::details(target, &id)).await
}

#[tauri::command]
pub async fn issue_comments(project_path: String, provider: crate::issue_ops::Provider, id: String, cursor: Option<String>) -> IssueOpResult<crate::issue_ops::CommentsPage> {
    issue_op(project_path, provider, move |target| crate::issue_ops::comments(target, &id, cursor.as_deref())).await
}

/// What the pickers offer: for an issue's repository or team (`id`), or for
/// a new Linear issue in `team_id`. Cached per repository or team; `refresh`
/// reads them again.
#[tauri::command]
pub async fn issue_options(project_path: String, provider: crate::issue_ops::Provider, id: Option<String>, team_id: Option<String>, refresh: Option<bool>) -> IssueOpResult<crate::issue_ops::IssueOptions> {
    issue_op(project_path, provider, move |target| crate::issue_ops::options(target, id.as_deref(), team_id.as_deref(), refresh.unwrap_or(false))).await
}

/// Who the reader is to the provider, named as `issue_set_assignees` takes people.
#[tauri::command]
pub async fn issue_viewer(project_path: String, provider: crate::issue_ops::Provider) -> IssueOpResult<crate::issue_ops::IssueUser> {
    issue_op(project_path, provider, crate::issue_ops::viewer::viewer).await
}

#[tauri::command]
pub async fn issue_comment_add(project_path: String, provider: crate::issue_ops::Provider, id: String, body: String) -> IssueOpResult<crate::issue_ops::IssueComment> {
    issue_op(project_path, provider, move |target| crate::issue_ops::comment_add(target, &id, &body)).await
}

#[tauri::command]
pub async fn issue_comment_edit(project_path: String, provider: crate::issue_ops::Provider, id: String, comment_id: String, body: String) -> IssueOpResult<crate::issue_ops::IssueComment> {
    issue_op(project_path, provider, move |target| crate::issue_ops::comment_edit(target, &id, &comment_id, &body)).await
}

#[tauri::command]
pub async fn issue_comment_delete(project_path: String, provider: crate::issue_ops::Provider, id: String, comment_id: String) -> IssueOpResult<()> {
    issue_op(project_path, provider, move |target| crate::issue_ops::comment_delete(target, &id, &comment_id)).await
}

#[tauri::command]
pub async fn issue_set_state(project_path: String, provider: crate::issue_ops::Provider, id: String, change: crate::issue_ops::StateChange) -> IssueOpResult<crate::issue_ops::IssueDetails> {
    issue_op(project_path, provider, move |target| crate::issue_ops::set_state(target, &id, &change)).await
}

/// The whole set: Linear user ids (one or none), GitHub logins (up to 10).
#[tauri::command]
pub async fn issue_set_assignees(project_path: String, provider: crate::issue_ops::Provider, id: String, assignees: Vec<String>) -> IssueOpResult<crate::issue_ops::IssueDetails> {
    issue_op(project_path, provider, move |target| crate::issue_ops::set_assignees(target, &id, &assignees)).await
}

/// The whole set: Linear label ids, GitHub label names.
#[tauri::command]
pub async fn issue_set_labels(project_path: String, provider: crate::issue_ops::Provider, id: String, labels: Vec<String>) -> IssueOpResult<crate::issue_ops::IssueDetails> {
    issue_op(project_path, provider, move |target| crate::issue_ops::set_labels(target, &id, &labels)).await
}

#[tauri::command]
pub async fn issue_set_priority(project_path: String, provider: crate::issue_ops::Provider, id: String, priority: u8) -> IssueOpResult<crate::issue_ops::IssueDetails> {
    issue_op(project_path, provider, move |target| crate::issue_ops::set_priority(target, &id, priority)).await
}

#[tauri::command]
pub async fn issue_set_title(project_path: String, provider: crate::issue_ops::Provider, id: String, title: String) -> IssueOpResult<crate::issue_ops::IssueDetails> {
    issue_op(project_path, provider, move |target| crate::issue_ops::set_title(target, &id, &title)).await
}

#[tauri::command]
pub async fn issue_set_description(project_path: String, provider: crate::issue_ops::Provider, id: String, edit: crate::issue_ops::DescriptionEdit) -> IssueOpResult<crate::issue_ops::IssueDetails> {
    issue_op(project_path, provider, move |target| crate::issue_ops::set_description(target, &id, &edit)).await
}

#[tauri::command]
pub async fn issue_create(project_path: String, provider: crate::issue_ops::Provider, input: crate::issue_ops::IssueCreate) -> IssueOpResult<crate::issue_ops::IssueDetails> {
    issue_op(project_path, provider, move |target| crate::issue_ops::create(target, &input)).await
}

/// Make sure a repository has these labels, with this computer's own `gh`:
/// also for a project on another machine, whose folder is not here.
#[tauri::command]
pub async fn issue_labels_ensure(project_path: String, repo: String, labels: Vec<String>) -> IssueOpResult<()> {
    github_work(move || {
        let path = Path::new(&project_path);
        let cwd = if path.is_dir() { path.to_path_buf() } else { std::env::temp_dir() };
        crate::issue_ops::github::ensure_labels(&cwd, &repo, &labels)
    })
    .await
    .map_err(|_| crate::issue_ops::IssueOpError::new(crate::issue_ops::IssueOpErrorKind::Other, crate::issue_ops::Provider::Github))?
}

/// The project's Markdown issue templates (`.github/ISSUE_TEMPLATE/*.md`), from its checkout or cloud repository.
#[tauri::command]
pub async fn issue_templates(project_path: String) -> IssueOpResult<Vec<crate::issue_ops::templates::IssueTemplate>> {
    github_work(move || crate::issue_ops::templates::load(Path::new(&project_path)))
        .await
        .map_err(|_| crate::issue_ops::IssueOpError::new(crate::issue_ops::IssueOpErrorKind::Other, crate::issue_ops::Provider::Github))?
}

#[tauri::command]
pub async fn linear_status() -> CmdResult<LinearStatus> {
    tauri::async_runtime::spawn_blocking(|| crate::linear_oauth::global().status())
        .await
        .map_err(err)
}

/// Store a key after checking it answers; an empty key disconnects.
#[tauri::command]
pub async fn linear_set_api_key(window: tauri::WebviewWindow, key: String) -> CmdResult<LinearStatus> {
    require_main_window(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let key = key.trim().to_string();
        let mut s = store::settings::load();
        if key.is_empty() {
            s.linear_api_key = None;
            s.linear_viewer = None;
            store::settings::save(&s).map_err(err)?;
            let status = crate::linear_oauth::global().status();
            crate::linear_oauth::global().emit(&app);
            return Ok(status);
        }
        let viewer = crate::issues::linear_viewer(&key).map_err(err)?;
        s.linear_api_key = Some(key);
        s.linear_viewer = Some(viewer);
        store::settings::save(&s).map_err(err)?;
        let status = crate::linear_oauth::global().status();
        crate::linear_oauth::global().emit(&app);
        Ok(status)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn linear_oauth_start(window: tauri::WebviewWindow) -> CmdResult<LinearStatus> {
    require_main_window(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || crate::linear_oauth::global().start_oauth(&app).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn linear_oauth_paste_callback(window: tauri::WebviewWindow, link: String) -> CmdResult<LinearStatus> {
    require_main_window(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || crate::linear_oauth::global().paste_callback(&app, &link).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn linear_oauth_disconnect(window: tauri::WebviewWindow, clear_api_key: Option<bool>) -> CmdResult<LinearStatus> {
    require_main_window(&window)?;
    let app = window.app_handle().clone();
    let clear = clear_api_key.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        let status = crate::linear_oauth::global().disconnect(clear).map_err(err)?;
        crate::linear_oauth::global().emit(&app);
        Ok(status)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn linear_oauth_refresh(window: tauri::WebviewWindow) -> CmdResult<LinearStatus> {
    require_main_window(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let status = crate::linear_oauth::global().refresh_status().map_err(err)?;
        crate::linear_oauth::global().emit(&app);
        Ok(status)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn linear_oauth_cancel(window: tauri::WebviewWindow) -> CmdResult<LinearStatus> {
    require_main_window(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let status = crate::linear_oauth::global().cancel_pending();
        crate::linear_oauth::global().emit(&app);
        status
    })
    .await
    .map_err(err)
}

/// Jira's connection as Settings shows it: the site, the e-mail and who the
/// token belongs to, never the token.
#[tauri::command]
pub async fn jira_status(window: tauri::WebviewWindow) -> CmdResult<crate::issues::jira::JiraStatus> {
    require_main_window(&window)?;
    // Off, Jira is not asked.
    tauri::async_runtime::spawn_blocking(|| crate::issues::jira::status().map_err(err)).await.map_err(err)?
}

/// Keep Jira credentials once Jira accepts them; nothing is kept otherwise.
#[tauri::command]
pub async fn jira_set_credentials(window: tauri::WebviewWindow, site: String, email: String, token: String) -> CmdResult<crate::issues::jira::JiraStatus> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || crate::issues::jira::connect(&crate::keychain::Keychain, &site, &email, &token).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn jira_clear(window: tauri::WebviewWindow) -> CmdResult<crate::issues::jira::JiraStatus> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(|| {
        crate::issues::jira::clear_credentials_from(&crate::keychain::Keychain).map_err(err)?;
        Ok(crate::issues::jira::JiraStatus::default())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn jira_projects() -> CmdResult<Vec<crate::issues::IssueTeam>> {
    tauri::async_runtime::spawn_blocking(|| crate::issues::jira::jira_projects().map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn linear_teams() -> CmdResult<Vec<crate::issues::IssueTeam>> {
    tauri::async_runtime::spawn_blocking(move || crate::issues::linear_teams(&linear_key()?).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn github_repo(project_path: String) -> CmdResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || crate::github_identity::github_repo_fast(Path::new(&project_path)))
        .await
        .map_err(err)
}

/// The GitHub account a project is connected to: the one its pushes land as.
#[tauri::command]
pub async fn github_identity(project_path: String, refresh: Option<bool>) -> CmdResult<crate::github_identity::GithubIdentity> {
    github_work(move || crate::github_identity::identity(Path::new(&project_path), refresh.unwrap_or(false)))
        .await
        .map_err(err)
}

/// Global GitHub identity TerminalX acts as on this computer (PRO-161, PRO-260).
#[tauri::command]
pub async fn github_account_identity(refresh: Option<bool>) -> CmdResult<crate::github_identity::AccountGithubIdentity> {
    github_work(move || crate::github_identity::account_identity(refresh.unwrap_or(false)))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn github_pat_status() -> CmdResult<crate::github_pat::GitHubPatStatus> {
    tauri::async_runtime::spawn_blocking(crate::github_pat::ensure_loaded)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn github_pat_set(window: tauri::WebviewWindow, token: String) -> CmdResult<crate::github_pat::GitHubPatStatus> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || crate::github_pat::set_pat(&token).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn github_pat_remove(window: tauri::WebviewWindow) -> CmdResult<crate::github_pat::GitHubPatStatus> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(|| crate::github_pat::remove_pat().map_err(err))
        .await
        .map_err(err)?
}

// ------------------------------------------------------------------ issue pipelines

/// A pipeline as it starts, with what the author's first prompt must carry
/// for the pipeline to hear when the work is done.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedIssuePipeline {
    pub pipeline: crate::issue_pipeline::Pipeline,
    pub author_brief: String,
}

#[tauri::command]
pub async fn issue_pipelines_list() -> CmdResult<Vec<crate::issue_pipeline::Pipeline>> {
    tauri::async_runtime::spawn_blocking(|| crate::issue_pipeline::store::list().map_err(err))
        .await
        .map_err(err)?
}

/// Carry a session that was started from an issue on to a pull request, a
/// review and a merge. Refused, with the reason, for a session the pipeline
/// cannot serve: one on the default branch, or in a project that turned it off.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn issue_pipeline_start(app: AppHandle, session_id: String, tab_id: String, auto_merge: Option<bool>, trial: Option<bool>, resolve_conflicts: Option<bool>, fix_checks: Option<bool>, issue_kind: Option<crate::issue_pipeline::IssueKind>) -> CmdResult<StartedIssuePipeline> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    github_work(move || sessions.pipeline("start", serde_json::json!({"sessionId":session_id,"tabId":tab_id,"autoMerge":auto_merge,"trial":trial,"resolveConflicts":resolve_conflicts,"fixChecks":fix_checks,"issueKind":issue_kind})).map_err(err)).await.map_err(err)?
}

/// A message is about to go to a session's tab, which may start a run nobody
/// asked for by name (`auto_pr::stand_by`). `authorBrief` is null where the tab
/// has the instructions.
#[tauri::command]
pub async fn issue_pipeline_stand_by(app: AppHandle, session_id: String, tab_id: String, trial: Option<bool>, fix_checks: Option<bool>) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    github_work(move || sessions.pipeline("standBy", serde_json::json!({"sessionId":session_id,"tabId":tab_id,"trial":trial,"fixChecks":fix_checks})).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn issue_pipeline_attach(app: AppHandle, session_id: String, tab_id: String, auto_merge: bool, resolve_conflicts: bool) -> CmdResult<StartedIssuePipeline> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.pipeline("attach", serde_json::json!({"sessionId":session_id,"tabId":tab_id,"autoMerge":auto_merge,"resolveConflicts":resolve_conflicts})).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn issue_pipeline_continue(app: AppHandle, session_id: String, tab_id: String, options: crate::issue_pipeline::LaunchOptions) -> CmdResult<Option<StartedIssuePipeline>> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    github_work(move || sessions.pipeline("continue", serde_json::json!({"sessionId":session_id,"tabId":tab_id,"options":options})).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn issue_pipeline_set_auto_merge(app: AppHandle, id: String, value: bool) -> CmdResult<crate::issue_pipeline::Pipeline> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    github_work(move || sessions.pipeline("autoMerge", serde_json::json!({"id":id,"value":value})).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn issue_pipeline_set_resolve_conflicts(app: AppHandle, id: String, value: bool) -> CmdResult<crate::issue_pipeline::Pipeline> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    github_work(move || sessions.pipeline("resolveConflicts", serde_json::json!({"id":id,"value":value})).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn issue_pipeline_set_fix_checks(app: AppHandle, id: String, value: bool) -> CmdResult<crate::issue_pipeline::Pipeline> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    github_work(move || sessions.pipeline("fixChecks", serde_json::json!({"id":id,"value":value})).map_err(err)).await.map_err(err)?
}

/// `commit` is the one the person saw, for an action that pushes it; `feedback`
/// carries plan-change feedback for `Action::RequestPlanChanges`.
#[tauri::command]
pub async fn issue_pipeline_act(app: AppHandle, id: String, action: crate::issue_pipeline::engine::Action, commit: Option<String>, feedback: Option<String>) -> CmdResult<crate::issue_pipeline::Pipeline> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    github_work(move || sessions.pipeline("act", serde_json::json!({"id":id,"action":action,"commit":commit,"feedback":feedback})).map_err(err)).await.map_err(err)?
}

/// Move a cloud workspace's Linear issue to its team's review state with the
/// reader's own Linear key: the workspace has none. What it did, as the
/// pipeline's record says it.
#[tauri::command]
pub async fn issue_pipeline_linear_to_review(id: String, identifier: String) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let moved = crate::issues::linear_move_to_review(&linear_key()?, &id).map_err(err)?;
        Ok(crate::issue_pipeline::host::review_move_line(&identifier, moved))
    })
    .await
    .map_err(err)?
}

/// Merge a cloud workspace's pull request as the reader, with their own `gh`
/// (`issue_pipeline::cloud_merge`): a cloud workspace never merges by itself.
/// `pipeline` is as the workspace reported it, and `repository` the cloud
/// project's own (`owner/name`), which its pull request must be in.
#[tauri::command]
pub async fn issue_pipeline_merge_cloud(
    pipeline: crate::issue_pipeline::Pipeline,
    repository: String,
    settings: Option<crate::store::projects::IssuePipelineSettings>,
) -> CmdResult<crate::issue_pipeline::cloud_merge::CloudMerge> {
    github_work(move || {
        let settings = settings.unwrap_or_default();
        crate::issue_pipeline::cloud_merge::merge(&crate::issue_pipeline::cloud_merge::ReadersGh, &pipeline, &repository, &settings).map_err(err)
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod command_tests {
    use crate::paths::Canonical;

    /// clip.exe reads UTF-16LE when its input starts with a byte-order mark;
    /// without one it reads the console's code page and mangles anything else.
    #[test]
    fn the_clipboard_gets_text_in_the_encoding_its_program_reads() {
        let text = "Café 日本 😀";
        let bytes = super::clipboard_input(text);
        if cfg!(windows) {
            assert_eq!(&bytes[..2], &[0xFF, 0xFE], "a UTF-16LE byte-order mark first");
            let units: Vec<u16> = bytes[2..].chunks(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
            assert_eq!(String::from_utf16(&units).unwrap(), text);
        } else {
            assert_eq!(bytes, text.as_bytes());
        }
    }

    #[test]
    fn linux_without_a_clipboard_program_says_what_to_install() {
        assert!(super::clipboard_tool_missing(true).contains("Install wl-clipboard"));
        let x11 = super::clipboard_tool_missing(false);
        assert!(x11.contains("Install xclip"), "{x11}");
    }

    /// The clipboard's file names come back as they are spelled, whatever the
    /// console's code page: PowerShell is told to write UTF-8.
    #[cfg(windows)]
    #[test]
    fn powershell_output_keeps_names_in_any_script() {
        let out = super::powershell_utf8("Write-Output ('C:\\Users\\sample\\Caf' + [char]0xE9 + ' ' + [char]0x65E5 + [char]0x672C + '.txt')").expect("System32 PowerShell runs");
        assert_eq!(out.trim_end(), "C:\\Users\\sample\\Café 日本.txt");
    }

    /// Writes the real clipboard, so it is run by hand: `cargo test --lib -- --ignored copy_text_round_trips`.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn copy_text_round_trips_non_ascii_through_the_windows_clipboard() {
        let text = "Café 日本 😀";
        super::copy_text(text.to_string()).unwrap();
        let read = super::powershell_utf8("Get-Clipboard -Raw").unwrap();
        assert_eq!(read.trim_end_matches(['\r', '\n']), text);
    }
    #[test]
    fn a_switch_this_computer_cannot_run_reads_off_and_says_why() {
        let saved = crate::store::settings::ExperimentalSettings { bots: true, local_vm_tasks: true, ..Default::default() };
        let read = saved.supported_only();
        assert_eq!(read.bots, crate::bots::SUPPORTED, "Bots read as saved only where they run");
        assert_eq!(read.local_vm_tasks, crate::store::settings::LOCAL_VM_TASKS_SUPPORTED);
        let why = super::experimental_unsupported_here();
        assert_eq!(why.bots.is_some(), !crate::bots::SUPPORTED);
        assert_eq!(why.local_vm_tasks.is_some(), !crate::store::settings::LOCAL_VM_TASKS_SUPPORTED);
        #[cfg(windows)]
        assert!(why.bots.is_none() && why.local_vm_tasks.is_some(), "Windows runs bots but not local VM tasks");
    }

    #[test]
    fn turn_fork_preserves_subdirectory_or_reports_root_fallback() {
        use crate::{events::{Payload, TurnStatus}, git, session_ops, store::{self, index::SessionKind}};
        let _home = store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        git::run(root, &["init", "-q", "-b", "main"]).unwrap();
        git::run(root, &["config", "user.email", "test@example.com"]).unwrap();
        git::run(root, &["config", "user.name", "Test"]).unwrap();
        std::fs::create_dir(root.join("kept")).unwrap();
        std::fs::write(root.join("kept/file"), "initial\n").unwrap();
        git::run(root, &["add", "."]).unwrap();
        git::run(root, &["commit", "-qm", "initial"]).unwrap();
        let mut src = session_ops::create_quick_chat_entry(session_ops::NewQuickChat {
            cwd: Some(root.join("kept").to_str().unwrap().into()),
            tab: Some(session_ops::NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None }),
            ..Default::default()
        }).unwrap();
        src.kind = SessionKind::Project;
        src.project_path = root.to_str().unwrap().into();
        store::index::update_session(&src.id, |session| { *session = src.clone(); Ok(()) }).unwrap();
        let tab = src.tabs[0].clone();
        let mut prompt = Payload::UserMessage { author: None, bot: None, text: "Change it".into(), images: vec![], files: vec![], baseline: None, queued: false, cwd: None };
        crate::checkpoints::observe(&src.id, &tab.id, 1, &mut prompt).unwrap();
        std::fs::write(root.join("kept/file"), "turn end\n").unwrap();
        let mut done = Payload::TurnCompleted { status: TurnStatus::Ok, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None };
        crate::checkpoints::observe(&src.id, &tab.id, 2, &mut done).unwrap();
        std::fs::write(root.join("kept/file"), "source later\n").unwrap();
        let mut dest = src.clone();
        let mut allocation = crate::fork_allocation::ForkAllocation::default();
        assert!(super::fork_workspace(&src, &tab, &mut dest, Some(2), &mut allocation).unwrap().is_none());
        assert_eq!(std::path::Path::new(&dest.cwd).file_name().unwrap(), "kept");
        assert_eq!(std::fs::read_to_string(std::path::Path::new(&dest.cwd).join("file")).unwrap(), "turn end\n");
        let fork_root = std::path::Path::new(&dest.cwd).parent().unwrap().to_path_buf();
        dest.id = "fork-subdirectory-test".into();
        let mut companion = dest.clone();
        companion.id = "fork-root-companion-test".into();
        companion.cwd = fork_root.to_string_lossy().into_owned();
        store::index::save(&[src.clone(), dest.clone(), companion.clone()]).unwrap();
        allocation.commit();
        assert_eq!(session_ops::sessions_sharing_worktree(&dest.id).unwrap()[0].id, companion.id);
        assert_eq!(session_ops::sole_workspace_of(&dest.id).unwrap(), None);
        let sink = crate::sink::BroadcastSink::new(16);
        std::fs::remove_dir_all(&dest.cwd).unwrap();
        assert_eq!(session_ops::sessions_sharing_worktree(&dest.id).unwrap()[0].id, companion.id);
        assert_eq!(session_ops::sole_workspace_of(&dest.id).unwrap(), None);
        session_ops::delete_session_blocking(&sink, &companion.id, &|_| {}).unwrap();
        let path = session_ops::sole_workspace_of(&dest.id).unwrap().unwrap();
        assert_eq!(std::path::Path::new(&path), fork_root);
        let request = session_ops::WorkspaceRemoval {
            project_path: &dest.project_path, path: &path, sessions: session_ops::SessionsFate::Delete,
            delete_branch: true, confirmation: session_ops::Confirmation::Forced, expected_sessions: None,
            direct: git::DirectDelete::Allowed, fetch: crate::landed::Fetch::Skip,
            guard: None, archive: None, archive_failure: None, archive_retry: None, archive_started: None,
        };
        session_ops::remove_workspace(&sink, &request, &|_| {}).unwrap();
        assert!(!fork_root.exists());
        assert!(store::index::get(&dest.id).is_err());

        std::fs::create_dir(root.join("later")).unwrap();
        std::fs::write(root.join("later/file"), "source only\n").unwrap();
        src.cwd = root.join("later").to_str().unwrap().into();
        store::index::update_session(&src.id, |session| { *session = src.clone(); Ok(()) }).unwrap();
        let mut dest = src.clone();
        let mut allocation = crate::fork_allocation::ForkAllocation::default();
        let note = super::fork_workspace(&src, &tab, &mut dest, Some(2), &mut allocation).unwrap().unwrap();
        assert!(note.contains("later") && note.contains("root"), "{note}");
        assert!(!std::path::Path::new(&dest.cwd).join("later").exists());
        assert_eq!(std::fs::read_to_string(root.join("kept/file")).unwrap(), "source later\n");
        assert_eq!(std::fs::read_to_string(root.join("later/file")).unwrap(), "source only\n");
        assert_eq!(allocation.rollback("failed".into()), "failed");
    }

    #[test]
    fn turn_fork_isolates_main_and_worktree_sources_and_restores_checkpoint() {
        use crate::{events::{Payload, TurnStatus}, git, session_ops, store::{self, index::SessionKind}};
        let _home = store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let p = repo.path();
        git::run(p, &["init", "-q", "-b", "main"]).unwrap();
        git::run(p, &["config", "user.email", "test@example.com"]).unwrap();
        git::run(p, &["config", "user.name", "Test"]).unwrap();
        std::fs::write(p.join("a.txt"), "initial\n").unwrap();
        git::run(p, &["add", "a.txt"]).unwrap();
        git::run(p, &["commit", "-qm", "initial"]).unwrap();
        for worktree in [false, true] {
            let mut src = session_ops::create_quick_chat_entry(session_ops::NewQuickChat {
                cwd: Some(p.to_str().unwrap().into()),
                tab: Some(session_ops::NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None }),
                ..Default::default()
            }).unwrap();
            src.kind = SessionKind::Project;
            src.project_path = p.to_str().unwrap().into();
            if worktree {
                let wt = git::create_worktree(p, "source", Some("main")).unwrap();
                src.cwd = wt.path;
                src.worktree_name = Some(wt.name);
                src.branch = Some(wt.branch);
            }
            let tab = src.tabs[0].clone();
            store::index::update_session(&src.id, |session| { *session = src.clone(); Ok(()) }).unwrap();
            let cwd = std::path::Path::new(&src.cwd);
            let mut prompt = Payload::UserMessage { author: None, bot: None, text: "Change it".into(), images: vec![], files: vec![], baseline: None, queued: false, cwd: None };
            crate::checkpoints::observe(&src.id, &tab.id, 1, &mut prompt).unwrap();
            std::fs::write(cwd.join("a.txt"), "staged\n").unwrap();
            git::run(cwd, &["add", "a.txt"]).unwrap();
            std::fs::write(cwd.join("a.txt"), "turn end\n").unwrap();
            let mut done = Payload::TurnCompleted { status: TurnStatus::Ok, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None };
            crate::checkpoints::observe(&src.id, &tab.id, 2, &mut done).unwrap();
            std::fs::write(cwd.join("a.txt"), "source later\n").unwrap();
            let status = git::run(cwd, &["status", "--porcelain"]).unwrap();
            let mut dest = src.clone();
            dest.worktree_name = None;
            let mut allocation = crate::fork_allocation::ForkAllocation::default();
            assert!(super::fork_workspace(&src, &tab, &mut dest, Some(2), &mut allocation).unwrap().is_none());
            assert_ne!(dest.cwd, src.cwd);
            assert_eq!(std::fs::read_to_string(std::path::Path::new(&dest.cwd).join("a.txt")).unwrap(), "turn end\n");
            assert_eq!(git::run(std::path::Path::new(&dest.cwd), &["show", ":a.txt"]).unwrap(), "staged\n");
            assert_eq!(std::fs::read_to_string(cwd.join("a.txt")).unwrap(), "source later\n");
            assert_eq!(git::run(cwd, &["status", "--porcelain"]).unwrap(), status);
            let mut missing = src.clone();
            missing.worktree_name = None;
            let mut missing_allocation = crate::fork_allocation::ForkAllocation::default();
            let note = super::fork_workspace(&src, &tab, &mut missing, Some(0), &mut missing_allocation).unwrap().unwrap();
            assert!(note.contains("no saved file checkpoint"), "{note}");
            assert_ne!(missing.cwd, src.cwd);
            assert_eq!(std::fs::read_to_string(cwd.join("a.txt")).unwrap(), "source later\n");
            let dest_branch = dest.branch.clone().unwrap();
            assert_eq!(allocation.rollback("persistence failed".into()), "persistence failed");
            assert!(!std::path::Path::new(&dest.cwd).exists());
            assert!(!git::run(cwd, &["branch", "--list", &dest_branch]).unwrap().contains(&dest_branch));
            assert_eq!(std::fs::read_to_string(cwd.join("a.txt")).unwrap(), "source later\n");
            assert_eq!(git::run(cwd, &["status", "--porcelain"]).unwrap(), status);
            assert_eq!(missing_allocation.rollback("persistence failed".into()), "persistence failed");
            assert!(!std::path::Path::new(&missing.cwd).exists());
            let mut published = src.clone();
            published.worktree_name = None;
            let mut published_allocation = crate::fork_allocation::ForkAllocation::default();
            assert!(super::fork_workspace(&src, &tab, &mut published, Some(2), &mut published_allocation).unwrap().is_none());
            published_allocation.commit();
            assert_eq!(std::fs::read_to_string(std::path::Path::new(&published.cwd).join("a.txt")).unwrap(), "turn end\n");
            assert_eq!(std::fs::read_to_string(cwd.join("a.txt")).unwrap(), "source later\n");
            assert_eq!(git::run(cwd, &["status", "--porcelain"]).unwrap(), status);
            if !worktree {
                assert_eq!(published.worktree_base.as_ref().unwrap().from.as_deref(), Some("main"));
                let next = git::run(cwd, &["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "advance"]).unwrap();
                git::run(cwd, &["update-ref", "refs/heads/main", next.trim()]).unwrap();
                let incoming = git::run(std::path::Path::new(&published.cwd), &["rev-list", "--count", "HEAD..main"]).unwrap();
                assert_eq!(incoming.trim(), "1");
                git::run(cwd, &["reset", "--hard", "HEAD"]).unwrap();
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn normally_created_worktree_requires_persisted_identity_when_checkpoint_free() {
        use crate::{git, session_ops, store};
        let _home = store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let project = crate::paths::canonicalize(repo.path()).unwrap();
        git::run(&project, &["init", "-q", "-b", "main"]).unwrap();
        git::run(&project, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial", "--allow-empty"]).unwrap();

        let session = session_ops::create_session_entry(session_ops::NewSession {
            project_path: project.to_str().unwrap().into(),
            use_worktree: true,
            tab: Some(session_ops::NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None }),
            parent: None, section_id: None, title: None, base_ref: None, worktree_name: None,
            checkout_branch: None, checkout_pr: None, on_main: false, issue: None, automation: None,
            cwd: None, orchestrate: false,
        }).unwrap();
        let saved = store::index::get(&session.id).unwrap();
        let checkout = std::path::Path::new(&saved.cwd);
        let branch = saved.branch.as_deref().unwrap();
        let created: std::time::SystemTime = chrono::DateTime::parse_from_rfc3339(&saved.created).unwrap().into();
        assert!(std::fs::metadata(checkout).unwrap().created().unwrap() > created);
        assert!(saved.checkout_identity().is_some());
        assert_eq!(saved.checkout_root(), Some(saved.cwd.as_str()));
        let mut legacy = saved.clone();
        legacy.unknown.remove("checkoutIdentity");
        store::index::save(&[legacy.clone()]).unwrap();
        let legacy = store::index::get(&session.id).unwrap();
        assert!(legacy.checkout_identity().is_none());
        std::fs::remove_dir_all(checkout).unwrap();
        let registered = git::list_worktrees(&project).unwrap();
        assert!(registered.contains(&(saved.cwd.clone(), Some(branch.into()))));

        for at in [None, Some(1)] {
            let mut dest = legacy.clone();
            dest.worktree_name = None;
            let mut allocation = crate::fork_allocation::ForkAllocation::default();
            let error = super::fork_workspace(&legacy, &legacy.tabs[0], &mut dest, at, &mut allocation).unwrap_err();
            assert!(error.contains("no saved evidence"), "{error}");
            assert_eq!(allocation.rollback(error.clone()), error);
            assert_eq!(git::list_worktrees(&project).unwrap(), registered);
        }

        store::index::save(std::slice::from_ref(&saved)).unwrap();
        for at in [None, Some(1)] {
            let mut dest = saved.clone();
            dest.worktree_name = None;
            let mut allocation = crate::fork_allocation::ForkAllocation::default();
            let note = super::fork_workspace(&saved, &saved.tabs[0], &mut dest, at, &mut allocation).unwrap();
            assert_eq!(note.as_deref().is_some_and(|note| note.contains("no saved file checkpoint")), at.is_some());
            assert_ne!(dest.cwd, saved.cwd);
            assert_eq!(allocation.rollback("unpublished".into()), "unpublished");
            assert_eq!(git::list_worktrees(&project).unwrap(), registered);
            assert!(!checkout.exists());
        }
    }

    /// #1228: an older session saved without `checkoutIdentity` and with no
    /// checkpoint has it recorded while its checkout is still here, so a fork
    /// after its subfolder or its whole worktree disappears uses the stored
    /// branch; a turn fork says no checkpoint was saved. A session that does
    /// not match its checkout gets nothing recorded and is still refused.
    #[cfg(unix)]
    #[test]
    fn a_checkpoint_free_older_session_forks_once_its_checkout_was_recorded() {
        use crate::{git, session_ops, store};
        let _home = store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let project = crate::paths::canonicalize(repo.path()).unwrap();
        git::run(&project, &["init", "-q", "-b", "main"]).unwrap();
        std::fs::create_dir(project.join("sub")).unwrap();
        std::fs::write(project.join("sub/file"), "committed").unwrap();
        git::run(&project, &["add", "."]).unwrap();
        git::run(&project, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial"]).unwrap();
        let session = session_ops::create_session_entry(session_ops::NewSession {
            project_path: project.to_str().unwrap().into(),
            use_worktree: true,
            tab: Some(session_ops::NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None }),
            parent: None, section_id: None, title: None, base_ref: None, worktree_name: None,
            checkout_branch: None, checkout_pr: None, on_main: false, issue: None, automation: None,
            cwd: None, orchestrate: false,
        }).unwrap();
        let saved = store::index::get(&session.id).unwrap();
        let checkout = std::path::PathBuf::from(&saved.cwd);
        let branch = saved.branch.clone().unwrap();
        let head = git::run(&project, &["rev-parse", &format!("refs/heads/{branch}")]).unwrap();
        // As an older build saved it: working in a subfolder, no identity, no checkpoint.
        let mut legacy = saved.clone();
        legacy.unknown.remove("checkoutIdentity");
        legacy.cwd = checkout.join("sub").to_string_lossy().into_owned();
        let mut mismatched = legacy.clone();
        mismatched.id = uuid::Uuid::now_v7().to_string();
        mismatched.branch = Some("someone-else".into());
        store::index::save(&[legacy.clone(), mismatched.clone()]).unwrap();

        assert_eq!(session_ops::backfill_checkout_identities_now().unwrap(), 1);
        let recorded = store::index::get(&legacy.id).unwrap();
        assert!(recorded.checkout_identity().is_some());
        assert_eq!(recorded.checkout_root(), Some(saved.cwd.as_str()));
        assert_eq!(recorded.cwd, legacy.cwd);
        assert!(store::index::get(&mismatched.id).unwrap().checkout_identity().is_none(), "a checkout on another branch is not its evidence");
        assert_eq!(session_ops::backfill_checkout_identities_now().unwrap(), 0, "recorded once");

        for remove_checkout in [false, true] {
            if remove_checkout {
                std::fs::remove_dir_all(&checkout).unwrap();
            } else {
                std::fs::remove_dir_all(checkout.join("sub")).unwrap();
            }
            let registered = git::list_worktrees(&project).unwrap();
            for at in [None, Some(1)] {
                let mut dest = recorded.clone();
                dest.worktree_name = None;
                let mut allocation = crate::fork_allocation::ForkAllocation::default();
                let note = super::fork_workspace(&recorded, &recorded.tabs[0], &mut dest, at, &mut allocation).unwrap();
                assert_eq!(note.as_deref().is_some_and(|note| note.contains("no saved file checkpoint")), at.is_some(), "{note:?}");
                let dest_root = std::path::PathBuf::from(dest.checkout_root().unwrap());
                assert_ne!(dest_root, checkout);
                assert!(!dest_root.starts_with(&checkout));
                assert_eq!(std::path::Path::new(&dest.cwd), dest_root.join("sub"));
                assert_eq!(std::fs::read_to_string(dest_root.join("sub/file")).unwrap(), "committed");
                assert_eq!(allocation.rollback("unpublished".into()), "unpublished");
                assert!(!dest_root.exists());
                assert_eq!(git::list_worktrees(&project).unwrap(), registered);
            }
            let mut dest = mismatched.clone();
            dest.worktree_name = None;
            let mut allocation = crate::fork_allocation::ForkAllocation::default();
            assert!(super::fork_workspace(&mismatched, &mismatched.tabs[0], &mut dest, None, &mut allocation).is_err());
            assert_eq!(allocation.rollback("refused".into()), "refused");
            assert_eq!(git::list_worktrees(&project).unwrap(), registered);
            assert_eq!(git::run(&project, &["rev-parse", &format!("refs/heads/{branch}")]).unwrap(), head);
            assert_eq!(remove_checkout, !checkout.exists());
        }
        // A checkout already gone records nothing.
        let mut gone = legacy.clone();
        gone.id = uuid::Uuid::now_v7().to_string();
        store::index::save(&[gone.clone()]).unwrap();
        assert_eq!(session_ops::backfill_checkout_identities_now().unwrap(), 0);
        assert!(store::index::get(&gone.id).unwrap().checkout_identity().is_none());
        assert_eq!(std::fs::read_to_string(project.join("sub/file")).unwrap(), "committed");
    }

    #[cfg(unix)]
    #[test]
    fn forks_recover_missing_cwd_from_original_worktree_registration() {
        check_missing_cwd_recovery(false);
    }

    #[cfg(unix)]
    #[test]
    fn forks_recover_missing_cwd_with_relative_worktree_links() {
        check_missing_cwd_recovery(true);
    }

    #[cfg(unix)]
    fn check_missing_cwd_recovery(relative_links: bool) {
        use crate::{events::{Payload, TurnStatus}, git, session_ops, store::{self, index::SessionKind}};
        let _home = store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(repo.path()).unwrap();
        git::run(&root, &["init", "-q", "-b", "main"]).unwrap();
        git::run(&root, &["config", "user.email", "test@example.com"]).unwrap();
        git::run(&root, &["config", "user.name", "Test"]).unwrap();
        std::fs::create_dir(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/file"), "main").unwrap();
        git::run(&root, &["add", "."]).unwrap();
        git::run(&root, &["commit", "-qm", "initial"]).unwrap();
        git::run(&root, &["config", "worktree.useRelativePaths", if relative_links { "true" } else { "false" }]).unwrap();
        let wt = git::create_worktree(&root, "registered-source", Some("main")).unwrap();
        let checkout = std::path::Path::new(&wt.path);
        std::fs::write(checkout.join("sub/file"), "source branch").unwrap();
        git::run(checkout, &["commit", "-qam", "source change"]).unwrap();
        let head = git::run(checkout, &["rev-parse", "HEAD"]).unwrap();
        let sub = checkout.join("sub");
        let mut src = session_ops::create_quick_chat_entry(session_ops::NewQuickChat {
            cwd: Some(sub.to_str().unwrap().into()),
            tab: Some(session_ops::NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None }),
            ..Default::default()
        }).unwrap();
        src.kind = SessionKind::Project;
        src.project_path = root.to_str().unwrap().into();
        src.worktree_name = Some(wt.name);
        src.branch = Some(wt.branch.clone());
        src.set_checkout_root(Some(&wt.path));
        let mut no_checkpoint = src.clone();
        no_checkpoint.id = uuid::Uuid::now_v7().to_string();
        // The session creation timestamp precedes allocation for sessions that
        // created their worktree. Those need a later historical observation.
        src.created = "2000-01-01T00:00:00Z".into();
        store::index::save(&[src.clone(), no_checkpoint.clone()]).unwrap();
        let legacy = store::index::get(&src.id).unwrap();
        assert!(legacy.checkout_identity().is_none());
        src.bind_checkout_root(&wt.path);
        assert!(src.checkout_identity().is_some());
        let tab = &src.tabs[0];
        let mut prompt = Payload::UserMessage { author: None, bot: None, text: "Change it".into(), images: vec![], files: vec![], baseline: None, queued: false, cwd: None };
        crate::checkpoints::observe(&src.id, &tab.id, 1, &mut prompt).unwrap();
        std::fs::write(sub.join("file"), "turn end").unwrap();
        let mut done = Payload::TurnCompleted { status: TurnStatus::Ok, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None };
        crate::checkpoints::observe(&src.id, &tab.id, 2, &mut done).unwrap();

        let mut empty_cwd = src.clone();
        let empty = checkout.join("empty");
        std::fs::create_dir(&empty).unwrap();
        empty_cwd.cwd = empty.to_str().unwrap().into();
        std::fs::remove_dir(&empty).unwrap();
        let mut dest = empty_cwd.clone();
        dest.worktree_name = None;
        let mut allocation = crate::fork_allocation::ForkAllocation::default();
        let note = super::fork_workspace(&empty_cwd, &empty_cwd.tabs[0], &mut dest, Some(0), &mut allocation).unwrap().unwrap();
        assert!(note.contains("no saved file checkpoint") && note.contains("empty") && note.contains("starts at its root"), "{note}");
        assert_eq!(dest.checkout_root(), Some(dest.cwd.as_str()));
        assert_eq!(allocation.rollback("unpublished".into()), "unpublished");

        std::fs::remove_dir_all(&sub).unwrap();
        std::fs::write(checkout.join("private"), "source only").unwrap();
        let alias = checkout.join("alias");
        std::os::unix::fs::symlink(root.join("absent"), &alias).unwrap();
        let mut aliased = src.clone();
        aliased.cwd = alias.join("sub").to_str().unwrap().into();
        let mut dest = aliased.clone();
        let mut allocation = crate::fork_allocation::ForkAllocation::default();
        assert!(super::fork_workspace(&aliased, &aliased.tabs[0], &mut dest, None, &mut allocation).is_err());
        assert_eq!(allocation.rollback("refused".into()), "refused");
        for remove_checkout in [false, true] {
            if remove_checkout {
                std::fs::remove_dir_all(checkout).unwrap();
            }
            let registered = git::list_worktrees(&root).unwrap();
            assert!(registered.contains(&(wt.path.clone(), Some(wt.branch.clone()))));
            let mut forks = Vec::new();
            let mut no_root_record = legacy.clone();
            no_root_record.set_checkout_root(None);
            for (source, at) in [&src, &legacy, &no_root_record].into_iter()
                .flat_map(|source| [None, Some(0), Some(2)].map(|at| (source, at)))
                .chain([(&no_checkpoint, None), (&no_checkpoint, Some(0))])
            {
                let mut dest = source.clone();
                dest.worktree_name = None;
                let mut allocation = crate::fork_allocation::ForkAllocation::default();
                let note = super::fork_workspace(source, tab, &mut dest, at, &mut allocation).unwrap();
                if at == Some(0) {
                    assert!(note.unwrap().contains("no saved file checkpoint"));
                } else {
                    assert!(note.is_none());
                }
                let dest_root = std::path::Path::new(dest.checkout_root().unwrap());
                assert_ne!(dest_root, checkout);
                assert_ne!(dest_root, root);
                assert_eq!(std::path::Path::new(&dest.cwd), dest_root.join("sub"));
                let contents = if at == Some(2) { "turn end" } else { "source branch" };
                assert_eq!(std::fs::read_to_string(dest_root.join("sub/file")).unwrap(), contents);
                assert!(!dest_root.join("private").exists());
                assert_eq!(git::run(dest_root, &["rev-parse", "HEAD"]).unwrap(), head);
                forks.push((dest, allocation));
            }
            assert_ne!(forks[0].0.cwd, forks[1].0.cwd);
            for (dest, allocation) in forks {
                assert_eq!(allocation.rollback("unpublished".into()), "unpublished");
                assert!(!std::path::Path::new(dest.checkout_root().unwrap()).exists());
                assert!(!git::branch_exists(&root, dest.branch.as_deref().unwrap()));
            }
            assert_eq!(git::list_worktrees(&root).unwrap(), registered);
            assert!(!sub.exists());
            if remove_checkout {
                assert!(!checkout.exists());
            } else {
                assert_eq!(std::fs::read_to_string(checkout.join("private")).unwrap(), "source only");
            }
            assert_eq!(git::run(&root, &["rev-parse", &format!("refs/heads/{}", wt.branch)]).unwrap(), head);
            assert_eq!(std::fs::read_to_string(root.join("sub/file")).unwrap(), "main");
            assert_eq!(store::index::get(&src.id).unwrap(), legacy);
        }

        for edge in ["start", "index", "end", "end-index"] {
            let reference = git::checkpoints::reference(&src.id, &format!("{}-1", tab.id), edge).unwrap();
            git::run(&root, &["update-ref", "-d", &reference]).unwrap();
        }
        for at in [None, Some(2)] {
            let mut dest = legacy.clone();
            dest.worktree_name = None;
            let mut allocation = crate::fork_allocation::ForkAllocation::default();
            let note = super::fork_workspace(&legacy, tab, &mut dest, at, &mut allocation).unwrap();
            if at.is_some() {
                assert!(note.unwrap().contains("saved file checkpoint is unavailable"));
            } else {
                assert!(note.is_none());
            }
            assert_eq!(std::fs::read_to_string(std::path::Path::new(&dest.cwd).join("file")).unwrap(), "source branch");
            assert_eq!(allocation.rollback("unpublished".into()), "unpublished");
        }

        git::run(&root, &["worktree", "prune", "--expire", "now"]).unwrap();
        for replace in [false, true] {
            if replace {
                git::run(&root, &["worktree", "add", "-q", &wt.path, &wt.branch]).unwrap();
                std::fs::remove_dir_all(&sub).unwrap();
            }
            for (source, at) in [&src, &legacy, &no_checkpoint].into_iter().flat_map(|source| [None, Some(0)].map(|at| (source, at))) {
                let mut dest = source.clone();
                let mut allocation = crate::fork_allocation::ForkAllocation::default();
                let before = git::list_worktrees(&root).unwrap();
                assert!(super::fork_workspace(source, tab, &mut dest, at, &mut allocation).is_err());
                assert_eq!(allocation.rollback("refused".into()), "refused");
                assert_eq!(git::list_worktrees(&root).unwrap(), before);
            }
        }
    }

    #[test]
    fn forks_reject_unverified_missing_worktree_directories() {
        use crate::{git, session_ops, store::{self, index::SessionKind}};
        let _home = store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        git::run(root, &["init", "-q", "-b", "main"]).unwrap();
        git::run(root, &["config", "user.email", "test@example.com"]).unwrap();
        git::run(root, &["config", "user.name", "Test"]).unwrap();
        std::fs::create_dir(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/file"), "committed\n").unwrap();
        git::run(root, &["add", "."]).unwrap();
        git::run(root, &["commit", "-qm", "initial"]).unwrap();
        let wt = git::create_worktree(root, "missing-source", Some("main")).unwrap();
        let worktree = std::path::Path::new(&wt.path);
        let recorded_root = crate::paths::canonicalize(worktree).unwrap();
        let mut src = session_ops::create_quick_chat_entry(session_ops::NewQuickChat {
            cwd: Some(worktree.join("sub").to_str().unwrap().into()),
            tab: Some(session_ops::NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None }),
            ..Default::default()
        }).unwrap();
        src.kind = SessionKind::Project;
        src.project_path = root.to_str().unwrap().into();
        src.worktree_name = Some(wt.name);
        src.branch = Some(wt.branch.clone());
        // An alias and a surviving Git record do not identify the original
        // checkout instance after its working directory disappears.
        #[cfg(unix)]
        {
            let alias = root.join("project-alias");
            std::os::unix::fs::symlink(root, &alias).unwrap();
            src.cwd = alias.join(worktree.strip_prefix(root).unwrap()).join("sub").to_string_lossy().into_owned();
        }
        let settings = store::settings::Settings { worktree_dir: ".raccoon/new-worktrees".into(), ..Default::default() };
        store::settings::save(&settings).unwrap();
        std::fs::remove_dir_all(worktree.join("sub")).unwrap();
        for state in 0..3 {
            if state == 1 {
                // The stored branch remains, but Git's record now names a
                // detached checkout and is no longer evidence for that branch.
                git::run(worktree, &["checkout", "--detach", "-q"]).unwrap();
                std::fs::remove_dir_all(worktree).unwrap();
                assert!(git::list_worktrees(root).unwrap().iter().any(|(path, branch)| super::resolve_missing_path(std::path::Path::new(path)).unwrap() == recorded_root && branch.is_none()));
            }
            if state == 2 {
                git::run(root, &["worktree", "prune"]).unwrap();
                assert!(!git::list_worktrees(root).unwrap().iter().any(|(path, _)| super::resolve_missing_path(std::path::Path::new(path)).unwrap() == recorded_root));
            }
            for at in [None, Some(42)] {
                let mut dest = src.clone();
                dest.worktree_name = None;
                let mut allocation = crate::fork_allocation::ForkAllocation::default();
                let before = git::list_worktrees(root).unwrap();
                assert!(super::fork_workspace(&src, &src.tabs[0], &mut dest, at, &mut allocation).is_err());
                assert_eq!(dest.cwd, src.cwd);
                assert!(dest.worktree_name.is_none());
                assert_eq!(git::list_worktrees(root).unwrap(), before);
                assert_eq!(allocation.rollback("failed".into()), "failed");
            }
        }
        assert_eq!(std::fs::read_to_string(root.join("sub/file")).unwrap(), "committed\n");

        let foreign = root.join("foreign");
        std::fs::create_dir(&foreign).unwrap();
        git::run(&foreign, &["init", "-q"]).unwrap();
        src.cwd = foreign.join("missing-source/sub").to_string_lossy().into_owned();
        let mut dest = src.clone();
        dest.worktree_name = None;
        let mut allocation = crate::fork_allocation::ForkAllocation::default();
        assert!(super::fork_workspace(&src, &src.tabs[0], &mut dest, None, &mut allocation).is_err());
        assert!(!foreign.join("missing-source").exists());
    }

    #[test]
    fn fork_rejects_pruned_source_after_project_replacement() {
        use crate::{git, session_ops, store::{self, index::SessionKind}};
        let _home = store::temp_home();
        let temp = tempfile::tempdir().unwrap();
        let project = crate::paths::canonicalize(temp.path()).unwrap().join("project");
        std::fs::create_dir(&project).unwrap();
        git::run(&project, &["init", "-q", "-b", "main"]).unwrap();
        git::run(&project, &["config", "user.email", "test@example.com"]).unwrap();
        git::run(&project, &["config", "user.name", "Test"]).unwrap();
        std::fs::write(project.join("source"), "original").unwrap();
        git::run(&project, &["add", "."]).unwrap();
        git::run(&project, &["commit", "-qm", "original"]).unwrap();
        let wt = git::create_worktree(&project, "missing-source", Some("main")).unwrap();
        let mut src = session_ops::create_quick_chat_entry(session_ops::NewQuickChat {
            cwd: Some(wt.path.clone()),
            tab: Some(session_ops::NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None }),
            ..Default::default()
        }).unwrap();
        src.kind = SessionKind::Project;
        src.project_path = project.to_string_lossy().into_owned();
        src.worktree_name = Some(wt.name);
        src.branch = Some(wt.branch.clone());
        src.bind_checkout_root(&wt.path);
        #[cfg(unix)]
        assert!(src.checkout_identity().is_some());
        std::fs::remove_dir_all(&wt.path).unwrap();
        git::run(&project, &["worktree", "prune"]).unwrap();
        std::fs::rename(&project, temp.path().join("old-project")).unwrap();
        std::fs::create_dir(&project).unwrap();
        git::run(&project, &["init", "-q", "-b", "main"]).unwrap();
        git::run(&project, &["config", "user.email", "test@example.com"]).unwrap();
        git::run(&project, &["config", "user.name", "Test"]).unwrap();
        std::fs::write(project.join("source"), "replacement").unwrap();
        git::run(&project, &["add", "."]).unwrap();
        git::run(&project, &["commit", "-qm", "replacement"]).unwrap();
        git::run(&project, &["branch", &wt.branch]).unwrap();
        // The replacement can register a different checkout at the exact old
        // path, then lose its directory while retaining its Git record.
        git::run(&project, &["worktree", "add", "-q", &wt.path, &wt.branch]).unwrap();
        // A live replacement checkout with the original subdirectory missing
        // must not be accepted as evidence of the original session identity.
        for at in [None, Some(42)] {
            src.cwd = std::path::Path::new(&wt.path).join("sub").to_string_lossy().into_owned();
            let before = git::list_worktrees(&project).unwrap();
            let mut dest = src.clone();
            dest.worktree_name = None;
            let mut allocation = crate::fork_allocation::ForkAllocation::default();
            assert!(super::fork_workspace(&src, &src.tabs[0], &mut dest, at, &mut allocation).is_err());
            assert_eq!(dest.cwd, src.cwd);
            assert!(dest.worktree_name.is_none());
            assert_eq!(git::list_worktrees(&project).unwrap(), before);
            assert_eq!(allocation.rollback("failed".into()), "failed");
        }
        std::fs::remove_dir_all(&wt.path).unwrap();
        let old_root = super::resolve_missing_path(std::path::Path::new(&wt.path)).unwrap();
        assert!(git::list_worktrees(&project).unwrap().iter().any(|(path, branch)| super::resolve_missing_path(std::path::Path::new(path)).unwrap() == old_root && branch.as_deref() == Some(wt.branch.as_str())));
        // Exercise both a missing ancestor in the replacement and one outside Git.
        for cwd in [std::path::PathBuf::from(&wt.path), temp.path().join("outside/missing-source/sub")] {
            src.cwd = cwd.to_string_lossy().into_owned();
            for at in [None, Some(42)] {
                let before = git::list_worktrees(&project).unwrap();
                let mut dest = src.clone();
                dest.worktree_name = None;
                let mut allocation = crate::fork_allocation::ForkAllocation::default();
                assert!(super::fork_workspace(&src, &src.tabs[0], &mut dest, at, &mut allocation).is_err());
                assert_eq!(dest.cwd, src.cwd);
                assert!(dest.worktree_name.is_none());
                assert_eq!(git::list_worktrees(&project).unwrap(), before);
                assert_eq!(allocation.rollback("failed".into()), "failed");
            }
        }
        assert_eq!(std::fs::read_to_string(project.join("source")).unwrap(), "replacement");
        assert_eq!(std::fs::read_to_string(temp.path().join("old-project/source")).unwrap(), "original");
    }

    #[test]
    fn turn_fork_does_not_use_a_different_project_repository() {
        use crate::{git, session_ops, store::{self, index::SessionKind}};
        let _home = store::temp_home();
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        let foreign = root.path().join("foreign");
        let folder = root.path().join("folder");
        std::fs::create_dir(&project).unwrap();
        std::fs::create_dir(&folder).unwrap();
        git::run(&project, &["init", "-q", "-b", "main"]).unwrap();
        git::run(&project, &["config", "user.email", "test@example.com"]).unwrap();
        git::run(&project, &["config", "user.name", "Test"]).unwrap();
        std::fs::write(project.join("a.txt"), "initial\n").unwrap();
        git::run(&project, &["add", "a.txt"]).unwrap();
        git::run(&project, &["commit", "-qm", "initial"]).unwrap();
        git::run(root.path(), &["clone", "-q", project.to_str().unwrap(), foreign.to_str().unwrap()]).unwrap();
        assert_eq!(git::run(&project, &["rev-parse", "HEAD"]).unwrap(), git::run(&foreign, &["rev-parse", "HEAD"]).unwrap());
        std::fs::write(foreign.join("a.txt"), "foreign changes\n").unwrap();
        for project_path in [&project, &folder] {
            let mut src = session_ops::create_quick_chat_entry(session_ops::NewQuickChat {
                cwd: Some(foreign.to_str().unwrap().into()),
                tab: Some(session_ops::NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None }),
                ..Default::default()
            }).unwrap();
            src.kind = SessionKind::Project;
            src.project_path = project_path.to_str().unwrap().into();
            let mut dest = src.clone();
            let mut allocation = crate::fork_allocation::ForkAllocation::default();
            let note = super::fork_workspace(&src, &src.tabs[0], &mut dest, Some(1), &mut allocation).unwrap().unwrap();
            assert!(note.contains("shares this checkout"), "{note}");
            assert_eq!(dest.cwd, src.cwd);
            assert!(dest.worktree_name.is_none());
            assert_eq!(std::fs::read_to_string(foreign.join("a.txt")).unwrap(), "foreign changes\n");
            assert_eq!(std::fs::read_to_string(project.join("a.txt")).unwrap(), "initial\n");
        }
        assert_eq!(git::run(&project, &["worktree", "list", "--porcelain"]).unwrap().matches("worktree ").count(), 1);
    }

    #[test]
    fn commit_message_generation_recognizes_signed_out_agents() {
        assert!(super::is_agent_sign_in_error("Not logged in. Please run /login."));
        assert!(super::is_agent_sign_in_error("Authentication required: invalid API key"));
        assert!(!super::is_agent_sign_in_error("The model is temporarily unavailable."));
    }

    #[test]
    fn revealing_configuration_never_grants_consent() {
        use tauri_plugin_dialog::MessageDialogResult;
        for toggle in ["Reveal values", "Hide values"] {
            let buttons = super::cloud_control_review_buttons(toggle, "Trust settings");
            let agreed = |native| super::cloud_control_agreed(&as_the_dialog_layer_reports(native, &buttons), "Trust settings");
            assert!(!agreed(Native::Yes), "Return toggles visibility, never approves");
            assert!(!agreed(Native::Cancel), "Dismissal cannot approve");
            assert!(agreed(Native::No), "Only explicit Trust settings approves");
        }
        for label in ["Reveal values", "Hide values", "Close", "Refuse"] {
            assert!(!super::cloud_control_agreed(&MessageDialogResult::Custom(label.into()), "Trust settings"));
        }
        for result in [MessageDialogResult::Yes, MessageDialogResult::No, MessageDialogResult::Cancel, MessageDialogResult::Ok] {
            assert!(!super::cloud_control_agreed(&result, "Trust settings"));
        }
        assert!(super::cloud_control_agreed(&MessageDialogResult::Custom("Trust settings".into()), "Trust settings"));
    }

    /// The idle sweep spares what a reader can see (#718): not what a closed
    /// window last showed, nor the floating window's session while it is put away.
    #[test]
    fn only_open_visible_windows_keep_their_session_from_the_idle_sweep() {
        let mut by_window: std::collections::BTreeMap<String, String> =
            [("main", "a"), ("floating", "b"), ("closed", "c")].into_iter().map(|(label, id)| (label.to_string(), id.to_string())).collect();
        let windows = |hidden: &'static str| move |label: &str| match label {
            "closed" => None,
            label => Some(label != hidden),
        };
        assert_eq!(super::shown_in_windows(&mut by_window, windows("floating")), ["a"]);
        assert_eq!(by_window.keys().collect::<Vec<_>>(), ["floating", "main"], "a closed window is forgotten, a hidden one kept");
        // Shown again, the floating window's session is spared again.
        assert_eq!(super::shown_in_windows(&mut by_window, windows("")), ["b", "a"]);
    }

    #[test]
    fn only_the_agree_button_agrees_to_a_cloud_request() {
        use tauri_plugin_dialog::MessageDialogResult;
        assert!(super::cloud_control_agreed(&MessageDialogResult::Custom("Resume and send".into()), "Resume and send"));
        // Everything else is a refusal: the Refuse button, a dismissal, and any result this code does not expect.
        for pressed in [
            MessageDialogResult::Custom("Refuse".into()),
            MessageDialogResult::Custom("Something else".into()),
            MessageDialogResult::Custom(String::new()),
            MessageDialogResult::Cancel,
            MessageDialogResult::No,
            MessageDialogResult::Ok,
            MessageDialogResult::Yes,
        ] {
            assert!(!super::cloud_control_agreed(&pressed, "Resume and send"), "{pressed:?}");
        }
        // A caller cannot make "Refuse" or "Close" the agree button.
        assert!(!super::cloud_control_agreed(&MessageDialogResult::Custom("Refuse".into()), "Refuse"));
        assert!(!super::cloud_control_agreed(&MessageDialogResult::Custom("Close".into()), "Close"));
    }

    /// What the platform's dialog answered, before the dialog layer renames it.
    #[derive(Clone, Copy, Debug)]
    enum Native {
        Yes,
        No,
        Ok,
        Cancel,
    }

    /// The renaming tauri-plugin-dialog 2.7.3 applies to a native result
    /// (`desktop.rs`, `show_message_dialog`), for the button sets used here.
    /// On Linux and Windows the platform never names a custom button itself,
    /// so this table is what decides which label a click or a dismissal
    /// becomes.
    fn as_the_dialog_layer_reports(native: Native, buttons: &tauri_plugin_dialog::MessageDialogButtons) -> tauri_plugin_dialog::MessageDialogResult {
        use tauri_plugin_dialog::{MessageDialogButtons as Buttons, MessageDialogResult as Result};
        match (native, buttons) {
            (Native::Ok, Buttons::OkCancelCustom(ok, _)) => Result::Custom(ok.clone()),
            (Native::Cancel, Buttons::OkCancelCustom(_, cancel)) => Result::Custom(cancel.clone()),
            (Native::Yes, Buttons::YesNoCancelCustom(yes, _, _)) => Result::Custom(yes.clone()),
            (Native::No, Buttons::YesNoCancelCustom(_, no, _)) => Result::Custom(no.clone()),
            (Native::Cancel, Buttons::YesNoCancelCustom(_, _, cancel)) => Result::Custom(cancel.clone()),
            (Native::Yes, _) => Result::Yes,
            (Native::No, _) => Result::No,
            (Native::Ok, _) => Result::Ok,
            (Native::Cancel, _) => Result::Cancel,
        }
    }

    #[test]
    fn a_dismissal_of_the_cloud_question_never_agrees_on_any_platform() {
        use tauri_plugin_dialog::MessageDialogButtons;
        let agree = "Resume and send";
        let buttons = super::cloud_control_buttons(agree);
        // The button set itself: Refuse first (the default), the agree label in the "no" slot, and a
        // third button whose only job is to be where a dismissal lands.
        assert!(matches!(&buttons, MessageDialogButtons::YesNoCancelCustom(yes, no, cancel) if yes == "Refuse" && no == agree && cancel == "Close"));
        let agreed = |native| super::cloud_control_agreed(&as_the_dialog_layer_reports(native, &buttons), agree);
        // Escape, the close box, an aborted modal: the platform says Cancel. That is not agreement.
        assert!(!agreed(Native::Cancel));
        // The default button (Return) refuses.
        assert!(!agreed(Native::Yes));
        // A result the button set does not have is not agreement either.
        assert!(!agreed(Native::Ok));
        // Only a click on the agree button is.
        assert!(agreed(Native::No));

        // Why three buttons: with two, the agree label has to sit in the cancel slot, and the same
        // dismissal comes back named as the agree button. This is the bug the review found.
        let two = MessageDialogButtons::OkCancelCustom("Refuse".into(), agree.into());
        assert!(super::cloud_control_agreed(&as_the_dialog_layer_reports(Native::Cancel, &two), agree));
    }

    use std::path::Path;
    use std::process::Command;

    use super::{rename_workspace_entries, NewSession, NewTab};

    // PRO-79: the app's own confirmation before a local sign-in is uploaded.
    #[test]
    fn the_local_sign_in_confirmation_names_the_organization_the_account_and_the_expiry() {
        use crate::cloud_workspaces::{AgentLoginKind, AgentLoginProvider, AgentLoginReach};
        let new = AgentLoginReach::ServiceDefault;
        let text = super::local_login_confirmation(AgentLoginProvider::Claude, "Acme Robotics", "ada@example.com", "3 Oct 2026, 21:40", None, &new);
        assert!(text.starts_with(&crate::platform_profile::localize("Organization: Acme Robotics\nAccount (as Claude Code on this Mac records it): ada@example.com\n")));
        assert!(!text.contains("REPLACES") && !text.contains("sign out of Claude Code"));
        // Review of #293: replacing a stored login is said, in the dialog too.
        let replacing = super::local_login_confirmation(AgentLoginProvider::Claude, "Acme Robotics", "ada@example.com", "3 Oct 2026, 21:40", Some(AgentLoginKind::ApiKey), &new);
        assert!(replacing.contains("THIS REPLACES the API key now stored for Claude Code in Acme Robotics"));
        assert!(replacing.contains("agents in every workspace of the organization stop"));
        assert!(super::local_login_confirmation(AgentLoginProvider::Claude, "Acme", "a@b.c", "x", Some(AgentLoginKind::LoginDocument), &new).contains("THIS REPLACES the login now stored"));
        // Review of #293: the API-key and the sign-in dialogs say it too.
        assert_eq!(super::replacement_notice("Claude Code", "Acme", Some(AgentLoginKind::ApiKey)), "THIS REPLACES the API key now stored for Claude Code in Acme.\n\n");
        assert_eq!(super::replacement_notice("Cursor", "Acme", Some(AgentLoginKind::LoginDocument)), "THIS REPLACES the login now stored for Cursor in Acme.\n\n");
        assert_eq!(super::replacement_notice("Cursor", "Acme", None), "");
        // The expiry is stored as a UTC time, and dialog text is cleaned.
        assert_eq!(super::lent_identity(AgentLoginProvider::Claude, Some("ada@example.com"), 1_790_000_000_000), "ada@example.com · lent until 2026-09-21T14:13:20Z");
        assert_eq!(super::dialog_text(" Acme\u{202E}\n Robotics "), "Acme Robotics");
        assert!(text.contains("stops working on 3 Oct 2026, 21:40"));
        assert!(text.contains(&crate::platform_profile::localize("The refresh token stays on this Mac")));
        // A new login: every member's workspaces, said as the service's default.
        assert!(text.contains("By default, agents in every member's cloud workspaces of the organization may run on it"));
        // Review of #429: a login narrowed to managers keeps that scope when it is replaced, and no dialog says otherwise.
        let narrowed = AgentLoginReach::Kept("managers".into());
        let kept = super::local_login_confirmation(AgentLoginProvider::Claude, "Acme", "a@b.c", "x", Some(AgentLoginKind::LoginDocument), &narrowed);
        assert!(kept.contains("This keeps who can use the login now: only workspaces that nobody but owners and admins can drive."));
        assert!(!kept.contains("every member"));
        let code = super::claude_code_prompt("Acme", Some(AgentLoginKind::LoginDocument), &narrowed);
        assert!(code.starts_with("THIS REPLACES the login now stored for Claude Code in Acme.\n\nPaste the code"));
        assert!(code.ends_with("This keeps who can use the login now: only workspaces that nobody but owners and admins can drive."));
        assert!(!code.contains("every member"));
        let first = super::claude_code_prompt("Acme", None, &new);
        assert!(first.starts_with("Paste the code") && first.contains("By default, agents in every member's cloud workspaces"));
        assert!(text.contains("Anyone who can drive one of those workspaces can read the token"));
        // #450: a running workspace does not stop a disconnect.
        assert!(text.contains("To end it sooner, disconnect it in Settings: that reaches every workspace of the organization, running ones included."));
        assert!(!text.contains("refuses while a workspace still uses the login"));
    }

    // PRO-79: lending this Mac's Codex sign-in says the same things, for Codex and ChatGPT.
    #[test]
    fn the_codex_lend_confirmation_says_the_same_for_codex() {
        use crate::cloud_workspaces::{AgentLoginKind, AgentLoginProvider, AgentLoginReach};
        let claude = super::local_login_confirmation(AgentLoginProvider::Claude, "Acme", "ada@example.com", "3 Oct 2026, 21:40", Some(AgentLoginKind::ApiKey), &AgentLoginReach::ServiceDefault);
        let codex = super::local_login_confirmation(AgentLoginProvider::Codex, "Acme", "ada@example.com", "3 Oct 2026, 21:40", Some(AgentLoginKind::ApiKey), &AgentLoginReach::ServiceDefault);
        assert!(codex.starts_with(&crate::platform_profile::localize("Organization: Acme\nAccount (as Codex on this Mac records it): ada@example.com\n")));
        assert!(codex.contains("THIS REPLACES the API key now stored for Codex in Acme. The key is removed; when the lent sign-in expires, Codex agents in every workspace"));
        assert!(codex.contains("short-lived access token, with its ID token (which names the account and plan), to the account service"));
        assert!(codex.contains(&crate::platform_profile::localize("The refresh token stays on this Mac")) && codex.contains("stops working on 3 Oct 2026, 21:40"));
        assert!(codex.contains("Until then agents run on your ChatGPT subscription."));
        assert!(!codex.contains("Claude"));
        // Everything else is word for word the Claude Code dialog.
        let same = |text: &str| text.replace("Claude Code", "AGENT").replace("Codex", "AGENT").replace("Claude subscription", "SUB subscription").replace("ChatGPT subscription", "SUB subscription").replace(", with its ID token (which names the account and plan),", "");
        assert_eq!(same(&claude), same(&codex));
        assert_eq!(super::lent_identity(AgentLoginProvider::Codex, None, 1_790_000_000_000), format!("Codex on a {} · lent until 2026-09-21T14:13:20Z", crate::platform_profile::current().computer_word));
    }

    // PRO-111: the provider key dialog names the provider and the organization, not their ids.
    #[test]
    fn the_provider_key_prompt_names_the_provider_and_the_organization() {
        assert_eq!(
            super::provider_key_prompt("Local Docker (development)", "Org B"),
            "Enter the Local Docker (development) provider key for organization Org B. The key is sent to the account service only for validation and secure storage."
        );
        // Names from the account service are cleaned; the id or the provider's own label stands in for none.
        assert_eq!(super::dialog_name(Some(" Org\u{202E} B\n".into()), "08c6afb1"), "Org B");
        assert_eq!(super::dialog_name(Some("\u{200B} ".into()), "08c6afb1"), "08c6afb1");
        assert_eq!(super::dialog_name(None, "08c6afb1"), "08c6afb1");
        assert_eq!(super::dialog_name(None, "acme-cloud"), "acme-cloud");
    }

    // PRO-415: a described provider's credential fields drive the dialog; one
    // field keeps the provider-key wording, several name each field and are
    // sent as one JSON object keyed by field name.
    #[test]
    fn credential_fields_come_from_the_descriptor() {
        use crate::cloud_workspaces::CloudProviderCredentialField;
        let field = |name: &str, label: &str, help_url: Option<&str>| CloudProviderCredentialField { name: name.into(), kind: "secret".into(), label: label.into(), help_url: help_url.map(Into::into) };
        assert_eq!(
            super::credential_field_prompt("Acme Cloud", "Org B", &field("token", "Acme token", Some("https://acme.example/tokens")), true),
            "Enter the Acme Cloud provider key for organization Org B. The key is sent to the account service only for validation and secure storage. Where to get it: https://acme.example/tokens"
        );
        assert_eq!(
            super::credential_field_prompt("Acme Cloud", "Org B", &field("account", "Account\u{202E} id", Some("javascript:alert(1)")), false),
            "Enter the Account id for Acme Cloud in organization Org B. It is sent to the account service only for validation and secure storage."
        );
        let one = super::combined_credential(&[("token".into(), zeroize::Zeroizing::new("abc".into()))]);
        assert_eq!(one.as_str(), "abc");
        let several = super::combined_credential(&[("secret".into(), zeroize::Zeroizing::new("s\"1".into())), ("account".into(), zeroize::Zeroizing::new("a1".into()))]);
        assert_eq!(serde_json::from_str::<serde_json::Value>(&several).unwrap(), serde_json::json!({ "account": "a1", "secret": "s\"1" }));
        // The worst case (every character escaped) fits the buffer sized up front, so it never grew.
        let controls = "\u{1}".repeat(40);
        let escaped = super::combined_credential(&[("a".into(), zeroize::Zeroizing::new(controls.clone())), ("b".into(), zeroize::Zeroizing::new(controls.clone()))]);
        assert_eq!(serde_json::from_str::<serde_json::Value>(&escaped).unwrap(), serde_json::json!({ "a": controls, "b": controls }));
        assert!(escaped.capacity() <= 2 + 2 * (6 * 41 + 6));
    }
    use crate::session_ops::{
        create_session_entry, new_tab_entry, notify_workspace_deleted,
        validate_session_target,
    };

    fn git(cwd: &Path, args: &[&str]) -> String {
        let output = Command::new("git").current_dir(cwd).args(args).output().unwrap();
        assert!(output.status.success(), "git {}: {}", args.join(" "), String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).into_owned()
    }
    #[test]
    fn new_tabs_use_the_default_permission_mode_when_unspecified() {
        let tab = new_tab_entry(&NewTab { transport: Default::default(),
            harness: "claude".into(),
            model: String::new(),
            effort: None,
            permission_mode: None,
        });

        assert_eq!(
            tab.permission_mode,
            crate::store::index::DEFAULT_PERMISSION_MODE
        );

        // Blank is unset too; a named mode is the reader's and is kept.
        let blank = new_tab_entry(&NewTab { transport: Default::default(), harness: "codex".into(), model: String::new(), effort: None, permission_mode: Some(String::new()) });
        assert_eq!(blank.permission_mode, "bypassPermissions");
        let chosen = new_tab_entry(&NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: Some("manual".into()) });
        assert_eq!(chosen.permission_mode, "manual");
    }

    #[test]
    fn folder_sessions_and_workspaces_survive_reload_without_git() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = crate::store::projects::add(&dir.path().to_string_lossy()).unwrap();
        assert_eq!(project.kind, crate::store::projects::ProjectKind::Folder);
        let workspaces = crate::workspaces::list(dir.path()).unwrap();
        assert_eq!(workspaces.len(), 1);
        assert_eq!(workspaces[0].path, project.path);
        assert!(workspaces[0].is_main && !workspaces[0].managed);
        assert!(workspaces[0].branch.is_none() && workspaces[0].head.is_none());
        for agent in [false, true] {
            let req: NewSession = serde_json::from_value(serde_json::json!({
                "projectPath": project.path, "useWorktree": true,
                "worktreeName": "saved-preference",
                "tab": if agent { serde_json::json!({"harness": "codex", "model": ""}) } else { serde_json::Value::Null }
            })).unwrap();
            let session = create_session_entry(req).unwrap();
            assert_eq!(session.cwd, project.path);
            assert!(session.worktree_name.is_none() && session.branch.is_none() && session.base_ref.is_none());
            assert_eq!(crate::store::index::get(&session.id).unwrap().cwd, project.path);
        }
        // The list fills in every pipeline setting (`shown`); what `add` returns is what is stored.
        assert_eq!(tauri::async_runtime::block_on(super::list_projects()).unwrap().projects, vec![crate::store::projects::shown(project.clone())]);
        assert_eq!(crate::store::projects::add(&format!("{}/", project.path)).unwrap().path, project.path);
        assert_eq!(tauri::async_runtime::block_on(super::list_projects()).unwrap().projects.len(), 1);
        assert!(!dir.path().join(".git").exists());
        assert!(!dir.path().join(".raccoon").exists());
        assert!(!crate::git::work_status(dir.path()).is_repo);
    }

    #[test]
    fn session_and_workspace_targets_must_be_directories() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        std::fs::write(&file, "hello").unwrap();
        for target in [&file, &dir.path().join("missing")] {
            assert!(crate::store::projects::add(&target.to_string_lossy()).is_err());
            assert!(crate::workspaces::list(target).is_err());
            for override_cwd in [false, true] {
                let req = serde_json::from_value(serde_json::json!({
                    "projectPath": if override_cwd { dir.path() } else { target.as_path() },
                    "cwd": if override_cwd { Some(target) } else { None }, "useWorktree": false
                })).unwrap();
                assert!(create_session_entry(req).is_err());
            }
        }
        assert!(crate::store::index::load().unwrap().is_empty());
    }

    #[test]
    fn create_session_opens_an_existing_worktree_without_a_tab() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        let external = dir.path().join("external");
        std::fs::create_dir(&project).unwrap();
        git(&project, &["init", "-q", "-b", "main"]);
        git(&project, &["config", "user.email", "t@example.com"]);
        git(&project, &["config", "user.name", "T"]);
        std::fs::write(project.join("README.md"), "project\n").unwrap();
        git(&project, &["add", "."]);
        git(&project, &["commit", "-q", "-m", "initial"]);
        git(&project, &["worktree", "add", "-q", "-b", "feature/external", external.to_str().unwrap()]);
        let before = git(&project, &["worktree", "list", "--porcelain"]);

        let session = create_session_entry(NewSession {
            parent: None,
            section_id: None,
            project_path: project.to_string_lossy().into_owned(),
            title: None,
            use_worktree: true,
            on_main: false,
            checkout_branch: None,
            checkout_pr: None,
            base_ref: None,
            worktree_name: None,
            issue: None,
            automation: None,
            cwd: Some(external.to_string_lossy().into_owned()),
            tab: None,
            orchestrate: false,
        })
        .unwrap();

        assert_eq!(session.cwd, external.canonical().unwrap().to_string_lossy());
        assert_eq!(session.branch.as_deref(), Some("feature/external"));
        assert_eq!(session.title, "feature/external");
        assert!(session.tabs.is_empty());
        assert_eq!(session.active_tab, None);
        // Opening an existing checkout records its workspace identity without
        // creating another worktree or inventing creation-time provenance.
        assert_eq!(session.worktree_name.as_deref(), Some("external"));
        assert!(session.base_ref.is_none() && session.worktree_base.is_none());
        assert_eq!(git(&project, &["worktree", "list", "--porcelain"]), before);
        assert_eq!(crate::store::index::load().unwrap(), vec![session]);
    }

    #[test]
    fn renames_a_managed_workspace_and_every_attached_session() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir(&project).unwrap();
        git(&project, &["init", "-q", "-b", "main"]);
        git(&project, &["config", "user.email", "t@example.com"]);
        git(&project, &["config", "user.name", "T"]);
        std::fs::write(project.join("README.md"), "project\n").unwrap();
        git(&project, &["add", "."]);
        git(&project, &["commit", "-q", "-m", "initial"]);

        let first = create_session_entry(NewSession {
            parent: None,
            section_id: None,
            project_path: project.to_string_lossy().into_owned(),
            title: Some("First".into()),
            use_worktree: true,
            on_main: false,
            checkout_branch: None,
            checkout_pr: None,
            base_ref: None,
            worktree_name: Some("old-workspace".into()),
            issue: None,
            automation: None,
            cwd: None,
            tab: Some(NewTab { transport: Default::default(),
                harness: "codex".into(),
                model: String::new(),
                effort: None,
                permission_mode: None,
            }),
            orchestrate: false,
        })
        .unwrap();
        let second = create_session_entry(NewSession {
            parent: None,
            section_id: None,
            project_path: project.to_string_lossy().into_owned(),
            title: Some("Second".into()),
            use_worktree: false,
            on_main: false,
            checkout_branch: None,
            checkout_pr: None,
            base_ref: None,
            worktree_name: None,
            issue: None,
            automation: None,
            cwd: Some(first.cwd.clone()),
            tab: None,
            orchestrate: false,
        })
        .unwrap();
        std::fs::write(Path::new(&first.cwd).join("dirty.txt"), "kept\n").unwrap();

        let renamed = rename_workspace_entries(&first.project_path, &first.cwd, "Better Workspace").unwrap();
        assert_eq!(renamed.name, "better-workspace");
        assert_eq!(renamed.branch, "raccoon/better-workspace");
        assert_eq!(renamed.sessions.len(), 2);
        assert!(renamed.sessions.iter().any(|session| session.id == first.id));
        assert!(renamed.sessions.iter().any(|session| session.id == second.id));
        for session in &renamed.sessions {
            assert!(std::path::Path::new(&session.cwd).ends_with(".raccoon/worktrees/better-workspace"), "{}", session.cwd);
            assert_eq!(session.worktree_name.as_deref(), Some("better-workspace"));
            assert_eq!(session.branch.as_deref(), Some("raccoon/better-workspace"));
        }
        let cwd = Path::new(&renamed.path);
        assert_eq!(std::fs::read_to_string(cwd.join("dirty.txt")).unwrap(), "kept\n");
        assert_eq!(git(cwd, &["branch", "--show-current"]).trim(), "raccoon/better-workspace");
        assert!(!Path::new(&first.cwd).exists());
        assert_eq!(crate::store::index::load().unwrap(), renamed.sessions);
    }

    #[test]
    fn renames_a_branch_in_place_and_carries_its_sessions_and_label() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir(&project).unwrap();
        git(&project, &["init", "-q", "-b", "main"]);
        git(&project, &["config", "user.email", "t@example.com"]);
        git(&project, &["config", "user.name", "T"]);
        std::fs::write(project.join("README.md"), "project\n").unwrap();
        git(&project, &["add", "."]);
        git(&project, &["commit", "-q", "-m", "initial"]);

        let session = create_session_entry(NewSession {
            parent: None,
            section_id: None,
            project_path: project.to_string_lossy().into_owned(),
            title: Some("First".into()),
            use_worktree: true,
            on_main: false,
            checkout_branch: None,
            checkout_pr: None,
            base_ref: None,
            worktree_name: Some("calm-ember".into()),
            issue: None,
            automation: None,
            cwd: None,
            tab: Some(NewTab { transport: Default::default(), harness: "codex".into(), model: String::new(), effort: None, permission_mode: None }),
            orchestrate: false,
        })
        .unwrap();
        let attached = crate::store::projects::add(project.to_str().unwrap()).unwrap();
        let from = session.branch.clone().unwrap();
        assert_ne!(from, "main");
        crate::store::projects::update(
            &attached.path,
            crate::store::projects::ProjectPatch { branch_label: Some(crate::store::projects::BranchLabel { branch: from.clone(), label: Some("Pricing research".into()) }), ..Default::default() },
        )
        .unwrap();

        assert!(crate::session_ops::rename_branch_entries(&attached.path, &from, "not a branch").is_err());
        assert!(crate::session_ops::rename_branch_entries(&attached.path, &from, "main").is_err());
        let renamed = crate::session_ops::rename_branch_entries(&attached.path, &from, "pricing-research").unwrap();
        assert_eq!(renamed.branch, "pricing-research");
        assert_eq!(renamed.sessions.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), [session.id.as_str()]);
        assert_eq!(renamed.project.branch_labels.get("pricing-research").map(String::as_str), Some("Pricing research"));
        // The worktree stays where it was, now on the renamed branch.
        assert_eq!(renamed.sessions[0].cwd, session.cwd);
        assert_eq!(git(Path::new(&session.cwd), &["branch", "--show-current"]).trim(), "pricing-research");
        assert_eq!(crate::store::index::load().unwrap()[0].branch.as_deref(), Some("pricing-research"));
    }

    #[test]
    fn deleting_a_workspace_removes_its_sessions_transcripts_and_attachments() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        let worktree = dir.path().join("attached-worktree");
        std::fs::create_dir(&project).unwrap();
        git(&project, &["init", "-q", "-b", "main"]);
        git(&project, &["config", "user.email", "t@example.com"]);
        git(&project, &["config", "user.name", "T"]);
        std::fs::write(project.join("README.md"), "project\n").unwrap();
        git(&project, &["add", "."]);
        git(&project, &["commit", "-q", "-m", "initial"]);
        git(&project, &["worktree", "add", "-q", "-b", "feature/attached", worktree.to_str().unwrap()]);

        let created = create_session_entry(NewSession {
            parent: None,
            section_id: None,
            project_path: project.to_string_lossy().into_owned(),
            title: Some("Attached session".into()),
            use_worktree: true,
            on_main: false,
            checkout_branch: None,
            checkout_pr: None,
            base_ref: None,
            worktree_name: None,
            issue: None,
            automation: None,
            cwd: Some(worktree.to_string_lossy().into_owned()),
            tab: Some(NewTab { transport: Default::default(),
                harness: "codex".into(),
                model: "gpt-5".into(),
                effort: None,
                permission_mode: None,
            }),
            orchestrate: false,
        })
        .unwrap();
        let attached = crate::store::index::update_session(&created.id, |session| {
            session.worktree_name = Some("attached-worktree".into());
            session.base_ref = Some("main".into());
            Ok(session.clone())
        })
        .unwrap();
        let companion = create_session_entry(NewSession {
            parent: None,
            section_id: None,
            project_path: project.to_string_lossy().into_owned(),
            title: Some("Companion session".into()),
            use_worktree: true,
            on_main: false,
            checkout_branch: None,
            checkout_pr: None,
            base_ref: None,
            worktree_name: None,
            issue: None,
            automation: None,
            cwd: Some(worktree.to_string_lossy().into_owned()),
            tab: None,
            orchestrate: false,
        })
        .unwrap();
        let bystander = create_session_entry(NewSession {
            parent: None,
            section_id: None,
            project_path: project.to_string_lossy().into_owned(),
            title: Some("Session on main".into()),
            use_worktree: false,
            on_main: true,
            checkout_branch: None,
            checkout_pr: None,
            base_ref: None,
            worktree_name: None,
            issue: None,
            automation: None,
            cwd: None,
            tab: None,
            orchestrate: false,
        })
        .unwrap();
        let tab_id = attached.active_tab.as_deref().unwrap();
        let transcript = crate::store::log_path(&attached.id, tab_id).unwrap();
        std::fs::write(&transcript, "{\"kind\":\"message\"}\n").unwrap();
        let attachments = crate::store::root().unwrap().join("attachments").join(&attached.id);
        std::fs::create_dir_all(&attachments).unwrap();
        std::fs::write(attachments.join("shot.png"), b"png").unwrap();

        let removed = remove_for_test(&project, &worktree);

        assert!(!worktree.exists());
        assert_eq!(crate::workspaces::list(&project).unwrap().len(), 1);
        let mut removed_ids: Vec<_> = removed.iter().map(|session| session.id.clone()).collect();
        removed_ids.sort();
        let mut expected = vec![attached.id.clone(), companion.id.clone()];
        expected.sort();
        assert_eq!(removed_ids, expected);
        assert!(!transcript.exists());
        assert!(!transcript.parent().unwrap().exists());
        assert!(!attachments.exists());
        let remaining = crate::store::index::load().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, bystander.id);
        assert!(remaining[0].removed_workspace.is_none());
    }

    /// Delete a workspace as the dialog does after the second confirmation
    /// (these repositories have no remote, so nothing verifies as merged).
    fn remove_for_test(project: &Path, worktree: &Path) -> Vec<crate::store::index::SessionEntry> {
        let sink = crate::sink::BroadcastSink::new(16);
        let request = crate::session_ops::WorkspaceRemoval {
            project_path: project.to_str().unwrap(),
            path: worktree.to_str().unwrap(),
            sessions: crate::session_ops::SessionsFate::Delete,
            delete_branch: true,
            confirmation: crate::session_ops::Confirmation::Forced,
            expected_sessions: None,
            direct: crate::git::DirectDelete::Allowed,
            fetch: crate::landed::Fetch::Skip,
            guard: None, archive: None, archive_failure: None, archive_retry: None, archive_started: None,
        };
        crate::session_ops::remove_workspace(&sink, &request, &|_| {}).unwrap().sessions
    }

    #[test]
    fn deleting_a_workspace_without_sessions_removes_it_immediately() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        let worktree = dir.path().join("empty-worktree");
        std::fs::create_dir(&project).unwrap();
        git(&project, &["init", "-q", "-b", "main"]);
        git(&project, &["config", "user.email", "t@example.com"]);
        git(&project, &["config", "user.name", "T"]);
        git(&project, &["commit", "-q", "--allow-empty", "-m", "initial"]);
        git(&project, &["worktree", "add", "-q", "-b", "feature/empty", worktree.to_str().unwrap()]);

        let moved = remove_for_test(&project, &worktree);

        assert!(moved.is_empty());
        assert!(!worktree.exists());
        assert_eq!(crate::workspaces::list(&project).unwrap().len(), 1);
        assert!(crate::store::index::load().unwrap().is_empty());
    }

    #[test]
    fn workspace_deletion_notification_announces_removed_sessions_and_project() {
        use std::sync::{Arc, Mutex};
        use tauri::Listener;

        let app = tauri::test::mock_app();
        let handle = app.handle().clone();
        let deleted_events = Arc::new(Mutex::new(Vec::new()));
        let updated_events = Arc::new(Mutex::new(Vec::new()));
        let workspace_events = Arc::new(Mutex::new(Vec::new()));
        let captured_deleted = deleted_events.clone();
        handle.listen("session_deleted", move |event| {
            captured_deleted.lock().unwrap().push(event.payload().to_string());
        });
        let captured_updated = updated_events.clone();
        handle.listen("session_updated", move |event| {
            captured_updated.lock().unwrap().push(event.payload().to_string());
        });
        let captured_workspaces = workspace_events.clone();
        handle.listen("workspaces_changed", move |event| {
            captured_workspaces.lock().unwrap().push(event.payload().to_string());
        });
        let removed = crate::store::index::SessionEntry {
            auto_pr: Default::default(),
            id: "removed-session".into(),
            kind: crate::store::index::SessionKind::Project,
            project_path: "/repo".into(),
            cwd: "/repo/.raccoon/worktrees/gone".into(),
            worktree_name: Some("gone".into()),
            branch: Some("feature/gone".into()),
            base_ref: None,
            worktree_base: None,
            worktree_removed: false,
            removed_workspace: None,
            issue: None,
            issue_work: Default::default(),
            automation: None,
            title: "Removed".into(),
            created: "now".into(),
            modified: "now".into(),
            archived: false,
            archive: Default::default(),
            pinned: false,
            manual_status: Default::default(), set_aside: None,
            tabs: Vec::new(),
            link: None,
            parent: None,
            active_tab: None,
            unknown: Default::default(),
        };

        notify_workspace_deleted(&handle, "/repo", &[removed]);

        assert_eq!(deleted_events.lock().unwrap().as_slice(), ["\"removed-session\""]);
        assert!(updated_events.lock().unwrap().is_empty());
        assert_eq!(workspace_events.lock().unwrap().as_slice(), ["\"/repo\""]);
    }

    #[test]
    fn requested_worktree_cannot_be_silently_skipped() {
        let req: NewSession = serde_json::from_value(serde_json::json!({
            "projectPath": "/repo",
            "useWorktree": false,
            "worktreeName": "eng-42-fix-login",
            "tab": { "harness": "claude" }
        }))
        .unwrap();

        let error = validate_session_target(&req).unwrap_err();
        assert!(error.contains("onMain"));
    }

    #[test]
    fn main_window_guard_only_allows_main_label() {
        assert!(super::require_main_window_label("main").is_ok());
        for label in ["floating", "chat-1", "chat-abc", "MAIN", "main-2", ""] {
            let err = super::require_main_window_label(label).unwrap_err();
            assert!(err.contains("main TerminalX window"), "{label}: {err}");
        }
    }
}

// ------------------------------------------------------------------ projects & workspaces

#[tauri::command]
pub async fn update_project(app: AppHandle, window: tauri::WebviewWindow, path: String, patch: projects::ProjectPatch) -> CmdResult<Project> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        if patch.scripts.is_some() {
            app.state::<crate::AppState>().sessions().map_err(err)?.require_archive_support().map_err(err)?;
        }
        let project = projects::update(&path, patch).map_err(err)?;
        let _ = app.emit(PROJECTS_CHANGED_EVENT, &());
        Ok(projects::shown(project))
    })
    .await
    .map_err(err)?
}

/// A person takes a project out of Trial. Its own command, for the window
/// alone: no save of the settings ends a Trial, and the CLI has no such call.
#[tauri::command]
pub async fn project_leave_trial(app: AppHandle, window: tauri::WebviewWindow, path: String) -> CmdResult<Project> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let project = projects::leave_trial(&path).map_err(err)?;
        let _ = app.emit(PROJECTS_CHANGED_EVENT, &());
        Ok(projects::shown(project))
    })
    .await
    .map_err(err)?
}

/// Copy a chosen image into the store so the project keeps it even if the
/// original moves, and record it as the logo.
#[tauri::command]
pub async fn set_project_logo(app: AppHandle, window: tauri::WebviewWindow, path: String, source: Option<String>) -> CmdResult<Project> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let logo = match source {
            Some(src) => {
                use std::io::Read;
                const MAX_LOGO_BYTES: u64 = 5 * 1024 * 1024;
                let src_path = Path::new(&src);
                let ext = src_path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.to_ascii_lowercase())
                    .filter(|e| matches!(e.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif" | "ico" | "svg"))
                    .ok_or_else(|| "Project logo must be a PNG, JPEG, WebP, GIF, ICO, or SVG image.".to_string())?;
                let canonical = crate::paths::canonicalize(src_path).map_err(err)?;
                let parent = canonical.parent().ok_or_else(|| "Logo source has no parent directory.".to_string())?;
                let mut file = crate::workspace_file::open(parent, &canonical).map_err(err)?;
                let meta = file.metadata().map_err(err)?;
                if !meta.is_file() || meta.len() > MAX_LOGO_BYTES {
                    return Err("Project logo must be a regular image file under 5 MB.".into());
                }
                let mut bytes = Vec::with_capacity(meta.len() as usize);
                file.by_ref().take(MAX_LOGO_BYTES + 1).read_to_end(&mut bytes).map_err(err)?;
                if bytes.len() as u64 > MAX_LOGO_BYTES {
                    return Err("Project logo must be under 5 MB.".into());
                }
                if ext == "svg" && !crate::project_icons::is_safe_svg(&bytes) {
                    return Err("SVG logo contains unsupported active content.".into());
                }
                let dir = store::root().map_err(err)?.join("logos");
                std::fs::create_dir_all(&dir).map_err(err)?;
                let name = format!("{:x}.{ext}", md5_like(&path));
                let dest = dir.join(name);
                std::fs::write(&dest, bytes).map_err(err)?;
                Some(dest.to_string_lossy().into_owned())
            }
            None => None,
        };
        let project = projects::update(&path, projects::ProjectPatch { logo: Some(logo), ..Default::default() }).map_err(err)?;
        let _ = app.emit(PROJECTS_CHANGED_EVENT, &());
        Ok(projects::shown(project))
    })
    .await
    .map_err(err)?
}

/// Detect favicon files inside a repository for the project icon picker (PRO-185).
#[tauri::command]
pub async fn detect_project_favicons(path: String) -> CmdResult<Vec<crate::project_icons::DetectedFavicon>> {
    tauri::async_runtime::spawn_blocking(move || crate::project_icons::detect_favicons(Path::new(&path)).map_err(err))
        .await
        .map_err(err)?
}

fn md5_like(s: &str) -> u64 {
    // A stable file name per project; not a security hash.
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

#[tauri::command]
pub async fn list_workspaces(project_path: String) -> CmdResult<Vec<crate::workspaces::Workspace>> {
    tauri::async_runtime::spawn_blocking(move || crate::workspaces::list(Path::new(&project_path)).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn get_workspace(project_path: String, path: String) -> CmdResult<Option<crate::workspaces::Workspace>> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git_limiter::with_lane(crate::git_limiter::GitLane::BackgroundPoll, || {
            crate::workspaces::find_by_path(Path::new(&project_path), Path::new(&path)).map_err(err)
        })
    })
    .await
    .map_err(err)?
}

/// What earlier deletes left on disk: worktrees no session uses, agent data
/// for worktrees that are gone, and `raccoon/*` branches with no worktree.
/// Reads only, apart from fetching each project's default branch.
#[tauri::command]
pub async fn scan_leftovers() -> CmdResult<Vec<crate::cleanup::Leftover>> {
    github_work(|| crate::cleanup::scan().map_err(err)).await.map_err(err)?
}

/// Delete the leftovers the person confirmed. Each is checked again first;
/// anything in use, or not clean and merged, is left alone. How far it is
/// goes out as `leftover_cleanup_progress` events carrying `run`.
#[tauri::command]
pub async fn remove_leftovers(app: AppHandle, window: tauri::WebviewWindow, ids: Vec<String>, run: Option<String>) -> CmdResult<crate::cleanup::Removal> {
    require_main_window(&window)?;
    github_work(move || {
        let run = run.unwrap_or_default();
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.require_archive_support().map_err(err)?;
        let removal: crate::cleanup::Removal = state.sessions().map_err(err)?.workspace("removeLeftovers", serde_json::json!({"ids":ids,"run":run})).map_err(err)?;
        let projects: std::collections::BTreeSet<&str> =
            removal.removed.iter().filter_map(|id| id.strip_prefix("worktree:")).filter_map(|rest| rest.rsplit_once(':')).map(|(project, _)| project).collect();
        for project in projects {
            let _ = app.emit(crate::session_ops::WORKSPACES_CHANGED_EVENT, project);
        }
        Ok(removal)
    })
    .await
    .map_err(err)?
}



/// Every worktree of the open projects on this machine with whether the
/// clean-up may remove it, and why not. Reads only.
#[tauri::command]
pub async fn worktree_cleanup_scan(app: AppHandle, project_paths: Option<Vec<String>>) -> CmdResult<serde_json::Value> {
    github_work(move || {
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.workspace("scan", serde_json::json!({"projectPaths":project_paths})).map_err(err)
    }).await.map_err(err)?
}

/// What removing one worktree would free. `None` when `job` was cancelled.
#[tauri::command]
pub async fn worktree_cleanup_size(app: AppHandle, job: String, project_path: String, path: String) -> CmdResult<Option<u64>> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.workspace("size", serde_json::json!({"job":job,"projectPath":project_path,"path":path})).map_err(err)
    }).await.map_err(err)?
}

/// Stop the size estimates whose job id starts with `prefix`.
#[tauri::command]
pub async fn worktree_cleanup_cancel_sizes(app: AppHandle, prefix: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.workspace("cancelSizes", serde_json::json!({"prefix":prefix})).map_err(err)
    }).await.map_err(err)?
}

/// Remove the worktrees the person confirmed. Each is checked again on the
/// spot; one that changed, is in use or is protected is left and reported.
/// How far it is goes out as `worktree_cleanup_progress` events carrying
/// `run`; the list returned is what happened.
#[tauri::command]
pub async fn worktree_cleanup_remove(app: AppHandle, window: tauri::WebviewWindow, items: Vec<crate::worktree_cleanup::RemoveItem>, run: Option<String>) -> CmdResult<serde_json::Value> {
    require_main_window(&window)?;
    github_work(move || {
        let state = app.state::<crate::AppState>();
        require_archive_runtime(&state, items.iter().map(|item| item.project_path.as_str()))?;
        let items = serde_json::to_value(items).map_err(err)?;
        let results: serde_json::Value = state.sessions().map_err(err)?.workspace("remove", serde_json::json!({"items":items,"run":run})).map_err(err)?;
        for done in results.as_array().into_iter().flatten() {
            if matches!(done["outcome"].as_str(), Some("removed" | "alreadyRemoved")) {
                if let Some(path) = done["path"].as_str() { state.browser.forget_workspace(&crate::browser::control::canonical(path)); }
            }
        }
        Ok(results)
    }).await.map_err(err)?
}

/// Stop the removal `run` once the worktree it is on is finished. The ones
/// it has not started are left as they are and reported as not attempted.
#[tauri::command]
pub async fn worktree_cleanup_stop(app: AppHandle, run: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.workspace("cancelRemove", serde_json::json!({"prefix":run})).map_err(err)
    }).await.map_err(err)?
}

// ---- removing a workspace once its pull request has merged ------------------

pub(crate) const MERGED_CLEANUP_SETTINGS_EVENT: &str = "merged_cleanup_settings";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedCleanupProjectPatch {
    /// A local project's path, or a cloud workspace's key.
    key: String,
    /// `None` follows the default again.
    enabled: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedCleanupPatch {
    enabled: Option<bool>,
    delete_conversations: Option<bool>,
    grace_minutes: Option<u32>,
    clean_stale_no_pr: Option<bool>,
    stale_grace_hours: Option<u32>,
    project: Option<MergedCleanupProjectPatch>,
}

#[tauri::command]
pub async fn merged_cleanup_settings() -> CmdResult<crate::store::settings::MergedCleanupSettings> {
    tauri::async_runtime::spawn_blocking(|| store::settings::load().merged_cleanup)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn set_merged_cleanup_settings(app: AppHandle, window: tauri::WebviewWindow, patch: MergedCleanupPatch) -> CmdResult<crate::store::settings::MergedCleanupSettings> {
    require_main_window(&window)?;
    if let Some(value) = patch.grace_minutes {
        if !crate::store::settings::GRACE_MINUTES.contains(&value) {
            return Err(format!("The grace period cannot be {value} minutes."));
        }
    }
    if let Some(value) = patch.stale_grace_hours {
        if !crate::store::settings::STALE_GRACE_HOURS.contains(&value) {
            return Err(format!("The idle window cannot be {value} hours."));
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        let cleanup = &mut settings.merged_cleanup;
        if let Some(value) = patch.enabled {
            cleanup.enabled = value;
        }
        if let Some(value) = patch.delete_conversations {
            cleanup.delete_conversations = value;
        }
        if let Some(value) = patch.grace_minutes {
            cleanup.grace_minutes = value;
        }
        if let Some(value) = patch.clean_stale_no_pr {
            cleanup.clean_stale_no_pr = value;
        }
        if let Some(value) = patch.stale_grace_hours {
            cleanup.stale_grace_hours = value;
        }
        if let Some(project) = patch.project {
            match project.enabled {
                Some(enabled) => cleanup.projects.insert(project.key, enabled),
                None => cleanup.projects.remove(&project.key),
            };
        }
        store::settings::save(&settings).map_err(err)?;
        let _ = app.emit(MERGED_CLEANUP_SETTINGS_EVENT, &settings.merged_cleanup);
        Ok(settings.merged_cleanup)
    })
    .await
    .map_err(err)?
}

// ---------------------------------------------------------------- work status (#441)

/// The claims the reader may see on the issues the Issues list shows, or why
/// only this machine's sessions can be shown.
#[tauri::command]
pub async fn work_claims_list(project_path: String, provider: String, issue_urls: Vec<String>, state: tauri::State<'_, crate::AppState>) -> CmdResult<crate::work_claims::WorkClaimsAnswer> {
    let service = state.work_claims.clone();
    github_work(move || service.list(&project_path, &provider, &issue_urls)).await.map_err(err)
}

/// The cloud sessions the window knows about, for their work status.
#[tauri::command]
pub fn work_claims_set_cloud(sessions: Vec<crate::work_claims::claims::CloudSession>, state: tauri::State<'_, crate::AppState>) {
    state.work_claims.set_cloud(sessions);
}

/// Take a GitHub ticket for this computer before a session starts on it by
/// hand. Answers who has it when that is somebody else, and in what words;
/// nothing else keeps the person from starting.
#[tauri::command]
pub async fn ticket_claim_take(issue: index::IssueRef, state: tauri::State<'_, crate::AppState>) -> CmdResult<Option<String>> {
    let account = state.account.clone();
    tauri::async_runtime::spawn_blocking(move || crate::automations::ticket_claims::take_by_hand(account.as_ref(), &issue, chrono::Utc::now()).map(|holder| holder.words()))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn work_status_settings() -> CmdResult<crate::store::settings::WorkStatusSettings> {
    tauri::async_runtime::spawn_blocking(|| store::settings::load().work_status)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn set_work_status_settings(window: tauri::WebviewWindow, share_with_team: bool, state: tauri::State<'_, crate::AppState>) -> CmdResult<crate::store::settings::WorkStatusSettings> {
    require_main_window(&window)?;
    let work_claims = state.work_claims.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        settings.work_status.share_with_team = share_with_team;
        store::settings::save(&settings).map_err(err)?;
        work_claims.nudge();
        Ok(settings.work_status)
    })
    .await
    .map_err(err)?
}

/// When an agent nobody is using is stopped (#696).
#[tauri::command]
pub async fn agent_settings() -> CmdResult<crate::store::settings::AgentSettings> {
    tauri::async_runtime::spawn_blocking(|| store::settings::load().agents)
        .await
        .map_err(err)
}

/// Applied by the owner at the next permission hook, including running tabs.
#[tauri::command]
pub async fn set_read_only_commands(window: tauri::WebviewWindow, enabled: bool) -> CmdResult<crate::store::settings::AgentSettings> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        settings.agents.read_only_commands = enabled;
        store::settings::save(&settings).map_err(err)?;
        Ok(settings.agents)
    })
    .await
    .map_err(err)?
}

/// Default output style for new Claude Code chats (PRO-219).
#[tauri::command]
pub async fn set_claude_output_style(window: tauri::WebviewWindow, style: String) -> CmdResult<crate::store::settings::AgentSettings> {
    require_main_window(&window)?;
    let normalized = style.trim().to_ascii_lowercase();
    if !store::settings::CLAUDE_OUTPUT_STYLES.contains(&normalized.as_str()) {
        return Err(err(anyhow::anyhow!("unknown Claude output style: {style}")));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        settings.agents.claude_output_style = normalized;
        store::settings::save(&settings).map_err(err)?;
        Ok(settings.agents)
    })
    .await
    .map_err(err)?
}

/// Default personality for new Codex chats (PRO-219).
#[tauri::command]
pub async fn set_codex_personality(window: tauri::WebviewWindow, personality: String) -> CmdResult<crate::store::settings::AgentSettings> {
    require_main_window(&window)?;
    let normalized = personality.trim().to_ascii_lowercase();
    if !store::settings::CODEX_PERSONALITIES.contains(&normalized.as_str()) {
        return Err(err(anyhow::anyhow!("unknown Codex personality: {personality}")));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        settings.agents.codex_personality = normalized;
        store::settings::save(&settings).map_err(err)?;
        Ok(settings.agents)
    })
    .await
    .map_err(err)?
}

/// Settings → About: whether recovery incidents are recorded (#815).
#[tauri::command]
pub async fn diagnostics_settings() -> CmdResult<crate::store::settings::DiagnosticsSettings> {
    tauri::async_runtime::spawn_blocking(|| store::settings::load().diagnostics)
        .await
        .map_err(err)
}

/// Settings → Advanced: terminal scrollback size in MB (1–64, default 10) (PRO-192).
#[tauri::command]
pub async fn terminal_settings() -> CmdResult<crate::store::settings::TerminalSettings> {
    tauri::async_runtime::spawn_blocking(|| store::settings::load().terminal)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn set_terminal_scrollback_mb(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    scrollback_mb: u32,
) -> CmdResult<crate::store::settings::TerminalSettings> {
    require_main_window(&window)?;
    let clamped = scrollback_mb.clamp(
        crate::store::settings::MIN_TERMINAL_SCROLLBACK_MB,
        crate::store::settings::MAX_TERMINAL_SCROLLBACK_MB,
    );
    let terminals = state.terminals.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        settings.terminal.scrollback_mb = clamped;
        store::settings::save(&settings).map_err(err)?;
        terminals.set_scrollback_mb(clamped);
        Ok(settings.terminal)
    })
    .await
    .map_err(err)?
}

/// The runtime follows the change at its next line: it reads the file again
/// whenever the file has changed.
#[tauri::command]
pub async fn set_recovery_incidents(window: tauri::WebviewWindow, enabled: bool) -> CmdResult<crate::store::settings::DiagnosticsSettings> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        settings.diagnostics.recovery_incidents = enabled;
        store::settings::save(&settings).map_err(err)?;
        Ok(settings.diagnostics)
    })
    .await
    .map_err(err)?
}

/// The recorded incidents, summed up by reason, build and transport.
#[tauri::command]
pub async fn recovery_incidents_summary() -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(|| crate::recovery_log::read_all().map(|lines| crate::recovery_log::summarize(&lines)).map_err(err)).await.map_err(err)?
}

/// Write the incidents, sessions and tabs named by salted hashes, and their
/// summary to `path`, a file the reader chose.
#[tauri::command]
pub async fn recovery_incidents_export(window: tauri::WebviewWindow, path: String) -> CmdResult<()> {
    require_main_window(&window)?;
    let mut target = std::path::PathBuf::from(&path);
    if !target.is_absolute() { return Err("Choose where to save the export.".into()); }
    if !target.extension().and_then(|extension| extension.to_str()).is_some_and(|extension| extension.eq_ignore_ascii_case("json")) {
        target.as_mut_os_string().push(".json");
    }
    tauri::async_runtime::spawn_blocking(move || crate::recovery_log::export(&target).map_err(err)).await.map_err(err)?
}

/// Remove every recorded incident.
#[tauri::command]
pub async fn clear_recovery_incidents(window: tauri::WebviewWindow) -> CmdResult<()> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(|| crate::recovery_log::clear().map_err(err))
        .await
        .map_err(err)?
}

/// The runtime that owns the agents reads the limit again at its next look,
/// within a minute.
#[tauri::command]
pub async fn set_agent_idle_stop_minutes(window: tauri::WebviewWindow, minutes: u32) -> CmdResult<crate::store::settings::AgentSettings> {
    require_main_window(&window)?;
    if !crate::store::settings::IDLE_STOP_MINUTES.contains(&minutes) {
        return Err(format!("{minutes} minutes is not one of the idle limits offered."));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        settings.agents.idle_stop_minutes = minutes;
        store::settings::save(&settings).map_err(err)?;
        Ok(settings.agents)
    })
    .await
    .map_err(err)?
}

/// Update automatic cross-agent quota failover settings (`settings.json#agents.failover`).
#[tauri::command]
pub async fn set_agent_failover(
    window: tauri::WebviewWindow,
    failover: crate::store::settings::AgentFailoverSettings,
) -> CmdResult<crate::store::settings::AgentSettings> {
    require_main_window(&window)?;
    let normalized = failover.normalized().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut settings = store::settings::load();
        settings.agents.failover = normalized;
        store::settings::save(&settings).map_err(err)?;
        Ok(settings.agents)
    })
    .await
    .map_err(err)?
}

/// Automatic cross-agent failover switches from the last 30 days, newest first.
#[tauri::command]
pub async fn agent_failover_log() -> CmdResult<Vec<crate::session::agent_failover::FailoverLogEntry>> {
    tauri::async_runtime::spawn_blocking(|| {
        crate::session::agent_failover::read_log(chrono::Utc::now().timestamp_millis()).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Read project-wide shared memory entries (shared across all agents and sessions).
#[tauri::command]
pub async fn project_memory_list(
    project_path: String,
    topic: Option<String>,
    query: Option<String>,
) -> CmdResult<crate::project_memory::ProjectMemoryView> {
    tauri::async_runtime::spawn_blocking(move || {
        match query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(q) => crate::project_memory::search(&project_path, q, topic.as_deref(), None).map_err(err),
            None => crate::project_memory::list(&project_path, topic.as_deref(), None, false, None).map_err(err),
        }
    })
    .await
    .map_err(err)?
}

/// Create or update a project shared memory entry and notify open windows.
#[tauri::command]
pub async fn project_memory_upsert(
    app: AppHandle,
    project_path: String,
    mut entry: crate::project_memory::UpsertMemoryInput,
) -> CmdResult<crate::project_memory::MemoryEntry> {
    if entry.author_agent.as_deref().map(str::trim).unwrap_or("").is_empty() {
        entry.author_agent = Some("user".to_string());
    }
    let path_for_event = project_path.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        crate::project_memory::upsert(&project_path, entry).map_err(err)
    })
    .await
    .map_err(err)??;
    let _ = app.emit(
        crate::project_memory::EVENT_UPDATED,
        serde_json::json!({ "projectPath": path_for_event }),
    );
    Ok(saved)
}

/// Delete a project shared memory entry by id and notify open windows.
#[tauri::command]
pub async fn project_memory_delete(
    app: AppHandle,
    project_path: String,
    id: String,
) -> CmdResult<bool> {
    let path_for_event = project_path.clone();
    let deleted = tauri::async_runtime::spawn_blocking(move || {
        crate::project_memory::delete(&project_path, &id).map_err(err)
    })
    .await
    .map_err(err)??;
    if deleted {
        let _ = app.emit(
            crate::project_memory::EVENT_UPDATED,
            serde_json::json!({ "projectPath": path_for_event }),
        );
    }
    Ok(deleted)
}

/// Settings → Experimental. Read when a tab is made, so a change applies to
/// the next new session and leaves existing ones as they are.
#[tauri::command]
pub async fn experimental_settings() -> CmdResult<crate::store::settings::ExperimentalSettings> {
    tauri::async_runtime::spawn_blocking(|| store::settings::load().experimental.supported_only())
        .await
        .map_err(err)
}

/// Why a switch in Settings → Experimental cannot be on here, by switch: a
/// switch named here is off, and its row says why.
#[derive(serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExperimentalUnsupported {
    #[serde(skip_serializing_if = "Option::is_none")]
    local_vm_tasks: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bots: Option<&'static str>,
}

fn experimental_unsupported_here() -> ExperimentalUnsupported {
    ExperimentalUnsupported {
        local_vm_tasks: (!store::settings::LOCAL_VM_TASKS_SUPPORTED).then_some(store::settings::LOCAL_VM_TASKS_UNSUPPORTED),
        bots: (!crate::bots::SUPPORTED).then_some(crate::bots::UNSUPPORTED_MESSAGE),
    }
}

#[tauri::command]
pub fn experimental_unsupported() -> ExperimentalUnsupported {
    experimental_unsupported_here()
}

/// Each switch is optional: the one the reader flipped is changed and the
/// others are left as they are.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn set_experimental_settings(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    native_codex: Option<bool>,
    show_session_cost: Option<bool>,
    orchestrator_runs: Option<bool>,
    local_vm_tasks: Option<bool>,
    custom_agents: Option<bool>,
    jira: Option<bool>,
    gitlab: Option<bool>,
    bots: Option<bool>,
    matrix_working_indicator: Option<bool>,
    agent_tools_mcp: Option<bool>,
    agent_session_tools_mcp: Option<bool>,
    graphite_stacks: Option<bool>,
    experimental_chat_terminal_handoff: Option<bool>,
    experimental_legacy_pty_agent: Option<bool>,
    computer_use_own_app: Option<bool>,
    worktree_from_remote_main: Option<bool>,
    antigravity_claude_gpt_limits: Option<bool>,
    portfolio: Option<bool>,
) -> CmdResult<crate::store::settings::ExperimentalSettings> {
    require_main_window(&window)?;
    let unsupported = experimental_unsupported_here();
    for (wanted, why) in [(local_vm_tasks, unsupported.local_vm_tasks), (bots, unsupported.bots)] {
        if let (Some(true), Some(why)) = (wanted, why) {
            return Err(why.to_string());
        }
    }
    let mut settings = store::settings::load();
    if let Some(on) = bots {
        settings.experimental.bots = on;
    }
    if let Some(on) = custom_agents {
        settings.experimental.custom_agents = on;
    }
    if let Some(on) = jira {
        settings.experimental.jira = on;
    }
    if let Some(on) = gitlab {
        settings.experimental.gitlab = on;
    }
    if let Some(on) = native_codex {
        settings.experimental.native_codex = on;
    }
    if let Some(on) = show_session_cost {
        settings.experimental.session_cost = on;
    }
    let _ = orchestrator_runs;
    settings.experimental.orchestrator_runs = false;
    if let Some(on) = local_vm_tasks {
        settings.experimental.local_vm_tasks = on;
    }
    if let Some(on) = matrix_working_indicator {
        settings.experimental.matrix_working_indicator = on;
    }
    if let Some(on) = agent_tools_mcp {
        settings.experimental.agent_tools_mcp = on;
    }
    if let Some(on) = agent_session_tools_mcp {
        settings.experimental.agent_session_tools_mcp = on;
    }
    if let Some(on) = graphite_stacks {
        settings.experimental.graphite_stacks = on;
    }
    if let Some(on) = experimental_chat_terminal_handoff {
        settings.experimental.experimental_chat_terminal_handoff = on;
    }
    if let Some(on) = experimental_legacy_pty_agent {
        settings.experimental.experimental_legacy_pty_agent = on;
    }
    if let Some(on) = computer_use_own_app {
        settings.experimental.computer_use_own_app = on;
    }
    if let Some(on) = worktree_from_remote_main {
        settings.experimental.worktree_from_remote_main = on;
    }
    if let Some(on) = antigravity_claude_gpt_limits {
        settings.experimental.antigravity_claude_gpt_limits = on;
    }
    if let Some(on) = portfolio {
        settings.experimental.portfolio = on;
    }
    store::settings::save(&settings).map_err(err)?;
    // Bots switched off: the runtime stops the bots' running chats. Switched
    // on again: their sessions are held to their bots' access once more (PRO-468).
    if let Some(on) = bots {
        if let Err(error) = bots_call::<serde_json::Value>(state, "reconcile", serde_json::json!({})).await {
            log::warn!("hold the bots' sessions after Bots was switched {}: {error}", if on { "on" } else { "off" });
        }
    }
    Ok(settings.experimental.supported_only())
}

// ------------------------------------------------ structured chat (PRO-606)

#[tauri::command]
pub async fn structured_chat_start(
    app: AppHandle,
    state: State<'_, AppState>,
    config: crate::structured_chat::provider::StructuredSessionConfig,
    secret_handle_ids: Option<Vec<String>>,
) -> CmdResult<crate::structured_chat::StructuredSessionInfo> {
    let engine = std::sync::Arc::clone(&state.structured_chat);
    let session_id = config.session_id.clone();
    let tab_id = config.tab_id.clone();
    let handles = secret_handle_ids.unwrap_or_default();
    let cb: std::sync::Arc<dyn Fn(&crate::structured_chat::relay_spool::SpooledEvent) + Send + Sync> =
        std::sync::Arc::new(move |spooled| {
            let _ = app.emit(
                "structured_chat_event",
                &serde_json::json!({
                    "sessionId": session_id,
                    "tabId": tab_id,
                    "spooled": spooled,
                }),
            );
        });
    tauri::async_runtime::spawn_blocking(move || {
        engine
            .start_session_with_secret_handles(config, handles, Some(cb))
            .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn structured_chat_send(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    prompt: String,
) -> CmdResult<()> {
    let engine = std::sync::Arc::clone(&state.structured_chat);
    tauri::async_runtime::spawn_blocking(move || {
        engine.send_prompt(&session_id, &tab_id, &prompt).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn structured_chat_approve(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    request_id: String,
    decision: crate::structured_chat::provider::StructuredDecision,
) -> CmdResult<String> {
    let engine = std::sync::Arc::clone(&state.structured_chat);
    tauri::async_runtime::spawn_blocking(move || {
        let dispatch = engine
            .respond_request(&session_id, &tab_id, &request_id, decision)
            .map_err(err)?;
        Ok(match dispatch {
            crate::structured_chat::runtime_request::ResolutionDispatch::Live { .. } => {
                "live".to_string()
            }
            crate::structured_chat::runtime_request::ResolutionDispatch::FollowUpMessage {
                ..
            } => "message".to_string(),
        })
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn structured_chat_cancel(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
) -> CmdResult<bool> {
    let engine = std::sync::Arc::clone(&state.structured_chat);
    tauri::async_runtime::spawn_blocking(move || engine.cancel_turn(&session_id, &tab_id).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn structured_chat_stop(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
) -> CmdResult<()> {
    let engine = std::sync::Arc::clone(&state.structured_chat);
    tauri::async_runtime::spawn_blocking(move || engine.stop_session(&session_id, &tab_id).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn structured_chat_capabilities(
    state: State<'_, AppState>,
) -> CmdResult<crate::structured_chat::EngineCapabilities> {
    let engine = std::sync::Arc::clone(&state.structured_chat);
    tauri::async_runtime::spawn_blocking(move || {
        let exp = store::settings::load().experimental.supported_only();
        Ok(engine.capabilities(&exp))
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn structured_chat_replay(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    since_seq: u64,
    ack_seq: Option<u64>,
) -> CmdResult<crate::structured_chat::relay_spool::ReplayResult> {
    let engine = std::sync::Arc::clone(&state.structured_chat);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(engine.replay_events(&session_id, &tab_id, since_seq, ack_seq))
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn structured_chat_command_output(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    call_id: String,
) -> CmdResult<Option<crate::structured_chat::relay_spool::CommandOutputSnapshot>> {
    let engine = std::sync::Arc::clone(&state.structured_chat);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(engine.command_output(&session_id, &tab_id, &call_id))
    })
    .await
    .map_err(err)?
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudePrewarmResponse {
    pub outcome: crate::structured_chat::claude_prewarm::PrewarmOutcome,
    pub stats: crate::structured_chat::claude_prewarm::ClaudePrewarmStats,
}

fn build_claude_prewarm_config(
    cwd: String,
    model: Option<String>,
    permission_mode: Option<String>,
    effort: Option<String>,
    account_key: Option<String>,
) -> crate::structured_chat::provider::StructuredSessionConfig {
    let mut env = std::collections::BTreeMap::new();
    if let Ok(root) = crate::store::root() {
        env.insert(
            "TERMINALX_HOME".to_string(),
            root.to_string_lossy().into_owned(),
        );
    }
    env.insert("PATH".to_string(), crate::binpath::login_path());
    if std::env::var_os("CLAUDE_CODE_ENABLE_TODO_TOOLS").is_none() {
        env.insert("CLAUDE_CODE_ENABLE_TODO_TOOLS".to_string(), "1".to_string());
    }
    let normalized_permission_mode =
        crate::store::index::permission_mode_or_default(permission_mode.as_deref());
    let resolved_binary = crate::binpath::resolve(
        crate::structured_chat::provider::ProviderKind::Claude.default_binary(),
    );
    crate::structured_chat::provider::StructuredSessionConfig {
        session_id: "prewarm".to_string(),
        tab_id: "standby".to_string(),
        provider: crate::structured_chat::provider::ProviderKind::Claude,
        cwd: std::path::PathBuf::from(cwd),
        binary: resolved_binary,
        model: model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(str::to_owned),
        effort: effort
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty())
            .map(str::to_owned),
        permission_mode: Some(normalized_permission_mode),
        provider_session_id: None,
        fork_from: None,
        account_key: account_key
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| "local".to_string()),
        env,
        extra_args: Vec::new(),
        ollama: None,
        custom_route: None,
        auth_method: None,
        api_key: None,
        gcp_project: None,
        gcp_location: None,
        system_prompt_append: None,
        mcp_servers: Vec::new(),
    }
}

/// Pre-warm a bounded standby Claude Code `stream-json` process for an empty
/// new-chat draft so pressing Enter claims an initialized process instantly.
#[tauri::command]
pub async fn prewarm_claude_standby(
    state: State<'_, AppState>,
    cwd: String,
    model: Option<String>,
    permission_mode: Option<String>,
    effort: Option<String>,
    account_key: Option<String>,
) -> CmdResult<ClaudePrewarmResponse> {
    let trimmed_cwd = cwd.trim().to_string();
    if trimmed_cwd.is_empty() {
        return Err("cwd is required for Claude standby pre-warm".into());
    }
    let manager = state.manager();
    let sessions = if manager.is_none() {
        state.sessions().ok()
    } else {
        None
    };
    let fallback_engine = std::sync::Arc::clone(&state.structured_chat);
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(manager) = manager {
            let (outcome, stats) = manager
                .prewarm_claude_standby(
                    &trimmed_cwd,
                    model,
                    permission_mode,
                    effort,
                    account_key,
                )
                .map_err(err)?;
            return Ok(ClaudePrewarmResponse { outcome, stats });
        }
        if let Some(sessions) = sessions {
            if let Some((outcome, stats)) = sessions
                .prewarm_claude_standby(
                    &trimmed_cwd,
                    model.as_deref(),
                    permission_mode.as_deref(),
                    effort.as_deref(),
                    account_key.as_deref(),
                )
                .map_err(err)?
            {
                return Ok(ClaudePrewarmResponse { outcome, stats });
            }
        }
        let cfg = build_claude_prewarm_config(
            trimmed_cwd,
            model,
            permission_mode,
            effort,
            account_key,
        );
        let outcome = fallback_engine.prewarm_claude_standby(&cfg).map_err(err)?;
        Ok(ClaudePrewarmResponse {
            outcome,
            stats: fallback_engine.claude_prewarm_stats(),
        })
    })
    .await
    .map_err(err)?
}

/// Immediately cancel and reap either a specific standby Claude process (when
/// `cwd` is provided) or all parked standby Claude processes (when omitted).
#[tauri::command]
pub async fn cancel_claude_prewarm(
    state: State<'_, AppState>,
    cwd: Option<String>,
    model: Option<String>,
    permission_mode: Option<String>,
    effort: Option<String>,
    account_key: Option<String>,
) -> CmdResult<usize> {
    let manager = state.manager();
    let sessions = if manager.is_none() {
        state.sessions().ok()
    } else {
        None
    };
    let fallback_engine = std::sync::Arc::clone(&state.structured_chat);
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(manager) = manager {
            return Ok(manager.cancel_claude_prewarm(
                cwd.as_deref(),
                model,
                permission_mode,
                effort,
                account_key,
            ));
        }
        if let Some(sessions) = sessions {
            if let Some(cancelled) = sessions
                .cancel_claude_prewarm(
                    cwd.as_deref(),
                    model.as_deref(),
                    permission_mode.as_deref(),
                    effort.as_deref(),
                    account_key.as_deref(),
                )
                .map_err(err)?
            {
                return Ok(cancelled);
            }
        }
        let key = cwd
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .map(|c| {
                let cfg = build_claude_prewarm_config(
                    c,
                    model,
                    permission_mode,
                    effort,
                    account_key,
                );
                crate::structured_chat::claude_prewarm_key_for_config(&cfg)
            });
        Ok(fallback_engine.cancel_claude_prewarm(key.as_ref()))
    })
    .await
    .map_err(err)?
}

// ---------------------------------------------------------------- Multi-harness

#[tauri::command]
pub async fn structured_chat_discover_models(
    harness: String,
    account_key: Option<String>,
    force_refresh: Option<bool>,
) -> CmdResult<Vec<crate::structured_chat::provider::DiscoveredModel>> {
    tauri::async_runtime::spawn_blocking(move || {
        let kind = crate::structured_chat::provider::ProviderKind::from_harness(&harness);
        crate::structured_chat::acp::discover_acp_models(
            &kind,
            account_key.as_deref(),
            force_refresh.unwrap_or(false),
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn antigravity_sign_in_start(
    account_key: Option<String>,
) -> CmdResult<crate::agent_accounts::antigravity_login::AntigravitySignInStatus> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::agent_accounts::antigravity_login::start_sign_in(
            account_key.as_deref().unwrap_or("local"),
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn antigravity_sign_in_complete(
    flow_id: String,
    pasted: String,
) -> CmdResult<crate::agent_accounts::antigravity_login::AntigravitySignInStatus> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::agent_accounts::antigravity_login::complete_sign_in(&flow_id, &pasted).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn antigravity_sign_in_cancel(
) -> CmdResult<crate::agent_accounts::antigravity_login::AntigravitySignInStatus> {
    tauri::async_runtime::spawn_blocking(|| {
        Ok(crate::agent_accounts::antigravity_login::cancel_sign_in())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn antigravity_sign_in_status(
) -> CmdResult<crate::agent_accounts::antigravity_login::AntigravitySignInStatus> {
    tauri::async_runtime::spawn_blocking(|| {
        Ok(crate::agent_accounts::antigravity_login::sign_in_status())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn antigravity_auth_config(
    account_key: Option<String>,
) -> CmdResult<crate::agent_accounts::antigravity_login::AntigravityAuthConfig> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(crate::agent_accounts::antigravity_login::load_auth_config(
            account_key.as_deref().unwrap_or("local"),
        ))
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn antigravity_set_auth_config(
    account_key: Option<String>,
    auth_method: crate::agent_accounts::antigravity_login::AntigravityAuthMethod,
    gcp_project: Option<String>,
    gcp_location: Option<String>,
    has_api_key: Option<bool>,
) -> CmdResult<crate::agent_accounts::antigravity_login::AntigravityAuthConfig> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::agent_accounts::antigravity_login::save_auth_config(
            account_key.as_deref().unwrap_or("local"),
            auth_method,
            gcp_project,
            gcp_location,
            has_api_key.unwrap_or(false),
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn antigravity_save_api_key(
    account_key: Option<String>,
    api_key: String,
) -> CmdResult<crate::agent_accounts::antigravity_login::AntigravityAuthConfig> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::agent_accounts::antigravity_login::save_api_key(
            account_key.as_deref().unwrap_or("local"),
            &api_key,
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn antigravity_remove_api_key(
    account_key: Option<String>,
) -> CmdResult<crate::agent_accounts::antigravity_login::AntigravityAuthConfig> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::agent_accounts::antigravity_login::remove_api_key(
            account_key.as_deref().unwrap_or("local"),
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn antigravity_sign_out(
    account_key: Option<String>,
) -> CmdResult<crate::agent_accounts::antigravity_login::AntigravitySignInStatus> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::agent_accounts::antigravity_login::sign_out(
            account_key.as_deref().unwrap_or("local"),
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn antigravity_usage(
    account_key: Option<String>,
    force_refresh: Option<bool>,
) -> CmdResult<crate::status::usage::antigravity::AntigravityUsageSnapshot> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(crate::status::usage::antigravity::fetch_antigravity_usage(
            account_key.as_deref().unwrap_or("local"),
            force_refresh.unwrap_or(false),
        ))
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn openrouter_usage(
    base_url: Option<String>,
) -> CmdResult<crate::status::usage::antigravity::OpenRouterUsageSnapshot> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(crate::status::usage::antigravity::fetch_openrouter_usage(
            None,
            base_url.as_deref(),
        ))
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn acp_registry_list(
    include_remote: Option<bool>,
) -> CmdResult<Vec<crate::harness::acp_registry::AcpRegistryEntry>> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(crate::harness::acp_registry::fetch_registry(
            include_remote.unwrap_or(false),
        ))
    })
    .await
    .map_err(err)?
}

// ---------------------------------------------------------------- bots (PRO-466)

// The runtime owns the bots' store and announces each change (`bots_changed`).
// With Settings → Bots off it refuses every one of these.

async fn bots_call<T: serde::de::DeserializeOwned + Send + 'static>(state: State<'_, AppState>, operation: &'static str, params: serde_json::Value) -> CmdResult<T> {
    // Through the window's own path: what gives a bot more carries its proof (PRO-468).
    let Some(runtime) = state.runtime() else {
        return Err(err(state.sessions().err().unwrap_or_else(|| anyhow::anyhow!("The runtime is not attached."))));
    };
    tauri::async_runtime::spawn_blocking(move || runtime.bots(operation, params).and_then(|value| Ok(serde_json::from_value(value)?)).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn bot_list(state: State<'_, AppState>) -> CmdResult<crate::bots::BotList> {
    bots_call(state, "list", serde_json::json!({})).await
}

#[tauri::command]
pub async fn bot_get(state: State<'_, AppState>, id: String) -> CmdResult<crate::bots::Bot> {
    bots_call(state, "get", serde_json::json!({"id": id})).await
}

/// The bundled role templates, as the runtime has them.
#[tauri::command]
pub async fn bot_templates(state: State<'_, AppState>) -> CmdResult<serde_json::Value> {
    bots_call(state, "templates", serde_json::json!({})).await
}

/// Hire a bot: a role and a name, everything else on its default. The list
/// answers (`bot_list`, `bots_pause_all`, `bots_resume_all`) and `bots_changed`
/// carry the store's revision: the higher one is the newer list.
#[tauri::command]
pub async fn bot_create(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    role_template_id: String,
    name: String,
    options: Option<crate::bots::BotCreateOptions>,
) -> CmdResult<crate::bots::Bot> {
    require_main_window(&window)?;
    let mut params = serde_json::json!({"roleTemplateId": role_template_id, "name": name});
    if let Some(options) = options {
        params["options"] = serde_json::to_value(options).map_err(err)?;
    }
    bots_call(state, "create", params).await
}

#[tauri::command]
pub async fn bot_update(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String, patch: serde_json::Value) -> CmdResult<crate::bots::Bot> {
    require_main_window(&window)?;
    bots_call(state, "update", serde_json::json!({"id": id, "patch": patch})).await
}

/// One step of moving a bot to a cloud workspace or another machine, or
/// back (PRO-482, `bots::moving`): `moveExport` reads it as a bundle,
/// `moveOut` marks it moved, `moveBack` undoes that, `moveImport` takes a
/// bundle in. Each needs the window's proof that a person asked.
#[tauri::command]
pub async fn bot_move(window: tauri::WebviewWindow, state: State<'_, AppState>, operation: String, params: serde_json::Value) -> CmdResult<serde_json::Value> {
    require_main_window(&window)?;
    let operation: &'static str = match operation.as_str() {
        "moveExport" => "moveExport",
        "moveOut" => "moveOut",
        "moveBack" => "moveBack",
        "moveImport" => "moveImport",
        other => return Err(err(anyhow::anyhow!("{other} is not a step of a move"))),
    };
    bots_call(state, operation, params).await
}

/// The bot's home folder goes to the app's trash, not away.
#[tauri::command]
pub async fn bot_delete(window: tauri::WebviewWindow, state: State<'_, AppState>, id: String) -> CmdResult<()> {
    require_main_window(&window)?;
    bots_call(state, "delete", serde_json::json!({"id": id})).await
}

/// `from`: where in the window it was paused (`app`, or `shortcut` for Pause all's keys), said on the pause (PRO-474).
#[tauri::command]
pub async fn bot_pause(state: State<'_, AppState>, id: String, from: Option<String>) -> CmdResult<crate::bots::Bot> {
    bots_call(state, "pause", serde_json::json!({"id": id, "from": from})).await
}

#[tauri::command]
pub async fn bot_resume(state: State<'_, AppState>, id: String) -> CmdResult<crate::bots::Bot> {
    bots_call(state, "resume", serde_json::json!({"id": id})).await
}

#[tauri::command]
pub async fn bots_pause_all(window: tauri::WebviewWindow, state: State<'_, AppState>, from: Option<String>) -> CmdResult<crate::bots::BotList> {
    require_main_window(&window)?;
    bots_call(state, "pauseAll", serde_json::json!({"from": from})).await
}

/// What the paused bots hold (PRO-474, 23.12): what each is still finishing, every entry of "Held while paused",
/// and what was spent today and since the pause.
#[tauri::command]
pub async fn bots_pause_held(state: State<'_, AppState>) -> CmdResult<serde_json::Value> {
    bots_call(state, "pauseHeld", serde_json::json!({})).await
}

#[tauri::command]
pub async fn bots_resume_all(window: tauri::WebviewWindow, state: State<'_, AppState>) -> CmdResult<crate::bots::BotList> {
    require_main_window(&window)?;
    bots_call(state, "resumeAll", serde_json::json!({})).await
}

/// A bot's standing instructions, its `ROLE.md`.
#[tauri::command]
pub async fn bot_role_read(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    bots_call(state, "roleRead", serde_json::json!({"id": id})).await
}

#[tauri::command]
/// `expected` is the hash of the text the editor started from: a role changed since is not written over.
pub async fn bot_role_write(state: State<'_, AppState>, id: String, text: String, expected: Option<String>) -> CmdResult<crate::bots::Bot> {
    bots_call(state, "roleWrite", serde_json::json!({"id": id, "text": text, "expected": expected})).await
}

/// A bot's role and memory (PRO-470), by the owner: the screen's view,
/// adding and forgetting a note, undoing a change, putting back a version
/// of the role, a kept text by hash, the role's changes from its template,
/// and a look for outside edits (every bot's with no `id`). Every change is
/// recorded in the bot's history.
#[tauri::command]
pub async fn bot_memory(state: State<'_, AppState>, operation: String, params: serde_json::Value) -> CmdResult<serde_json::Value> {
    let operation: &'static str = match operation.as_str() {
        "memoryView" => "memoryView",
        "memoryAdd" => "memoryAdd",
        "memoryForget" => "memoryForget",
        "memoryUndo" => "memoryUndo",
        "roleRestore" => "roleRestore",
        "memoryLook" => "memoryLook",
        "memoryText" => "memoryText",
        "roleDiff" => "roleDiff",
        other => return Err(err(format!("Unknown bot memory operation {other}"))),
    };
    bots_call(state, operation, params).await
}

/// The bot's home chat (PRO-468), made again when it is missing.
#[tauri::command]
pub async fn bot_home_chat(state: State<'_, AppState>, id: String) -> CmdResult<crate::store::index::SessionEntry> {
    bots_call(state, "homeChat", serde_json::json!({"id": id})).await
}

/// Another conversation with the bot, in its home folder.
#[tauri::command]
pub async fn bot_new_chat(state: State<'_, AppState>, id: String, org: Option<String>) -> CmdResult<crate::store::index::SessionEntry> {
    bots_call(state, "newChat", serde_json::json!({"id": id, "org": org})).await
}

/// The owner said no to a resume asked for from the `terminalx` CLI (PRO-468).
#[tauri::command]
pub async fn bot_dismiss_resume(state: State<'_, AppState>, id: String) -> CmdResult<crate::bots::Bot> {
    bots_call(state, "dismissResume", serde_json::json!({"id": id})).await
}

/// Pin a bot in the sidebar, or change the folders the bots are in; answers with the whole list.
#[tauri::command]
pub async fn bots_arrange(state: State<'_, AppState>, change: serde_json::Value) -> CmdResult<crate::bots::BotList> {
    bots_call(state, "arrange", serde_json::json!({"change": change})).await
}

/// A bot's work items, newest first (PRO-469).
#[tauri::command]
pub async fn bot_items(state: State<'_, AppState>, id: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "items", serde_json::json!({"id": id})).await
}

/// One work item with its activity.
#[tauri::command]
pub async fn bot_item(state: State<'_, AppState>, id: String, number: u64) -> CmdResult<serde_json::Value> {
    bots_call(state, "item", serde_json::json!({"id": id, "number": number})).await
}

/// What waits on the owner across the bots: items that ask, and question cards in their sessions.
#[tauri::command]
pub async fn bots_needs_you(state: State<'_, AppState>) -> CmdResult<serde_json::Value> {
    bots_call(state, "needsYou", serde_json::json!({})).await
}

/// The owner answers an item's question: one of its answers by index, or their own words.
/// `asked` is when the question they saw was asked.
#[tauri::command]
pub async fn bot_item_answer(state: State<'_, AppState>, id: String, number: u64, answer: Option<u64>, text: Option<String>, question: Option<String>) -> CmdResult<serde_json::Value> {
    bots_call(state, "itemAnswer", serde_json::json!({"id": id, "number": number, "answer": answer, "text": text, "question": question})).await
}

#[tauri::command]
pub async fn bot_item_comment(state: State<'_, AppState>, id: String, number: u64, text: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "itemComment", serde_json::json!({"id": id, "number": number, "text": text})).await
}

/// "Give <bot> work": a new item the owner asked for, told to the bot in its home chat.
#[tauri::command]
pub async fn bot_item_give(state: State<'_, AppState>, id: String, title: String, summary: Option<String>) -> CmdResult<serde_json::Value> {
    bots_call(state, "itemGive", serde_json::json!({"id": id, "title": title, "summary": summary})).await
}

/// Stop this item: its sessions stop and it is dropped.
#[tauri::command]
pub async fn bot_item_stop(state: State<'_, AppState>, id: String, number: u64) -> CmdResult<serde_json::Value> {
    bots_call(state, "itemStop", serde_json::json!({"id": id, "number": number})).await
}

/// Reopen a done or dropped item: the owner's act, told to the bot.
#[tauri::command]
pub async fn bot_item_reopen(state: State<'_, AppState>, id: String, number: u64) -> CmdResult<serde_json::Value> {
    bots_call(state, "itemReopen", serde_json::json!({"id": id, "number": number})).await
}

/// Send again the owner's messages about an item that did not reach the bot's home chat.
#[tauri::command]
pub async fn bot_item_resend(state: State<'_, AppState>, id: String, number: u64) -> CmdResult<serde_json::Value> {
    bots_call(state, "itemResend", serde_json::json!({"id": id, "number": number})).await
}

// A bot's suggestions and its look around (PRO-477).

/// A bot's open suggestions, newest first, and the status of its look around and memory tidy.
#[tauri::command]
pub async fn bot_suggestions(state: State<'_, AppState>, id: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "suggestions", serde_json::json!({"id": id})).await
}

/// Start a suggestion: it becomes an item, sent to the bot as the owner's message, and the bot begins.
#[tauri::command]
pub async fn bot_suggestion_start(state: State<'_, AppState>, id: String, number: u64) -> CmdResult<serde_json::Value> {
    bots_call(state, "suggestionStart", serde_json::json!({"id": id, "number": number})).await
}

#[tauri::command]
pub async fn bot_suggestion_dismiss(state: State<'_, AppState>, id: String, number: u64) -> CmdResult<serde_json::Value> {
    bots_call(state, "suggestionDismiss", serde_json::json!({"id": id, "number": number})).await
}

// Recurring friction and suggested fixes logged by bots.

/// Every fix logged by bots, newest first, with revision and unreadable count.
#[tauri::command]
pub async fn bot_fixes(state: State<'_, AppState>) -> CmdResult<serde_json::Value> {
    bots_call(state, "fixes", serde_json::json!({})).await
}

/// Dismiss a bot-logged fix.
#[tauri::command]
pub async fn bot_fix_dismiss(state: State<'_, AppState>, id: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "fixDismiss", serde_json::json!({"id": id})).await
}

/// Move a bot-logged fix to in_review (opening a pull request) or mark it applied.
#[tauri::command]
pub async fn bot_fix_apply(
    state: State<'_, AppState>,
    id: String,
    pr_url: Option<String>,
    mark_applied: Option<bool>,
) -> CmdResult<serde_json::Value> {
    bots_call(
        state,
        "fixApply",
        serde_json::json!({
            "id": id,
            "prUrl": pr_url,
            "markApplied": mark_applied.unwrap_or(false),
        }),
    )
    .await
}

/// A bot's newest mentions on GitHub and Linear, and what it posted there (PRO-480).
#[tauri::command]
pub async fn bot_channels(state: State<'_, AppState>, id: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "channels", serde_json::json!({"id": id})).await
}

// Slack and Telegram as a bot's channels (PRO-481).

/// A bot's chat apps: each service's account (never its tokens), its connector's state, the chats linked, the
/// waiting link code, "Also sends to", and the newest messages without their text.
#[tauri::command]
pub async fn bot_chat_apps(state: State<'_, AppState>, id: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "chatApps", serde_json::json!({"id": id})).await
}

/// Check a Slack app's or a Telegram bot's tokens with the service and save them where the bots' other logins
/// are kept, in the store, never in the bot's record. The window writes them itself, as it does the Linear key:
/// they never travel through the runtime's control socket.
#[tauri::command]
pub async fn bot_chat_app_connect(id: String, service: String, tokens: serde_json::Value) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || crate::bots::chat_apps::connect(&id, &service, &tokens).map_err(err)).await.map_err(err)?
}

/// Forget a bot's Slack or Telegram login: its connector stops and the chats linked with it are unlinked.
#[tauri::command]
pub async fn bot_chat_app_disconnect(id: String, service: String) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || crate::bots::chat_apps::disconnect(&id, &service).map_err(err)).await.map_err(err)?
}

/// A one-time code that links the chat it is sent from: a person's act, carrying the window's proof.
#[tauri::command]
pub async fn bot_chat_app_link(state: State<'_, AppState>, id: String, service: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "chatAppLink", serde_json::json!({"id": id, "service": service})).await
}

#[tauri::command]
pub async fn bot_chat_app_unlink(state: State<'_, AppState>, id: String, service: String, chat: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "chatAppUnlink", serde_json::json!({"id": id, "service": service, "chat": chat})).await
}

/// "Also sends to": the services the home chat's replies to the owner also go to.
#[tauri::command]
pub async fn bot_chat_app_also_sends(state: State<'_, AppState>, id: String, services: Vec<String>) -> CmdResult<serde_json::Value> {
    bots_call(state, "chatAppAlsoSends", serde_json::json!({"id": id, "services": services})).await
}

/// Per-bot Slack presence and lifecycle reaction settings.
#[tauri::command]
pub async fn bot_chat_app_slack_options(
    state: State<'_, AppState>,
    id: String,
    show_status_in_thread: Option<bool>,
    react_on_lifecycle: Option<bool>,
) -> CmdResult<serde_json::Value> {
    bots_call(
        state,
        "chatAppSlackOptions",
        serde_json::json!({
            "id": id,
            "showStatusInThread": show_status_in_thread,
            "reactOnLifecycle": react_on_lifecycle,
        }),
    )
    .await
}

/// Bounded, self-scheduled bot check-ins.
#[tauri::command]
pub async fn bot_checkins_list(
    state: State<'_, AppState>,
    id: Option<String>,
    session_id: Option<String>,
    include_closed: Option<bool>,
) -> CmdResult<serde_json::Value> {
    bots_call(
        state,
        "checkinsList",
        serde_json::json!({
            "id": id,
            "sessionId": session_id,
            "includeClosed": include_closed.unwrap_or(false),
        }),
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn bot_checkin_add(
    state: State<'_, AppState>,
    id: String,
    session_id: Option<String>,
    tab_id: Option<String>,
    title: String,
    prompt: String,
    every_seconds: u64,
    times: u32,
    silent_on_chat_apps: Option<bool>,
) -> CmdResult<serde_json::Value> {
    bots_call(
        state,
        "checkinAdd",
        serde_json::json!({
            "id": id,
            "sessionId": session_id,
            "tabId": tab_id,
            "title": title,
            "prompt": prompt,
            "everySeconds": every_seconds,
            "times": times,
            "silentOnChatApps": silent_on_chat_apps.unwrap_or(true),
        }),
    )
    .await
}

#[tauri::command]
pub async fn bot_checkin_run_now(state: State<'_, AppState>, checkin_id: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "checkinRunNow", serde_json::json!({"checkinId": checkin_id})).await
}

#[tauri::command]
pub async fn bot_checkin_cancel(state: State<'_, AppState>, checkin_id: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "checkinCancel", serde_json::json!({"checkinId": checkin_id})).await
}

// Hand-offs between bots and the team brief (PRO-475).

/// The hand-offs a bot gave or was given (every bot's with no `id`).
#[tauri::command]
pub async fn bot_handoffs(state: State<'_, AppState>, id: Option<String>) -> CmdResult<serde_json::Value> {
    bots_call(state, "handoffs", serde_json::json!({"id": id})).await
}

/// Stop one hand-off: only the receiving bot's work on it stops.
#[tauri::command]
pub async fn bot_handoff_stop(state: State<'_, AppState>, number: u64) -> CmdResult<serde_json::Value> {
    bots_call(state, "handoffStop", serde_json::json!({"number": number})).await
}

/// Send again, now, a bots' message that could not reach its chat (its count of tries starts again).
#[tauri::command]
pub async fn bot_handoff_resend(state: State<'_, AppState>, message: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "handoffResend", serde_json::json!({"message": message})).await
}

/// Hand a bot's item to another bot, with the owner's own note.
#[tauri::command]
pub async fn bot_item_hand(state: State<'_, AppState>, id: String, number: u64, to: String, note: String, due: Option<String>) -> CmdResult<serde_json::Value> {
    bots_call(state, "itemHand", serde_json::json!({"id": id, "number": number, "to": to, "note": note, "due": due})).await
}

/// The team brief every bot reads.
#[tauri::command]
pub async fn bot_brief(state: State<'_, AppState>) -> CmdResult<serde_json::Value> {
    bots_call(state, "brief", serde_json::json!({})).await
}

/// `expected` is the hash of the brief the editor started from: one changed since is not written over.
#[tauri::command]
pub async fn bot_brief_write(state: State<'_, AppState>, text: String, expected: Option<String>) -> CmdResult<serde_json::Value> {
    bots_call(state, "briefWrite", serde_json::json!({"text": text, "expected": expected})).await
}

/// What a bot's sessions spent today, at Stats' prices (PRO-468).
#[tauri::command]
pub async fn bot_spent_today(state: State<'_, AppState>, id: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "spentToday", serde_json::json!({"id": id})).await
}

// A bot's duties (PRO-471). The duties themselves arrive as automations
// (`automations_changed`); these change them, each through the window's own
// path, which carries a person's proof for what gives the bot more.

/// The bot's quiet hours and each of its duties' notes.
#[tauri::command]
pub async fn bot_duties(state: State<'_, AppState>, id: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "duties", serde_json::json!({"id": id})).await
}

/// A week of duties (PRO-473): of bot `id`, or of every bot; `week` is any day in it (`YYYY-MM-DD`); `first_day` the
/// weekday it starts on, 0 for Monday … 6 for Sunday (PRO-499).
#[tauri::command]
pub async fn bot_duty_week(state: State<'_, AppState>, id: Option<String>, week: Option<String>, first_day: Option<u8>) -> CmdResult<serde_json::Value> {
    bots_call(state, "dutyWeek", serde_json::json!({"id": id, "week": week, "firstDay": first_day})).await
}

/// What is kept of bot `id`'s deleted duty `duty_id` (PRO-499): its name, when it was deleted, and its run log.
#[tauri::command]
pub async fn bot_duty_kept_log(state: State<'_, AppState>, id: String, duty_id: String) -> CmdResult<serde_json::Value> {
    bots_call(state, "dutyKeptLog", serde_json::json!({"id": id, "dutyId": duty_id})).await
}

/// Add a duty (`duty_id` absent) or change one.
#[tauri::command]
pub async fn bot_duty_save(state: State<'_, AppState>, id: String, duty_id: Option<String>, input: serde_json::Value) -> CmdResult<crate::automations::Automation> {
    bots_call(state, "dutySave", serde_json::json!({"id": id, "dutyId": duty_id, "input": input})).await
}

#[tauri::command]
pub async fn bot_duty_switch(state: State<'_, AppState>, id: String, duty_id: String, on: bool) -> CmdResult<crate::automations::Automation> {
    bots_call(state, "dutySwitch", serde_json::json!({"id": id, "dutyId": duty_id, "on": on})).await
}

#[tauri::command]
pub async fn bot_duty_delete(state: State<'_, AppState>, id: String, duty_id: String) -> CmdResult<()> {
    bots_call(state, "dutyDelete", serde_json::json!({"id": id, "dutyId": duty_id})).await
}

/// A copy of a duty, switched off.
#[tauri::command]
pub async fn bot_duty_duplicate(state: State<'_, AppState>, id: String, duty_id: String) -> CmdResult<crate::automations::Automation> {
    bots_call(state, "dutyDuplicate", serde_json::json!({"id": id, "dutyId": duty_id})).await
}

/// Run a duty now: its first check, then the bot only when the check found something.
#[tauri::command]
pub async fn bot_duty_run(state: State<'_, AppState>, id: String, duty_id: String) -> CmdResult<crate::automations::AutomationRun> {
    bots_call(state, "dutyRun", serde_json::json!({"id": id, "dutyId": duty_id})).await
}

/// Try a duty's first check once, where its runs run it (its own folder, not the bot's home). Nothing is recorded.
#[tauri::command]
pub async fn bot_duty_try_check(state: State<'_, AppState>, id: String, duty_id: Option<String>, precheck: serde_json::Value) -> CmdResult<crate::automations::precheck::PrecheckTrial> {
    bots_call(state, "dutyTryCheck", serde_json::json!({"id": id, "dutyId": duty_id, "precheck": precheck})).await
}

/// The bot's quiet hours, or `null` for none.
#[tauri::command]
pub async fn bot_quiet_hours(state: State<'_, AppState>, id: String, quiet_hours: serde_json::Value) -> CmdResult<serde_json::Value> {
    bots_call(state, "quietHours", serde_json::json!({"id": id, "quietHours": quiet_hours})).await
}

// ---------------------------------------------------------------- orchestration runs (PRO-274)

/// Settings → Runs: the app-wide values and each project's own.
#[tauri::command]
pub async fn orchestrator_settings() -> CmdResult<crate::store::settings::OrchestratorSettings> {
    tauri::async_runtime::spawn_blocking(|| store::settings::load().orchestrator)
        .await
        .map_err(err)
}

/// One change to the orchestrator settings. `project` names the project
/// whose own answer changes; without it the app-wide value does. For a
/// project, a setting given as `null` goes back to following the app.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorPatch {
    #[serde(default)]
    project: Option<String>,
    #[serde(default, deserialize_with = "given")]
    require_approval: Option<Option<bool>>,
    #[serde(default, deserialize_with = "given")]
    piece_limit: Option<Option<u32>>,
    #[serde(default, deserialize_with = "given")]
    worker_mode: Option<Option<String>>,
    // PRO-280. The worker limits and the stall time are app-wide only.
    #[serde(default)]
    workers_per_run: Option<u32>,
    #[serde(default)]
    workers_at_once: Option<u32>,
    #[serde(default)]
    stall_minutes: Option<u32>,
    /// The budgets and the window level take a number or `"none"` for No
    /// limit (PRO-335); `null` is "follow the app", for a project.
    #[serde(default, deserialize_with = "given")]
    budget_dollars: Option<Option<crate::store::settings::Cap>>,
    #[serde(default, deserialize_with = "given")]
    budget_points: Option<Option<crate::store::settings::Cap>>,
    #[serde(default, deserialize_with = "given")]
    window_ceiling: Option<Option<crate::store::settings::Cap>>,
    /// Over how many changed lines a result is read by a verifier.
    #[serde(default, deserialize_with = "given")]
    review_diff_lines: Option<Option<u32>>,
    /// The tries a piece gets, the first included; `null` follows the app, for a project.
    #[serde(default, deserialize_with = "given")]
    tries_per_piece: Option<Option<u32>>,
    /// The effort escalation stops at; `null` follows the app, for a project.
    #[serde(default, deserialize_with = "given")]
    effort_ceiling: Option<Option<String>>,
    /// What a run decides on its own (#1004); app-wide only.
    #[serde(default)]
    reask_verifier: Option<bool>,
    #[serde(default)]
    accept_base_failures: Option<bool>,
    #[serde(default)]
    lead_when_ladder_ends: Option<bool>,
    #[serde(default)]
    resume_after_reset: Option<bool>,
    /// Whether the run's own lead may take a blocked piece over; app-wide only.
    #[serde(default)]
    lead_takes_over: Option<bool>,
    /// Cells of the routing table, by kind and then by agent. A cell given
    /// as `null` loses its override: it follows the app again (for a
    /// project) or the built-in table (for the app).
    #[serde(default)]
    routing: std::collections::BTreeMap<String, std::collections::BTreeMap<String, Option<serde_json::Value>>>,
    /// Take every override away: "Reset to defaults".
    #[serde(default)]
    reset_routing: bool,
    /// Swarm defaults (PRO-624); app-wide or per-project.
    #[serde(default, deserialize_with = "given")]
    swarm_coordinator_agent: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    swarm_coordinator_model: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    swarm_coordinator_effort: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    swarm_worker_agent: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    swarm_worker_model: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    swarm_worker_effort: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    swarm_workspace_mode: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    swarm_max_members: Option<Option<u32>>,
    #[serde(default, deserialize_with = "given")]
    swarm_enabled_by_default: Option<Option<bool>>,
    #[serde(default, deserialize_with = "given")]
    swarm_default_workers: Option<Option<u32>>,
    #[serde(default, deserialize_with = "given")]
    swarm_default_target: Option<Option<String>>,
}

/// A field that is present, even as `null`, is `Some`: absent is "leave it".
fn given<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

#[tauri::command]
pub async fn set_orchestrator_settings(window: tauri::WebviewWindow, patch: OrchestratorPatch) -> CmdResult<crate::store::settings::OrchestratorSettings> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || set_orchestrator_settings_inner(patch))
        .await
        .map_err(err)?
}

fn set_orchestrator_settings_inner(patch: OrchestratorPatch) -> CmdResult<crate::store::settings::OrchestratorSettings> {
    use crate::store::settings::{valid_dollars, valid_percent, valid_stall_minutes, valid_workers, MAX_BUDGET_DOLLARS, MAX_PIECE_LIMIT, MAX_REVIEW_DIFF_LINES, MAX_STALL_MINUTES, MAX_WORKERS, WORKER_MODES};
    if let Some(Some(lines)) = patch.review_diff_lines {
        if !(1..=MAX_REVIEW_DIFF_LINES).contains(&lines) {
            return Err(format!("A diff is read by a verifier over 1 to {MAX_REVIEW_DIFF_LINES} changed lines, not {lines}."));
        }
    }
    for workers in [patch.workers_per_run, patch.workers_at_once].into_iter().flatten() {
        if !valid_workers(workers) {
            return Err(format!("From 1 to {MAX_WORKERS} workers at once, not {workers}."));
        }
    }
    if let Some(Some(tries)) = patch.tries_per_piece {
        if !crate::store::settings::valid_tries_per_piece(tries) {
            return Err(format!("A piece gets from 1 to {} tries, not {tries}.", crate::store::settings::MAX_TRIES_PER_PIECE));
        }
    }
    if let Some(Some(effort)) = &patch.effort_ceiling {
        if !crate::store::settings::valid_effort_ceiling(effort) {
            return Err(format!("{effort} is not an effort level: use {}.", crate::orchestration::routing::EFFORTS.join(", ")));
        }
    }
    if let Some(minutes) = patch.stall_minutes.filter(|minutes| !valid_stall_minutes(*minutes)) {
        return Err(format!("A worker is marked stalled after 1 to {MAX_STALL_MINUTES} minutes, not {minutes}."));
    }
    if patch.budget_dollars.flatten().is_some_and(|dollars| !dollars.valid(valid_dollars)) {
        return Err(format!("A dollar budget is more than $0 and at most ${MAX_BUDGET_DOLLARS:.0}."));
    }
    if patch.budget_points.flatten().is_some_and(|points| !points.valid(valid_percent)) {
        return Err("A points budget is more than 0 and at most 100 points of a window.".into());
    }
    if patch.window_ceiling.flatten().is_some_and(|level| !level.valid(valid_percent)) {
        return Err("A window level is more than 0% and at most 100%.".into());
    }
    if let Some(Some(limit)) = patch.piece_limit {
        if !(1..=MAX_PIECE_LIMIT).contains(&limit) {
            return Err(format!("A plan may have from 1 to {MAX_PIECE_LIMIT} pieces, not {limit}."));
        }
    }
    if let Some(Some(mode)) = &patch.worker_mode {
        if !WORKER_MODES.contains(&mode.as_str()) {
            return Err(format!("Workers cannot run in {mode}."));
        }
    }
    if let Some(Some(mode)) = &patch.swarm_workspace_mode {
        if !crate::store::settings::SWARM_WORKSPACE_MODES.contains(&mode.as_str()) {
            return Err(format!(
                "Swarm worker workspace mode must be one of {}, not {mode}.",
                crate::store::settings::SWARM_WORKSPACE_MODES.join(", ")
            ));
        }
    }
    if let Some(Some(max_members)) = patch.swarm_max_members {
        if !crate::store::settings::valid_swarm_max_members(max_members) {
            return Err(format!(
                "Max swarm members must be from {} to {}, not {max_members}.",
                crate::store::settings::MIN_SWARM_MAX_MEMBERS,
                crate::store::settings::MAX_SWARM_MAX_MEMBERS,
            ));
        }
    }
    if let Some(Some(workers)) = patch.swarm_default_workers {
        if !crate::store::settings::valid_swarm_default_workers(workers) {
            return Err(format!(
                "Default swarm workers must be from 1 to {}, not {workers}.",
                crate::store::settings::MAX_SWARM_DEFAULT_WORKERS,
            ));
        }
    }
    for (label, raw_effort) in [
        ("Swarm coordinator effort", &patch.swarm_coordinator_effort),
        ("Swarm worker effort", &patch.swarm_worker_effort),
    ] {
        if let Some(Some(ref raw)) = raw_effort {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && !crate::store::settings::valid_swarm_effort(trimmed) {
                return Err(format!(
                    "{label} must be one of {}, not {trimmed}.",
                    crate::store::settings::SWARM_EFFORTS.join(", ")
                ));
            }
        }
    }
    if let Some(Some(ref raw_target)) = patch.swarm_default_target {
        let trimmed = raw_target.trim();
        if !trimmed.is_empty() && !crate::store::settings::valid_swarm_default_target(trimmed) {
            return Err(format!(
                "Default swarm target must be auto, local, machine:<id>, ssh:<host>, cloud:<org>:<ws>, or cloud-vm:<id>, not {trimmed}."
            ));
        }
    }
    // Every cell is checked before anything is stored.
    use crate::orchestration::routing::{default_route, Route, AGENTS, KINDS};
    let mut cells: Vec<(&str, &str, Option<Route>)> = Vec::new();
    for (kind, columns) in &patch.routing {
        if !KINDS.contains(&kind.as_str()) {
            return Err(format!("{kind} is not a kind of piece. The kinds are: {}.", KINDS.join(", ")));
        }
        for (agent, route) in columns {
            if !AGENTS.contains(&agent.as_str()) {
                return Err(format!("The routing table has no column for {agent}."));
            }
            let route = match route {
                Some(value) => Some(Route::read(value).ok_or_else(|| format!("{value} is not a tier and an effort: use small, mid, large or top, and low, medium, high, xhigh, max or none."))?),
                None => None,
            };
            cells.push((kind, agent, route));
        }
    }
    let mut settings = store::settings::load();
    let orchestrator = &mut settings.orchestrator;
    match patch.project {
        Some(path) => {
            let project = orchestrator.projects.entry(path.clone()).or_default();
            if patch.reset_routing { project.routing = Default::default(); }
            for (kind, agent, route) in cells { project.routing.set(kind, agent, route); }
            if let Some(value) = patch.require_approval { project.require_approval = value; }
            if let Some(value) = patch.piece_limit { project.piece_limit = value; }
            if let Some(value) = patch.worker_mode { project.worker_mode = value; }
            if let Some(value) = patch.budget_dollars { project.budget_dollars = value; }
            if let Some(value) = patch.budget_points { project.budget_points = value; }
            if let Some(value) = patch.window_ceiling { project.window_ceiling = value; }
            if patch.workers_per_run.is_some() || patch.workers_at_once.is_some() || patch.stall_minutes.is_some() {
                return Err("Worker limits and the stall time are set for the whole app, not for one project.".into());
            }
            if patch.reask_verifier.is_some() || patch.accept_base_failures.is_some() || patch.lead_when_ladder_ends.is_some() || patch.resume_after_reset.is_some() || patch.lead_takes_over.is_some() {
                return Err("What a run decides on its own, and whether the lead takes blocked pieces over, are set for the whole app, not for one project.".into());
            }
            let trim_opt = |v: Option<String>| {
                v.and_then(|s| {
                    let trimmed = s.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                })
            };
            if let Some(value) = patch.swarm_coordinator_agent {
                project.swarm_coordinator_agent = trim_opt(value);
            }
            if let Some(value) = patch.swarm_coordinator_model {
                project.swarm_coordinator_model = trim_opt(value);
            }
            if let Some(value) = patch.swarm_coordinator_effort {
                project.swarm_coordinator_effort = trim_opt(value);
            }
            if let Some(value) = patch.swarm_worker_agent {
                project.swarm_worker_agent = trim_opt(value);
            }
            if let Some(value) = patch.swarm_worker_model {
                project.swarm_worker_model = trim_opt(value);
            }
            if let Some(value) = patch.swarm_worker_effort {
                project.swarm_worker_effort = trim_opt(value);
            }
            if let Some(value) = patch.swarm_workspace_mode {
                project.swarm_workspace_mode = value;
            }
            if let Some(value) = patch.swarm_max_members {
                project.swarm_max_members = value;
            }
            if let Some(value) = patch.swarm_enabled_by_default {
                project.swarm_enabled_by_default = value;
            }
            if let Some(value) = patch.swarm_default_workers {
                project.swarm_default_workers = value;
            }
            if let Some(value) = patch.swarm_default_target {
                project.swarm_default_target = trim_opt(value);
            }
            if let Some(value) = patch.review_diff_lines { project.review_diff_lines = value; }
            if let Some(value) = patch.tries_per_piece { project.tries_per_piece = value; }
            if let Some(value) = patch.effort_ceiling { project.effort_ceiling = value; }
            // A project that follows the app in everything has no entry of its own.
            if project.is_empty() { orchestrator.projects.remove(&path); }
        }
        None => {
            if patch.reset_routing { orchestrator.routing = Default::default(); }
            // Only what differs from the built-in table is kept, so a later change to that table reaches this app.
            for (kind, agent, route) in cells { orchestrator.routing.set(kind, agent, route.filter(|route| default_route(kind).as_ref() != Some(route))); }
            // The app-wide value has no "follow": `null` is not a value for it.
            if let Some(value) = patch.require_approval { orchestrator.require_approval = value.ok_or("Say whether a run asks first.")?; }
            if let Some(value) = patch.piece_limit { orchestrator.piece_limit = value.ok_or("Say how many pieces a plan may have.")?; }
            if let Some(value) = patch.worker_mode { orchestrator.worker_mode = value.ok_or("Say which mode workers run in.")?; }
            if let Some(value) = patch.workers_per_run { orchestrator.workers_per_run = value; }
            if let Some(value) = patch.workers_at_once { orchestrator.workers_at_once = value; }
            if let Some(value) = patch.stall_minutes { orchestrator.stall_minutes = value; }
            if let Some(value) = patch.budget_dollars { orchestrator.budget_dollars = value.ok_or("Say what a run may spend.")?; }
            if let Some(value) = patch.budget_points { orchestrator.budget_points = value.ok_or("Say how many points a run may use.")?; }
            if let Some(value) = patch.window_ceiling { orchestrator.window_ceiling = value.ok_or("Say how full a window may get.")?; }
            if let Some(value) = patch.review_diff_lines { orchestrator.review_diff_lines = value.ok_or("Say over how many changed lines a result is read by a verifier.")?; }
            if let Some(value) = patch.tries_per_piece { orchestrator.tries_per_piece = value.ok_or("Say how many tries a piece gets.")?; }
            if let Some(value) = patch.effort_ceiling { orchestrator.effort_ceiling = value.ok_or("Say how high escalation may raise the effort.")?; }
            if let Some(value) = patch.reask_verifier { orchestrator.reask_verifier = value; }
            if let Some(value) = patch.accept_base_failures { orchestrator.accept_base_failures = value; }
            if let Some(value) = patch.lead_when_ladder_ends { orchestrator.lead_when_ladder_ends = value; }
            if let Some(value) = patch.resume_after_reset { orchestrator.resume_after_reset = value; }
            if let Some(value) = patch.lead_takes_over { orchestrator.lead_takes_over = value; }
            if let Some(value) = patch.swarm_coordinator_agent {
                orchestrator.swarm_coordinator_agent = value.and_then(|s| {
                    let trimmed = s.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                });
            }
            if let Some(value) = patch.swarm_coordinator_model {
                orchestrator.swarm_coordinator_model = value.and_then(|s| {
                    let trimmed = s.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                });
            }
            if let Some(value) = patch.swarm_coordinator_effort {
                orchestrator.swarm_coordinator_effort = value.and_then(|s| {
                    let trimmed = s.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                });
            }
            if let Some(value) = patch.swarm_worker_agent {
                orchestrator.swarm_worker_agent = value.and_then(|s| {
                    let trimmed = s.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                });
            }
            if let Some(value) = patch.swarm_worker_model {
                orchestrator.swarm_worker_model = value.and_then(|s| {
                    let trimmed = s.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                });
            }
            if let Some(value) = patch.swarm_worker_effort {
                orchestrator.swarm_worker_effort = value.and_then(|s| {
                    let trimmed = s.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                });
            }
            if let Some(value) = patch.swarm_workspace_mode {
                orchestrator.swarm_workspace_mode = value.ok_or("Say which workspace mode swarm workers use.")?;
            }
            if let Some(value) = patch.swarm_max_members {
                orchestrator.swarm_max_members = value.ok_or("Say max swarm members.")?;
            }
            if let Some(value) = patch.swarm_enabled_by_default {
                orchestrator.swarm_enabled_by_default = value.ok_or("Say whether new sessions start in Swarm mode by default.")?;
            }
            if let Some(value) = patch.swarm_default_workers {
                orchestrator.swarm_default_workers = value;
            }
            if let Some(value) = patch.swarm_default_target {
                orchestrator.swarm_default_target = value.and_then(|s| {
                    let trimmed = s.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                });
            }
        }
    }
    store::settings::save(&settings).map_err(err)?;
    Ok(settings.orchestrator)
}

/// The model each tier runs on today, per agent, for the routing table in
/// Settings: `{"claude": {"small": Model | null, …}, "codex": {…}}`. `null`
/// where the agent's CLI lists no model of the tier.
#[tauri::command]
pub async fn orchestrator_tier_models(state: State<'_, AppState>, refresh: Option<bool>) -> CmdResult<serde_json::Value> {
    use crate::orchestration::routing::{model_for, Tier, AGENTS};
    let models = list_models(state, refresh).await?;
    Ok(AGENTS.iter().map(|agent| (agent.to_string(), Tier::ALL.iter().map(|tier| (tier.name().to_string(), serde_json::json!(model_for(agent, *tier, &models)))).collect::<serde_json::Map<_, _>>().into())).collect::<serde_json::Map<String, serde_json::Value>>().into())
}

/// The run a session leads, as it is now, or `null` when it leads none.
#[tauri::command]
pub async fn orchestration_run_for_session(app: AppHandle, session_id: String) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("forSession", serde_json::json!({"sessionId": session_id})).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn orchestration_runs(app: AppHandle) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("list", serde_json::json!({})).map_err(err)).await.map_err(err)?
}

/// Store a plan a person chose from a file as a run of `session_id`.
#[tauri::command]
pub async fn orchestration_create(app: AppHandle, session_id: String, plan: serde_json::Value) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("create", serde_json::json!({"sessionId": session_id, "plan": plan})).map_err(err)).await.map_err(err)?
}

/// What holds for runs in one project: its own answers where it gave them, the app's otherwise.
#[tauri::command]
pub async fn orchestrator_limits(project_path: String) -> CmdResult<crate::store::settings::OrchestratorLimits> {
    tauri::async_runtime::spawn_blocking(move || store::settings::load().orchestrator.for_project(&project_path))
        .await
        .map_err(err)
}

/// A person approves a run's plan: its first workers start. Here and not in
/// the `terminalx` CLI, which the lead itself runs.
#[tauri::command]
pub async fn orchestration_approve(app: AppHandle, id: String) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("approve", serde_json::json!({"id": id})).map_err(err)).await.map_err(err)?
}

/// A person starts a `planned` run, of a project that asks for no approval,
/// from the Run view (PRO-365): its ready pieces start as `runs start` starts
/// them, and the lead is told.
#[tauri::command]
pub async fn orchestration_start(app: AppHandle, id: String) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("startPlanned", serde_json::json!({"id": id})).map_err(err)).await.map_err(err)?
}

/// Stop a run, or discard a plan nobody approved.
#[tauri::command]
pub async fn orchestration_stop(app: AppHandle, id: String) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("stop", serde_json::json!({"id": id})).map_err(err)).await.map_err(err)?
}

/// A person's Merge, Continue merge or Skip: every accepted piece into the lead's branch, in
/// dependency order (`orchestration::merge`). Answers once the pass has begun; the run's events
/// say how it goes.
#[tauri::command]
pub async fn orchestration_merge(app: AppHandle, id: String, skip: Option<Vec<String>>, recheck: Option<bool>) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("merge", serde_json::json!({"id": id, "skip": skip.unwrap_or_default(), "recheck": recheck.unwrap_or(false)})).map_err(err)).await.map_err(err)?
}

/// Give a piece whose accepted result could not be merged back to its worker, with the conflict as its brief.
#[tauri::command]
pub async fn orchestration_send_back(app: AppHandle, id: String, piece: String) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("sendBack", serde_json::json!({"id": id, "piece": piece})).map_err(err)).await.map_err(err)?
}

/// Have the lead resolve a piece's conflict: it is sent both sides and the pieces' goals.
#[tauri::command]
pub async fn orchestration_resolve_in_lead(app: AppHandle, id: String, piece: String) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("resolveInLead", serde_json::json!({"id": id, "piece": piece})).map_err(err)).await.map_err(err)?
}

/// Have the lead take over a blocked piece and finish it in its own checkout (PRO-361).
#[tauri::command]
pub async fn orchestration_take_over(app: AppHandle, id: String, piece: String) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("takeOver", serde_json::json!({"id": id, "piece": piece})).map_err(err)).await.map_err(err)?
}

/// Check what the lead committed for a piece it took over, and make it done when its checks pass.
#[tauri::command]
/// `accept`: the files outside a held piece's own the person confirmed adding to it.
pub async fn orchestration_finish(app: AppHandle, id: String, piece: String, accept: Option<Vec<String>>) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("finish", serde_json::json!({"id": id, "piece": piece, "accept": accept.unwrap_or_default()})).map_err(err)).await.map_err(err)?
}

/// The files outside a held piece's own that Check and finish would add to it, as the lead's checkout stands.
#[tauri::command]
pub async fn orchestration_finish_widens(app: AppHandle, id: String, piece: String) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("finishWidens", serde_json::json!({"id": id, "piece": piece})).map_err(err)).await.map_err(err)?
}

/// Widen a blocked piece's files (the ones its last report names outside them, when `own` is empty) and try it again.
#[tauri::command]
pub async fn orchestration_widen(app: AppHandle, id: String, piece: String, own: Option<Vec<String>>) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("widen", serde_json::json!({"id": id, "piece": piece, "own": own.unwrap_or_default()})).map_err(err)).await.map_err(err)?
}

/// Send a blocked piece's worker a note: its try opens again.
#[tauri::command]
pub async fn orchestration_note(app: AppHandle, id: String, piece: String, text: String) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("note", serde_json::json!({"id": id, "piece": piece, "text": text})).map_err(err)).await.map_err(err)?
}

/// Leave a blocked piece out of its run, with the pieces that depend on it and have not started.
#[tauri::command]
pub async fn orchestration_skip(app: AppHandle, id: String, piece: String) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("skip", serde_json::json!({"id": id, "piece": piece})).map_err(err)).await.map_err(err)?
}

/// Replace the plan of a run that has not started: what Edit saves.
#[tauri::command]
pub async fn orchestration_update_plan(app: AppHandle, id: String, plan: serde_json::Value) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("updatePlan", serde_json::json!({"id": id, "plan": plan})).map_err(err)).await.map_err(err)?
}

/// A person's worker limit and budget for one run (PRO-280).
#[tauri::command]
pub async fn orchestration_set_limits(app: AppHandle, id: String, limits: serde_json::Value) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("setLimits", serde_json::json!({"id": id, "limits": limits})).map_err(err)).await.map_err(err)?
}

/// A person lets a run that reached its budget go on, now or once its window resets.
#[tauri::command]
pub async fn orchestration_resume(app: AppHandle, id: String, after_reset: bool) -> CmdResult<serde_json::Value> {
    let sessions = app.state::<AppState>().sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || sessions.orchestration("resume", serde_json::json!({"id": id, "afterReset": after_reset})).map_err(err)).await.map_err(err)?
}

/// The header's usage popover (PRO-273): the session's tokens and estimated
/// cost, read again from its agents' transcripts, and the session as it is
/// now for the window to take.
#[tauri::command]
pub async fn session_usage(session_id: String) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (session, _) = crate::session_usage::refresh_session(&session_id).map_err(err)?;
        Ok(serde_json::json!({"usage": crate::session_usage::session_json(&session), "session": session}))
    })
    .await
    .map_err(err)?
}

type OrgWorkStatusResult = Result<crate::work_claims::client::OrganizationWorkStatus, crate::work_claims::client::WorkClaimsError>;

#[tauri::command]
pub async fn organization_work_status(org_id: String, state: tauri::State<'_, crate::AppState>) -> OrgWorkStatusResult {
    let service = state.work_claims.clone();
    tauri::async_runtime::spawn_blocking(move || service.organization(&org_id))
        .await
        .map_err(|_| crate::work_claims::client::WorkClaimsError::local("work_claims_unavailable"))?
}

#[tauri::command]
pub async fn set_organization_work_status(org_id: String, patch: crate::work_claims::client::OrganizationWorkStatusPatch, state: tauri::State<'_, crate::AppState>) -> OrgWorkStatusResult {
    let service = state.work_claims.clone();
    tauri::async_runtime::spawn_blocking(move || service.set_organization(&org_id, &patch))
        .await
        .map_err(|_| crate::work_claims::client::WorkClaimsError::local("work_claims_unavailable"))?
}

/// "Link to issue…" on a session.
#[tauri::command]
pub async fn session_link_issue(app: AppHandle, session_id: String, issue: index::IssueRef, state: tauri::State<'_, crate::AppState>) -> CmdResult<SessionEntry> {
    let work_claims = state.work_claims.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let session = crate::work_claims::link_issue(&session_id, issue).map_err(err)?;
        let _ = app.emit("session_updated", &session);
        work_claims.nudge();
        Ok(session)
    })
    .await
    .map_err(err)?
}

/// "Unlink" on a session: its issue, and never that one again by itself.
#[tauri::command]
pub async fn session_unlink_issue(app: AppHandle, session_id: String, state: tauri::State<'_, crate::AppState>) -> CmdResult<SessionEntry> {
    let work_claims = state.work_claims.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let session = crate::work_claims::unlink_issue(&session_id).map_err(err)?;
        let _ = app.emit("session_updated", &session);
        work_claims.nudge();
        Ok(session)
    })
    .await
    .map_err(err)?
}

/// "Don't share this session".
#[tauri::command]
pub async fn session_set_work_private(app: AppHandle, session_id: String, private: bool, state: tauri::State<'_, crate::AppState>) -> CmdResult<SessionEntry> {
    let work_claims = state.work_claims.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let session = crate::work_claims::set_private(&session_id, private).map_err(err)?;
        let _ = app.emit("session_updated", &session);
        work_claims.nudge();
        Ok(session)
    })
    .await
    .map_err(err)?
}

/// One pass over the projects the setting is on for: what merged, what
/// stays and why, and the removal of what is safe and due. Which projects
/// those are is read here, from the settings file, so no caller can widen it:
/// with the setting off this removes nothing.
#[tauri::command]
pub async fn merged_cleanup_sweep(app: AppHandle) -> CmdResult<serde_json::Value> {
    github_work(move || {
        let state = app.state::<crate::AppState>();
        let (projects, _) = projects::list().map_err(err)?;
        require_archive_runtime(&state, projects.iter().map(|project| project.path.as_str()))?;
        let result: serde_json::Value = state.sessions().map_err(err)?.workspace("mergedSweep", serde_json::json!({})).map_err(err)?;
        for status in result["statuses"].as_array().into_iter().flatten() {
            if status["phase"] == "removed" {
                if let Some(path) = status["path"].as_str() { state.browser.forget_workspace(&crate::browser::control::canonical(path)); }
            }
        }
        Ok(result)
    }).await.map_err(err)?
}

/// Keep a workspace that is waiting to be removed, or let it go again.
#[tauri::command]
pub async fn merged_cleanup_hold(app: AppHandle, path: String, held: bool) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.workspace("mergedHold", serde_json::json!({"path":path,"held":held})).map_err(err)
    }).await.map_err(err)?
}

/// What was removed by itself, newest first, with whether each can still be
/// brought back.
#[tauri::command]
pub async fn merged_cleanup_records(app: AppHandle) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::AppState>();
        state.sessions().map_err(err)?.workspace("mergedRecords", serde_json::json!({})).map_err(err)
    }).await.map_err(err)?
}

/// Undo one removal: the worktree, its branch and what else can be put back.
#[tauri::command]
pub async fn merged_cleanup_restore(app: AppHandle, id: String) -> CmdResult<serde_json::Value> {
    merged_cleanup_restore_work(id, move || app.state::<crate::AppState>().sessions().map_err(err)).await
}

/// The command's actual queue boundary. Resolve the attached owner inside the
/// captured request, so waiting for either the pool or owner cannot renew it.
pub(crate) async fn merged_cleanup_restore_work(id: String, sessions: impl FnOnce() -> CmdResult<crate::local_runtime::sessions::Sessions> + Send + 'static) -> CmdResult<serde_json::Value> {
    github_work(move || {
        sessions()?.workspace("mergedRestore", serde_json::json!({"id":id})).map_err(err)
    }).await.map_err(err)?
}

/// An attached project's directory, for a call that asks GitHub about it.
fn attached_project(project_path: &str) -> CmdResult<std::path::PathBuf> {
    let (all, _) = projects::list().map_err(err)?;
    all.iter().find(|project| project.path == project_path).map(|project| std::path::PathBuf::from(&project.path)).ok_or_else(|| "That project is not attached.".to_string())
}

/// GitHub's own "Automatically delete head branches" for a project's
/// repository, and whether the reader may change it.
#[tauri::command]
pub async fn github_head_branch_setting(project_path: String) -> CmdResult<crate::github::HeadBranchSetting> {
    github_work(move || crate::github::head_branch_setting(&attached_project(&project_path)?).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn github_enable_head_branch_deletion(project_path: String) -> CmdResult<crate::github::HeadBranchSetting> {
    github_work(move || crate::github::enable_head_branch_deletion(&attached_project(&project_path)?).map_err(err)).await.map_err(err)?
}

/// What a workspace takes on disk. Asked for one workspace at a time, after
/// the list is shown, because walking a large checkout takes a while.
#[tauri::command]
pub async fn workspace_size(project_path: String, path: String) -> CmdResult<u64> {
    tauri::async_runtime::spawn_blocking(move || crate::workspaces::size(Path::new(&project_path), Path::new(&path)).map_err(err)).await.map_err(err)?
}

/// Resolve the name shown before a new worktree-backed session is created.
/// Supplying a requested name applies the same sanitising and collision rules
/// as creation, so the preview is normally the name that lands on disk.
#[tauri::command]
pub async fn preview_workspace_name(project_path: String, requested: Option<String>) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = projects::canonical(&project_path).map_err(err)?;
        available_worktree_name(Path::new(&project), requested.as_deref(), None)
    })
    .await
    .map_err(err)?
}

pub use crate::session_ops::WorkspaceRename;

/// Rename a managed workspace's folder and matching `raccoon/<name>` branch,
/// then retarget every session that shares it.
#[tauri::command]
pub async fn rename_workspace(app: AppHandle, project_path: String, path: String, name: String) -> CmdResult<WorkspaceRename> {
    tauri::async_runtime::spawn_blocking(move || {
        let renamed = rename_workspace_entries(&project_path, &path, &name).map_err(err)?;
        crate::session_ops::notify_workspace_settled(&app, &project_path, &renamed.sessions);
        Ok(renamed)
    })
    .await
    .map_err(err)?
}

/// Rename a branch where it is checked out, its worktree staying put.
#[tauri::command]
pub async fn rename_branch(app: AppHandle, project_path: String, from: String, to: String) -> CmdResult<crate::session_ops::BranchRename> {
    tauri::async_runtime::spawn_blocking(move || {
        let renamed = crate::session_ops::rename_branch_entries(&project_path, &from, &to).map_err(err)?;
        crate::session_ops::notify_workspace_settled(&app, &project_path, &renamed.sessions);
        Ok(renamed)
    })
    .await
    .map_err(err)?
}

/// The Local VM (`container_vm.rs`): where it stands, and the reader's controls.
/// Each runs the container runtime's CLI, so off the async runtime.
async fn local_vm<F>(call: F) -> CmdResult<crate::container_vm::VmStatus>
where
    F: FnOnce() -> anyhow::Result<crate::container_vm::VmStatus> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(call).await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn local_vm_status() -> CmdResult<crate::container_vm::VmStatus> {
    local_vm(|| Ok(crate::container_vm::status())).await
}

#[tauri::command]
pub async fn local_vm_start(window: tauri::WebviewWindow) -> CmdResult<crate::container_vm::VmStatus> {
    require_main_window(&window)?;
    local_vm(crate::container_vm::start).await
}

#[tauri::command]
pub async fn local_vm_stop(window: tauri::WebviewWindow) -> CmdResult<crate::container_vm::VmStatus> {
    require_main_window(&window)?;
    local_vm(crate::container_vm::stop).await
}

#[tauri::command]
pub async fn local_vm_reset(window: tauri::WebviewWindow) -> CmdResult<crate::container_vm::VmStatus> {
    require_main_window(&window)?;
    local_vm(crate::container_vm::reset).await
}

#[tauri::command]
pub async fn local_vm_start_runtime(window: tauri::WebviewWindow) -> CmdResult<crate::container_vm::VmStatus> {
    require_main_window(&window)?;
    local_vm(crate::container_vm::start_runtime).await
}

/// What deleting a workspace would cost: the git state of its tree plus how
/// many sessions (and transcripts) would go with it.
#[tauri::command]
pub async fn workspace_disposition(project_path: String, path: String, fetch: Option<bool>) -> CmdResult<crate::workspaces::WorkspaceDisposition> {
    github_work(move || crate::session_ops::workspace_disposition(Path::new(&project_path), Path::new(&path), fetch == Some(true)))
    .await
    .map_err(err)?
}

fn require_archive_runtime<'a>(state: &crate::AppState, paths: impl Iterator<Item = &'a str>) -> CmdResult<()> {
    for path in paths {
        if !crate::store::configuration::archive_script(Path::new(path)).map_err(err)?.script.trim().is_empty() {
            return state.sessions().map_err(err)?.require_archive_support().map_err(err);
        }
    }
    Ok(())
}

/// Remove a workspace: the one command behind the workspace menu, the right
/// panel, settling, and the session delete that takes its workspace along.
///
/// `keep_sessions` is settling: the conversations stay and move to the
/// project root. Otherwise the sessions in the workspace are deleted with
/// it. `expected_sessions` are the ones the dialog named; if the workspace
/// holds any other set by now, nothing is removed.
///
/// The clean-and-merged check runs again here. A workspace that is not safe
/// is removed only with `confirmed_digest`: the digest of the check the
/// person saw when they gave the second confirmation. If the workspace has
/// changed since, it no longer matches and nothing is removed.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn remove_workspace(app: AppHandle, window: tauri::WebviewWindow, project_path: String, path: String, keep_sessions: bool,
    delete_branch: bool, confirmed_digest: Option<String>, expected_sessions: Vec<String>, archive_failure: Option<String>, archive_retry: Option<String>) -> CmdResult<WorkspaceRemoveReport> {
    require_main_window(&window)?;
    github_work(move || {
        let state = app.state::<crate::AppState>();
        require_archive_runtime(&state, std::iter::once(project_path.as_str()))?;
        let mut params = serde_json::json!({
            "projectPath":project_path,"path":path,"keepSessions":keep_sessions,"deleteBranch":delete_branch,
            "confirmedDigest":confirmed_digest,"expectedSessions":expected_sessions
        });
        // Older owners deny unknown fields, even when null.
        if let Some(failure) = archive_failure { params["archiveFailure"] = failure.into(); }
        if let Some(retry) = archive_retry { params["archiveRetry"] = retry.into(); }
        let removed = state.sessions().map_err(err)?.workspace("removeWorkspace", params).map_err(err)?;
        state.browser.forget_workspace(&crate::browser::control::canonical(&path));
        Ok(removed)
    }).await.map_err(err)?
}

// Local session ids are resolved here; cloud/guest paths cannot select a root.
#[tauri::command]
pub async fn repo_mirror_status(session_id: String) -> CmdResult<crate::repo_mirror::Status> {
    tauri::async_runtime::spawn_blocking(move || {
        let session = index::get(&session_id).map_err(err)?;
        crate::repo_mirror::status(Path::new(&session.project_path)).map_err(err)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn repo_mirror_start(session_id: String, confirmed: bool) -> CmdResult<crate::repo_mirror::Status> {
    tauri::async_runtime::spawn_blocking(move || {
        let session = index::get(&session_id).map_err(err)?;
        if session.worktree_name.is_none() || session.worktree_removed || session.is_quick() {
            return Err("Choose a local worktree session to mirror.".into());
        }
        crate::repo_mirror::start(Path::new(&session.project_path), Path::new(&session.cwd), confirmed).map_err(err)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn repo_mirror_stop(session_id: String) -> CmdResult<crate::repo_mirror::Status> {
    tauri::async_runtime::spawn_blocking(move || {
        let session = index::get(&session_id).map_err(err)?;
        crate::repo_mirror::stop(Path::new(&session.project_path)).map_err(err)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn preview_workspace_restore(app: AppHandle, session_id: String) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<crate::AppState>().sessions().map_err(err)?.workspace("previewRestore", serde_json::json!({ "sessionId": session_id })).map_err(err)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn restore_workspace(app: AppHandle, window: tauri::WebviewWindow, session_id: String, expected: crate::workspace_restore::Preview, new_branch: Option<String>, detached: Option<bool>) -> CmdResult<serde_json::Value> {
    require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<crate::AppState>().sessions().map_err(err)?.workspace("restoreWorkspace", serde_json::json!({ "sessionId": session_id, "expected": expected, "newBranch": new_branch, "detached": detached.unwrap_or(false) })).map_err(err)
    }).await.map_err(err)?
}

// ---- The local mirror of a cloud workspace (PRO-25) -------------------------
//
// The frontend reads the workspace (`mirror.manifest`, `fs.read`) and hands
// what it read to these. None of them takes a local path: the mirror's
// directory is chosen here from the two ids, and only reported back.

fn cloud_mirror(organization_id: &str, workspace_id: &str) -> CmdResult<crate::cloud_mirror::Mirror> {
    crate::cloud_mirror::Mirror::at(&store::root().map_err(err)?, organization_id, workspace_id).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMirrorCheck {
    diverged: Vec<crate::cloud_mirror::Divergence>,
    diverged_total: usize,
    /// Discarded paths no sync has replaced yet: not in sync until a plan is carried out.
    discarded: usize,
}

#[tauri::command]
pub async fn cloud_mirror_status(organization_id: String, workspace_id: String) -> CmdResult<crate::cloud_mirror::Status> {
    tauri::async_runtime::spawn_blocking(move || cloud_mirror(&organization_id, &workspace_id)?.status().map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn cloud_mirror_enable(organization_id: String, workspace_id: String, account: String) -> CmdResult<crate::cloud_mirror::Status> {
    tauri::async_runtime::spawn_blocking(move || cloud_mirror(&organization_id, &workspace_id)?.enable_as(&account).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn cloud_mirror_disable(organization_id: String, workspace_id: String, remove_files: bool) -> CmdResult<crate::cloud_mirror::Status> {
    tauri::async_runtime::spawn_blocking(move || cloud_mirror(&organization_id, &workspace_id)?.disable(remove_files).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn cloud_mirror_check(organization_id: String, workspace_id: String) -> CmdResult<CloudMirrorCheck> {
    tauri::async_runtime::spawn_blocking(move || {
        let mirror = cloud_mirror(&organization_id, &workspace_id)?;
        let (diverged, diverged_total) = mirror.check().map_err(err)?;
        Ok(CloudMirrorCheck { diverged, diverged_total, discarded: mirror.pending_discards().map_err(err)? })
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn cloud_mirror_plan(organization_id: String, workspace_id: String, manifest: crate::cloud_mirror::Manifest) -> CmdResult<crate::cloud_mirror::Plan> {
    tauri::async_runtime::spawn_blocking(move || cloud_mirror(&organization_id, &workspace_id)?.plan(&manifest).map_err(err)).await.map_err(err)?
}

/// `relative` is workspace-relative; `data_b64` is the file as `fs.read` gave
/// it; `size` is what the manifest listed for it.
#[tauri::command]
pub async fn cloud_mirror_stage(organization_id: String, workspace_id: String, relative: String, data_b64: String, size: u64, etag: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD.decode(data_b64.as_bytes()).map_err(err)?;
        cloud_mirror(&organization_id, &workspace_id)?.stage(&relative, &bytes, size, &etag).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn cloud_mirror_publish(
    organization_id: String,
    workspace_id: String,
    manifest: crate::cloud_mirror::Manifest,
    etags: BTreeMap<String, String>,
) -> CmdResult<crate::cloud_mirror::Published> {
    tauri::async_runtime::spawn_blocking(move || cloud_mirror(&organization_id, &workspace_id)?.publish(&manifest, &etags).map_err(err)).await.map_err(err)?
}

#[tauri::command]
pub async fn cloud_mirror_resolve(
    organization_id: String,
    workspace_id: String,
    manifest: crate::cloud_mirror::Manifest,
    resolution: crate::cloud_mirror::Resolution,
) -> CmdResult<crate::cloud_mirror::Resolved> {
    tauri::async_runtime::spawn_blocking(move || cloud_mirror(&organization_id, &workspace_id)?.resolve(&manifest, resolution).map_err(err)).await.map_err(err)?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMirrorRef {
    organization_id: String,
    workspace_id: String,
}

/// The mirrors on this computer, so the copy of a workspace the person can
/// no longer open can be removed.
#[tauri::command]
pub async fn cloud_mirror_list() -> CmdResult<Vec<CloudMirrorRef>> {
    tauri::async_runtime::spawn_blocking(move || {
        let found = crate::cloud_mirror::existing(&store::root().map_err(err)?);
        Ok(found.into_iter().map(|(organization_id, workspace_id)| CloudMirrorRef { organization_id, workspace_id }).collect())
    })
    .await
    .map_err(err)?
}

/// The saved session could not be read at this launch. Mirrors are kept for
/// a bounded time in that state, then removed. Returns how many were.
#[tauri::command]
pub async fn cloud_mirror_note_unreadable() -> CmdResult<usize> {
    tauri::async_runtime::spawn_blocking(move || {
        let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|elapsed| elapsed.as_millis() as u64).unwrap_or(0);
        crate::cloud_mirror::note_unreadable(&store::root().map_err(err)?, now_ms).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Remove what the mirror wrote. Returns the number of files removed.
#[tauri::command]
pub async fn cloud_mirror_purge(organization_id: String, workspace_id: String) -> CmdResult<usize> {
    tauri::async_runtime::spawn_blocking(move || cloud_mirror(&organization_id, &workspace_id)?.purge().map_err(err)).await.map_err(err)?
}

/// The account now using the app; mirrors made under another one are removed.
#[tauri::command]
pub async fn cloud_mirror_claim_owner(account: String, legacy_email: Option<String>) -> CmdResult<usize> {
    tauri::async_runtime::spawn_blocking(move || crate::cloud_mirror::claim_owner(&store::root().map_err(err)?, &account, legacy_email.as_deref()).map_err(err)).await.map_err(err)?
}

/// Start watching a writable synced cloud workspace folder for local edits (PRO-139).
#[tauri::command]
pub async fn cloud_sync_watch_start(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    organization_id: String,
    workspace_id: String,
) -> CmdResult<()> {
    let watchers = state.cloud_sync.clone();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Emitter as _;
        let home = store::root().map_err(err)?;
        let emit_app = app.clone();
        watchers
            .start(
                home,
                &organization_id,
                &workspace_id,
                None,
                Some(std::sync::Arc::new(move |event| {
                    let _ = emit_app.emit("cloud_sync_queue_changed", &event);
                })),
            )
            .map_err(err)
    })
    .await
    .map_err(err)?
}

/// Stop watching a synced cloud workspace folder.
#[tauri::command]
pub async fn cloud_sync_watch_stop(state: State<'_, AppState>, organization_id: String, workspace_id: String) -> CmdResult<()> {
    state.cloud_sync.stop(&organization_id, &workspace_id);
    Ok(())
}

/// Scan local edits into the persistent upload queue and return ready operations.
#[tauri::command]
pub async fn cloud_sync_scan(organization_id: String, workspace_id: String) -> CmdResult<Vec<crate::cloud_sync::SyncOp>> {
    tauri::async_runtime::spawn_blocking(move || {
        let mirror = cloud_mirror(&organization_id, &workspace_id)?;
        crate::cloud_sync::scan_local_into_queue(&mirror).map_err(err)?;
        crate::cloud_sync::list_queue(&mirror).map_err(err)
    })
    .await
    .map_err(err)?
}

/// List ready operations currently queued for upload.
#[tauri::command]
pub async fn cloud_sync_queue(organization_id: String, workspace_id: String) -> CmdResult<Vec<crate::cloud_sync::SyncOp>> {
    tauri::async_runtime::spawn_blocking(move || {
        let mirror = cloud_mirror(&organization_id, &workspace_id)?;
        crate::cloud_sync::list_queue(&mirror).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Read one local file's payload for upload, enforcing ignore and safety rules.
#[tauri::command]
pub async fn cloud_sync_read_upload(organization_id: String, workspace_id: String, relative: String) -> CmdResult<crate::cloud_sync::UploadPayload> {
    tauri::async_runtime::spawn_blocking(move || {
        let mirror = cloud_mirror(&organization_id, &workspace_id)?;
        crate::cloud_sync::read_upload_payload(&mirror, &relative).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Mark a queued upload operation complete and update local ownership metadata.
#[tauri::command]
pub async fn cloud_sync_ack(
    organization_id: String,
    workspace_id: String,
    op: crate::cloud_sync::SyncOp,
    etag: Option<String>,
    version: Option<String>,
    size: Option<u64>,
) -> CmdResult<usize> {
    tauri::async_runtime::spawn_blocking(move || {
        let mirror = cloud_mirror(&organization_id, &workspace_id)?;
        crate::cloud_sync::ack_op(&mirror, &op, etag.as_deref(), version.as_deref(), size).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Mark an opt-in synced folder writable so two-way sync and executable project scripts are active (PRO-143).
#[tauri::command]
pub async fn cloud_mirror_set_writable(organization_id: String, workspace_id: String, writable: bool) -> CmdResult<crate::cloud_mirror::Status> {
    tauri::async_runtime::spawn_blocking(move || cloud_mirror(&organization_id, &workspace_id)?.set_writable(writable).map_err(err))
        .await
        .map_err(err)?
}

/// List paused per-file sync conflicts for a workspace (PRO-143).
#[tauri::command]
pub async fn cloud_sync_conflicts(organization_id: String, workspace_id: String) -> CmdResult<Vec<crate::cloud_mirror::SyncConflict>> {
    tauri::async_runtime::spawn_blocking(move || cloud_mirror(&organization_id, &workspace_id)?.conflicts().map_err(err))
        .await
        .map_err(err)?
}

/// Record a sync conflict (for example from an `expectedEtag` refusal on upload).
#[tauri::command]
pub async fn cloud_sync_record_conflict(
    organization_id: String,
    workspace_id: String,
    relative: String,
    kind: crate::cloud_mirror::ConflictKind,
    cloud_etag: Option<String>,
    cloud_version: Option<String>,
) -> CmdResult<Vec<crate::cloud_mirror::SyncConflict>> {
    tauri::async_runtime::spawn_blocking(move || {
        cloud_mirror(&organization_id, &workspace_id)?
            .record_conflict(&relative, kind, cloud_etag.as_deref(), cloud_version.as_deref())
            .map_err(err)
    })
    .await
    .map_err(err)?
}

/// Read the local version of a conflicted file for the conflict diff view.
#[tauri::command]
pub async fn cloud_sync_read_conflict_local(organization_id: String, workspace_id: String, relative: String) -> CmdResult<crate::cloud_mirror::LocalConflictFile> {
    tauri::async_runtime::spawn_blocking(move || cloud_mirror(&organization_id, &workspace_id)?.read_local_conflict_file(&relative).map_err(err))
        .await
        .map_err(err)?
}

/// Apply the user's resolution choice (`keep-local`, `keep-cloud`, `keep-both`) for one conflicted file.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn cloud_sync_resolve_conflict(
    organization_id: String,
    workspace_id: String,
    relative: String,
    choice: crate::cloud_mirror::ConflictChoice,
    cloud_data_b64: Option<String>,
    cloud_etag: Option<String>,
    cloud_version: Option<String>,
    uploaded_etag: Option<String>,
    uploaded_version: Option<String>,
    size: Option<u64>,
    deleted: bool,
    executable: bool,
) -> CmdResult<crate::cloud_mirror::ConflictResolved> {
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine as _;
        let cloud_bytes = match cloud_data_b64 {
            Some(encoded) => Some(base64::engine::general_purpose::STANDARD.decode(encoded.as_bytes()).map_err(err)?),
            None => None,
        };
        cloud_mirror(&organization_id, &workspace_id)?
            .resolve_conflict(
                &relative,
                choice,
                cloud_bytes.as_deref(),
                cloud_etag.as_deref(),
                cloud_version.as_deref(),
                uploaded_etag.as_deref(),
                uploaded_version.as_deref(),
                size,
                deleted,
                executable,
            )
            .map_err(err)
    })
    .await
    .map_err(err)?
}

/// Selected-task operations run off the window thread. The adapter owns the
/// immutable environment binding and never falls back to local tools.
#[tauri::command]
pub async fn local_vm_request(window: tauri::WebviewWindow, method: String, params: serde_json::Value, state: tauri::State<'_, crate::AppState>) -> CmdResult<serde_json::Value> {
    require_main_window(&window)?;
    #[cfg(unix)]
    { let sessions = state.sessions().map_err(err)?; tauri::async_runtime::spawn_blocking(move || sessions.local_vm(&method, params).map_err(err)).await.map_err(err)? }
    #[cfg(not(unix))]
    { let _ = (method, params, state); Err("Local macOS VMs require an Apple Silicon Mac".into()) }
}

#[tauri::command]
pub async fn review_comments(workspace: String, action: crate::store::review_comments::Action) -> CmdResult<Vec<crate::store::review_comments::Comment>> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::store::review_comments::apply(&crate::store::root().map_err(err)?, &workspace, action).map_err(err)
    }).await.map_err(err)?
}

/// Whether the agent of this chat may answer under the notes sent to it.
#[tauri::command]
pub async fn review_answers_allowed(session_id: String, tab_id: String) -> CmdResult<bool> {
    tauri::async_runtime::spawn_blocking(move || crate::control::review::may_answer(&session_id, &tab_id)).await.map_err(err)
}

#[tauri::command]
pub async fn turn_checkpoint(state: State<'_, AppState>, session_id: String, tab_id: String, seq: u64) -> CmdResult<Option<crate::checkpoints::Checkpoint>> {
    let sessions = state.sessions().ok();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(m) = sessions {
            let _ = m.flush_checkpoints();
        }
        crate::checkpoints::get(&session_id, &tab_id, seq).map_err(err)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn keep_turn(state: State<'_, AppState>, session_id: String, tab_id: String, seq: u64) -> CmdResult<()> {
    let sessions = state.sessions().ok();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(m) = sessions {
            let _ = m.flush_checkpoints();
        }
        crate::checkpoints::keep(&session_id, &tab_id, seq).map_err(err)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn undo_turn(state: State<'_, AppState>, session_id: String, tab_id: String, seq: u64, confirmed: Option<String>) -> CmdResult<crate::checkpoints::UndoResult> {
    let sessions = state.sessions().ok();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(m) = sessions {
            let _ = m.flush_checkpoints();
        }
        crate::checkpoints::undo(&session_id, &tab_id, seq, confirmed.as_deref()).map_err(err)
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn restore_undo(state: State<'_, AppState>, session_id: String, tab_id: String, seq: u64, confirmed: Option<String>) -> CmdResult<crate::checkpoints::UndoResult> {
    let sessions = state.sessions().ok();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(m) = sessions {
            let _ = m.flush_checkpoints();
        }
        crate::checkpoints::restore_undo(&session_id, &tab_id, seq, confirmed.as_deref()).map_err(err)
    }).await.map_err(err)?
}

/// Preview deterministic fleet placement across the local machine and connected remote hosts.
#[tauri::command]
pub async fn fleet_placement_preview(
    state: State<'_, AppState>,
    required_agent: Option<String>,
    preferred_target: Option<String>,
    remote_candidates: Option<Vec<crate::fleet::FleetHostCandidate>>,
) -> CmdResult<crate::fleet::FleetPlacementPreview> {
    let sessions = state.sessions().ok();
    tauri::async_runtime::spawn_blocking(move || {
        let local_root = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
        let local_agents: Vec<String> = crate::harness::catalog()
            .into_iter()
            .filter(|h| h.available)
            .map(|h| h.id)
            .collect();
        let active_turns = sessions
            .as_ref()
            .map(|_| {
                crate::store::index::load()
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|s| !s.archived)
                    .flat_map(|s| s.tabs)
                    .filter(|t| matches!(t.status, crate::store::index::TabStatus::InProgress | crate::store::index::TabStatus::Waiting))
                    .count() as u32
            })
            .unwrap_or(0);
        let local_label = crate::machine_name::recent_computer_name()
            .unwrap_or_else(|| "This computer".to_string());
        let mut candidates = vec![crate::fleet::local_candidate_from_resources(
            &local_root,
            local_label,
            active_turns,
            local_agents,
        )];
        if let Some(remotes) = remote_candidates {
            candidates.extend(remotes);
        }
        if let Some(pref) = preferred_target.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            for candidate in &mut candidates {
                if candidate.target_token.eq_ignore_ascii_case(pref)
                    || candidate.host_id.eq_ignore_ascii_case(pref)
                {
                    candidate.weight = (candidate.weight * 1.25).max(1.25);
                }
            }
        }
        let now_ms = crate::cloud_agents::now_ms();
        Ok(crate::fleet::choose_best_fleet_host(
            &candidates,
            now_ms,
            required_agent.as_deref(),
        ))
    })
    .await
    .map_err(err)?
}

/// Forward desktop fleet control bridge answers to both the local desktop process
/// and the detached runtime owning `SwarmHost` (`fleet_control_request`).
#[tauri::command]
pub async fn fleet_control_reply(
    state: State<'_, AppState>,
    id: String,
    result: serde_json::Value,
) -> CmdResult<()> {
    crate::cloud_control::reply(&id, result.clone());
    if let Ok(sessions) = state.sessions() {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let _ = sessions.fleet_control_reply(&id, &result);
        })
        .await;
    }
    Ok(())
}

/// Authoritative backend runtime fencing for cross-device handoffs (including remote transfers).
#[tauri::command]
pub async fn sessions_handoff_fence(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: String,
    op: String,
    handoff_id: String,
    target_host_id: Option<String>,
) -> CmdResult<serde_json::Value> {
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || match op.trim() {
        "tryFence" => {
            let target = target_host_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("remote");
            let now_ms = crate::cloud_agents::now_ms();
            sessions
                .try_fence_handoff(&session_id, &tab_id, &handoff_id, target, now_ms)
                .map_err(err)?;
            Ok(serde_json::json!({ "ok": true }))
        }
        "markHandedOff" => {
            sessions
                .mark_handoff_complete(&session_id, &tab_id, &handoff_id)
                .map_err(err)?;
            Ok(serde_json::json!({ "ok": true }))
        }
        "markIndeterminate" => {
            sessions
                .mark_handoff_indeterminate(&session_id, &tab_id, &handoff_id)
                .map_err(err)?;
            Ok(serde_json::json!({ "ok": true }))
        }
        "unfence" => {
            let removed = sessions
                .unfence_handoff(&session_id, &tab_id, &handoff_id)
                .map_err(err)?;
            Ok(serde_json::json!({ "removed": removed }))
        }
        other => Err(format!("Unsupported handoff fence operation '{other}'.")),
    })
    .await
    .map_err(err)?
}

/// Live cross-device session handoff entry point.
///
/// Remote paired-machine and Cloud VM handoffs use the frontend's authenticated
/// `WorkspaceRpcClient` transport (`src/lib/crossDeviceHandoff.ts`) alongside
/// `sessions_handoff_fence`, while local sessions enforce source-tab fencing via
/// `SessionManager::handoff_fences()`, confirm stop, carry scrubbed conversation
/// context, preserve working directory overrides, and confirm prompt delivery.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sessions_handoff_device(
    state: State<'_, AppState>,
    session_id: String,
    tab_id: Option<String>,
    target: String,
    target_agent: Option<String>,
    target_model: Option<String>,
    target_effort: Option<String>,
    context_mode: Option<String>,
) -> CmdResult<serde_json::Value> {
    let trimmed_target = target.trim().to_string();
    if trimmed_target.is_empty() {
        return Err("Handoff target cannot be empty.".to_string());
    }
    if !trimmed_target.eq_ignore_ascii_case("local") {
        return Err("Remote handoff transport not supported directly in local IPC; use WorkspaceRpcClient handoff.".to_string());
    }
    let sessions = state.sessions().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let entry = crate::store::index::get(&session_id).map_err(err)?;
        let active_tab = match tab_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(explicit_id) => entry
                .tab(explicit_id)
                .ok_or_else(|| "Requested source tab was not found for handoff.".to_string())?,
            None => entry
                .tabs
                .first()
                .ok_or_else(|| "Source tab not found for handoff.".to_string())?,
        };
        let requested_agent = target_agent
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let harness = match requested_agent {
            Some(agent) => {
                let offered = crate::harness::offered();
                offered
                    .iter()
                    .find(|h| h.id.eq_ignore_ascii_case(agent))
                    .map(|h| h.id.clone())
                    .ok_or_else(|| format!("Target agent '{agent}' is not available on this host."))?
            }
            None => active_tab.harness.clone(),
        };
        let same_harness = harness.eq_ignore_ascii_case(&active_tab.harness);
        let model = target_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                if same_harness {
                    active_tab.model.clone()
                } else {
                    String::new()
                }
            });
        let effort = target_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                if same_harness {
                    active_tab.effort.clone()
                } else {
                    None
                }
            });
        let mode = match context_mode.as_deref().map(str::trim) {
            Some(s) if s.eq_ignore_ascii_case("full") => crate::fleet::HandoffContextMode::Full,
            _ => crate::fleet::HandoffContextMode::Focused,
        };

        let handoff_id = format!("handoff-{}", uuid::Uuid::new_v4().simple());
        let now_ms = crate::cloud_agents::now_ms();
        sessions
            .try_fence_handoff(&entry.id, &active_tab.id, &handoff_id, "local", now_ms)
            .map_err(err)?;

        if let Err(stop_err) = sessions.stop(&entry.id, &active_tab.id) {
            let _ = sessions.unfence_handoff(&entry.id, &active_tab.id, &handoff_id);
            return Err(err(stop_err));
        }

        let effective_cwd = active_tab.effective_cwd(&entry.cwd).to_string();
        let tab_cwd_override = (effective_cwd != entry.cwd).then_some(effective_cwd.as_str());
        let max_items = if mode == crate::fleet::HandoffContextMode::Full { 16 } else { 6 };
        let recent_context = crate::store::log_path(&entry.id, &active_tab.id)
            .ok()
            .map(|path| recent_handoff_context(&path, max_items))
            .unwrap_or_default();

        let continuation_prompt = if recent_context.trim().is_empty() {
            format!(
                "Live session handoff ({:?} context) into local workspace `{}`{}.\nActive runtime configuration: agent={}, model={}, effort={}.\nContinue the in-progress task seamlessly without duplicating prior work.",
                mode,
                effective_cwd,
                entry
                    .branch
                    .as_deref()
                    .map(|b| format!(" on branch `{b}`"))
                    .unwrap_or_default(),
                harness,
                if model.is_empty() { "default" } else { model.as_str() },
                effort.as_deref().unwrap_or("default"),
            )
        } else {
            format!(
                "Live session handoff ({:?} context) into local workspace `{}`{}.\nActive runtime configuration: agent={}, model={}, effort={}.\n\nRecent conversation context:\n{}\n\nContinue the in-progress task seamlessly without duplicating prior work.",
                mode,
                effective_cwd,
                entry
                    .branch
                    .as_deref()
                    .map(|b| format!(" on branch `{b}`"))
                    .unwrap_or_default(),
                harness,
                if model.is_empty() { "default" } else { model.as_str() },
                effort.as_deref().unwrap_or("default"),
                recent_context,
            )
        };

        let mut new_tab = crate::session_ops::NewTab {
            harness,
            transport: crate::store::index::AgentTransport::Pty,
            model,
            effort,
            permission_mode: Some(active_tab.permission_mode.clone()),
        };
        crate::session_ops::select_default_chat_transport(&mut new_tab, false);
        let added = match sessions.add_tab_with_cwd(&entry.id, &new_tab, tab_cwd_override) {
            Ok(tab) => tab,
            Err(add_err) => {
                let _ = sessions.unfence_handoff(&entry.id, &active_tab.id, &handoff_id);
                return Err(err(add_err));
            }
        };
        let send_outcome = match sessions.send_confirmed(&entry.id, &added.id, continuation_prompt.clone()) {
            Ok(outcome) => outcome,
            Err(send_err) => {
                let _ = sessions.mark_handoff_indeterminate(&entry.id, &active_tab.id, &handoff_id);
                return Err(err(send_err));
            }
        };
        if send_outcome.in_input {
            // The continuation prompt sits in the destination CLI's input waiting for Enter:
            // keep the source fenced as Indeterminate rather than falsely reporting completed.
            let _ = sessions.mark_handoff_indeterminate(&entry.id, &active_tab.id, &handoff_id);
            return Ok(serde_json::json!({
                "handoffId": handoff_id,
                "status": "awaiting_confirmation",
                "inInput": true,
                "target": "local",
                "sessionId": entry.id,
                "tabId": added.id,
                "destinationSessionId": entry.id,
                "destinationTabId": added.id,
                "targetProjectPath": effective_cwd,
                "worktreePath": effective_cwd,
                "branch": entry.branch,
                "continuationPrompt": continuation_prompt,
                "message": "Continuation prompt placed in destination input; press Enter there to finish handoff.",
            }));
        }
        sessions
            .mark_handoff_complete(&entry.id, &active_tab.id, &handoff_id)
            .map_err(err)?;
        Ok(serde_json::json!({
            "handoffId": handoff_id,
            "status": "completed",
            "target": "local",
            "sessionId": entry.id,
            "tabId": added.id,
            "destinationSessionId": entry.id,
            "destinationTabId": added.id,
            "targetProjectPath": effective_cwd,
            "worktreePath": effective_cwd,
            "branch": entry.branch,
            "continuationPrompt": continuation_prompt,
            "message": "Continued live session locally.",
        }))
    })
    .await
    .map_err(err)?
}

/// Extract the last `max_items` non-empty user/assistant snippets from a tab
/// log in chronological order by scanning backwards with `TailLines`, avoiding
/// a full-file parse on multi-megabyte transcripts.
fn recent_handoff_context(path: &std::path::Path, max_items: usize) -> String {
    if max_items == 0 {
        return String::new();
    }
    let Ok(mut tail) = crate::summaries::TailLines::open_unbounded(path) else {
        return String::new();
    };
    let mut snippets: Vec<String> = Vec::with_capacity(max_items);
    while snippets.len() < max_items {
        let line = match tail.next_line() {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(_) => return String::new(),
        };
        if !line.contains("\"user_message\"") && !line.contains("\"assistant_text\"") {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<crate::events::AgentEvent>(&line) else {
            continue;
        };
        let snippet = match &ev.payload {
            crate::events::Payload::UserMessage { text, .. } if !text.trim().is_empty() => {
                let (scrubbed, _) =
                    crate::transfer::session_artifacts::scrub_transcript_secrets(text.trim());
                Some(format!("User: {}", scrubbed.chars().take(400).collect::<String>()))
            }
            crate::events::Payload::AssistantText { text, .. } if !text.trim().is_empty() => {
                let (scrubbed, _) =
                    crate::transfer::session_artifacts::scrub_transcript_secrets(text.trim());
                Some(format!("Assistant: {}", scrubbed.chars().take(400).collect::<String>()))
            }
            _ => None,
        };
        if let Some(snippet) = snippet {
            snippets.push(snippet);
        }
    }
    snippets.reverse();
    snippets.join("\n")
}

#[cfg(test)]
mod working_tree_containment_tests {
    use super::{
        file_contents_at_sync, file_contents_batch_sync, recent_handoff_context, working_tree_path_contained,
        FileContentsBatchItem, FilePair, FILE_CONTENTS_LIMIT,
    };
    use std::path::Path;
    use std::process::Command;

    fn run_git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    fn reference_recent_handoff_context(path: &std::path::Path, max_items: usize) -> String {
        crate::store::read_lines::<crate::events::AgentEvent>(path)
            .ok()
            .map(|events| {
                let mut snippets: Vec<String> = events
                    .iter()
                    .filter_map(|ev| match &ev.payload {
                        crate::events::Payload::UserMessage { text, .. } if !text.trim().is_empty() => {
                            let (scrubbed, _) =
                                crate::transfer::session_artifacts::scrub_transcript_secrets(text.trim());
                            Some(format!("User: {}", scrubbed.chars().take(400).collect::<String>()))
                        }
                        crate::events::Payload::AssistantText { text, .. } if !text.trim().is_empty() => {
                            let (scrubbed, _) =
                                crate::transfer::session_artifacts::scrub_transcript_secrets(text.trim());
                            Some(format!("Assistant: {}", scrubbed.chars().take(400).collect::<String>()))
                        }
                        _ => None,
                    })
                    .collect();
                if snippets.len() > max_items {
                    snippets = snippets.split_off(snippets.len() - max_items);
                }
                snippets.join("\n")
            })
            .unwrap_or_default()
    }

    #[test]
    fn recent_handoff_context_tail_matches_forward_scan() {
        use crate::events::{AgentEvent, Payload, ToolResult};
        let dir = tempfile::tempdir().unwrap();
        let make = |seq: u64, payload: Payload| {
            serde_json::to_string(&AgentEvent {
                id: format!("ev-{seq}"),
                session_id: "s1".into(),
                tab_id: "t1".into(),
                harness: "claude".into(),
                seq,
                ts: "2027-01-01T00:00:00Z".into(),
                message_ts: None,
                prompt_request_id: None,
                subagent: None,
                payload,
            })
            .unwrap()
        };

        // Missing and empty logs.
        let missing = dir.path().join("missing.jsonl");
        assert_eq!(recent_handoff_context(&missing, 6), "");
        let empty = dir.path().join("empty.jsonl");
        std::fs::write(&empty, "").unwrap();
        assert_eq!(recent_handoff_context(&empty, 6), "");

        // Tricky mixed log: bulk tool output (>2 MiB), whitespace-only messages,
        // CRLF, malformed JSON, >400-char text, and truncated trailing line.
        let log = dir.path().join("mixed.jsonl");
        let mut body = String::new();
        let big_output = "x".repeat(4096);
        let mut seq = 1u64;
        for i in 0..24 {
            body.push_str(&make(
                seq,
                Payload::UserMessage {
                    text: format!("  prompt #{i} {}  ", "a".repeat(if i == 20 { 500 } else { 8 })),
                    author: None,
                    bot: None,
                    images: Vec::new(),
                    files: Vec::new(),
                    baseline: None,
                    queued: false,
                    cwd: None,
                },
            ));
            body.push_str(if i % 2 == 0 { "\r\n" } else { "\n" });
            seq += 1;
            body.push_str(&make(
                seq,
                Payload::UserMessage {
                    text: "   \t  ".into(),
                    author: None,
                    bot: None,
                    images: Vec::new(),
                    files: Vec::new(),
                    baseline: None,
                    queued: false,
                    cwd: None,
                },
            ));
            body.push('\n');
            seq += 1;
            for _ in 0..25 {
                body.push_str(&make(
                    seq,
                    Payload::ToolCallCompleted {
                        call_id: format!("c-{seq}"),
                        result: ToolResult { text: big_output.clone(), ..Default::default() },
                    },
                ));
                body.push('\n');
                seq += 1;
            }
            body.push_str("{not-valid-json\n");
            body.push_str(&make(
                seq,
                Payload::AssistantText { block: None, text: format!("reply #{i}") },
            ));
            body.push('\n');
            seq += 1;
        }
        body.push_str("{\"id\":\"truncated\",\"payload\":{\"type\":\"user_message\",\"text\":\"cut");
        std::fs::write(&log, &body).unwrap();

        for limit in [1, 6, 16, 100] {
            assert_eq!(
                recent_handoff_context(&log, limit),
                reference_recent_handoff_context(&log, limit),
                "parity mismatch for max_items={limit}"
            );
        }
    }

    #[test]
    fn rejects_parent_traversal_absolute_and_symlinks_s29() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let good = repo.join("hello.txt");
        std::fs::write(&good, "ok").unwrap();
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, "secret").unwrap();

        assert!(working_tree_path_contained(&repo, "hello.txt"));
        assert!(working_tree_path_contained(&repo, "deleted-file.txt"));
        assert!(!working_tree_path_contained(&repo, "../outside/secret.txt"));
        assert!(!working_tree_path_contained(&repo, secret.to_str().unwrap()));

        #[cfg(unix)]
        {
            let leaf_link = repo.join("leak.txt");
            std::os::unix::fs::symlink(&secret, &leaf_link).unwrap();
            assert!(!working_tree_path_contained(&repo, "leak.txt"));

            let dir_link = repo.join("sub");
            std::os::unix::fs::symlink(&outside, &dir_link).unwrap();
            assert!(!working_tree_path_contained(&repo, "sub/secret.txt"));
        }
    }

    #[test]
    fn file_contents_batch_matches_file_contents_at_and_enforces_containment() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "top-secret").unwrap();

        run_git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("modified.txt"), "before mod\n").unwrap();
        std::fs::write(repo.join("deleted.txt"), "will be deleted\n").unwrap();
        std::fs::write(repo.join("old_name.txt"), "renamed before\n").unwrap();
        std::fs::write(repo.join("binary.bin"), [0x00, 0x01, 0xff, 0xfe, b'a']).unwrap();
        let oversized_before = vec![b'a'; FILE_CONTENTS_LIMIT + 16];
        std::fs::write(repo.join("oversized.txt"), &oversized_before).unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-q", "-m", "base"]);
        let base_tree = run_git(&repo, &["rev-parse", "HEAD^{tree}"]);

        std::fs::write(repo.join("modified.txt"), "after mod\n").unwrap();
        std::fs::write(repo.join("added.txt"), "brand new\n").unwrap();
        std::fs::remove_file(repo.join("deleted.txt")).unwrap();
        std::fs::remove_file(repo.join("old_name.txt")).unwrap();
        std::fs::write(repo.join("new_name.txt"), "renamed after\n").unwrap();
        std::fs::write(repo.join("binary.bin"), [0x00, 0x02, 0xfe, 0xff, b'b']).unwrap();
        let oversized_after = vec![b'b'; FILE_CONTENTS_LIMIT + 32];
        std::fs::write(repo.join("oversized.txt"), &oversized_after).unwrap();
        run_git(&repo, &["add", "-A"]);
        run_git(&repo, &["commit", "-q", "-m", "head"]);
        let head_tree = run_git(&repo, &["rev-parse", "HEAD^{tree}"]);

        // Make additional working-tree changes for head = None testing.
        std::fs::write(repo.join("modified.txt"), "working mod\n").unwrap();
        std::fs::write(repo.join("new_name.txt"), "working rename\n").unwrap();
        std::fs::write(repo.join("untracked.txt"), "working untracked\n").unwrap();

        let items = vec![
            FileContentsBatchItem { path: "modified.txt".into(), old_path: None },
            FileContentsBatchItem { path: "added.txt".into(), old_path: None },
            FileContentsBatchItem { path: "deleted.txt".into(), old_path: None },
            FileContentsBatchItem { path: "new_name.txt".into(), old_path: Some("old_name.txt".into()) },
            FileContentsBatchItem { path: "binary.bin".into(), old_path: None },
            FileContentsBatchItem { path: "oversized.txt".into(), old_path: None },
            FileContentsBatchItem { path: "missing.txt".into(), old_path: None },
            FileContentsBatchItem { path: "untracked.txt".into(), old_path: None },
        ];

        // Parity check for tree..tree and tree..worktree.
        for head in [Some(head_tree.as_str()), None] {
            let batched = file_contents_batch_sync(&repo, &items, &base_tree, head).unwrap();
            let expected: Vec<FilePair> = items
                .iter()
                .map(|item| {
                    let after = file_contents_at_sync(&repo, &item.path, &base_tree, head).unwrap();
                    let before = match item.old_path.as_deref() {
                        Some(old) => file_contents_at_sync(&repo, old, &base_tree, head).unwrap(),
                        None => FilePair {
                            before: after.before.clone(),
                            after: None,
                            before_size: after.before_size,
                            after_size: None,
                        },
                    };
                    FilePair {
                        before: before.before,
                        after: after.after,
                        before_size: before.before_size,
                        after_size: after.after_size,
                    }
                })
                .collect();
            assert_eq!(batched, expected, "batch parity failed for head={head:?}");
        }

        // Empty batch succeeds for valid trees and rejects bad tree ids.
        assert_eq!(file_contents_batch_sync(&repo, &[], &base_tree, Some(&head_tree)).unwrap(), Vec::<FilePair>::new());
        assert!(file_contents_batch_sync(&repo, &[], "not-a-tree", None).is_err());

        // Path traversal is rejected identically to file_contents_at.
        let traversal = vec![FileContentsBatchItem { path: "../outside/secret.txt".into(), old_path: None }];
        assert_eq!(
            file_contents_batch_sync(&repo, &traversal, &base_tree, None).unwrap_err(),
            file_contents_at_sync(&repo, "../outside/secret.txt", &base_tree, None).unwrap_err(),
        );
        let rename_traversal = vec![FileContentsBatchItem { path: "../outside/secret.txt".into(), old_path: Some("modified.txt".into()) }];
        assert_eq!(
            file_contents_batch_sync(&repo, &rename_traversal, &base_tree, None).unwrap_err(),
            "Refusing to read working-tree path outside repository root.",
        );
        let old_path_traversal = vec![FileContentsBatchItem { path: "modified.txt".into(), old_path: Some("../outside/secret.txt".into()) }];
        assert!(file_contents_batch_sync(&repo, &old_path_traversal, &base_tree, Some(&head_tree)).is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.join("secret.txt"), repo.join("leak.txt")).unwrap();
            let leaf_symlink = vec![FileContentsBatchItem { path: "leak.txt".into(), old_path: None }];
            assert_eq!(
                file_contents_batch_sync(&repo, &leaf_symlink, &base_tree, None).unwrap_err(),
                file_contents_at_sync(&repo, "leak.txt", &base_tree, None).unwrap_err(),
            );

            std::os::unix::fs::symlink(&outside, repo.join("sub")).unwrap();
            let dir_symlink = vec![FileContentsBatchItem { path: "sub/secret.txt".into(), old_path: None }];
            assert_eq!(
                file_contents_batch_sync(&repo, &dir_symlink, &base_tree, None).unwrap_err(),
                file_contents_at_sync(&repo, "sub/secret.txt", &base_tree, None).unwrap_err(),
            );
        }
    }

    #[test]
    #[ignore = "benchmark comparing real file_contents_batch_sync vs file_contents_at_sync"]
    fn bench_file_contents_batch_vs_at() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::Instant;

        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let head_tree = run_git(repo, &["rev-parse", "HEAD^{tree}"]);
        let base_tree = run_git(repo, &["rev-parse", "HEAD~5^{tree}"]);
        let base_ref = base_tree.as_str();
        let listing = Command::new("git")
            .current_dir(repo)
            .args(["ls-tree", "-r", "--name-only", "-z", &head_tree])
            .output()
            .unwrap();
        assert!(listing.status.success());
        let all_paths: Vec<String> = String::from_utf8_lossy(&listing.stdout)
            .split('\0')
            .filter(|p| !p.is_empty())
            .map(ToOwned::to_owned)
            .collect();

        let bench_before = |paths: &[String], head: Option<&str>, renames: usize| -> (f64, usize, usize) {
            let t0 = Instant::now();
            let cursor = Arc::new(AtomicUsize::new(0));
            let total_bytes = Arc::new(AtomicUsize::new(0));
            std::thread::scope(|s| {
                for _ in 0..4 {
                    let cursor = Arc::clone(&cursor);
                    let total_bytes = Arc::clone(&total_bytes);
                    s.spawn(move || loop {
                        let i = cursor.fetch_add(1, Ordering::Relaxed);
                        if i >= paths.len() {
                            break;
                        }
                        let path = &paths[i];
                        let after = file_contents_at_sync(repo, path, base_ref, head).unwrap();
                        let before = if i < renames {
                            file_contents_at_sync(repo, path, base_ref, head).unwrap().before
                        } else {
                            after.before
                        };
                        let n = before.as_ref().map_or(0, String::len) + after.after.as_ref().map_or(0, String::len);
                        total_bytes.fetch_add(n, Ordering::Relaxed);
                    });
                }
            });
            let spawns = (paths.len() + renames) * if head.is_some() { 4 } else { 2 };
            (t0.elapsed().as_secs_f64() * 1000.0, spawns, total_bytes.load(Ordering::Relaxed))
        };

        let bench_after = |paths: &[String], head: Option<&str>, renames: usize, chunked: bool| -> (f64, usize, usize) {
            let items: Vec<FileContentsBatchItem> = paths
                .iter()
                .enumerate()
                .map(|(i, p)| FileContentsBatchItem {
                    path: p.clone(),
                    old_path: (i < renames).then(|| p.clone()),
                })
                .collect();
            let t0 = Instant::now();
            let mut chunks: Vec<&[FileContentsBatchItem]> = Vec::new();
            if chunked {
                let first = items.len().min(32);
                chunks.push(&items[..first]);
                let mut off = first;
                while off < items.len() {
                    let end = (off + 96).min(items.len());
                    chunks.push(&items[off..end]);
                    off = end;
                }
            } else {
                chunks.push(&items[..]);
            }
            let mut total_bytes = 0usize;
            for chunk in &chunks {
                for pair in file_contents_batch_sync(repo, chunk, base_ref, head).unwrap() {
                    total_bytes += pair.before.as_ref().map_or(0, String::len) + pair.after.as_ref().map_or(0, String::len);
                }
            }
            let spawns = chunks.len() * if head.is_some() { 4 } else { 2 };
            (t0.elapsed().as_secs_f64() * 1000.0, spawns, total_bytes)
        };

        println!("Repo: {} (base={}, head={})\n", repo.display(), &base_tree[..12], &head_tree[..12]);
        let scenarios = [
            ("Normal PR/branch diff (25 files, tree..tree)", 25usize, Some(head_tree.as_str()), 0usize),
            ("Normal working-tree diff (25 files, tree..worktree)", 25, None, 0),
            ("Bad working-tree diff (150 files, tree..worktree)", 150, None, 0),
            ("Bad PR/branch diff (150 files, 15 renames, tree..tree)", 150, Some(head_tree.as_str()), 15),
            ("Bad monorepo PR diff (300 files, 30 renames, tree..tree)", 300, Some(head_tree.as_str()), 30),
        ];
        for (label, n, head, renames) in scenarios {
            let paths = &all_paths[..n.min(all_paths.len())];
            // Warm pass
            let _ = bench_after(paths, head, renames, false);
            let _ = bench_before(paths, head, renames);
            // Measured steady-state pass
            let (before_ms, before_spawns, before_bytes) = bench_before(paths, head, renames);
            let (batch_ms, batch_spawns, batch_bytes) = bench_after(paths, head, renames, false);
            let (chunk_ms, chunk_spawns, chunk_bytes) = bench_after(paths, head, renames, true);
            assert_eq!(before_bytes, batch_bytes);
            assert_eq!(before_bytes, chunk_bytes);
            println!("=== {label} ===");
            println!("  BEFORE (file_contents_at, c=4):        {:8.1} ms  ({:4} git spawns, {} KB)", before_ms, before_spawns, before_bytes / 1024);
            println!("  AFTER  (file_contents_batch, 1 batch): {:8.1} ms  ({:4} git spawns, {} KB)  -> {:5.1}x", batch_ms, batch_spawns, batch_bytes / 1024, before_ms / batch_ms);
            println!("  AFTER  (UI progressive 32+96 chunks):  {:8.1} ms  ({:4} git spawns, {} KB)  -> {:5.1}x\n", chunk_ms, chunk_spawns, chunk_bytes / 1024, before_ms / chunk_ms);
        }
    }
}
