//! Tier-1 built-in ACP dialects covering the full open-source ADE ecosystem
//! (Cursor, Grok Build, Gemini CLI, GitHub Copilot, Kiro, Hermes Agent, Goose,
//! Cline, Devin, omp, Kimi, Kilo Code, Qwen Code, Droid, Auggie, MiMo,
//! CodeBuddy, dsh, and fx).
//!
//! Adapted from Orca's 20-agent `acp-launch-registry.ts` (MIT), MonoCode's
//! pure-Rust `provider/acp.rs` (MIT), and Paseo's ACP agents (Apache-2.0).

use std::process::Command;

use serde_json::{json, Value};

use crate::structured_chat::acp::dialect::{AcpDialect, AcpLaunchSpec};
use crate::structured_chat::provider::{ProviderKind, StructuredSessionConfig};

/// Cursor CLI (`cursor-agent acp`) with parameterized model picker capability.
pub struct CursorDialect;
impl AcpDialect for CursorDialect {
    fn launch_spec(&self) -> AcpLaunchSpec {
        AcpLaunchSpec {
            provider: ProviderKind::Cursor,
            default_binary: "cursor-agent",
            display_name: "Cursor",
            min_version: None,
            prefer_resume: true,
            reactive_wakeups: false,
            prompt_steers: false,
            usage_ends_model_step: false,
            supports_thinking_levels: true,
            supports_elicitation_forms: true,
            supports_subagents: false,
            supports_openrouter: false,
            supports_ollama_override: false,
            home_install_dirs: &[".local/bin"],
        }
    }

    fn client_capabilities(&self) -> Value {
        json!({
            "fs": { "readTextFile": false, "writeTextFile": false },
            "terminal": false,
            "elicitation": { "form": {} },
            "_meta": { "parameterizedModelPicker": true }
        })
    }

    fn select_auth_method(
        &self,
        advertised: &[String],
        _config: &StructuredSessionConfig,
    ) -> Option<String> {
        advertised.first().cloned()
    }
}

/// Grok Build (`grok --no-auto-update agent --no-leader stdio`).
pub struct GrokDialect;
impl AcpDialect for GrokDialect {
    fn launch_spec(&self) -> AcpLaunchSpec {
        AcpLaunchSpec {
            provider: ProviderKind::Grok,
            default_binary: "grok",
            display_name: "Grok Build",
            min_version: None,
            prefer_resume: true,
            reactive_wakeups: true,
            prompt_steers: false,
            usage_ends_model_step: false,
            supports_thinking_levels: true,
            supports_elicitation_forms: true,
            supports_subagents: true,
            supports_openrouter: false,
            supports_ollama_override: false,
            home_install_dirs: &[".grok/bin"],
        }
    }

    fn build_args(&self, config: &StructuredSessionConfig) -> Vec<String> {
        let mut args = vec!["--no-auto-update".to_string()];
        let mode = config
            .permission_mode
            .as_deref()
            .unwrap_or("")
            .to_ascii_lowercase();
        if mode == "plan" || mode == "read_only" {
            args.extend(["--permission-mode".to_string(), "plan".to_string()]);
        }
        args.extend(["agent".to_string(), "--no-leader".to_string()]);
        if let Some(model) = config.model.as_deref().filter(|m| !m.trim().is_empty()) {
            args.extend(["--model".to_string(), model.to_string()]);
        }
        if let Some(effort) = config.effort.as_deref().filter(|e| !e.trim().is_empty()) {
            args.extend(["--reasoning-effort".to_string(), effort.to_string()]);
        }
        if matches!(mode.as_str(), "full-access" | "full_access" | "yolo") {
            args.push("--always-approve".to_string());
        }
        args.push("stdio".to_string());
        args
    }

    fn configure_env(&self, cmd: &mut Command, config: &StructuredSessionConfig) {
        cmd.env("GROK_NO_AUTO_UPDATE", "1");
        if let Some(key) = config.api_key.as_deref().filter(|s| !s.trim().is_empty()) {
            cmd.env("XAI_API_KEY", key.trim());
        }
    }

    fn select_auth_method(
        &self,
        advertised: &[String],
        config: &StructuredSessionConfig,
    ) -> Option<String> {
        let has_key = config
            .api_key
            .as_deref()
            .is_some_and(|k| !k.trim().is_empty())
            || config
                .env
                .get("XAI_API_KEY")
                .is_some_and(|k| !k.trim().is_empty())
            || std::env::var("XAI_API_KEY").is_ok_and(|k| !k.trim().is_empty());
        if has_key && advertised.iter().any(|m| m == "xai.api_key") {
            Some("xai.api_key".to_string())
        } else if advertised.iter().any(|m| m == "cached_token") {
            Some("cached_token".to_string())
        } else {
            None
        }
    }
}

/// Google Gemini CLI (`gemini --experimental-acp`).
pub struct GeminiCliDialect;
impl AcpDialect for GeminiCliDialect {
    fn launch_spec(&self) -> AcpLaunchSpec {
        AcpLaunchSpec {
            provider: ProviderKind::Gemini,
            default_binary: "gemini",
            display_name: "Gemini CLI",
            min_version: None,
            prefer_resume: true,
            reactive_wakeups: false,
            prompt_steers: false,
            usage_ends_model_step: false,
            supports_thinking_levels: true,
            supports_elicitation_forms: true,
            supports_subagents: false,
            supports_openrouter: false,
            supports_ollama_override: true,
            home_install_dirs: &[],
        }
    }

    fn build_args(&self, config: &StructuredSessionConfig) -> Vec<String> {
        let mut args = vec!["--experimental-acp".to_string()];
        if let Some(model) = config.model.as_deref().filter(|m| !m.trim().is_empty()) {
            args.extend(["--model".to_string(), model.to_string()]);
        }
        args
    }

    fn configure_env(&self, cmd: &mut Command, config: &StructuredSessionConfig) {
        if let Some(key) = config.api_key.as_deref().filter(|s| !s.trim().is_empty()) {
            cmd.env("GEMINI_API_KEY", key.trim());
        }
    }
}

/// omp (`omp acp` with `PI_NO_PTY=1`, supports OpenRouter & multi-provider models).
pub struct OmpDialect;
impl AcpDialect for OmpDialect {
    fn launch_spec(&self) -> AcpLaunchSpec {
        AcpLaunchSpec {
            provider: ProviderKind::Omp,
            default_binary: "omp",
            display_name: "omp",
            min_version: Some((17, 0, 5)),
            prefer_resume: true,
            reactive_wakeups: false,
            prompt_steers: false,
            usage_ends_model_step: false,
            supports_thinking_levels: true,
            supports_elicitation_forms: true,
            supports_subagents: false,
            supports_openrouter: true,
            supports_ollama_override: true,
            home_install_dirs: &[".local/bin"],
        }
    }

    fn build_args(&self, config: &StructuredSessionConfig) -> Vec<String> {
        let mut args = vec!["acp".to_string()];
        if let Some(model) = config.model.as_deref().filter(|m| !m.trim().is_empty()) {
            args.extend(["--model".to_string(), model.to_string()]);
        }
        args
    }

    fn configure_env(&self, cmd: &mut Command, _config: &StructuredSessionConfig) {
        // Prevent omp from opening TUI overlays over ACP.
        cmd.env("PI_NO_PTY", "1");
    }
}

/// Macro for clean, declarative Tier-1 ACP dialects with accurate binary,
/// arguments, install directories, and OpenRouter/Ollama capabilities.
macro_rules! simple_acp_dialect {
    (
        $struct_name:ident,
        provider: $provider:expr,
        binary: $binary:expr,
        display: $display:expr,
        args: $args:expr,
        openrouter: $openrouter:expr,
        ollama: $ollama:expr,
        subagents: $subagents:expr,
        dirs: $dirs:expr
    ) => {
        pub struct $struct_name;
        impl AcpDialect for $struct_name {
            fn launch_spec(&self) -> AcpLaunchSpec {
                AcpLaunchSpec {
                    provider: $provider,
                    default_binary: $binary,
                    display_name: $display,
                    min_version: None,
                    prefer_resume: true,
                    reactive_wakeups: false,
                    prompt_steers: false,
                    usage_ends_model_step: false,
                    supports_thinking_levels: true,
                    supports_elicitation_forms: true,
                    supports_subagents: $subagents,
                    supports_openrouter: $openrouter,
                    supports_ollama_override: $ollama,
                    home_install_dirs: $dirs,
                }
            }

            fn build_args(&self, config: &StructuredSessionConfig) -> Vec<String> {
                let mut args: Vec<String> = $args.iter().map(|s| (*s).to_string()).collect();
                if matches!(self.launch_spec().provider, ProviderKind::Fx) {
                    if let Some(model) = config.model.as_deref().filter(|m| !m.trim().is_empty()) {
                        args.extend(["--model".to_string(), model.to_string()]);
                    }
                }
                args
            }
        }
    };
}

simple_acp_dialect!(
    CopilotDialect,
    provider: ProviderKind::Copilot,
    binary: "copilot",
    display: "GitHub Copilot",
    args: &["--acp"],
    openrouter: false,
    ollama: false,
    subagents: false,
    dirs: &[]
);

simple_acp_dialect!(
    KiroDialect,
    provider: ProviderKind::Kiro,
    binary: "kiro-cli",
    display: "Kiro",
    args: &["acp"],
    openrouter: false,
    ollama: false,
    subagents: false,
    dirs: &[".local/bin"]
);

simple_acp_dialect!(
    HermesDialect,
    provider: ProviderKind::Hermes,
    binary: "hermes",
    display: "Hermes Agent",
    args: &["acp"],
    openrouter: true,
    ollama: true,
    subagents: true,
    dirs: &[".hermes/hermes-agent/venv/bin", ".hermes/hermes-agent/.venv/bin"]
);

simple_acp_dialect!(
    GooseDialect,
    provider: ProviderKind::Goose,
    binary: "goose",
    display: "Goose",
    args: &["acp"],
    openrouter: true,
    ollama: true,
    subagents: false,
    dirs: &[".local/bin"]
);

simple_acp_dialect!(
    ClineDialect,
    provider: ProviderKind::Cline,
    binary: "cline",
    display: "Cline",
    args: &["acp"],
    openrouter: true,
    ollama: true,
    subagents: false,
    dirs: &[]
);

simple_acp_dialect!(
    DevinDialect,
    provider: ProviderKind::Devin,
    binary: "devin",
    display: "Devin",
    args: &["acp"],
    openrouter: false,
    ollama: false,
    subagents: true,
    dirs: &[".local/bin"]
);

simple_acp_dialect!(
    KimiDialect,
    provider: ProviderKind::Kimi,
    binary: "kimi",
    display: "Kimi",
    args: &["acp"],
    openrouter: false,
    ollama: false,
    subagents: false,
    dirs: &[".local/bin"]
);

simple_acp_dialect!(
    KiloDialect,
    provider: ProviderKind::Kilo,
    binary: "kilo",
    display: "Kilo Code",
    args: &["acp"],
    openrouter: true,
    ollama: true,
    subagents: false,
    dirs: &[]
);

simple_acp_dialect!(
    QwenDialect,
    provider: ProviderKind::Qwen,
    binary: "qwen",
    display: "Qwen Code",
    args: &["acp"],
    openrouter: true,
    ollama: true,
    subagents: false,
    dirs: &[]
);

simple_acp_dialect!(
    DroidDialect,
    provider: ProviderKind::Droid,
    binary: "droid",
    display: "Droid",
    args: &["acp"],
    openrouter: false,
    ollama: false,
    subagents: true,
    dirs: &[".local/bin"]
);

simple_acp_dialect!(
    AuggieDialect,
    provider: ProviderKind::Auggie,
    binary: "auggie",
    display: "Auggie",
    args: &["--acp"],
    openrouter: false,
    ollama: false,
    subagents: false,
    dirs: &[]
);

simple_acp_dialect!(
    MiMoDialect,
    provider: ProviderKind::MiMo,
    binary: "mimo",
    display: "MiMo",
    args: &["acp"],
    openrouter: true,
    ollama: true,
    subagents: false,
    dirs: &[]
);

simple_acp_dialect!(
    CodeBuddyDialect,
    provider: ProviderKind::CodeBuddy,
    binary: "codebuddy",
    display: "CodeBuddy",
    args: &["acp"],
    openrouter: false,
    ollama: false,
    subagents: false,
    dirs: &[]
);

simple_acp_dialect!(
    DshDialect,
    provider: ProviderKind::Dsh,
    binary: "dsh",
    display: "dsh",
    args: &["acp"],
    openrouter: true,
    ollama: true,
    subagents: false,
    dirs: &[".local/bin"]
);

simple_acp_dialect!(
    FxDialect,
    provider: ProviderKind::Fx,
    binary: "fx",
    display: "fx",
    args: &["acp"],
    openrouter: true,
    ollama: true,
    subagents: false,
    dirs: &[".fx/bin"]
);
