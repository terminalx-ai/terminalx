//! Native terminal operations against the pinned process owner. Raw output
//! subscriptions and cumulative acknowledgements use Desktop's window bridges.

use std::sync::Arc;

use anyhow::Result;
use base64::Engine as _;
use serde_json::json;

use super::client::Client;

/// Input, sizing and the lists a window shows are quick calls: a write that
/// waits on a program that stopped reading gives up after
/// [`crate::pty::INPUT_STALL`], so the owner answers well inside their timeout.
#[derive(Clone)]
pub struct Terminals(Arc<Client>);

impl Terminals {
    pub fn mobile_drivers(&self) -> Result<Vec<String>> { self.0.quick("runtime.pty.mobileDrivers", serde_json::json!({})) }

    pub fn new(client: Arc<Client>) -> Self { Self(client) }

    /// Run a saved action: the runtime decides whether it starts (PRO-363).
    pub fn action_run(&self, session: &str, action: &str, restart: bool) -> Result<crate::action_runner::RunOutcome> {
        self.0.call("runtime.pty.actionRun", json!({"sessionId": session, "actionId": action, "restart": restart}))
    }

    pub fn spawn(&self, id: &str, cwd: &str, cols: u16, rows: u16, command: Option<&str>, title: Option<&str>) -> Result<()> {
        self.spawn_with_secret(id, cwd, cols, rows, command, title, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn spawn_with_secret(
        &self,
        id: &str,
        cwd: &str,
        cols: u16,
        rows: u16,
        command: Option<&str>,
        title: Option<&str>,
        secret_handle_id: Option<&str>,
    ) -> Result<()> {
        let mut params = json!({"id":id,"cwd":cwd,"cols":cols,"rows":rows,"command":command,"title":title});
        if let Some(hid) = secret_handle_id {
            params["secretHandleId"] = json!(hid);
        }
        self.0.call("runtime.pty.spawn", params)
    }

    /// Settings can connect GitHub before there is any project or session.
    pub fn github_login(&self, id: &str, hostname: &str) -> Result<()> {
        self.0.call("runtime.pty.githubLogin", json!({"id":id,"hostname":hostname}))
    }

    /// Run an agent's install or sign-in step in setup pane `id` (PRO-152).
    pub fn agent_setup(&self, id: &str, harness: &str, step: &str, cols: u16, rows: u16) -> Result<()> {
        self.0.call("runtime.pty.agentSetup", json!({"id":id,"harness":harness,"step":step,"cols":cols,"rows":rows}))
    }

    /// The setup step running for an agent, as `{pane, step}`, or null.
    pub fn agent_setup_running(&self, harness: &str) -> Result<serde_json::Value> {
        self.0.quick("runtime.pty.agentSetupRunning", json!({"harness":harness}))
    }

    /// The tabs whose `harness` agent is running, each saying whether it
    /// started with the login new tabs get now.
    pub fn agent_login_tabs(&self, harness: &str) -> Result<serde_json::Value> {
        self.0.quick("runtime.pty.agentLoginTabs", json!({"harness":harness}))
    }

    pub fn write(&self, id: &str, bytes: &[u8]) -> Result<()> {
        self.0.quick("runtime.pty.write", json!({"id":id,"data":base64::engine::general_purpose::STANDARD.encode(bytes)}))
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<()> {
        self.0.quick("runtime.pty.resize", json!({"id":id,"cols":cols,"rows":rows}))
    }

    pub fn rename(&self, id: &str, title: &str) -> Result<()> {
        self.0.quick("runtime.pty.rename", json!({"id":id,"title":title}))
    }

    pub fn set_docked(&self, id: &str, docked: bool) -> Result<crate::pty::ShellPane> {
        self.0.quick("runtime.pty.setDocked", json!({"id":id,"docked":docked}))
    }

    pub fn kill(&self, id: &str) -> Result<()> {
        self.0.call("runtime.pty.kill", json!({"id":id}))
    }

    pub fn environment_changed(&self, id: &str) -> Result<crate::store::environment::Status> {
        self.0.quick("runtime.pty.environmentChanged", json!({"id":id}))
    }

    pub fn local_links(&self, id: &str) -> Result<serde_json::Value> {
        self.0.quick("runtime.pty.localLinks", json!({"id":id}))
    }

    pub fn environment_ready(&self, project: Option<&str>) -> Result<bool> {
        self.0.quick("runtime.pty.environmentReady", json!({"projectPath":project}))
    }

    pub fn shells(&self) -> Result<Vec<crate::pty::ShellPane>> {
        self.0.quick("runtime.pty.visibleShells", json!({}))
    }

    /// Every session's shells, tab-held ones too, as every runtime lists them.
    pub fn all_shells(&self) -> Result<Vec<crate::pty::ShellPane>> {
        self.0.quick("runtime.pty.shells", json!({}))
    }

    pub fn busy(&self, ids: &[String]) -> Result<Vec<String>> {
        self.0.quick("runtime.pty.busyMany", json!({"ids":ids}))
    }

    pub fn stats(&self) -> Result<crate::pty::TerminalStats> {
        self.0.quick("runtime.pty.stats", json!({}))
    }
}
