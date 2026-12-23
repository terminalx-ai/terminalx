//! Settings → Agents: agent accounts (#980).
//!
//! A local desktop capability, never a remote RPC. Every command may reach
//! the Keychain or run an agent's CLI, so each is `async` and does its work
//! on a blocking thread. No token ever comes back: what returns is ids,
//! labels, kinds, addresses and plans, and a Codex device code while its
//! dialog is open.

use serde::Serialize;
use tauri::Emitter;
use zeroize::Zeroizing;

use super::{login, remote_auth, AgentAccounts, Finished};

type CmdResult<T> = Result<T, String>;

async fn blocking<T: Send + 'static>(run: impl FnOnce() -> anyhow::Result<T> + Send + 'static) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(run)
        .await
        .map_err(|_| "The agent accounts could not be changed.".to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn agent_accounts_list(harness: String) -> CmdResult<AgentAccounts> {
    blocking(move || super::list(&harness)).await
}

/// Begin "Add account": the agent's own sign-in into a new directory.
#[tauri::command]
pub async fn agent_accounts_add_start(harness: String) -> CmdResult<login::Started> {
    blocking(move || super::add_start(&harness)).await
}

/// Where an open sign-in is; once it ended, the account it became.
#[tauri::command]
pub async fn agent_accounts_add_finish(attempt_id: String) -> CmdResult<Finished> {
    blocking(move || super::add_finish(&attempt_id)).await
}

#[tauri::command]
pub async fn agent_accounts_add_cancel(attempt_id: String) -> CmdResult<()> {
    blocking(move || super::add_cancel(&attempt_id)).await
}

/// Open an open sign-in's page again: the one the CLI gave, checked here.
#[tauri::command]
pub async fn agent_accounts_open_page(app: tauri::AppHandle, attempt_id: String) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let page = blocking(move || login::page_of(&attempt_id)).await?;
    app.opener().open_url(&page, None::<&str>).map_err(|_| "The page could not be opened.".to_string())
}

/// Save another API key as an account of its own.
#[tauri::command]
pub async fn agent_accounts_add_key(harness: String, key: String, label: Option<String>) -> CmdResult<AgentAccounts> {
    let key = Zeroizing::new(key);
    blocking(move || super::add_key(&harness, &key, label.as_deref())).await
}

#[tauri::command]
pub async fn agent_accounts_relabel(harness: String, account_id: String, label: String) -> CmdResult<AgentAccounts> {
    blocking(move || super::relabel(&harness, &account_id, &label)).await
}

/// Sign one account in again (including built-in `local` and unified 6-CLI
/// headless OAuth), with optional `copy_only` `BROWSER=` link capture.
#[tauri::command]
pub async fn agent_accounts_sign_in_again(harness: String, account_id: String, copy_only: Option<bool>) -> CmdResult<login::Started> {
    blocking(move || super::sign_in_again_with_options(&harness, &account_id, copy_only.unwrap_or(false))).await
}

/// What removing an account did: with tabs still running on it and no
/// `confirmed`, nothing, and which tabs those are.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Removal {
    pub removed: bool,
    pub running_tabs: Vec<crate::agent_keys::RunningTab>,
    pub accounts: AgentAccounts,
}

/// Remove an account: first the running tabs that use it are named, and
/// only once that is `confirmed` does the agent's own logout run and its
/// directory and Keychain entry go.
#[tauri::command]
pub async fn agent_accounts_remove(app: tauri::AppHandle, state: tauri::State<'_, crate::AppState>, harness: String, account_id: String, confirmed: bool) -> CmdResult<Removal> {
    let runtime = state.runtime();
    blocking(move || {
        let running_tabs: Vec<crate::agent_keys::RunningTab> = match runtime {
            Some(runtime) => serde_json::from_value(runtime.terminals()?.agent_login_tabs(&harness)?).unwrap_or_default(),
            None => Vec::new(),
        };
        let running_tabs: Vec<_> = running_tabs.into_iter().filter(|tab| tab.account.as_deref() == Some(account_id.as_str())).collect();
        if !running_tabs.is_empty() && !confirmed {
            return Ok(Removal { removed: false, running_tabs, accounts: super::list(&harness)? });
        }
        let accounts = super::remove(&harness, &account_id)?;
        if crate::store::settings::load().experimental.portfolio {
            let _ = app.emit(
                crate::status::usage::pace::EVENT,
                serde_json::json!({ "reason": "account_removed" }),
            );
        }
        Ok(Removal { removed: true, running_tabs, accounts })
    })
    .await
}

/// The default account of an agent, or with `project_id` of one project
/// (local only). `account_id` `None` with a project: follow the agent's.
#[tauri::command]
pub async fn agent_accounts_set_default(harness: String, account_id: Option<String>, project_id: Option<String>) -> CmdResult<AgentAccounts> {
    blocking(move || super::set_default(&harness, account_id.as_deref(), project_id.as_deref())).await
}

/// Switch accounts automatically (#981): the agent's setting as Settings sent it.
#[tauri::command]
pub async fn agent_accounts_set_auto_switch(harness: String, setting: super::auto_switch::Setting) -> CmdResult<AgentAccounts> {
    blocking(move || super::set_auto_switch(&harness, setting)).await
}

/// "Never switch accounts in this project" (#981), on or off.
#[tauri::command]
pub async fn agent_accounts_set_never_switch(harness: String, project_id: String, never: bool) -> CmdResult<AgentAccounts> {
    blocking(move || super::set_never_switch(&harness, &project_id, never)).await
}

/// The automatic switches of the last 30 days, newest first (#981).
#[tauri::command]
pub async fn agent_accounts_switch_log() -> CmdResult<Vec<super::auto_switch::LogEntry>> {
    blocking(move || super::auto_switch::read_log(chrono::Utc::now().timestamp_millis())).await
}

/// The account a new session of `harness` starts on when automatic
/// switching moves it off `account_id` (#981), and why; `None` otherwise.
#[tauri::command]
pub async fn agent_accounts_launch_choice(state: tauri::State<'_, crate::AppState>, harness: String, project_id: Option<String>, account_id: Option<String>) -> CmdResult<Option<crate::session::account_switch::LaunchChoice>> {
    let sessions = state.sessions();
    blocking(move || match sessions {
        Ok(sessions) => sessions.launch_account_choice(&harness, project_id.as_deref(), account_id.as_deref()),
        // No runtime yet: nothing chooses another account.
        Err(_) => Ok(None),
    })
    .await
}

/// One account's login state, from the agent's own status in its directory.
#[tauri::command]
pub async fn agent_accounts_readiness(harness: String, account_id: String) -> CmdResult<crate::harness::readiness::Readiness> {
    blocking(move || super::readiness(&harness, &account_id)).await
}

/// Begin the primary-desktop one-shot state-swapped OAuth loopback listener
/// for a paired SSH machine (`auth-relay/1` Path A).
#[tauri::command]
pub async fn agent_accounts_remote_relay_begin(
    window: tauri::WebviewWindow,
    request: remote_auth::BeginDesktopRelayRequest,
) -> CmdResult<remote_auth::DesktopRelayStarted> {
    let is_main = window.label() == "main";
    blocking(move || {
        anyhow::ensure!(is_main, "Remote auth relay may only be started from the main window.");
        remote_auth::begin_desktop_relay(request)
    })
    .await
}

/// Poll the desktop one-shot loopback callback listener for a validated callback.
#[tauri::command]
pub async fn agent_accounts_remote_relay_poll(relay_id: String) -> CmdResult<remote_auth::DesktopRelayPoll> {
    blocking(move || remote_auth::poll_desktop_relay(&relay_id)).await
}

/// Cancel an active desktop one-shot loopback callback listener.
#[tauri::command]
pub async fn agent_accounts_remote_relay_cancel(relay_id: String) -> CmdResult<()> {
    blocking(move || remote_auth::cancel_desktop_relay(&relay_id)).await
}

/// Opt-in Path B step 1: validate the target paired machine natively, obtain
/// native OS-dialog confirmation from the user, and mint a one-shot backend
/// confirmation handle bound to the authenticated machine's observed grant key.
#[tauri::command]
pub async fn agent_accounts_remote_grant_prepare(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    machines: tauri::State<'_, std::sync::Arc<crate::machines::Machines>>,
    request: remote_auth::PrepareEphemeralGrantRequest,
) -> CmdResult<remote_auth::PreparedEphemeralGrantConsent> {
    let is_main = window.label() == "main";
    let machines = machines.inner().clone();
    blocking(move || {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};
        anyhow::ensure!(is_main, "Ephemeral grant consent may only be prepared from the main window.");
        let paired = machines.get(request.machine_id.trim())?;
        let Some(machine) = paired else {
            anyhow::bail!("Target machine is not a verified paired machine.");
        };
        let ttl = request.ttl_seconds.unwrap_or(crate::remote::auth_relay::DEFAULT_LENT_GRANT_TTL_SECS);
        let resolved_account = request
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(super::LOCAL)
            .to_string();
        let mut bound_request = request;
        bound_request.account_id = Some(resolved_account.clone());
        let credential_scope = if bound_request.provider.trim().eq_ignore_ascii_case("codex") {
            "a short-lived Codex OAuth access token, ID token, and account ID (sealed to an isolated memory-only tmpfs home)"
        } else {
            "a short-lived Claude OAuth access token (kept strictly in memory with zero remote files)"
        };
        let confirm_label = "Lend Temporary Token";
        let outcome = app
            .dialog()
            .message(format!(
                "Lend {credential_scope} from local account \"{}\" to paired machine \"{}\" for {} minutes?\n\nRefresh tokens and permanent API keys are never sent.",
                resolved_account,
                machine.name,
                (ttl / 60).max(1),
            ))
            .title("Confirm Temporary Access Token")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                confirm_label.to_string(),
                "Cancel".to_string(),
            ))
            .blocking_show_with_result();
        let native_confirmed = matches!(outcome, MessageDialogResult::Custom(ref label) if label == confirm_label)
            || matches!(outcome, MessageDialogResult::Ok);
        remote_auth::prepare_ephemeral_grant_consent(bound_request, true, native_confirmed)
    })
    .await
}

/// Opt-in Path B step 2: revalidate paired-machine status, consume the
/// backend-bound confirmation, and mint a short-lived sealed ephemeral OAuth
/// access-token grant for a paired SSH machine's tmpfs.
#[tauri::command]
pub async fn agent_accounts_remote_grant_mint(
    window: tauri::WebviewWindow,
    machines: tauri::State<'_, std::sync::Arc<crate::machines::Machines>>,
    request: remote_auth::MintEphemeralGrantRequest,
) -> CmdResult<crate::cloud_grants::SealedGrant> {
    let is_main = window.label() == "main";
    let machines = machines.inner().clone();
    blocking(move || {
        anyhow::ensure!(is_main, "Ephemeral grant minting may only be invoked from the main window.");
        anyhow::ensure!(
            machines.get(request.machine_id.trim())?.is_some(),
            "Target machine is no longer a verified paired machine."
        );
        remote_auth::mint_ephemeral_grant(request)
    })
    .await
}

#[cfg(test)]
mod tests {
    /// A synchronous Tauri command runs on the main thread, and these reach
    /// the Keychain or run a CLI: each must be `async` and work on a blocking thread.
    #[test]
    fn no_agent_accounts_command_runs_on_the_main_thread() {
        let file = include_str!("commands.rs");
        let source = &file[..file.find("#[cfg(test)]").unwrap()];
        let commands = source.matches("#[tauri::command]").count();
        assert_eq!(commands, 20);
        assert_eq!(source.matches("#[tauri::command]\npub async fn agent_accounts_").count(), commands);
        assert_eq!(source.matches("blocking(move ||").count(), commands);
    }
}
