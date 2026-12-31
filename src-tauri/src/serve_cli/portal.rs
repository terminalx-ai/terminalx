//! Authenticated headless HTTP portal for `terminalx-serve`:
//!
//! - `GET /setup` and `GET /api/setup/status`: live runtime readiness snapshot
//!   returned as a plain-word Markdown checklist (`Accept: text/markdown`,
//!   `curl` User-Agent, or `?format=md`) or structured JSON (`Accept:
//!   application/json` or `?format=json`). Zero secrets or credentials are
//!   ever included in responses.
//! - `GET /board` (behind `#[cfg(feature = "local-ui")]`): read-only,
//!   mobile-friendly Den Light/Dark HTML page listing active agent teams,
//!   member states, live overview tasks, recent board messages, and bots with
//!   strict HTML escaping and zero external dependencies.
//!
//! Every route fails closed to `401 Unauthorized` unless the caller supplies a
//! matching `Authorization: Bearer <token>` header verified in constant time.
//! The server never listens unless explicitly enabled with `--portal-listen`
//! (or `TERMINALX_SERVE_PORTAL_LISTEN`), and refuses non-loopback binds
//! unless `--portal-allow-remote` is also set.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{bail, Context, Result};
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde::Serialize;
use serde_json::json;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use crate::swarm_board::SwarmManager;
#[cfg(feature = "local-ui")]
use crate::swarm_board::{
    SwarmMember, SwarmMemberState, SwarmOverviewProgress, SwarmOverviewTask, SwarmPlanTaskStatus,
    SwarmSnapshot,
};

/// Optional environment variable specifying the HTTP portal bind address.
pub const PORTAL_LISTEN_ENV: &str = "TERMINALX_SERVE_PORTAL_LISTEN";
/// Optional environment variable overriding the runtime control token for portal Bearer auth.
pub const PORTAL_TOKEN_ENV: &str = "TERMINALX_PORTAL_TOKEN";
/// Minimum length for an explicitly configured portal Bearer token.
const MIN_TOKEN_LEN: usize = 16;
/// Maximum recent board messages shown per team in `/board`.
#[cfg(feature = "local-ui")]
const BOARD_RECENT_MESSAGES: usize = 25;

/// Configuration for the opt-in headless HTTP portal.
#[derive(Clone)]
pub struct PortalConfig {
    pub listen: SocketAddr,
    pub allow_remote: bool,
    pub token: Zeroizing<String>,
    pub data_dir: PathBuf,
}

impl std::fmt::Debug for PortalConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PortalConfig")
            .field("listen", &self.listen)
            .field("allow_remote", &self.allow_remote)
            .field("token", &"[redacted]")
            .field("data_dir", &self.data_dir)
            .finish()
    }
}

impl PortalConfig {
    /// Enforce loopback binding unless `--portal-allow-remote` was passed, and
    /// refuse empty or short bearer tokens.
    pub fn validate(&self) -> Result<()> {
        if !self.listen.ip().is_loopback() && !self.allow_remote {
            bail!(
                "refusing to bind the HTTP portal to non-loopback address {} without --portal-allow-remote",
                self.listen
            );
        }
        if self.token.trim().len() < MIN_TOKEN_LEN {
            bail!("portal Bearer token must be at least {MIN_TOKEN_LEN} characters");
        }
        Ok(())
    }
}

/// Resolve the Bearer token for the portal: explicit `TERMINALX_PORTAL_TOKEN`
/// when set, otherwise the runtime's own control token (`run/control.token`).
pub fn resolve_portal_token(control_token: &str) -> Result<Zeroizing<String>> {
    if let Ok(raw) = std::env::var(PORTAL_TOKEN_ENV) {
        let trimmed = raw.trim().to_string();
        if trimmed.len() < MIN_TOKEN_LEN {
            bail!("{PORTAL_TOKEN_ENV} must be at least {MIN_TOKEN_LEN} non-whitespace characters");
        }
        return Ok(Zeroizing::new(trimmed));
    }
    let trimmed = control_token.trim().to_string();
    if trimmed.len() < MIN_TOKEN_LEN {
        bail!("runtime control token is missing or shorter than {MIN_TOKEN_LEN} characters");
    }
    Ok(Zeroizing::new(trimmed))
}

/// Handle for a running HTTP portal listener, stopped on runtime shutdown.
pub struct RunningPortal {
    pub addr: SocketAddr,
    pub url: String,
    shutdown: CancellationToken,
}

impl RunningPortal {
    pub fn shutdown(&self) {
        self.shutdown.cancel();
    }
}

#[derive(Clone)]
struct PortalState {
    token: Arc<Zeroizing<String>>,
    data_dir: PathBuf,
    swarms: Arc<SwarmManager>,
}

/// Bind and spawn the authenticated headless HTTP portal on the current Tokio runtime.
pub async fn start(config: PortalConfig, swarms: Arc<SwarmManager>) -> Result<RunningPortal> {
    config.validate()?;
    let listener = TcpListener::bind(config.listen)
        .await
        .with_context(|| format!("bind HTTP portal on {}", config.listen))?;
    let addr = listener.local_addr().context("read bound portal address")?;
    let url = format!("http://{addr}");
    let shutdown = CancellationToken::new();
    let state = PortalState {
        token: Arc::new(config.token),
        data_dir: config.data_dir,
        swarms,
    };
    let router = build_router(state);
    let stop = shutdown.clone();
    tokio::spawn(async move {
        let server = axum::serve(listener, router).with_graceful_shutdown(async move {
            stop.cancelled().await;
        });
        if let Err(error) = server.await {
            log::error!("headless HTTP portal stopped with error: {error}");
        }
    });
    log::info!("headless HTTP portal listening on {url}");
    Ok(RunningPortal { addr, url, shutdown })
}

fn build_router(state: PortalState) -> Router {
    let router = Router::new()
        .route("/", get(handle_root))
        .route("/setup", get(handle_setup))
        .route("/api/setup/status", get(handle_setup_api));

    #[cfg(feature = "local-ui")]
    let router = router
        .route("/board", get(handle_board_html))
        .route("/api/board", get(handle_board_api));

    router
        .fallback(handle_not_found)
        .layer(middleware::from_fn_with_state(state.clone(), require_bearer_auth))
        .with_state(state)
}

async fn handle_not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        [(header::CONTENT_TYPE, "application/json")],
        json!({ "error": "not_found", "message": "Route not found." }).to_string(),
    )
        .into_response()
}

/// Fail closed on every request unless a constant-time matching Bearer token is present.
async fn require_bearer_auth(
    State(state): State<PortalState>,
    request: Request,
    next: Next,
) -> Response {
    let bearer = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|raw| raw.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or_default();

    if !crate::hooks::token_matches(state.token.as_str(), bearer) {
        return unauthorized_response();
    }

    let mut response = next.run(request).await;
    apply_security_headers(response.headers_mut());
    response
}

fn unauthorized_response() -> Response {
    let body = json!({
        "error": "unauthorized",
        "message": "Missing or invalid Bearer token.",
    })
    .to_string();
    let mut response = (
        StatusCode::UNAUTHORIZED,
        [(header::CONTENT_TYPE, "application/json")],
        body,
    )
        .into_response();
    response.headers_mut().insert(
        header::WWW_AUTHENTICATE,
        HeaderValue::from_static("Bearer realm=\"terminalx-serve\""),
    );
    apply_security_headers(response.headers_mut());
    response
}

fn apply_security_headers(headers: &mut HeaderMap) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ResponseFormat {
    Markdown,
    Json,
}

fn query_param<'a>(uri: &'a Uri, name: &str) -> Option<&'a str> {
    let query = uri.query()?;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if key == name {
            return Some(value);
        }
    }
    None
}

/// Choose Markdown or JSON from `?format=`, `Accept`, `User-Agent`, and route default.
fn negotiate_format(
    uri: &Uri,
    headers: &HeaderMap,
    default: ResponseFormat,
) -> std::result::Result<ResponseFormat, String> {
    if let Some(raw) = query_param(uri, "format") {
        let lower = raw.trim().to_ascii_lowercase();
        return match lower.as_str() {
            "md" | "markdown" => Ok(ResponseFormat::Markdown),
            "json" => Ok(ResponseFormat::Json),
            other => Err(format!(
                "Unsupported format '{other}'. Use format=md or format=json."
            )),
        };
    }

    if let Some(accept) = headers
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
    {
        let lower = accept.to_ascii_lowercase();
        if lower.contains("text/markdown") {
            return Ok(ResponseFormat::Markdown);
        }
        if lower.contains("application/json") {
            return Ok(ResponseFormat::Json);
        }
    }

    if let Some(user_agent) = headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
    {
        if user_agent.to_ascii_lowercase().contains("curl") {
            return Ok(ResponseFormat::Markdown);
        }
    }

    Ok(default)
}

async fn handle_root() -> Response {
    #[cfg(feature = "local-ui")]
    let routes = json!({
        "setup": "/setup",
        "setupApi": "/api/setup/status",
        "board": "/board",
        "boardApi": "/api/board",
    });
    #[cfg(not(feature = "local-ui"))]
    let routes = json!({
        "setup": "/setup",
        "setupApi": "/api/setup/status",
    });
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        json!({
            "server": "terminalx-serve",
            "version": env!("CARGO_PKG_VERSION"),
            "routes": routes,
        })
        .to_string(),
    )
        .into_response()
}

async fn handle_setup(
    State(state): State<PortalState>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    serve_setup(state, uri, headers, ResponseFormat::Markdown).await
}

async fn handle_setup_api(
    State(state): State<PortalState>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    serve_setup(state, uri, headers, ResponseFormat::Json).await
}

async fn serve_setup(
    state: PortalState,
    uri: Uri,
    headers: HeaderMap,
    default: ResponseFormat,
) -> Response {
    let format = match negotiate_format(&uri, &headers, default) {
        Ok(format) => format,
        Err(message) => {
            return (
                StatusCode::BAD_REQUEST,
                [(header::CONTENT_TYPE, "application/json")],
                json!({ "error": "invalid_format", "message": message }).to_string(),
            )
                .into_response();
        }
    };

    let data_dir = state.data_dir.clone();
    let swarms = state.swarms.clone();
    let status = match tokio::task::spawn_blocking(move || collect_setup_status(&data_dir, &swarms))
        .await
    {
        Ok(status) => status,
        Err(error) => {
            log::error!("collect setup readiness failed: {error}");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                [(header::CONTENT_TYPE, "application/json")],
                json!({
                    "error": "readiness_unavailable",
                    "message": "Could not inspect server readiness right now. Try again in a moment.",
                })
                .to_string(),
            )
                .into_response();
        }
    };

    let mut response = match format {
        ResponseFormat::Markdown => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
            render_setup_markdown(&status),
        )
            .into_response(),
        ResponseFormat::Json => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json")],
            serde_json::to_string(&status).unwrap_or_else(|_| "{}".into()),
        )
            .into_response(),
    };
    response
        .headers_mut()
        .insert(header::VARY, HeaderValue::from_static("Accept, User-Agent"));
    response
}

// ---------------------------------------------------------------------------
// Setup Readiness Snapshot (never contains secrets, tokens, or account PII)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupStatus {
    pub ready: bool,
    pub version: String,
    pub auth: AuthReadiness,
    pub github: GitHubReadiness,
    pub projects: ProjectsReadiness,
    pub agents: AgentsReadiness,
    pub bots: BotsReadiness,
    pub swarms: SwarmsReadiness,
    pub steps: Vec<SetupStep>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthReadiness {
    pub signed_in: bool,
    pub hosting_enabled: bool,
    pub listen_mode: String,
    pub listen_label: String,
    pub allow_public: bool,
    pub paired_computers: usize,
    pub paired_phones: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubReadiness {
    pub ready: bool,
    pub state: String,
    pub hostname: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectItem {
    pub name: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsReadiness {
    pub ready: bool,
    pub count: usize,
    pub items: Vec<ProjectItem>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentItem {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentsReadiness {
    pub ready: bool,
    pub available_count: usize,
    pub available: Vec<AgentItem>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotSummary {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub role_title: String,
    pub harness: String,
    pub paused: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotsReadiness {
    pub enabled: bool,
    pub total: usize,
    pub active_count: usize,
    pub paused_count: usize,
    pub items: Vec<BotSummary>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmBrief {
    pub swarm_id: String,
    pub title: String,
    pub goal: String,
    pub worker_count: usize,
    pub active_worker_count: usize,
    pub message_count: usize,
    pub latest_seq: u64,
    pub updated_at: String,
    pub active: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmsReadiness {
    pub total: usize,
    pub active_count: usize,
    pub items: Vec<SwarmBrief>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupStep {
    pub id: String,
    pub title: String,
    pub done: bool,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

fn collect_setup_status(data_dir: &std::path::Path, swarm_manager: &SwarmManager) -> SetupStatus {
    let settings = crate::store::settings::load();
    let plan = crate::listen::Plan::of(&settings.machines);
    let signed_in = matches!(crate::machine_account::load(data_dir), Ok(Some(_)));
    let paired_computers = crate::machine_host::registry::Registry::in_data_dir(data_dir)
        .list()
        .map(|list| list.len())
        .unwrap_or(0);
    let paired_phones = crate::phone::registry::list_in(data_dir)
        .map(|list| {
            list.into_iter()
                .filter(|device| {
                    device.last_seen_at.is_some()
                        && device.scope != crate::local_runtime::mobile::model::DeviceScope::Session
                })
                .count()
        })
        .unwrap_or(0);
    let effective_listen = if !plan.chosen && !settings.machines.allow_operating {
        crate::listen::Listen::Relay
    } else {
        plan.choice
    };
    let auth = AuthReadiness {
        signed_in,
        hosting_enabled: settings.machines.allow_operating,
        listen_mode: effective_listen.word().to_string(),
        listen_label: effective_listen.label().to_string(),
        allow_public: plan.allow_public,
        paired_computers,
        paired_phones,
    };

    let gh_status = crate::github::connection_status(None);
    let github = GitHubReadiness {
        ready: gh_status.state == "connected",
        state: gh_status.state.to_string(),
        hostname: gh_status.hostname,
    };

    let project_items: Vec<ProjectItem> = crate::store::projects::list()
        .map(|(projects, _)| {
            projects
                .into_iter()
                .filter(|project| !project.archived)
                .map(|project| ProjectItem {
                    name: project.name,
                    path: project.path,
                })
                .collect()
        })
        .unwrap_or_default();
    let projects = ProjectsReadiness {
        ready: !project_items.is_empty(),
        count: project_items.len(),
        items: project_items,
    };

    let available_agents: Vec<AgentItem> = crate::harness::offered()
        .into_iter()
        .filter(|harness| harness.available)
        .map(|harness| AgentItem {
            id: harness.id,
            name: harness.name,
        })
        .collect();
    let agents = AgentsReadiness {
        ready: !available_agents.is_empty(),
        available_count: available_agents.len(),
        available: available_agents,
    };

    let bots_enabled = crate::bots::enabled();
    let bot_items: Vec<BotSummary> = crate::bots::listing()
        .map(|list| list.bots)
        .unwrap_or_default()
        .into_iter()
        .map(|bot| BotSummary {
            id: bot.id,
            name: bot.name,
            slug: bot.slug,
            role_title: bot.role_title,
            harness: bot.harness,
            paused: bot.paused.is_some(),
        })
        .collect();
    let paused_count = bot_items.iter().filter(|bot| bot.paused).count();
    let active_bot_count = bot_items.len().saturating_sub(paused_count);
    let bots = BotsReadiness {
        enabled: bots_enabled,
        total: bot_items.len(),
        active_count: active_bot_count,
        paused_count,
        items: bot_items,
    };

    let swarm_items: Vec<SwarmBrief> = swarm_manager
        .list_swarms()
        .into_iter()
        .map(|summary| SwarmBrief {
            active: summary.superseded_by.is_none(),
            swarm_id: summary.swarm_id,
            title: summary.title,
            goal: summary.goal,
            worker_count: summary.worker_count,
            active_worker_count: summary.active_worker_count,
            message_count: summary.message_count,
            latest_seq: summary.latest_seq,
            updated_at: summary.updated_at,
        })
        .collect();
    let active_swarm_count = swarm_items.iter().filter(|swarm| swarm.active).count();
    let swarms = SwarmsReadiness {
        total: swarm_items.len(),
        active_count: active_swarm_count,
        items: swarm_items,
    };

    let paired_total = auth.paired_computers + auth.paired_phones;
    let steps = vec![
        SetupStep {
            id: "account".into(),
            title: "Sign in to TerminalX".into(),
            done: auth.signed_in,
            summary: if auth.signed_in {
                "Signed in for relay access.".into()
            } else {
                "Not signed in yet.".into()
            },
            command: (!auth.signed_in).then(|| "terminalx-serve login".into()),
        },
        SetupStep {
            id: "pairing".into(),
            title: "Pair a computer or phone".into(),
            done: paired_total > 0,
            summary: if paired_total > 0 {
                format!(
                    "{} paired computer(s), {} paired phone(s).",
                    auth.paired_computers, auth.paired_phones
                )
            } else {
                "No paired computers or phones yet.".into()
            },
            command: (paired_total == 0).then(|| "terminalx-serve pair".into()),
        },
        SetupStep {
            id: "projects".into(),
            title: "Add a project".into(),
            done: projects.ready,
            summary: if projects.ready {
                let names: Vec<&str> = projects
                    .items
                    .iter()
                    .take(5)
                    .map(|p| p.name.as_str())
                    .collect();
                format!("{} project(s) registered ({}).", projects.count, names.join(", "))
            } else {
                "No projects added yet.".into()
            },
            command: (!projects.ready).then(|| "terminalx-serve projects add <folder>".into()),
        },
        SetupStep {
            id: "agents".into(),
            title: "Install a coding agent".into(),
            done: agents.ready,
            summary: if agents.ready {
                let names: Vec<&str> = agents
                    .available
                    .iter()
                    .take(5)
                    .map(|a| a.name.as_str())
                    .collect();
                format!(
                    "{} agent(s) available ({}).",
                    agents.available_count,
                    names.join(", ")
                )
            } else {
                "No supported coding agent CLI found on PATH.".into()
            },
            command: (!agents.ready)
                .then(|| "curl -fsSL https://claude.ai/install.sh | bash".into()),
        },
        SetupStep {
            id: "github".into(),
            title: "Sign in to GitHub CLI".into(),
            done: github.ready,
            summary: match github.state.as_str() {
                "connected" => format!("Signed in to {}.", github.hostname),
                "missing" => "GitHub CLI (`gh`) is not installed.".into(),
                "signed_out" => format!("GitHub CLI is not signed in to {}.", github.hostname),
                _ => format!("GitHub CLI could not reach {}.", github.hostname),
            },
            command: (!github.ready).then(|| "gh auth login && gh auth setup-git".into()),
        },
    ];

    let ready = (auth.signed_in || paired_total > 0) && projects.ready && agents.ready;

    SetupStatus {
        ready,
        version: env!("CARGO_PKG_VERSION").to_string(),
        auth,
        github,
        projects,
        agents,
        bots,
        swarms,
        steps,
    }
}

/// Render [`SetupStatus`] as a plain-word Markdown checklist for agents and CLIs.
pub fn render_setup_markdown(status: &SetupStatus) -> String {
    let mut out = String::new();
    out.push_str("# Set up TerminalX\n\n");
    out.push_str(&format!("Server version: {}\n", status.version));
    out.push_str(&format!(
        "Overall status: {}\n\n",
        if status.ready { "Ready" } else { "Needs setup" }
    ));

    out.push_str("## Setup checklist\n\n");
    for step in &status.steps {
        let mark = if step.done { "x" } else { " " };
        match &step.command {
            Some(cmd) if !step.done => {
                out.push_str(&format!(
                    "- [{mark}] {} — {} Run `{cmd}`.\n",
                    step.title, step.summary
                ));
            }
            _ => {
                out.push_str(&format!("- [{mark}] {} — {}\n", step.title, step.summary));
            }
        }
    }

    out.push_str("\n## Runtime summary\n\n");
    if status.auth.hosting_enabled {
        out.push_str(&format!("- Hosting: {} (enabled)\n", status.auth.listen_label));
    } else {
        out.push_str("- Hosting: Off (nothing listens while hosting is off)\n");
    }
    out.push_str(&format!(
        "- Paired devices: {} computer(s), {} phone(s)\n",
        status.auth.paired_computers, status.auth.paired_phones
    ));
    if status.projects.items.is_empty() {
        out.push_str("- Projects: none registered\n");
    } else {
        let names: Vec<&str> = status
            .projects
            .items
            .iter()
            .map(|p| p.name.as_str())
            .collect();
        out.push_str(&format!("- Projects: {}\n", names.join(", ")));
    }
    if status.agents.available.is_empty() {
        out.push_str("- Agents: none installed\n");
    } else {
        let names: Vec<&str> = status
            .agents
            .available
            .iter()
            .map(|a| a.name.as_str())
            .collect();
        out.push_str(&format!("- Agents: {}\n", names.join(", ")));
    }
    out.push_str(&format!(
        "- Bots: {} active, {} paused ({})\n",
        status.bots.active_count,
        status.bots.paused_count,
        if status.bots.enabled { "enabled" } else { "off" }
    ));
    out.push_str(&format!(
        "- Agent teams: {} active ({} total)\n",
        status.swarms.active_count, status.swarms.total
    ));

    if !status.swarms.items.is_empty() {
        out.push_str("\n## Active agent teams\n\n");
        for swarm in status.swarms.items.iter().filter(|s| s.active) {
            let title = if swarm.title.trim().is_empty() {
                swarm.swarm_id.as_str()
            } else {
                swarm.title.as_str()
            };
            out.push_str(&format!(
                "- `{}` — {} ({} active agent(s), {} message(s))\n",
                swarm.swarm_id, title, swarm.active_worker_count, swarm.message_count
            ));
        }
    }

    out
}

// ---------------------------------------------------------------------------
// Authenticated `/board` HTML view (`local-ui` feature only)
// ---------------------------------------------------------------------------

#[cfg(feature = "local-ui")]
async fn handle_board_html(State(state): State<PortalState>) -> Response {
    let swarms = state.swarms.clone();
    let rendered = tokio::task::spawn_blocking(move || {
        let snapshots = collect_active_swarm_snapshots(&swarms);
        let bots = collect_bots_for_board();
        render_board_html(&snapshots, &bots)
    })
    .await;

    match rendered {
        Ok(html) => {
            let mut response = (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                html,
            )
                .into_response();
            response.headers_mut().insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static(
                    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
                ),
            );
            response
        }
        Err(error) => {
            log::error!("render board HTML failed: {error}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                "Could not load the team board right now. Reload the page to try again.",
            )
                .into_response()
        }
    }
}

#[cfg(feature = "local-ui")]
async fn handle_board_api(State(state): State<PortalState>) -> Response {
    let swarms = state.swarms.clone();
    let payload = tokio::task::spawn_blocking(move || {
        let snapshots = collect_active_swarm_snapshots(&swarms);
        let bots = collect_bots_for_board();
        json!({
            "version": env!("CARGO_PKG_VERSION"),
            "teams": snapshots,
            "bots": bots,
        })
        .to_string()
    })
    .await;

    match payload {
        Ok(body) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json")],
            body,
        )
            .into_response(),
        Err(error) => {
            log::error!("collect board JSON failed: {error}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                [(header::CONTENT_TYPE, "application/json")],
                json!({
                    "error": "board_unavailable",
                    "message": "Could not load the team board right now.",
                })
                .to_string(),
            )
                .into_response()
        }
    }
}

#[cfg(feature = "local-ui")]
fn collect_active_swarm_snapshots(swarms: &SwarmManager) -> Vec<SwarmSnapshot> {
    swarms
        .list_swarms()
        .into_iter()
        .filter(|summary| summary.superseded_by.is_none())
        // Only the newest messages are shown, so no more of a long board is copied.
        .filter_map(|summary| swarms.get_swarm_page(&summary.swarm_id, None, 512 * 1024).ok())
        .collect()
}

#[cfg(feature = "local-ui")]
fn collect_bots_for_board() -> Vec<BotSummary> {
    crate::bots::listing()
        .map(|list| list.bots)
        .unwrap_or_default()
        .into_iter()
        .map(|bot| BotSummary {
            id: bot.id,
            name: bot.name,
            slug: bot.slug,
            role_title: bot.role_title,
            harness: bot.harness,
            paused: bot.paused.is_some(),
        })
        .collect()
}

/// Escape every HTML-significant character so untrusted text can never inject markup or attributes.
#[cfg(any(feature = "local-ui", test))]
pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            other => out.push(other),
        }
    }
    out
}

#[cfg(feature = "local-ui")]
fn state_word(tone: &str, label: &str) -> String {
    format!(
        "<span class=\"state state-{tone}\"><span class=\"dot\" aria-hidden=\"true\"></span>{}</span>",
        escape_html(label)
    )
}

#[cfg(feature = "local-ui")]
fn member_state_word(state: SwarmMemberState) -> String {
    match state {
        SwarmMemberState::Working => state_word("working", "Working"),
        SwarmMemberState::Waiting => state_word("waiting", "Waiting"),
        SwarmMemberState::Blocked => state_word("waiting", "Blocked"),
        SwarmMemberState::Stopped => state_word("failed", "Stopped"),
        SwarmMemberState::Done => state_word("done", "Done"),
        SwarmMemberState::Killed => state_word("muted", "Removed"),
    }
}

#[cfg(feature = "local-ui")]
fn task_state_word(state: Option<&str>) -> String {
    match state.unwrap_or("queued").trim().to_ascii_lowercase().as_str() {
        "active" | "in_progress" | "inprogress" => state_word("working", "Active"),
        "needs_you" => state_word("waiting", "Needs you"),
        "review" => state_word("waiting", "Review"),
        "blocked" => state_word("waiting", "Blocked"),
        "done" => state_word("done", "Done"),
        "failed" => state_word("failed", "Failed"),
        "skipped" => state_word("muted", "Skipped"),
        _ => state_word("muted", "Queued"),
    }
}

#[cfg(feature = "local-ui")]
fn plan_task_state_str(status: SwarmPlanTaskStatus) -> &'static str {
    match status {
        SwarmPlanTaskStatus::Pending => "queued",
        SwarmPlanTaskStatus::InProgress => "active",
        SwarmPlanTaskStatus::Done => "done",
        SwarmPlanTaskStatus::Blocked => "blocked",
        SwarmPlanTaskStatus::Skipped => "skipped",
    }
}

#[cfg(feature = "local-ui")]
fn display_member_role(member: &SwarmMember) -> String {
    if member.name.eq_ignore_ascii_case("coordinator")
        || member.role.eq_ignore_ascii_case("coordinator")
    {
        "Main agent".to_string()
    } else if member.role.trim().is_empty() {
        "Agent".to_string()
    } else {
        member.role.clone()
    }
}

#[cfg(feature = "local-ui")]
fn render_overview_task_row(task: &SwarmOverviewTask) -> String {
    let mut meta_parts = Vec::new();
    if !task.owners.is_empty() {
        let owners = task
            .owners
            .iter()
            .map(|owner| format!("<code>@{}</code>", escape_html(owner)))
            .collect::<Vec<_>>()
            .join(", ");
        meta_parts.push(owners);
    }
    if let Some(SwarmOverviewProgress { done, total }) = &task.progress {
        meta_parts.push(format!("<code>{done}/{total}</code>"));
    }
    if let Some(note) = task.note.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        meta_parts.push(escape_html(note));
    }
    let meta = if meta_parts.is_empty() {
        String::new()
    } else {
        format!("<div class=\"sub\">{}</div>", meta_parts.join(" · "))
    };
    format!(
        "<li class=\"row\"><div class=\"row-main\"><div class=\"row-title\">{}</div>{meta}</div><div class=\"row-end\">{}</div></li>",
        escape_html(&task.title),
        task_state_word(task.state.as_deref())
    )
}

#[cfg(feature = "local-ui")]
fn render_swarm_section(snapshot: &SwarmSnapshot) -> String {
    let mut out = String::new();
    let title = if snapshot.title.trim().is_empty() {
        snapshot.swarm_id.as_str()
    } else {
        snapshot.title.as_str()
    };

    out.push_str("<section class=\"team\">");
    out.push_str("<header class=\"team-header\">");
    out.push_str(&format!(
        "<div class=\"team-title-row\"><h2>{}</h2><span class=\"meta\"><code>{}</code></span></div>",
        escape_html(title),
        escape_html(&snapshot.swarm_id)
    ));
    if !snapshot.goal.trim().is_empty() {
        out.push_str(&format!(
            "<p class=\"sub\">{}</p>",
            escape_html(&snapshot.goal)
        ));
    }
    if let Some(published) = &snapshot.overview {
        if let Some(goal) = &published.overview.goal {
            if !goal.title.trim().is_empty() {
                out.push_str(&format!(
                    "<p class=\"overview-goal\"><strong>{}</strong>",
                    escape_html(&goal.title)
                ));
                if let Some(line) = goal.line.as_deref().map(str::trim).filter(|l| !l.is_empty()) {
                    out.push_str(&format!(" — {}", escape_html(line)));
                }
                out.push_str("</p>");
            }
        }
    }
    if !snapshot.updated_at.trim().is_empty() {
        out.push_str(&format!(
            "<div class=\"meta\">Updated {}</div>",
            escape_html(&snapshot.updated_at)
        ));
    }
    out.push_str("</header>");

    // Overview tasks (prefer structured published overview; fall back to plan tasks if non-empty).
    if let Some(published) = &snapshot.overview {
        if !published.overview.tasks.is_empty() {
            out.push_str("<div class=\"subsection\"><h3>Tasks</h3>");
            if published.overview.threads.is_empty() {
                out.push_str("<ul class=\"rows\">");
                for task in &published.overview.tasks {
                    out.push_str(&render_overview_task_row(task));
                }
                out.push_str("</ul>");
            } else {
                let mut rendered_ids = std::collections::HashSet::new();
                for thread in &published.overview.threads {
                    out.push_str(&format!(
                        "<div class=\"thread-head\"><span>{}</span>",
                        escape_html(&thread.title)
                    ));
                    if let Some(goal) = thread
                        .goal
                        .as_deref()
                        .map(str::trim)
                        .filter(|g| !g.is_empty())
                    {
                        out.push_str(&format!(" <span class=\"meta\">{}</span>", escape_html(goal)));
                    }
                    out.push_str("</div><ul class=\"rows\">");
                    for tid in &thread.tasks {
                        if let Some(task) = published.overview.tasks.iter().find(|t| &t.id == tid) {
                            rendered_ids.insert(task.id.as_str());
                            out.push_str(&render_overview_task_row(task));
                        }
                    }
                    out.push_str("</ul>");
                }
                let ungrouped: Vec<&SwarmOverviewTask> = published
                    .overview
                    .tasks
                    .iter()
                    .filter(|task| !rendered_ids.contains(task.id.as_str()))
                    .collect();
                if !ungrouped.is_empty() {
                    out.push_str("<ul class=\"rows\">");
                    for task in ungrouped {
                        out.push_str(&render_overview_task_row(task));
                    }
                    out.push_str("</ul>");
                }
            }
            out.push_str("</div>");
        }
    } else if !snapshot.tasks.is_empty() {
        out.push_str("<div class=\"subsection\"><h3>Tasks</h3><ul class=\"rows\">");
        for task in &snapshot.tasks {
            let owner = task
                .owner
                .as_deref()
                .map(str::trim)
                .filter(|o| !o.is_empty())
                .map(|o| format!("<div class=\"sub\"><code>@{}</code></div>", escape_html(o)))
                .unwrap_or_default();
            out.push_str(&format!(
                "<li class=\"row\"><div class=\"row-main\"><div class=\"row-title\">{}</div>{owner}</div><div class=\"row-end\">{}</div></li>",
                escape_html(&task.title),
                task_state_word(Some(plan_task_state_str(task.status)))
            ));
        }
        out.push_str("</ul></div>");
    }

    // Team members (live members first).
    let live_members: Vec<&SwarmMember> = snapshot
        .workers
        .iter()
        .filter(|member| member.is_live())
        .collect();
    if !live_members.is_empty() {
        out.push_str("<div class=\"subsection\"><h3>Members</h3><ul class=\"rows\">");
        for member in live_members {
            let mut details = vec![escape_html(&display_member_role(member))];
            let model = member.effective_model();
            if !model.is_empty() {
                details.push(format!("<code>{}</code>", escape_html(model)));
            }
            if let Some(agent) = member
                .agent
                .as_deref()
                .map(str::trim)
                .filter(|a| !a.is_empty())
            {
                details.push(escape_html(agent));
            }
            if !member.owned_slice.trim().is_empty() {
                details.push(format!("<code>{}</code>", escape_html(&member.owned_slice)));
            }
            out.push_str(&format!(
                "<li class=\"row\"><div class=\"row-main\"><div class=\"row-title\"><code>@{}</code></div><div class=\"sub\">{}</div></div><div class=\"row-end\">{}</div></li>",
                escape_html(&member.name),
                details.join(" · "),
                member_state_word(member.state)
            ));
        }
        out.push_str("</ul></div>");
    }

    // Recent board messages (non-control).
    let visible_messages: Vec<_> = snapshot
        .messages
        .iter()
        .filter(|msg| !msg.is_control)
        .collect();
    if !visible_messages.is_empty() {
        let start = visible_messages.len().saturating_sub(BOARD_RECENT_MESSAGES);
        out.push_str("<div class=\"subsection\"><h3>Recent messages</h3><ul class=\"rows\">");
        for msg in visible_messages[start..].iter().rev() {
            let mut head = format!(
                "<code>#{}</code> <code>@{}</code>",
                msg.seq,
                escape_html(&msg.sender)
            );
            if let Some(channel) = msg
                .channel
                .as_deref()
                .map(str::trim)
                .filter(|c| !c.is_empty())
            {
                head.push_str(&format!(" · <code>#{}</code>", escape_html(channel)));
            }
            out.push_str(&format!(
                "<li class=\"row msg-row\"><div class=\"row-main\"><div class=\"msg-head\">{head} <span class=\"meta\">{}</span></div><div class=\"msg-body\">{}</div></div></li>",
                escape_html(&msg.created_at),
                escape_html(&msg.text)
            ));
        }
        out.push_str("</ul></div>");
    }

    out.push_str("</section>");
    out
}

#[cfg(feature = "local-ui")]
const BOARD_CSS: &str = r#"
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #111111;
  --muted: #595959;
  --line: rgba(0, 0, 0, 0.12);
  --blue: #2563eb;
  --amber: #d97706;
  --green: #16a34a;
  --red: #dc2626;
  --gray: #6b7280;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #000000;
    --fg: #f5f5f5;
    --muted: #a3a3a3;
    --line: rgba(255, 255, 255, 0.16);
    --blue: #60a5fa;
    --amber: #fbbf24;
    --green: #4ade80;
    --red: #f87171;
    --gray: #9ca3af;
  }
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  font-size: 14px;
  line-height: 1.5;
}
main {
  max-width: 920px;
  margin: 0 auto;
  padding: 24px 16px 48px;
}
.page-header {
  padding-bottom: 16px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 24px;
}
h1 {
  margin: 0 0 4px;
  font-size: 24px;
  line-height: 1.25;
  font-weight: 600;
}
h2 {
  margin: 0;
  font-size: 18px;
  line-height: 1.3;
  font-weight: 600;
}
h3 {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
p { margin: 4px 0; }
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.sub, .meta {
  font-size: 12px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.team {
  padding-bottom: 24px;
  margin-bottom: 24px;
  border-bottom: 1px solid var(--line);
}
.team-header {
  margin-bottom: 16px;
}
.team-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.overview-goal {
  font-size: 14px;
  margin-top: 6px;
}
.subsection {
  margin-top: 16px;
}
.thread-head {
  font-size: 12px;
  font-weight: 600;
  margin: 10px 0 4px;
}
.rows {
  list-style: none;
  margin: 0;
  padding: 0;
  border-top: 1px solid var(--line);
}
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 10px 0;
  border-bottom: 1px solid var(--line);
}
.row-main {
  flex: 1 1 240px;
  min-width: 0;
}
.row-title {
  font-size: 14px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.row-end {
  flex: 0 0 auto;
  white-space: nowrap;
}
.msg-head {
  font-size: 12px;
  margin-bottom: 4px;
}
.msg-body {
  font-size: 14px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
  background: currentColor;
}
.state-working { color: var(--blue); }
.state-waiting { color: var(--amber); }
.state-done { color: var(--green); }
.state-failed { color: var(--red); }
.state-muted { color: var(--gray); }
.blank {
  padding: 32px 0;
}
"#;

/// Render the read-only Den Light/Dark HTML page for `/board`.
#[cfg(feature = "local-ui")]
pub fn render_board_html(snapshots: &[SwarmSnapshot], bots: &[BotSummary]) -> String {
    let mut body = String::new();
    body.push_str(
        "<header class=\"page-header\"><h1>Agent teams</h1><p class=\"sub\">Active teams, member states, overview tasks, and recent messages on this server.</p></header>",
    );

    if snapshots.is_empty() && bots.is_empty() {
        body.push_str(
            "<section class=\"blank\"><h2>No active teams yet</h2><p class=\"sub\">When an agent team starts on this server, its tasks, member states, and messages appear here.</p><p class=\"sub\">Check server setup with <code>GET /setup</code>.</p></section>",
        );
    } else {
        for snapshot in snapshots {
            body.push_str(&render_swarm_section(snapshot));
        }

        if !bots.is_empty() {
            body.push_str("<section class=\"team\"><h2>Bots</h2><div class=\"subsection\"><ul class=\"rows\">");
            for bot in bots {
                let mut sub = Vec::new();
                if !bot.role_title.trim().is_empty() {
                    sub.push(escape_html(&bot.role_title));
                }
                if !bot.harness.trim().is_empty() {
                    sub.push(format!("<code>{}</code>", escape_html(&bot.harness)));
                }
                let state = if bot.paused {
                    state_word("waiting", "Paused")
                } else {
                    state_word("working", "Active")
                };
                body.push_str(&format!(
                    "<li class=\"row\"><div class=\"row-main\"><div class=\"row-title\">{}</div><div class=\"sub\">{}</div></div><div class=\"row-end\">{state}</div></li>",
                    escape_html(&bot.name),
                    sub.join(" · ")
                ));
            }
            body.push_str("</ul></div></section>");
        }
    }

    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Agent teams — TerminalX</title><style>{BOARD_CSS}</style></head><body><main>{body}</main></body></html>"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_escaping_encodes_all_five_special_characters() {
        assert_eq!(
            escape_html("<script>alert(\"x\" & 'y')</script>"),
            "&lt;script&gt;alert(&quot;x&quot; &amp; &#x27;y&#x27;)&lt;/script&gt;"
        );
    }

    #[test]
    fn portal_config_refuses_non_loopback_without_allow_remote_and_short_tokens() {
        let remote = PortalConfig {
            listen: "0.0.0.0:6769".parse().unwrap(),
            allow_remote: false,
            token: Zeroizing::new("a_valid_token_with_enough_length".into()),
            data_dir: PathBuf::from("/tmp"),
        };
        assert!(remote.validate().is_err());

        let allowed_remote = PortalConfig {
            allow_remote: true,
            ..remote.clone()
        };
        assert!(allowed_remote.validate().is_ok());

        let short_token = PortalConfig {
            listen: "127.0.0.1:6769".parse().unwrap(),
            allow_remote: false,
            token: Zeroizing::new("too-short".into()),
            data_dir: PathBuf::from("/tmp"),
        };
        assert!(short_token.validate().is_err());
    }

    #[test]
    fn content_negotiation_prefers_query_then_accept_then_curl_then_default() {
        let empty = HeaderMap::new();
        let md_uri: Uri = "/api/setup/status?format=md".parse().unwrap();
        assert_eq!(
            negotiate_format(&md_uri, &empty, ResponseFormat::Json).unwrap(),
            ResponseFormat::Markdown
        );

        let json_uri: Uri = "/setup?format=json".parse().unwrap();
        let mut md_headers = HeaderMap::new();
        md_headers.insert(header::ACCEPT, HeaderValue::from_static("text/markdown"));
        assert_eq!(
            negotiate_format(&json_uri, &md_headers, ResponseFormat::Markdown).unwrap(),
            ResponseFormat::Json
        );

        let plain_uri: Uri = "/api/setup/status".parse().unwrap();
        assert_eq!(
            negotiate_format(&plain_uri, &md_headers, ResponseFormat::Json).unwrap(),
            ResponseFormat::Markdown
        );

        let mut curl_headers = HeaderMap::new();
        curl_headers.insert(header::USER_AGENT, HeaderValue::from_static("curl/8.7.1"));
        assert_eq!(
            negotiate_format(&plain_uri, &curl_headers, ResponseFormat::Json).unwrap(),
            ResponseFormat::Markdown
        );

        let mut curl_json = curl_headers.clone();
        curl_json.insert(header::ACCEPT, HeaderValue::from_static("application/json"));
        assert_eq!(
            negotiate_format(&plain_uri, &curl_json, ResponseFormat::Markdown).unwrap(),
            ResponseFormat::Json
        );

        let bad_uri: Uri = "/setup?format=xml".parse().unwrap();
        assert!(negotiate_format(&bad_uri, &empty, ResponseFormat::Markdown).is_err());
    }
}
