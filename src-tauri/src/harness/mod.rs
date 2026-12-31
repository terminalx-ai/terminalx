//! Agent harnesses.
//!
//! Two shapes live side by side. A **PTY-first** harness (Claude Code, Codex)
//! *is* its tab: the real interactive CLI runs in a terminal pane, the chat is
//! a projection of the transcript it writes, and `tui` holds everything that
//! is the same for both. A **headless** harness (ACP, OpenCode) is a peer
//! driven over a pipe: each inbound line becomes a list of `Action`s the
//! session manager applies, which is what keeps them testable on fixtures.
//!
//! Which harnesses the UI hides is controlled by `HIDDEN_HARNESSES`.

pub mod acp;
pub mod acp_registry;
pub mod ask_ids;
pub mod by_hand;
pub mod claude;
pub mod codex;
pub mod custom;
pub mod executables;
pub mod host;
pub mod opencode;
pub mod provider_sandbox;
pub mod readiness;
pub mod read_only;
pub mod reset;
pub mod settings;
pub mod setup;
pub mod tui;
pub mod updates;
pub mod metrics;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::events::Payload;

/// What a headless harness asks the session manager to do with one inbound
/// line. Nothing here touches a process, so a whole exchange can be replayed.
pub enum Action {
    Write(String),
    /// A prompt whose actual write must re-admit its original sender.
    AcpPrompt(Box<acp::PromptWrite>),
    /// An opening/live user model request, correlated independently of value.
    AcpModelRefused { request_id: String, model: String, message: String },
    /// Consume a deferred mode only at its physical write (or known no-op).
    AcpMode { mode: String, line: Option<String> },
    Emit(Payload),
    /// The thread id the server minted; the manager records it as the
    /// tab's provider session id so resume works.
    ThreadReady(String),
    /// An HTTP request for a server-backed harness; the reply comes back
    /// to the engine as a line tagged `raccoon_http`.
    Http { generation: u64, tag: String, method: String, url: String, body: Option<Value> },
}

/// Native-only action plus its original operation. No serde or wire authority.
/// Legacy adapter constructors keep using Action until their writer integration.
pub(crate) struct ProviderAction {
    pub context: crate::session::provider_authority::OperationContext,
    pub action: Action,
}

/// Which CLI a PTY-first tab is running. The two differ in their launch line,
/// their hook plumbing and their transcript, and in the stand-in they draw
/// for a long paste.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CliKind {
    Claude,
    Codex,
}

impl CliKind {
    /// How the CLI's composer shows a long paste it is holding, up to the
    /// part that varies. Read off the installed CLIs (Claude Code 2.1.314,
    /// Codex 0.165.0) after a 6 KB paste: `[Pasted text #1 +33 lines]` and
    /// `[Pasted Content 6143 chars]`. A continuation is always this long.
    pub fn paste_placeholder(self) -> &'static str {
        match self {
            Self::Claude => "[Pasted text #",
            Self::Codex => "[Pasted Content ",
        }
    }
}

/// The harness a tab runs on. Unknown names are carried verbatim.
pub enum HarnessId {
    Claude,
    Codex,
    /// Vendor-hosted Claude Cloud chat (`claude-cloud`), driven via the official `claude` CLI.
    ClaudeCloud,
    /// Vendor-hosted Codex Cloud chat (`codex-cloud`), driven via the official `codex` CLI.
    CodexCloud,
    /// An ACP speaker, by the binary that speaks it.
    Acp(String),
    OpenCode,
    /// An ACP speaker the person added in Settings → Agents, by its id
    /// (`acp:…`); see `custom`.
    Custom(String),
    Other(String),
}

impl HarnessId {
    pub fn parse(s: &str) -> Self {
        match s {
            "claude" => Self::Claude,
            "codex" => Self::Codex,
            "claude-cloud" => Self::ClaudeCloud,
            "codex-cloud" => Self::CodexCloud,
            "antigravity" | "agy" => Self::Acp("agy".into()),
            "cursor" => Self::Acp("cursor-agent".into()),
            "opencode" | "opencode2" => Self::OpenCode,
            "pi" => Self::Acp("pi".into()),
            "omp" => Self::Acp("omp".into()),
            "grok" => Self::Acp("grok".into()),
            "gemini" => Self::Acp("gemini".into()),
            "copilot" => Self::Acp("copilot".into()),
            "kiro" => Self::Acp("kiro-cli".into()),
            "hermes" => Self::Acp("hermes".into()),
            "goose" => Self::Acp("goose".into()),
            "cline" => Self::Acp("cline".into()),
            "devin" => Self::Acp("devin".into()),
            "kimi" => Self::Acp("kimi".into()),
            "kilo" => Self::Acp("kilo".into()),
            "qwen" => Self::Acp("qwen".into()),
            "droid" => Self::Acp("droid".into()),
            "auggie" => Self::Acp("auggie".into()),
            "mimo" => Self::Acp("mimo".into()),
            "codebuddy" => Self::Acp("codebuddy".into()),
            "dsh" => Self::Acp("dsh".into()),
            "fx" => Self::Acp("fx".into()),
            custom if custom::is_custom(custom) => Self::Custom(custom.to_string()),
            other => Self::Other(other.to_string()),
        }
    }
}

/// Built-in harnesses are now first-class Multi-harness structured providers
/// offered directly in the picker and Settings → Agents.
pub const HIDDEN_HARNESSES: &[&str] = &[];

/// Whether the UI offers this harness at all. OpenCode is offered again
/// while Settings → Experimental → OpenCode is on (PRO-157), Cursor while
/// Settings → Experimental → Cursor is, and the person's own ACP agents
/// while Settings → Experimental → Custom ACP agents is.
pub fn visible(harness: &str) -> bool {
    visible_with(harness, &crate::store::settings::load_arc().experimental)
}

/// [`visible`] against switches already read, for a list asked about many times.
pub fn visible_with(harness: &str, experimental: &crate::store::settings::ExperimentalSettings) -> bool {
    if custom::is_custom(harness) {
        return experimental.custom_agents;
    }
    !HIDDEN_HARNESSES.contains(&harness)
        || (harness == "opencode" && experimental.opencode)
        || (harness == "cursor" && experimental.cursor)
}

/// The harness whose CLI is called `binary`.
pub fn id_for_binary(binary: &str) -> Option<&'static str> {
    REGISTRY.iter().find(|spec| spec.binary == binary).map(|spec| spec.id)
}

/// The CLI a harness runs, by name.
pub fn binary_of(harness: &str) -> Option<&'static str> {
    REGISTRY.iter().find(|spec| spec.id == harness).map(|spec| spec.binary)
}

/// Which agents this build knows how to drive, and what each can do.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessInfo {
    pub id: String,
    pub name: String,
    pub binary: String,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub install_hint: String,
    pub install_url: String,
    /// The app can install this CLI and sign in to it by itself (PRO-152).
    #[serde(default)]
    pub installable: bool,
    pub caps: Capabilities,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub images: bool,
    pub steer: bool,
    pub permission_modes: bool,
    pub effort: bool,
    pub slash_commands: bool,
    pub at_mentions: bool,
    pub fork: bool,
    pub resume: bool,
}

/// One agent CLI as this build knows it: what it is called, what it can do,
/// and how to tell that a process is it. `catalog` and `recognise` both read
/// this table and nothing else, so an agent added here is offered, driven and
/// recognised in a terminal by the same row.
struct Spec {
    id: &'static str,
    name: &'static str,
    binary: &'static str,
    /// Packages the CLI is published as. A CLI installed through a package
    /// manager runs as an interpreter with a script inside the package
    /// (`node …/node_modules/@openai/codex/bin/codex.js`), so the binary's
    /// name alone would miss it.
    packages: &'static [&'static str],
    /// How a run of the CLI is asked to have no screen of its own: a
    /// subcommand as its first word, or a flag anywhere after it
    /// (`codex exec`, `claude -p`). Such a run is a script's or another
    /// program's, and is nobody's session.
    headless: Headless,
    install_hint: &'static str,
    /// The provider's own command for Windows, run in PowerShell, where its
    /// docs give one. `None`: Windows is sent to `install_url`, the guide.
    windows_install_hint: Option<&'static str>,
    install_url: &'static str,
    /// How the app installs and signs in to this CLI by itself (PRO-152).
    /// `None`: only the hint and the guide are offered.
    setup: Option<Setup>,
    caps: Capabilities,
}

/// The provider's own way to install its CLI and sign in to it, run by
/// `setup` in a terminal the reader watches. Nothing here needs Node or a
/// package manager: a stock Mac has `curl`, `sh` and `bash`.
struct Setup {
    /// The provider's official install script.
    installer: &'static str,
    /// What runs the script, as the provider's instructions pipe it, with any
    /// settings first (`env NAME=value … sh`).
    runner: &'static [&'static str],
    /// Where the installer writes, under the home directory. Each must be
    /// writable (or creatable) before the download starts.
    writes: &'static [&'static str],
    /// The CLI's own sign-in, after the binary.
    login: &'static [&'static str],
    /// The sign-in for a person at another computer (a machine's page,
    /// PRO-350), where the CLI has one that needs no browser on this
    /// computer: its own login would wait for a callback on this
    /// computer's loopback, which that person's browser cannot reach.
    /// `None`: `login` works from anywhere (it prints an address and takes
    /// the code pasted back).
    login_elsewhere: Option<&'static [&'static str]>,
    /// A page of the provider's that answers when the network does, asked
    /// only after a failure, to tell an outage from a refusal.
    probe: &'static str,
    /// The provider's own Windows installer, run in Windows PowerShell. `None`:
    /// it has none, and Windows is sent to the setup guide.
    windows: Option<WindowsSetup>,
}

/// An agent's Windows installer (a PowerShell script) and what it needs.
#[cfg_attr(not(windows), allow(dead_code))]
struct WindowsSetup {
    /// The provider's official `install.ps1`.
    installer: &'static str,
    /// Settings for the installer, as the Unix `runner` gives them with `env`.
    env: &'static [(&'static str, &'static str)],
    /// Where it writes, under the home folder (`AppData\Local\…` for `%LOCALAPPDATA%`).
    writes: &'static [&'static str],
}

struct Headless {
    commands: &'static [&'static str],
    flags: &'static [&'static str],
}

const REGISTRY: &[Spec] = &[
    Spec {
        id: "claude",
        name: "Claude Code",
        binary: "claude",
        packages: &["@anthropic-ai/claude-code"],
        headless: Headless { commands: &["mcp", "doctor", "update", "install", "config", "setup-token"], flags: &["-p", "--print"] },
        install_hint: "curl -fsSL https://claude.ai/install.sh | bash && claude auth login",
        windows_install_hint: Some("irm https://claude.ai/install.ps1 | iex; claude auth login"),
        install_url: "https://claude.com/product/claude-code",
        // Puts the binary in ~/.local/bin and its versions in ~/.local/share/claude;
        // the download lands in ~/.claude/downloads first.
        setup: Some(Setup {
            installer: "https://claude.ai/install.sh",
            runner: &["bash"],
            writes: &[".local/bin", ".local/share/claude", ".claude"],
            login: &["auth", "login"],
            login_elsewhere: None,
            probe: "https://claude.ai/install.sh",
            // The same folders under %USERPROFILE%: the launcher in .local\bin.
            windows: Some(WindowsSetup { installer: "https://claude.ai/install.ps1", env: &[], writes: &[r".local\bin", r".local\share\claude", ".claude"] }),
        }),
        caps: Capabilities { images: true, steer: true, permission_modes: true, effort: true, slash_commands: true, at_mentions: true, fork: true, resume: true },
    },
    Spec {
        id: "codex",
        name: "Codex",
        binary: "codex",
        packages: &["@openai/codex"],
        headless: Headless { commands: &["exec", "e", "mcp", "mcp-server", "app-server", "login", "logout", "completion"], flags: &[] },
        install_hint: "curl -fsSL https://chatgpt.com/codex/install.sh | sh && codex login",
        windows_install_hint: Some("powershell -ExecutionPolicy ByPass -c \"irm https://chatgpt.com/codex/install.ps1 | iex\"; codex login"),
        install_url: "https://developers.openai.com/codex/cli",
        // The standalone build: ~/.local/bin/codex, linked into ~/.codex/packages.
        // Non-interactive, so it neither asks to start Codex nor to remove
        // another install: sign-in comes next, here.
        setup: Some(Setup {
            installer: "https://chatgpt.com/codex/install.sh",
            runner: &["env", "CODEX_NON_INTERACTIVE=1", "sh"],
            writes: &[".local/bin", ".codex"],
            login: &["login"],
            // A device code: the address and code open in any browser.
            login_elsewhere: Some(&["login", "--device-auth"]),
            probe: "https://chatgpt.com/codex/install.sh",
            // %LOCALAPPDATA%\Programs\OpenAI\Codex\bin; non-interactive as on Unix.
            windows: Some(WindowsSetup {
                installer: "https://chatgpt.com/codex/install.ps1",
                env: &[("CODEX_NON_INTERACTIVE", "1")],
                writes: &[r"AppData\Local\Programs\OpenAI\Codex", ".codex"],
            }),
        }),
        caps: Capabilities { images: true, steer: true, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "antigravity",
        name: "Antigravity",
        binary: "agy",
        packages: &["antigravity-cli"],
        headless: Headless { commands: &["acp", "usage", "models", "update"], flags: &["--print"] },
        install_hint: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        windows_install_hint: Some("irm https://antigravity.google/cli/install.ps1 | iex"),
        install_url: "https://antigravity.google/docs/getting-started?tab=cli",
        setup: Some(Setup {
            installer: "https://antigravity.google/cli/install.sh",
            runner: &["bash"],
            writes: &[".local/bin", ".gemini"],
            login: &["acp", "--login"],
            login_elsewhere: Some(&["acp", "--login"]),
            probe: "https://antigravity.google/cli/install.sh",
            windows: Some(WindowsSetup {
                installer: "https://antigravity.google/cli/install.ps1",
                env: &[],
                writes: &[r"AppData\Local\agy\bin", ".gemini"],
            }),
        }),
        caps: Capabilities { images: true, steer: true, permission_modes: true, effort: true, slash_commands: true, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "cursor",
        name: "Cursor",
        binary: "cursor-agent",
        packages: &["cursor-agent"],
        headless: Headless { commands: &["acp"], flags: &["-p", "--print"] },
        install_hint: "curl https://cursor.com/install -fsS | bash && agent login",
        windows_install_hint: Some("irm 'https://cursor.com/install?win32=true' | iex; agent login"),
        install_url: "https://cursor.com/docs/cli/installation",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "opencode",
        name: "OpenCode",
        binary: "opencode",
        packages: &["opencode-ai", "@opencode/cli"],
        headless: Headless { commands: &["run", "serve", "acp"], flags: &[] },
        install_hint: "curl -fsSL https://opencode.ai/install | bash && opencode auth login",
        // Its docs give Windows only a download, no command.
        windows_install_hint: None,
        install_url: "https://opencode.ai/docs",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: true, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "pi",
        name: "Pi",
        binary: "pi",
        packages: &["@earendil-works/pi-coding-agent"],
        headless: Headless { commands: &[], flags: &["--mode"] },
        install_hint: "npm install -g @earendil-works/pi-coding-agent",
        windows_install_hint: Some("npm install -g @earendil-works/pi-coding-agent"),
        install_url: "https://pi.dev/",
        setup: None,
        caps: Capabilities { images: true, steer: true, permission_modes: false, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "omp",
        name: "omp",
        binary: "omp",
        packages: &["omp"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "curl -fsSL https://omp.sh/install | sh",
        windows_install_hint: None,
        install_url: "https://omp.sh",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "grok",
        name: "Grok Build",
        binary: "grok",
        packages: &["grok-cli"],
        headless: Headless { commands: &["agent"], flags: &[] },
        install_hint: "curl -fsSL https://x.ai/cli/install.sh | bash && grok login",
        windows_install_hint: None,
        install_url: "https://docs.x.ai/build/overview",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: true, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "gemini",
        name: "Gemini CLI",
        binary: "gemini",
        packages: &["@google/gemini-cli"],
        headless: Headless { commands: &[], flags: &["--experimental-acp", "-p"] },
        install_hint: "npm install -g @google/gemini-cli",
        windows_install_hint: Some("npm install -g @google/gemini-cli"),
        install_url: "https://github.com/google-gemini/gemini-cli",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: true, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "copilot",
        name: "GitHub Copilot",
        binary: "copilot",
        packages: &["@github/copilot"],
        headless: Headless { commands: &[], flags: &["--acp"] },
        install_hint: "npm install -g @github/copilot",
        windows_install_hint: Some("npm install -g @github/copilot"),
        install_url: "https://docs.github.com/copilot",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: false, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "kiro",
        name: "Kiro",
        binary: "kiro-cli",
        packages: &["kiro-cli"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "curl -fsSL https://cli.kiro.dev/install | bash",
        windows_install_hint: None,
        install_url: "https://kiro.dev/cli",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: false, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "hermes",
        name: "Hermes Agent",
        binary: "hermes",
        packages: &["hermes-agent"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
        windows_install_hint: Some("irm https://hermes-agent.nousresearch.com/install.ps1 | iex"),
        install_url: "https://hermes-agent.nousresearch.com",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "goose",
        name: "Goose",
        binary: "goose",
        packages: &["goose"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash",
        windows_install_hint: None,
        install_url: "https://block.github.io/goose",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: false, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "cline",
        name: "Cline",
        binary: "cline",
        packages: &["cline"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "npm install -g cline",
        windows_install_hint: Some("npm install -g cline"),
        install_url: "https://cline.bot",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "devin",
        name: "Devin",
        binary: "devin",
        packages: &["devin-cli"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "curl -fsSL https://cli.devin.ai/install.sh | bash",
        windows_install_hint: Some("irm https://static.devin.ai/cli/setup.ps1 | iex"),
        install_url: "https://docs.devin.ai/cli",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "kimi",
        name: "Kimi",
        binary: "kimi",
        packages: &["kimi-cli"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "curl -fsSL https://code.kimi.com/install.sh | bash",
        windows_install_hint: None,
        install_url: "https://code.kimi.com",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "kilo",
        name: "Kilo Code",
        binary: "kilo",
        packages: &["@kilocode/cli"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "npm install -g @kilocode/cli",
        windows_install_hint: Some("npm install -g @kilocode/cli"),
        install_url: "https://kilocode.ai",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "qwen",
        name: "Qwen Code",
        binary: "qwen",
        packages: &["@qwen-code/qwen-code"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "npm install -g @qwen-code/qwen-code",
        windows_install_hint: Some("npm install -g @qwen-code/qwen-code"),
        install_url: "https://github.com/QwenLM/qwen-code",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "droid",
        name: "Droid",
        binary: "droid",
        packages: &["@factory/cli"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "curl -fsSL https://app.factory.ai/cli | sh",
        windows_install_hint: None,
        install_url: "https://docs.factory.ai",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "auggie",
        name: "Auggie",
        binary: "auggie",
        packages: &["@augmentcode/auggie"],
        headless: Headless { commands: &[], flags: &["--acp"] },
        install_hint: "npm install -g @augmentcode/auggie",
        windows_install_hint: Some("npm install -g @augmentcode/auggie"),
        install_url: "https://docs.augmentcode.com/cli",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: false, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "mimo",
        name: "MiMo",
        binary: "mimo",
        packages: &["mimo-cli"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "npm install -g mimo-cli",
        windows_install_hint: Some("npm install -g mimo-cli"),
        install_url: "https://mimo.xiaomi.com",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "codebuddy",
        name: "CodeBuddy",
        binary: "codebuddy",
        packages: &["@tencent-ai/codebuddy-code"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "npm install -g @tencent-ai/codebuddy-code",
        windows_install_hint: Some("npm install -g @tencent-ai/codebuddy-code"),
        install_url: "https://copilot.tencent.com",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: false, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "dsh",
        name: "dsh",
        binary: "dsh",
        packages: &["dsh"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "curl -fsSL https://dsh.dev/install.sh | sh",
        windows_install_hint: None,
        install_url: "https://dsh.dev",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
    Spec {
        id: "fx",
        name: "fx",
        binary: "fx",
        packages: &["fx"],
        headless: Headless { commands: &["acp"], flags: &[] },
        install_hint: "curl -fsSL https://fx.sh/setup.sh | bash",
        windows_install_hint: None,
        install_url: "https://fx.sh",
        setup: None,
        caps: Capabilities { images: true, steer: false, permission_modes: true, effort: true, slash_commands: false, at_mentions: false, fork: false, resume: true },
    },
];

pub fn catalog() -> Vec<HarnessInfo> {
    catalog_with(&crate::store::settings::load_arc())
}

/// [`catalog`] against settings already read. The person's own ACP agents
/// come after the built-in ones, while Settings → Experimental → Custom ACP
/// agents is on.
fn catalog_with(settings: &crate::store::settings::Settings) -> Vec<HarnessInfo> {
    REGISTRY
        .iter()
        .map(|spec| {
            let path = crate::binpath::resolve(spec.binary);
            HarnessInfo {
                id: spec.id.into(),
                name: spec.name.into(),
                binary: spec.binary.into(),
                available: path.is_some(),
                path: path.map(|p| p.to_string_lossy().into_owned()),
                install_hint: install_hint(spec).into(),
                install_url: spec.install_url.into(),
                installable: spec.setup.as_ref().is_some_and(|setup| cfg!(unix) || setup.windows.is_some()),
                caps: spec.caps,
            }
        })
        .chain(custom::infos(settings))
        .collect()
}

/// The command this computer's shell runs to install `spec`'s CLI and sign in,
/// as its provider gives it. Empty on Windows when the provider gives none:
/// the reader is sent to the setup guide instead.
fn install_hint(spec: &Spec) -> &'static str {
    if cfg!(windows) { spec.windows_install_hint.unwrap_or("") } else { spec.install_hint }
}

/// What an agent is called in a sentence the reader is shown.
pub fn display_name(harness: &str) -> &'static str {
    REGISTRY.iter().find(|spec| spec.id == harness).map_or("The agent", |spec| spec.name)
}

/// [`display_name`], and a custom agent's own name where the id is one.
pub fn agent_name(harness: &str) -> std::borrow::Cow<'static, str> {
    match custom::name_of(harness) {
        Some(name) => name.into(),
        None => display_name(harness).into(),
    }
}

/// Programs that run a script named by their first argument that is not an
/// option. A CLI installed with a package manager is one of these running the
/// package's entry file.
const INTERPRETERS: &[&str] = &["node", "nodejs", "bun", "deno", "tsx"];

fn file_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// A program's name without the extension a script or a Windows binary has.
fn program_stem(path: &str) -> &str {
    let name = file_name(path);
    [".js", ".mjs", ".cjs", ".exe", ".cmd"].iter().find_map(|ext| name.strip_suffix(ext)).unwrap_or(name)
}

/// Which agent's CLI a process is, from its command line (#437).
///
/// One rule for every row of the registry: the program is the agent's binary
/// by name, wherever it lives (a version manager's shim, an alias the shell
/// expanded, an absolute path), or it is an interpreter running the agent's
/// binary or a file inside the agent's package (`npx`, a global `npm`
/// install). Which agent it is comes from the program and its script alone,
/// never from the rest of the arguments: `vim claude.md` and `grep codex`
/// are not agents.
///
/// The rest is read for one thing, which is whether the run was asked to
/// have no screen (`Spec::headless`). `claude -p` and `codex exec` are the
/// agent's binary and nobody's session, and they are started by programs
/// that do hold a terminal the way a session does: an editor's plugin,
/// `watch`, a spinner. A command line is only known as words, so a prompt
/// given as an argument with a bare `-p` in it reads as such a run too; the
/// tab then stays a terminal, which is the lesser mistake.
///
/// `argv` is the command line split into words, as far as that is known; a
/// path with a space in it is simply not recognised.
pub fn recognise<'a>(argv: impl IntoIterator<Item = &'a str>) -> Option<&'static str> {
    let mut argv = argv.into_iter();
    let program = argv.next()?;
    let script = INTERPRETERS.contains(&program_stem(program)).then(|| argv.find(|arg| !arg.starts_with('-'))).flatten();
    let spec = REGISTRY.iter().find(|spec| {
        let named = |word: &str| program_stem(word) == spec.binary;
        let packaged = |word: &str| spec.packages.iter().any(|package| word.replace('\\', "/").contains(&format!("/{package}/")));
        named(program) || script.is_some_and(|script| named(script) || packaged(script))
    }).or_else(|| chosen_spec(program))?;
    // What is left of the command line is the CLI's own.
    let mut own = argv.peekable();
    let headless = own.peek().is_some_and(|first| spec.headless.commands.contains(first)) || own.any(|word| spec.headless.flags.contains(&word));
    (!headless).then_some(spec.id)
}

/// The agent whose chosen program (PRO-157) is `program`, under whatever
/// name the person's build has (`claude-dev`). Asked only when no agent's
/// name matched, so a plain `vim` costs one settings read at most.
fn chosen_spec(program: &str) -> Option<&'static Spec> {
    if !program.contains(['/', '\\']) {
        return None;
    }
    let settings = crate::store::settings::load_arc();
    REGISTRY.iter().find(|spec| settings.agents.executables.get(spec.id).is_some_and(|path| crate::paths::same_program(path, program)))
}

/// The agents the UI lists. `catalog` keeps the hidden ones so a tab already
/// running on one still has its name, its binary and its capabilities.
pub fn offered() -> Vec<HarnessInfo> {
    offered_with(&crate::store::settings::load_arc())
}

/// Fast single-harness lookup for readiness probes: resolves ONLY `id`'s
/// binary instead of scanning all 24 registered harnesses on every probe.
/// Returns `None` when `id` is not offered, `Some(None)` when offered but not
/// installed, or `Some(Some(path))` when installed.
pub fn offered_binary(id: &str) -> Option<Option<String>> {
    let settings = crate::store::settings::load_arc();
    if !visible_with(id, &settings.experimental) {
        return None;
    }
    if custom::is_custom(id) {
        return custom::infos(&settings)
            .into_iter()
            .find(|h| h.id == id)
            .map(|h| h.path);
    }
    let spec = REGISTRY.iter().find(|s| s.id == id)?;
    let path = crate::binpath::resolve(spec.binary).map(|p| p.to_string_lossy().into_owned());
    Some(path)
}

fn offered_with(settings: &crate::store::settings::Settings) -> Vec<HarnessInfo> {
    catalog_with(settings).into_iter().filter(|h| visible_with(&h.id, &settings.experimental)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Multi-harness: Antigravity, OpenCode, Cursor, Pi, Grok, Gemini, Copilot, etc. are offered by default.
    #[test]
    fn multi_harness_built_ins_are_offered_by_default() {
        let off = crate::store::settings::ExperimentalSettings::default();
        for id in [
            "claude", "codex", "antigravity", "opencode", "cursor", "pi", "omp", "grok",
            "gemini", "copilot", "kiro", "hermes", "goose", "cline", "devin",
        ] {
            assert!(visible_with(id, &off), "{id} should be visible by default");
        }
    }

    /// An `acp:` id is a custom agent, offered only while its switch is on.
    #[test]
    fn a_custom_agent_id_is_its_own_harness_and_offered_only_with_its_switch() {
        assert!(matches!(HarnessId::parse("acp:my-agent"), HarnessId::Custom(id) if id == "acp:my-agent"));
        assert!(matches!(HarnessId::parse("acpx"), HarnessId::Other(_)));
        let off = crate::store::settings::ExperimentalSettings::default();
        let on = crate::store::settings::ExperimentalSettings { custom_agents: true, ..Default::default() };
        assert!(!visible_with("acp:my-agent", &off));
        assert!(visible_with("acp:my-agent", &on));
    }

    #[test]
    fn the_catalog_and_the_offer_list_custom_agents_only_with_the_switch_on() {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("my-agent");
        std::fs::write(&program, "").unwrap();
        let mut settings = crate::store::settings::Settings::default();
        settings.agents.custom.push(crate::store::settings::CustomAgent { id: "acp:my-agent".into(), name: "My Agent".into(), command: program.to_string_lossy().into_owned(), ..Default::default() });
        let ids = |list: Vec<HarnessInfo>| list.into_iter().map(|h| h.id).collect::<Vec<_>>();
        assert!(!ids(catalog_with(&settings)).iter().any(|id| id == "acp:my-agent"));
        assert!(!ids(offered_with(&settings)).iter().any(|id| id == "acp:my-agent"));
        settings.experimental.custom_agents = true;
        assert_eq!(ids(catalog_with(&settings)).last().map(String::as_str), Some("acp:my-agent"));
        assert_eq!(ids(offered_with(&settings)).last().map(String::as_str), Some("acp:my-agent"));
    }

    /// A chosen program under its own name is still recognised as the agent.
    #[cfg(unix)]
    #[test]
    fn a_chosen_program_is_recognised_by_its_path() {
        let _home = crate::store::temp_home();
        assert_eq!(recognise(["/opt/dev/claude-dev"]), None);
        let mut settings = crate::store::settings::load();
        settings.agents.executables.insert("claude".into(), "/opt/dev/claude-dev".into());
        crate::store::settings::save(&settings).unwrap();
        assert_eq!(recognise(["/opt/dev/claude-dev"]), Some("claude"));
        assert_eq!(recognise(["/opt/dev/claude-dev", "-p", "hi"]), None, "a headless run is still nobody's session");
        assert_eq!(recognise(["claude-dev"]), None);
    }

    /// The same on Windows, where a path has no forward slash in it.
    #[cfg(windows)]
    #[test]
    fn a_chosen_program_is_recognised_by_its_windows_path() {
        let _home = crate::store::temp_home();
        let program = r"C:\Tools\dev\claude-dev.exe";
        assert_eq!(recognise([program]), None);
        let mut settings = crate::store::settings::load();
        settings.agents.executables.insert("claude".into(), program.into());
        crate::store::settings::save(&settings).unwrap();
        assert_eq!(recognise([program]), Some("claude"));
        assert_eq!(recognise([program, "-p", "hi"]), None, "a headless run is still nobody's session");
        assert_eq!(recognise(["claude-dev.exe"]), None);
        // The command line may spell the chosen program another way Windows reads as the same file.
        assert_eq!(recognise([r"c:\tools\DEV\Claude-Dev.EXE"]), Some("claude"), "letter case");
        assert_eq!(recognise(["C:/Tools/dev/claude-dev.exe"]), Some("claude"), "forward slashes");
        assert_eq!(recognise([r"C:\Tools\dev\claude-dev"]), Some("claude"), "without .exe");
        assert_eq!(recognise([r"C:\Tools\other\claude-dev.exe"]), None, "another folder is another program");
    }

    /// What each CLI drew after a 6 KB bracketed paste and nothing else,
    /// recorded byte for byte. Claude Code moves the cursor around the
    /// placeholder; Codex paints it in a colour at an absolute position.
    #[test]
    fn each_cli_is_seen_holding_a_long_paste_in_its_composer() {
        let drawn = [
            (CliKind::Claude, &include_bytes!("claude/fixtures/pasted_composer.bin")[..]),
            (CliKind::Codex, &include_bytes!("codex/fixtures/pasted_composer.bin")[..]),
        ];
        for (kind, output) in drawn {
            assert!(tui::shows_paste(output, kind.paste_placeholder()), "{kind:?}");
        }
        // Each is the other's negative: one CLI's stand-in is not the other's.
        assert!(!tui::shows_paste(drawn[0].1, CliKind::Codex.paste_placeholder()));
        assert!(!tui::shows_paste(drawn[1].1, CliKind::Claude.paste_placeholder()));
        // A composer showing the text itself, or nothing, holds no long paste.
        assert!(!tui::shows_paste(b"\x1b[2C> continue the work\x1b[K", CliKind::Claude.paste_placeholder()));
        assert!(!tui::shows_paste(b"", CliKind::Codex.paste_placeholder()));
    }

    #[test]
    fn all_registered_built_in_harnesses_are_in_catalog_and_offered() {
        let all: Vec<String> = catalog().into_iter().map(|h| h.id).collect();
        let offered: Vec<String> = offered().into_iter().map(|h| h.id).collect();
        for required in ["claude", "codex", "antigravity", "opencode", "cursor", "pi", "grok", "gemini", "copilot"] {
            assert!(all.iter().any(|h| h == required), "{required} missing from catalog");
            assert!(offered.iter().any(|h| h == required), "{required} missing from offered");
        }
    }

    fn words(command: &str) -> Option<&'static str> {
        recognise(command.split_whitespace())
    }

    #[test]
    fn every_registered_cli_is_recognised_by_its_binary_wherever_it_lives() {
        for spec in REGISTRY {
            assert_eq!(words(spec.binary), Some(spec.id));
            assert_eq!(words(&format!("/Users/me/.local/bin/{} --resume abc", spec.binary)), Some(spec.id));
            assert_eq!(words(&format!("/Users/me/.asdf/shims/{}", spec.binary)), Some(spec.id));
            assert!(!matches!(HarnessId::parse(spec.id), HarnessId::Other(_)), "{} is in the registry but is not a harness", spec.id);
        }
    }

    #[test]
    fn a_cli_run_by_an_interpreter_is_recognised_by_its_script_or_its_package() {
        assert_eq!(words("node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js --continue"), Some("claude"));
        assert_eq!(words("node --no-warnings /Users/me/.nvm/versions/node/v24.20.0/lib/node_modules/@openai/codex/bin/codex.js"), Some("codex"));
        // What `npx` leaves running: the package's own bin link.
        assert_eq!(words("node /Users/me/.npm/_npx/0ab1/node_modules/.bin/claude"), Some("claude"));
        assert_eq!(words("bun /Users/me/.bun/install/global/node_modules/opencode-ai/bin/opencode"), Some("opencode"));
        assert_eq!(words("node /Users/me/.local/share/cursor-agent/versions/1.2/index.js"), Some("cursor"));
        // A global npm install on Windows: the same package, under backslashes.
        assert_eq!(words(r"node.exe C:\Users\me\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\cli.js --continue"), Some("claude"));
        assert_eq!(words(r"node.exe C:\Users\me\AppData\Roaming\npm\node_modules\left-pad\index.js"), None);
    }

    /// The agent's binary run with no screen is a script's or another
    /// program's, and nobody's session, whatever holds the terminal around
    /// it: an editor's plugin runs `claude -p` with the terminal as a
    /// session has it.
    #[test]
    fn a_run_asked_to_have_no_screen_is_not_a_session() {
        for command in [
            "claude -p summarise",
            "claude --model opus --print hi",
            "/opt/homebrew/bin/claude mcp serve",
            "codex exec fix",
            "node /usr/local/lib/node_modules/@openai/codex/bin/codex.js exec fix",
            "/usr/local/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex e fix",
            "codex mcp-server",
            "cursor-agent -p hi",
            "opencode run hi",
        ] {
            assert_eq!(words(command), None, "{command}");
        }
        // A session, with whatever else it was given. A subcommand is the first word and nothing after it.
        for (command, harness) in [
            ("claude", "claude"),
            ("claude --resume 0a8b6f2e --fork-session", "claude"),
            ("claude fix the mcp config", "claude"),
            ("codex resume 01a0814c", "codex"),
            ("codex --model gpt-5 look at the exec path", "codex"),
            ("node /usr/local/lib/node_modules/@openai/codex/bin/codex.js", "codex"),
            ("opencode", "opencode"),
        ] {
            assert_eq!(words(command), Some(harness), "{command}");
        }
    }

    #[test]
    fn a_program_that_only_mentions_an_agent_is_not_one() {
        for command in ["vim claude.md", "grep -r codex .", "node server.js claude", "npm exec @anthropic-ai/claude-code", "node /usr/lib/node_modules/npm/bin/npx-cli.js @openai/codex", "cat /tmp/claude", "claude-squad", "zsh -l", "git log --author codex", ""] {
            assert_eq!(words(command), None, "{command}");
        }
    }

    #[test]
    fn each_agent_s_install_command_is_one_this_system_s_shell_runs() {
        for spec in REGISTRY {
            let hint = install_hint(spec);
            if cfg!(windows) {
                // PowerShell has no curl | bash; a provider with no Windows command sends the reader to its guide.
                assert!(!hint.contains("| bash") && !hint.contains("| sh") && !hint.contains("&&"), "{}: {hint}", spec.id);
                assert_eq!(hint.is_empty(), spec.windows_install_hint.is_none(), "{}", spec.id);
            } else {
                assert!(
                    hint.starts_with("curl ") || hint.starts_with("npm "),
                    "{}: {hint}",
                    spec.id
                );
            }
            assert!(spec.install_url.starts_with("https://"), "{}", spec.id);
        }
        let opencode = REGISTRY.iter().find(|spec| spec.id == "opencode").unwrap();
        assert!(opencode.windows_install_hint.is_none(), "OpenCode gives Windows a download, not a command");
    }
}
