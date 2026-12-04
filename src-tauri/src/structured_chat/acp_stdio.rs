//! Backwards-compatible shim re-exporting the dialect-driven ACP v1/v2 driver
//! (`crate::structured_chat::acp`) and Pi RPC driver (`crate::structured_chat::pi_rpc`).

pub use crate::structured_chat::acp::{
    apply_ollama_env, build_acp_command, cached_models, dialect_for, discover_acp_models,
    invalidate_cache, launch_spec_for, normalize_ollama_openai_base_url, resolve_provider_binary,
    AcpDialect, AcpLaunchSpec, AcpParseOutput, AcpProtocol, AcpStdioDriver,
};
