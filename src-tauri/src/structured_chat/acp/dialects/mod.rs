//! Registry mapping every [`ProviderKind`] onto its [`AcpDialect`] and
//! [`AcpLaunchSpec`].

pub mod antigravity;
pub mod generic;
pub mod opencode;
pub mod tier1;

use std::sync::Arc;

use crate::structured_chat::acp::dialect::{AcpDialect, AcpLaunchSpec};
use crate::structured_chat::provider::ProviderKind;

/// Resolve the [`AcpDialect`] for a structured provider kind.
pub fn dialect_for(kind: &ProviderKind) -> Arc<dyn AcpDialect> {
    match kind {
        ProviderKind::Antigravity => Arc::new(antigravity::AntigravityDialect),
        ProviderKind::OpenCode => Arc::new(opencode::OpenCodeDialect),
        ProviderKind::Cursor => Arc::new(tier1::CursorDialect),
        ProviderKind::Grok => Arc::new(tier1::GrokDialect),
        ProviderKind::Gemini => Arc::new(tier1::GeminiCliDialect),
        ProviderKind::Omp => Arc::new(tier1::OmpDialect),
        ProviderKind::Copilot => Arc::new(tier1::CopilotDialect),
        ProviderKind::Kiro => Arc::new(tier1::KiroDialect),
        ProviderKind::Hermes => Arc::new(tier1::HermesDialect),
        ProviderKind::Goose => Arc::new(tier1::GooseDialect),
        ProviderKind::Cline => Arc::new(tier1::ClineDialect),
        ProviderKind::Devin => Arc::new(tier1::DevinDialect),
        ProviderKind::Kimi => Arc::new(tier1::KimiDialect),
        ProviderKind::Kilo => Arc::new(tier1::KiloDialect),
        ProviderKind::Qwen => Arc::new(tier1::QwenDialect),
        ProviderKind::Droid => Arc::new(tier1::DroidDialect),
        ProviderKind::Auggie => Arc::new(tier1::AuggieDialect),
        ProviderKind::MiMo => Arc::new(tier1::MiMoDialect),
        ProviderKind::CodeBuddy => Arc::new(tier1::CodeBuddyDialect),
        ProviderKind::Dsh => Arc::new(tier1::DshDialect),
        ProviderKind::Fx => Arc::new(tier1::FxDialect),
        other => Arc::new(generic::GenericAcpDialect::new(other.clone())),
    }
}

/// Resolve the [`AcpLaunchSpec`] for a structured provider kind.
pub fn launch_spec_for(kind: &ProviderKind) -> AcpLaunchSpec {
    dialect_for(kind).launch_spec()
}
