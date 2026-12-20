//! Opt-in local Hex push-to-talk integration probe and adapter.
//!
//! Strictly local, read-only, and optional: detects whether Hex (macOS app
//! bundle, CLI binary, or an explicitly configured loopback endpoint) is
//! installed without requiring it, never spawns processes or touches TCC
//! during discovery, and degrades cleanly to TerminalX's built-in local
//! transcription whenever Hex is absent or disabled.

use serde::Serialize;
#[cfg(any(target_os = "macos", test))]
use std::path::{Path, PathBuf};

/// Current status of the optional local Hex bridge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HexStatus {
    /// Whether Hex app bundle, CLI binary, or a valid local loopback endpoint was detected.
    pub installed: bool,
    /// Whether the user has opted into the Hex bridge in `transcription-personalization.json`.
    pub enabled: bool,
    /// Whether Hex integration is actively usable (`installed && enabled`).
    pub active: bool,
    /// Detected source: `"app"`, `"cli"`, `"endpoint"`, or `"none"`.
    pub source: &'static str,
    /// Local path or loopback endpoint detected, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    /// Short user-facing status note for Settings.
    pub message: String,
}

/// Only local loopback HTTP endpoints are permitted for an optional Hex hook.
#[cfg(any(target_os = "macos", test))]
pub fn is_loopback_endpoint(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 256
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    let Some(rest) = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
    else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    if let Some(ipv6_rest) = authority.strip_prefix("[::1]") {
        return ipv6_rest.is_empty()
            || ipv6_rest
                .strip_prefix(':')
                .is_some_and(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()));
    }
    let (host, port) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if !matches!(host, "127.0.0.1" | "localhost") {
        return false;
    }
    port.is_none_or(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
}

#[cfg(any(target_os = "macos", test))]
fn is_regular_executable(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

#[cfg(any(target_os = "macos", test))]
fn is_app_bundle(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
        && std::fs::metadata(path).is_ok_and(|meta| meta.is_dir())
}

/// Pure, injectable probe so tests can exercise every installation and fallback path
/// without touching host `/Applications` or environment variables.
#[cfg(any(target_os = "macos", test))]
pub fn probe_with(
    enabled: bool,
    endpoint_override: Option<&str>,
    bin_override: Option<&str>,
    app_candidates: &[PathBuf],
    cli_candidates: &[PathBuf],
) -> HexStatus {
    let detected = if let Some(url) = endpoint_override.map(str::trim).filter(|s| is_loopback_endpoint(s)) {
        Some(("endpoint", url.to_string()))
    } else if let Some(app) = app_candidates.iter().find(|p| is_app_bundle(p)) {
        Some(("app", app.to_string_lossy().to_string()))
    } else if let Some(bin) = bin_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| is_regular_executable(p))
    {
        Some(("cli", bin.to_string_lossy().to_string()))
    } else {
        cli_candidates
            .iter()
            .find(|p| is_regular_executable(p))
            .map(|cli| ("cli", cli.to_string_lossy().to_string()))
    };

    match detected {
        Some((source, location)) => {
            let active = enabled;
            let message = if active {
                "Hex detected locally and opt-in bridge is active. Falls back automatically to TerminalX's built-in local transcription if Hex is unavailable.".into()
            } else {
                "Hex detected locally (opt-in disabled). Using TerminalX's built-in local transcription.".into()
            };
            HexStatus {
                installed: true,
                enabled,
                active,
                source,
                location: Some(location),
                message,
            }
        }
        None => HexStatus {
            installed: false,
            enabled,
            active: false,
            source: "none",
            location: None,
            message: if enabled {
                "Hex is not installed on this Mac. Falling back cleanly to TerminalX's built-in local transcription.".into()
            } else {
                "Hex is not installed on this Mac. Using TerminalX's built-in local transcription.".into()
            },
        },
    }
}

/// Whether dictation should attempt the optional Hex bridge rather than going
/// directly to TerminalX's built-in local transcription pipeline.
#[allow(dead_code)]
pub fn should_use_hex_bridge(status: &HexStatus) -> bool {
    status.installed && status.enabled && status.active
}

/// Explains why dictation uses TerminalX's built-in local transcription instead of Hex.
#[allow(dead_code)]
pub fn fallback_reason(status: &HexStatus) -> Option<&'static str> {
    if should_use_hex_bridge(status) {
        None
    } else if !status.installed {
        Some("not_installed")
    } else {
        Some("disabled")
    }
}

/// Probe local Hex availability using the persisted opt-in flag in
/// `transcription-personalization.json`.
pub fn status() -> HexStatus {
    let enabled = super::personalization::load()
        .map(|data| data.options.hex_bridge)
        .unwrap_or(false);
    status_for_opt_in(enabled)
}

#[cfg(target_os = "macos")]
pub fn status_for_opt_in(enabled: bool) -> HexStatus {
    let endpoint = std::env::var("TERMINALX_HEX_ENDPOINT").ok();
    let bin = std::env::var("TERMINALX_HEX_BIN").ok();
    let mut app_candidates = vec![PathBuf::from("/Applications/Hex.app")];
    if let Some(home) = dirs::home_dir() {
        app_candidates.push(home.join("Applications").join("Hex.app"));
    }
    let cli_candidates = vec![
        PathBuf::from("/opt/homebrew/bin/hex-cli"),
        PathBuf::from("/usr/local/bin/hex-cli"),
    ];
    probe_with(
        enabled,
        endpoint.as_deref(),
        bin.as_deref(),
        &app_candidates,
        &cli_candidates,
    )
}

#[cfg(not(target_os = "macos"))]
pub fn status_for_opt_in(enabled: bool) -> HexStatus {
    HexStatus {
        installed: false,
        enabled,
        active: false,
        source: "none",
        location: None,
        message: "Hex integration is macOS-only. Using TerminalX's built-in transcription.".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn degrades_cleanly_when_hex_is_not_installed() {
        let off = probe_with(false, None, None, &[], &[]);
        assert!(!off.installed);
        assert!(!off.enabled);
        assert!(!off.active);
        assert_eq!(off.source, "none");
        assert!(!should_use_hex_bridge(&off));
        assert_eq!(fallback_reason(&off), Some("not_installed"));

        let on = probe_with(true, None, None, &[], &[]);
        assert!(!on.installed);
        assert!(on.enabled);
        assert!(!on.active);
        assert!(!should_use_hex_bridge(&on));
        assert_eq!(fallback_reason(&on), Some("not_installed"));
        assert!(on.message.contains("built-in local transcription"));
    }

    #[test]
    fn detects_app_bundle_and_respects_opt_in_flag() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Hex.app");
        std::fs::create_dir_all(app.join("Contents")).unwrap();

        let disabled = probe_with(false, None, None, std::slice::from_ref(&app), &[]);
        assert!(disabled.installed);
        assert!(!disabled.active);
        assert_eq!(disabled.source, "app");
        assert!(!should_use_hex_bridge(&disabled));
        assert_eq!(fallback_reason(&disabled), Some("disabled"));

        let enabled = probe_with(true, None, None, std::slice::from_ref(&app), &[]);
        assert!(enabled.installed);
        assert!(enabled.active);
        assert_eq!(enabled.source, "app");
        assert_eq!(enabled.location.as_deref(), Some(app.to_string_lossy().as_ref()));
        assert!(should_use_hex_bridge(&enabled));
        assert_eq!(fallback_reason(&enabled), None);
    }

    #[test]
    fn detects_cli_binary_when_app_bundle_is_absent() {
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("hex-cli");
        std::fs::write(&cli, "#!/bin/sh\n").unwrap();

        let status = probe_with(true, None, None, &[], std::slice::from_ref(&cli));
        assert!(status.installed);
        assert!(status.active);
        assert_eq!(status.source, "cli");
        assert!(should_use_hex_bridge(&status));
    }

    #[test]
    fn endpoint_override_allows_only_loopback_urls() {
        assert!(is_loopback_endpoint("http://127.0.0.1:8765/dictate"));
        assert!(is_loopback_endpoint("http://localhost:9000"));
        assert!(is_loopback_endpoint("http://[::1]:8765/hook"));
        assert!(!is_loopback_endpoint("https://example.com/hook"));
        assert!(!is_loopback_endpoint("http://127.0.0.1.evil.test:8765"));
        assert!(!is_loopback_endpoint("http://user:pass@127.0.0.1:8765"));
        assert!(!is_loopback_endpoint("file:///Applications/Hex.app"));

        let rejected = probe_with(true, Some("https://evil.example/hex"), None, &[], &[]);
        assert!(!rejected.installed);
        assert_eq!(rejected.source, "none");

        let accepted = probe_with(true, Some("http://127.0.0.1:41234/hex"), None, &[], &[]);
        assert!(accepted.installed);
        assert!(accepted.active);
        assert_eq!(accepted.source, "endpoint");
        assert_eq!(accepted.location.as_deref(), Some("http://127.0.0.1:41234/hex"));
    }
}
