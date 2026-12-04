//! Official ACP Registry client & built-in curated catalog
//! (`https://agentclientprotocol.com/get-started/registry`).
//!
//! Lets users browse community ACP agents compatible with their OS/arch and add
//! them directly to TerminalX's ACP agent list with optional SHA-256 verification.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const ACP_REGISTRY_URL: &str =
    "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpRegistryEntry {
    pub id: String,
    pub name: String,
    pub description: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_hint: Option<String>,
    #[serde(default)]
    pub supports_openrouter: bool,
    #[serde(default)]
    pub built_in: bool,
}

/// Curated offline fallback catalog of popular ACP agents (used immediately when
/// offline or merged with live registry entries).
pub fn curated_catalog() -> Vec<AcpRegistryEntry> {
    vec![
        AcpRegistryEntry {
            id: "antigravity".into(),
            name: "Antigravity".into(),
            description: "Google Antigravity ACP agent (Gemini 4 Neon, Carbon, Argon, 3.8 Flash & plan Claude/GPT models).".into(),
            command: "agy".into(),
            args: vec!["acp".into()],
            version: Some("1.5.22".into()),
            homepage: Some("https://antigravity.google/docs/getting-started".into()),
            install_hint: Some("curl -fsSL https://antigravity.google/cli/install.sh | bash".into()),
            supports_openrouter: false,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "opencode".into(),
            name: "OpenCode".into(),
            description: "Open-source coding agent supporting OpenRouter and 235+ model providers.".into(),
            command: "opencode".into(),
            args: vec!["acp".into()],
            version: None,
            homepage: Some("https://opencode.ai/docs".into()),
            install_hint: Some("curl -fsSL https://opencode.ai/install | bash".into()),
            supports_openrouter: true,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "pi".into(),
            name: "Pi".into(),
            description: "Ultra-fast RPC coding agent supporting OpenRouter, Anthropic, OpenAI, Google, and Ollama.".into(),
            command: "pi".into(),
            args: vec!["--mode".into(), "rpc".into()],
            version: None,
            homepage: Some("https://pi.dev".into()),
            install_hint: Some("npm install -g @earendil-works/pi-coding-agent".into()),
            supports_openrouter: true,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "omp".into(),
            name: "omp".into(),
            description: "Multi-provider ACP coding agent with OpenRouter, Ollama, and reasoning level support.".into(),
            command: "omp".into(),
            args: vec!["acp".into()],
            version: None,
            homepage: Some("https://omp.sh".into()),
            install_hint: Some("curl -fsSL https://omp.sh/install | sh".into()),
            supports_openrouter: true,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "grok".into(),
            name: "Grok Build".into(),
            description: "xAI Grok Build coding agent over ACP stdio.".into(),
            command: "grok".into(),
            args: vec!["agent".into(), "--no-leader".into(), "stdio".into()],
            version: None,
            homepage: Some("https://docs.x.ai/build/overview".into()),
            install_hint: Some("curl -fsSL https://x.ai/cli/install.sh | bash".into()),
            supports_openrouter: false,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "gemini".into(),
            name: "Gemini CLI".into(),
            description: "Google Gemini CLI running over `--experimental-acp`.".into(),
            command: "gemini".into(),
            args: vec!["--experimental-acp".into()],
            version: None,
            homepage: Some("https://github.com/google-gemini/gemini-cli".into()),
            install_hint: Some("npm install -g @google/gemini-cli".into()),
            supports_openrouter: false,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "copilot".into(),
            name: "GitHub Copilot".into(),
            description: "GitHub Copilot CLI agent over ACP (`copilot --acp`).".into(),
            command: "copilot".into(),
            args: vec!["--acp".into()],
            version: None,
            homepage: Some("https://docs.github.com/copilot".into()),
            install_hint: Some("npm install -g @github/copilot".into()),
            supports_openrouter: false,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "cursor".into(),
            name: "Cursor".into(),
            description: "Cursor CLI (`cursor-agent acp`) with parameterized model selection.".into(),
            command: "cursor-agent".into(),
            args: vec!["acp".into()],
            version: None,
            homepage: Some("https://cursor.com/cli".into()),
            install_hint: Some("curl https://cursor.com/install -fsS | bash".into()),
            supports_openrouter: false,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "kiro".into(),
            name: "Kiro".into(),
            description: "AWS Kiro CLI agent over ACP.".into(),
            command: "kiro-cli".into(),
            args: vec!["acp".into()],
            version: None,
            homepage: Some("https://kiro.dev/cli".into()),
            install_hint: Some("curl -fsSL https://cli.kiro.dev/install | bash".into()),
            supports_openrouter: false,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "hermes".into(),
            name: "Hermes Agent".into(),
            description: "Nous Research Hermes Agent supporting OpenRouter and local models over ACP.".into(),
            command: "hermes".into(),
            args: vec!["acp".into()],
            version: None,
            homepage: Some("https://hermes-agent.nousresearch.com".into()),
            install_hint: Some("curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash".into()),
            supports_openrouter: true,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "goose".into(),
            name: "Goose".into(),
            description: "Block's open-source Goose coding agent supporting OpenRouter and multi-provider LLMs.".into(),
            command: "goose".into(),
            args: vec!["acp".into()],
            version: None,
            homepage: Some("https://block.github.io/goose".into()),
            install_hint: Some("curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash".into()),
            supports_openrouter: true,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "cline".into(),
            name: "Cline".into(),
            description: "Cline CLI agent supporting OpenRouter, Anthropic, OpenAI, and Bedrock over ACP.".into(),
            command: "cline".into(),
            args: vec!["acp".into()],
            version: None,
            homepage: Some("https://cline.bot".into()),
            install_hint: Some("npm install -g cline".into()),
            supports_openrouter: true,
            built_in: true,
        },
        AcpRegistryEntry {
            id: "devin".into(),
            name: "Devin".into(),
            description: "Cognition Devin CLI agent over ACP.".into(),
            command: "devin".into(),
            args: vec!["acp".into()],
            version: None,
            homepage: Some("https://docs.devin.ai/cli".into()),
            install_hint: Some("curl -fsSL https://cli.devin.ai/install.sh | bash".into()),
            supports_openrouter: false,
            built_in: true,
        },
    ]
}

/// Verify SHA-256 hex digest of a downloaded ACP registry artifact.
#[allow(dead_code)]
pub fn verify_sha256(bytes: &[u8], expected_hex: &str) -> bool {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let actual = format!("{:x}", hasher.finalize());
    actual.eq_ignore_ascii_case(expected_hex.trim())
}

/// Fetch remote ACP Registry entries and merge them with the curated catalog
/// (falling back cleanly to the curated catalog when offline).
pub fn fetch_registry(include_remote: bool) -> Vec<AcpRegistryEntry> {
    let mut entries = curated_catalog();
    if !include_remote {
        return entries;
    }
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(5))
        .build();
    let Ok(resp) = agent.get(ACP_REGISTRY_URL).call() else {
        return entries;
    };
    let Ok(body) = resp.into_json::<Value>() else {
        return entries;
    };
    let Some(agents) = body["agents"].as_array() else {
        return entries;
    };
    for item in agents {
        let Some(id) = item["id"].as_str().filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        if entries.iter().any(|e| e.id == id) {
            continue;
        }
        let name = item["name"].as_str().unwrap_or(id).to_string();
        let description = item["description"].as_str().unwrap_or("").to_string();
        let command = item["command"]
            .as_str()
            .or_else(|| item["distribution"]["npx"]["package"].as_str())
            .unwrap_or(id)
            .to_string();
        let args = item["args"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_else(|| vec!["acp".into()]);
        entries.push(AcpRegistryEntry {
            id: id.to_string(),
            name,
            description,
            command,
            args,
            version: item["version"].as_str().map(str::to_owned),
            homepage: item["repository"]
                .as_str()
                .or_else(|| item["homepage"].as_str())
                .map(str::to_owned),
            install_hint: None,
            supports_openrouter: false,
            built_in: false,
        });
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_and_curated_catalog_work() {
        assert!(verify_sha256(
            b"hello",
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        ));
        assert!(!verify_sha256(b"hello", "0000"));
        let cat = curated_catalog();
        assert!(cat.iter().any(|e| e.id == "antigravity" && e.command == "agy"));
        assert!(cat.iter().any(|e| e.id == "opencode" && e.supports_openrouter));
        assert!(cat.iter().any(|e| e.id == "pi" && e.supports_openrouter));
        assert!(cat.iter().any(|e| e.id == "grok"));
    }
}
