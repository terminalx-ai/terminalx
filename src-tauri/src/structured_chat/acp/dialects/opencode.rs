//! OpenCode 1.x / 2.x (`opencode acp`) dialect — unlocks OpenRouter and 235+
//! model providers with streaming deltas, reasoning effort variants, and
//! reactive background wakeups.
//!
//! Adapted from Orca's `opencode-dialect.ts` & `acp-launch-registry.ts` (MIT).

use std::process::Command;

use serde_json::Value;

use crate::structured_chat::acp::dialect::{
    parse_subagent_state, AcpDialect, AcpLaunchSpec, DialectNotification,
};
use crate::structured_chat::provider::{
    ProviderKind, StructuredEvent, StructuredSessionConfig,
};

pub struct OpenCodeDialect;

impl AcpDialect for OpenCodeDialect {
    fn launch_spec(&self) -> AcpLaunchSpec {
        AcpLaunchSpec {
            provider: ProviderKind::OpenCode,
            default_binary: "opencode",
            display_name: "OpenCode",
            min_version: None,
            prefer_resume: true,
            reactive_wakeups: true,
            prompt_steers: false,
            usage_ends_model_step: false,
            supports_thinking_levels: true,
            supports_elicitation_forms: true,
            supports_subagents: true,
            supports_openrouter: true,
            supports_ollama_override: true,
            home_install_dirs: &[".opencode/bin"],
        }
    }

    fn build_args(&self, config: &StructuredSessionConfig) -> Vec<String> {
        let mut args = vec!["acp".to_string()];
        if let Some(model) = config.model.as_deref().filter(|m| !m.trim().is_empty()) {
            args.push("--model".to_string());
            args.push(model.to_string());
        }
        args
    }

    fn configure_env(&self, cmd: &mut Command, config: &StructuredSessionConfig) {
        // Tell OpenCode 1.x/2.x it is running under an ACP host; 1.x disables
        // interactive TUI question prompts while 2.x negotiates ACP forms.
        cmd.env("OPENCODE_CLIENT", "acp");
        cmd.env("OPENCODE_ENABLE_QUESTION_TOOL", "false");
        if let Some(key) = config.api_key.as_deref().filter(|s| !s.trim().is_empty()) {
            cmd.env("OPENROUTER_API_KEY", key.trim());
        }
    }

    fn map_notification(&self, method: &str, params: &Value) -> Option<DialectNotification> {
        if method != "opencode/session/child_update" {
            return None;
        }
        let child_id = params["childSessionId"]
            .as_str()
            .or_else(|| params["sessionId"].as_str())
            .filter(|s| !s.trim().is_empty())?;
        let state = parse_subagent_state(params["state"].as_str().unwrap_or("working"));
        let label = params["label"]
            .as_str()
            .or_else(|| params["title"].as_str())
            .map(str::to_owned);
        Some(DialectNotification::Events(vec![
            StructuredEvent::SubagentUpdate {
                child_id: child_id.to_string(),
                label,
                state,
                tokens: params["tokens"].as_u64(),
                error: params["error"].as_str().map(str::to_owned),
            },
        ]))
    }
}
