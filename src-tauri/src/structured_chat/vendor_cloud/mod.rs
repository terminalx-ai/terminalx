//! Vendor-hosted cloud chat drivers for Claude Code (`claude-cloud`) and
//! Codex (`codex-cloud`).
//!
//! Each driver implements [`crate::structured_chat::provider::StructuredProvider`]
//! purely in Rust by invoking the vendor's own official CLI against the user's
//! existing subscription sign-in — never handling vendor session tokens or
//! undocumented private APIs directly.

pub mod claude;
pub mod claude_transcript;
pub mod codex;
pub mod store;

use std::process::Command;

pub use claude::ClaudeCloudDriver;
pub use codex::CodexCloudDriver;

/// Harness identifiers for vendor-hosted cloud chat execution.
pub const CLAUDE_CLOUD_HARNESS: &str = "claude-cloud";
pub const CODEX_CLOUD_HARNESS: &str = "codex-cloud";

/// Whether `harness` identifies a vendor-hosted cloud chat provider.
pub fn is_vendor_cloud_harness(harness: &str) -> bool {
    matches!(
        harness.trim().to_ascii_lowercase().as_str(),
        CLAUDE_CLOUD_HARNESS | CODEX_CLOUD_HARNESS
    )
}

/// The local counterpart harness (`"claude"` or `"codex"`) whose binary,
/// configuration, and subscription sign-in back a vendor cloud harness.
pub fn local_harness_for_cloud(harness: &str) -> Option<&'static str> {
    match harness.trim().to_ascii_lowercase().as_str() {
        CLAUDE_CLOUD_HARNESS => Some("claude"),
        CODEX_CLOUD_HARNESS => Some("codex"),
        _ => None,
    }
}

/// The vendor cloud counterpart for a local harness, if supported.
pub fn cloud_harness_for_local(harness: &str) -> Option<&'static str> {
    match harness.trim().to_ascii_lowercase().as_str() {
        "claude" => Some(CLAUDE_CLOUD_HARNESS),
        "codex" => Some(CODEX_CLOUD_HARNESS),
        _ => None,
    }
}

/// Whether this host OS supports vendor cloud chat execution.
///
/// Currently offered on macOS and Linux where `SIGINT` reliably forwards
/// cancellation to Codex Cloud and hidden PTY startup is supported for Claude
/// Cloud.
pub fn vendor_cloud_supported_on_host() -> bool {
    cfg!(unix)
}

/// Classified failure category returned by vendor cloud turn execution.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VendorCloudErrorKind {
    /// The CLI reported an unauthenticated or expired subscription session.
    SignedOut,
    /// The remote cloud thread already has an active turn running.
    Busy,
    /// Any other CLI, timeout, or protocol failure.
    Failed,
}

/// Structured error from a vendor cloud turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VendorCloudError {
    pub kind: VendorCloudErrorKind,
    pub message: String,
}

impl VendorCloudError {
    pub fn new(kind: VendorCloudErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::new(VendorCloudErrorKind::Failed, message)
    }

    pub fn signed_out(message: impl Into<String>) -> Self {
        Self::new(VendorCloudErrorKind::SignedOut, message)
    }
}

impl std::fmt::Display for VendorCloudError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for VendorCloudError {}

/// Environment variables removed before invoking Claude Code for cloud
/// execution so billing and authentication always route through the signed-in
/// `claude.ai` subscription rather than an API key or third-party cloud route.
const CLAUDE_NON_SUBSCRIPTION_ENV: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH",
];

/// Environment variables removed before invoking Codex for cloud execution so
/// authentication always routes through the signed-in ChatGPT subscription.
const CODEX_NON_SUBSCRIPTION_ENV: &[&str] = &[
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_BASE",
];

/// Remove API-key and third-party gateway environment variables so vendor cloud
/// invocations use the local CLI's subscription sign-in.
pub fn strip_claude_non_subscription_env(cmd: &mut Command) {
    for key in CLAUDE_NON_SUBSCRIPTION_ENV {
        cmd.env_remove(key);
    }
}

/// Remove OpenAI API-key and custom endpoint environment variables so Codex
/// Cloud invocations use the local CLI's ChatGPT subscription sign-in.
pub fn strip_codex_non_subscription_env(cmd: &mut Command) {
    for key in CODEX_NON_SUBSCRIPTION_ENV {
        cmd.env_remove(key);
    }
}

/// Remove Claude non-subscription environment entries from a key-value map
/// (used when building a `portable_pty::CommandBuilder`).
pub fn strip_claude_non_subscription_keys(keys: &mut Vec<String>) {
    for key in CLAUDE_NON_SUBSCRIPTION_ENV {
        if !keys.iter().any(|existing| existing == key) {
            keys.push((*key).to_string());
        }
    }
}

/// Strip ANSI CSI, OSC, DCS, and keyboard-mode escape sequences from terminal
/// output so screen text can be matched reliably.
pub fn strip_ansi_sequences(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                // CSI sequence: ESC [ ... final byte in 0x40..=0x7E
                b'[' => {
                    i += 1;
                    while i < bytes.len() {
                        let b = bytes[i];
                        i += 1;
                        if (0x40..=0x7e).contains(&b) {
                            break;
                        }
                    }
                }
                // OSC sequence: ESC ] ... terminated by BEL (0x07) or ST (ESC \)
                b']' => {
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                // DCS / SOS / PM / APC: ESC P/X/^/_ ... terminated by ST (ESC \)
                b'P' | b'X' | b'^' | b'_' => {
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                // Two-byte escape sequence (e.g. ESC ( B, ESC =, ESC >)
                b'(' | b')' | b'*' | b'+' => {
                    i = (i + 2).min(bytes.len());
                }
                _ => {
                    i += 1;
                }
            }
            continue;
        }
        // Advance one UTF-8 char.
        if let Some(ch) = input[i..].chars().next() {
            if !ch.is_control() || ch == '\n' || ch == '\r' || ch == '\t' {
                out.push(ch);
            }
            i += ch.len_utf8();
        } else {
            i += 1;
        }
    }
    out
}

/// Safely truncate a string to at most `max_bytes` UTF-8 bytes from the end.
pub fn tail_chars(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        text.to_string()
    } else {
        text.chars().skip(total - max_chars).collect()
    }
}

/// Safely truncate a string to at most `max_chars` UTF-8 characters from the start.
pub fn head_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vendor_cloud_harness_helpers_map_between_local_and_cloud_pairs() {
        assert!(is_vendor_cloud_harness("claude-cloud"));
        assert!(is_vendor_cloud_harness("codex-cloud"));
        assert!(is_vendor_cloud_harness("CLAUDE-CLOUD"));
        assert!(!is_vendor_cloud_harness("claude"));
        assert!(!is_vendor_cloud_harness("codex"));

        assert_eq!(local_harness_for_cloud("claude-cloud"), Some("claude"));
        assert_eq!(local_harness_for_cloud("codex-cloud"), Some("codex"));
        assert_eq!(local_harness_for_cloud("claude"), None);

        assert_eq!(cloud_harness_for_local("claude"), Some("claude-cloud"));
        assert_eq!(cloud_harness_for_local("codex"), Some("codex-cloud"));
        assert_eq!(cloud_harness_for_local("gemini"), None);
    }

    #[test]
    fn ansi_stripper_removes_csi_osc_and_keyboard_mode_sequences() {
        let raw = "\x1b[?2004h\x1b[>1u\x1b]0;Claude Code\x07View: \x1b[36mhttps://claude.ai/code/session_AbC12345678?foo=1\x1b[0m\r\n";
        let clean = strip_ansi_sequences(raw);
        assert_eq!(
            clean,
            "View: https://claude.ai/code/session_AbC12345678?foo=1\r\n"
        );
    }
}
