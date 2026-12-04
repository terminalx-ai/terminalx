//! Strict spec-compliant ACP v1/v2 dialect for ACP Registry & local custom
//! ACP agents. Never adds vendor workarounds or agent-specific branches.

use crate::structured_chat::acp::dialect::{AcpDialect, AcpLaunchSpec};
use crate::structured_chat::provider::ProviderKind;

pub struct GenericAcpDialect {
    pub provider: ProviderKind,
}

impl GenericAcpDialect {
    pub fn new(provider: ProviderKind) -> Self {
        Self { provider }
    }
}

impl AcpDialect for GenericAcpDialect {
    fn launch_spec(&self) -> AcpLaunchSpec {
        let binary: &'static str = match &self.provider {
            ProviderKind::Acp(_) => "acp-agent",
            other => Box::leak(other.default_binary().to_string().into_boxed_str()),
        };
        let display: &'static str = match &self.provider {
            ProviderKind::Acp(_) => "ACP Agent",
            other => Box::leak(other.display_name().to_string().into_boxed_str()),
        };
        AcpLaunchSpec {
            provider: self.provider.clone(),
            default_binary: binary,
            display_name: display,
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
}
