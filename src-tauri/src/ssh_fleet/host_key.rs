//! Strict OpenSSH host-key inspection, SHA-256 fingerprint calculation, and explicit
//! user-approved `~/.ssh/known_hosts` management (zero blind TOFU).

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::deploy::{
    expand_tilde_path, redact_ssh_output, validate_config_path_is_regular_file,
    validate_identity_file_is_regular_file, validate_ssh_target,
};

/// Request to inspect a remote SSH host's key against `~/.ssh/known_hosts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectSshHostKeyRequest {
    /// SSH host alias or `user@hostname`.
    pub target: String,
    /// Optional explicit SSH port override.
    #[serde(default)]
    pub ssh_port: Option<u16>,
    /// Optional explicit identity file (validated if provided).
    #[serde(default)]
    pub identity_file: Option<String>,
    /// Optional explicit SSH config file path (`-F`).
    #[serde(default)]
    pub config_path: Option<String>,
}

/// One parsed SSH host public key and its OpenSSH `SHA256:...` fingerprint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHostKeyFingerprint {
    pub key_type: String,
    pub sha256: String,
    pub raw_key: String,
}

/// Result of inspecting a remote SSH host key before connecting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHostKeyInspection {
    pub host: String,
    pub port: u16,
    pub known: bool,
    pub changed: bool,
    pub fingerprints: Vec<SshHostKeyFingerprint>,
    pub known_hosts_line: Option<String>,
    pub remediation_command: Option<String>,
}

/// Explicitly approved first-time SSH host key to append to `~/.ssh/known_hosts` (mode 0600).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustSshHostKeyRequest {
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub key_type: String,
    pub raw_key: String,
    pub expected_sha256: String,
}

fn default_ssh_port() -> u16 {
    22
}

/// Confirmation returned after writing a verified host key to `~/.ssh/known_hosts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustSshHostKeyResult {
    pub host: String,
    pub port: u16,
    pub known_hosts_line: String,
}

/// Format the OpenSSH `known_hosts` host pattern: `host` for port 22, `[host]:port` otherwise.
pub fn known_hosts_lookup_name(host: &str, port: u16) -> String {
    let host = host.trim();
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

/// Build the exact `ssh-keygen -R` remediation command for a changed host key.
pub fn remediation_command_for(host: &str, port: u16) -> String {
    let lookup = known_hosts_lookup_name(host, port);
    if port == 22 {
        format!("ssh-keygen -R {lookup}")
    } else {
        format!("ssh-keygen -R '{lookup}'")
    }
}

/// Compute OpenSSH's canonical `SHA256:<base64-no-pad>` fingerprint from a base64 public key blob.
pub fn compute_ssh_key_sha256(raw_key: &str) -> Result<String, String> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\0')
    {
        return Err("Invalid SSH public key blob".to_string());
    }
    let bytes = STANDARD
        .decode(trimmed)
        .map_err(|e| format!("Invalid base64 SSH public key blob: {e}"))?;
    if bytes.is_empty() {
        return Err("Empty SSH public key blob".to_string());
    }
    let digest = Sha256::digest(&bytes);
    Ok(format!("SHA256:{}", STANDARD_NO_PAD.encode(digest)))
}

fn validate_key_type(key_type: &str) -> Result<&str, String> {
    let trimmed = key_type.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '@'))
    {
        return Err(format!("Invalid SSH host key type: {key_type:?}"));
    }
    Ok(trimmed)
}

fn validate_host_name(host: &str) -> Result<&str, String> {
    let trimmed = host.trim();
    if trimmed.is_empty()
        || trimmed.len() > 255
        || trimmed.starts_with('-')
        || trimmed
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '\0' | '[' | ']' | ',' | '*'))
    {
        return Err(format!("Invalid SSH host name: {host:?}"));
    }
    Ok(trimmed)
}

fn key_type_rank(key_type: &str) -> u8 {
    match key_type {
        "ssh-ed25519" => 0,
        "ecdsa-sha2-nistp256" => 1,
        "ecdsa-sha2-nistp384" => 2,
        "ecdsa-sha2-nistp521" => 3,
        "rsa-sha2-512" => 4,
        "rsa-sha2-256" => 5,
        "ssh-rsa" => 6,
        _ => 7,
    }
}

/// Parse `ssh-keygen -F` or `ssh-keyscan` stdout lines into deduplicated, preference-sorted fingerprints.
pub fn parse_host_key_lines(output: &str) -> Vec<SshHostKeyFingerprint> {
    let mut keys: Vec<SshHostKeyFingerprint> = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(_host_field) = parts.next() else {
            continue;
        };
        let Some(key_type) = parts.next() else {
            continue;
        };
        let Some(raw_key) = parts.next() else {
            continue;
        };
        if validate_key_type(key_type).is_err() {
            continue;
        }
        let Ok(sha256) = compute_ssh_key_sha256(raw_key) else {
            continue;
        };
        if !keys
            .iter()
            .any(|k| k.key_type == key_type && k.raw_key == raw_key)
        {
            keys.push(SshHostKeyFingerprint {
                key_type: key_type.to_string(),
                sha256,
                raw_key: raw_key.to_string(),
            });
        }
    }
    keys.sort_by(|a, b| {
        key_type_rank(&a.key_type)
            .cmp(&key_type_rank(&b.key_type))
            .then_with(|| a.key_type.cmp(&b.key_type))
            .then_with(|| a.sha256.cmp(&b.sha256))
    });
    keys
}

/// Parse `ssh-keygen -lf -` output lines as a secondary check / cross-validation helper.
pub fn parse_ssh_keygen_fingerprints(output: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() >= 2 && parts[1].starts_with("SHA256:") {
            let key_type = parts
                .last()
                .map(|s| s.trim_matches(|c| c == '(' || c == ')').to_string())
                .unwrap_or_default();
            out.push((parts[1].to_string(), key_type));
        }
    }
    out
}

/// Default path to `~/.ssh/known_hosts`.
pub fn default_known_hosts_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir()
        .ok_or_else(|| "Unable to locate user home directory for known_hosts".to_string())?;
    Ok(home.join(".ssh").join("known_hosts"))
}

/// Resolve an SSH target alias (or `user@host`) and optional overrides to `(effective_host, effective_port)`
/// using `ssh -G` when available, with a safe lexical fallback.
pub fn resolve_ssh_host_and_port(
    target: &str,
    ssh_port: Option<u16>,
    config_path: Option<&str>,
) -> Result<(String, u16), String> {
    let clean_target = validate_ssh_target(target)?;
    if let Some(port) = ssh_port {
        if port == 0 {
            return Err("SSH port must be greater than 0".to_string());
        }
    }
    let resolved_config = match config_path.filter(|p| !p.trim().is_empty()) {
        Some(path) => Some(validate_config_path_is_regular_file(path)?),
        None => None,
    };

    let mut cmd = Command::new("ssh");
    cmd.arg("-G");
    if let Some(cfg) = &resolved_config {
        cmd.arg("-F").arg(cfg);
    }
    if let Some(port) = ssh_port {
        cmd.arg("-p").arg(port.to_string());
    }
    cmd.arg("--")
        .arg(clean_target)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Ok(output) = cmd.output() {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let mut host = None;
            let mut port = None;
            for line in stdout.lines() {
                if let Some((k, v)) = line.trim().split_once(' ') {
                    match k.to_ascii_lowercase().as_str() {
                        "hostname" if host.is_none() => host = Some(v.trim().to_string()),
                        "port" if port.is_none() => {
                            port = v.trim().parse::<u16>().ok().filter(|p| *p > 0);
                        }
                        _ => {}
                    }
                }
            }
            if let Some(h) = host.filter(|h| validate_host_name(h).is_ok()) {
                return Ok((h, ssh_port.or(port).unwrap_or(22)));
            }
        }
    }

    let fallback_host = clean_target
        .rsplit_once('@')
        .map(|(_, h)| h)
        .unwrap_or(clean_target);
    let valid_host = validate_host_name(fallback_host)?;
    Ok((valid_host.to_string(), ssh_port.unwrap_or(22)))
}

fn lookup_known_hosts_entries(
    lookup_name: &str,
    known_hosts_path: &Path,
) -> Result<Vec<SshHostKeyFingerprint>, String> {
    if !known_hosts_path.exists() {
        return Ok(Vec::new());
    }
    let output = Command::new("ssh-keygen")
        .arg("-F")
        .arg(lookup_name)
        .arg("-f")
        .arg(known_hosts_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Failed running ssh-keygen -F: {e}"))?;

    // `ssh-keygen -F` returns non-zero when the host is not found; stdout is empty in that case.
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_host_key_lines(&stdout))
}

fn scan_remote_host_keys(host: &str, port: u16) -> Result<Vec<SshHostKeyFingerprint>, String> {
    let output = Command::new("ssh-keyscan")
        .arg("-T")
        .arg("5")
        .arg("-p")
        .arg(port.to_string())
        .arg(host)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Failed running ssh-keyscan for {host}:{port}: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let keys = parse_host_key_lines(&stdout);
    if !keys.is_empty() {
        return Ok(keys);
    }

    let stderr = redact_ssh_output(String::from_utf8_lossy(&output.stderr).trim());
    if stderr.is_empty() {
        Err(format!("No SSH host keys returned by {host}:{port}"))
    } else {
        Err(format!(
            "Failed scanning SSH host key for {host}:{port}: {stderr}"
        ))
    }
}

/// Pure reconciliation between `known_hosts` entries and live `ssh-keyscan` entries.
pub fn reconcile_host_key_state(
    host: &str,
    port: u16,
    known_entries: Vec<SshHostKeyFingerprint>,
    scanned_entries: Option<Vec<SshHostKeyFingerprint>>,
) -> SshHostKeyInspection {
    let lookup_name = known_hosts_lookup_name(host, port);

    if !known_entries.is_empty() {
        if let Some(scanned) = scanned_entries.filter(|s| !s.is_empty()) {
            let matching: Vec<SshHostKeyFingerprint> = scanned
                .iter()
                .filter(|cand| {
                    known_entries
                        .iter()
                        .any(|k| k.key_type == cand.key_type && k.raw_key == cand.raw_key)
                })
                .cloned()
                .collect();

            if matching.is_empty() {
                return SshHostKeyInspection {
                    host: host.to_string(),
                    port,
                    known: true,
                    changed: true,
                    fingerprints: scanned,
                    known_hosts_line: None,
                    remediation_command: Some(remediation_command_for(host, port)),
                };
            }

            let preferred = &matching[0];
            return SshHostKeyInspection {
                host: host.to_string(),
                port,
                known: true,
                changed: false,
                known_hosts_line: Some(format!(
                    "{lookup_name} {} {}",
                    preferred.key_type, preferred.raw_key
                )),
                fingerprints: matching,
                remediation_command: None,
            };
        }

        let preferred = &known_entries[0];
        return SshHostKeyInspection {
            host: host.to_string(),
            port,
            known: true,
            changed: false,
            known_hosts_line: Some(format!(
                "{lookup_name} {} {}",
                preferred.key_type, preferred.raw_key
            )),
            fingerprints: known_entries,
            remediation_command: None,
        };
    }

    let fingerprints = scanned_entries.unwrap_or_default();
    let known_hosts_line = fingerprints
        .first()
        .map(|fp| format!("{lookup_name} {} {}", fp.key_type, fp.raw_key));
    SshHostKeyInspection {
        host: host.to_string(),
        port,
        known: false,
        changed: false,
        fingerprints,
        known_hosts_line,
        remediation_command: None,
    }
}

/// Inspect a remote SSH host's public keys against `~/.ssh/known_hosts`.
pub fn inspect_ssh_host_key(req: &InspectSshHostKeyRequest) -> Result<SshHostKeyInspection, String> {
    if let Some(key) = req.identity_file.as_deref().filter(|k| !k.trim().is_empty()) {
        validate_identity_file_is_regular_file(key)?;
    }
    let (host, port) =
        resolve_ssh_host_and_port(&req.target, req.ssh_port, req.config_path.as_deref())?;
    let known_hosts_path = default_known_hosts_path()?;
    inspect_ssh_host_key_at(&host, port, &known_hosts_path)
}

fn inspect_ssh_host_key_at(
    host: &str,
    port: u16,
    known_hosts_path: &Path,
) -> Result<SshHostKeyInspection, String> {
    let lookup_name = known_hosts_lookup_name(host, port);
    let known_entries = lookup_known_hosts_entries(&lookup_name, known_hosts_path)?;
    let scanned = match scan_remote_host_keys(host, port) {
        Ok(keys) => Some(keys),
        Err(err) => {
            if known_entries.is_empty() {
                return Err(err);
            }
            // Host is already trusted in known_hosts (e.g. reachable only via ProxyJump);
            // keep it trusted instead of failing inspection when direct ssh-keyscan cannot reach it.
            None
        }
    };
    Ok(reconcile_host_key_state(host, port, known_entries, scanned))
}

/// Append a user-approved first-time SSH host key to `~/.ssh/known_hosts` (mode 0600) after
/// verifying its SHA-256 fingerprint and checking that no conflicting key already exists.
pub fn trust_ssh_host_key(req: &TrustSshHostKeyRequest) -> Result<TrustSshHostKeyResult, String> {
    let known_hosts_path = default_known_hosts_path()?;
    trust_ssh_host_key_in_file(req, &known_hosts_path)
}

/// File-parameterized implementation of [`trust_ssh_host_key`] for hermetic testing.
pub fn trust_ssh_host_key_in_file(
    req: &TrustSshHostKeyRequest,
    known_hosts_path: &Path,
) -> Result<TrustSshHostKeyResult, String> {
    let host = validate_host_name(&req.host)?;
    if req.port == 0 {
        return Err("SSH port must be greater than 0".to_string());
    }
    let key_type = validate_key_type(&req.key_type)?;
    let raw_key = req.raw_key.trim();
    let actual_sha256 = compute_ssh_key_sha256(raw_key)?;
    if actual_sha256 != req.expected_sha256.trim() {
        return Err(format!(
            "SSH host key fingerprint mismatch for {host}: expected {}, got {actual_sha256}",
            req.expected_sha256.trim()
        ));
    }

    let lookup_name = known_hosts_lookup_name(host, req.port);
    let existing = lookup_known_hosts_entries(&lookup_name, known_hosts_path)?;
    let known_hosts_line = format!("{lookup_name} {key_type} {raw_key}");

    if existing
        .iter()
        .any(|entry| entry.key_type == key_type && entry.raw_key == raw_key)
    {
        return Ok(TrustSshHostKeyResult {
            host: host.to_string(),
            port: req.port,
            known_hosts_line,
        });
    }

    if !existing.is_empty() {
        let remediation = remediation_command_for(host, req.port);
        return Err(format!(
            "REMOTE HOST IDENTIFICATION HAS CHANGED for {lookup_name}. Refusing to overwrite existing known_hosts entry automatically. Verify the server key and run `{remediation}` before reconnecting."
        ));
    }

    if let Some(parent) = known_hosts_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating {}: {e}", parent.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }

    let needs_leading_newline = if known_hosts_path.exists() {
        let bytes = std::fs::read(known_hosts_path).unwrap_or_default();
        !bytes.is_empty() && !bytes.ends_with(b"\n")
    } else {
        false
    };

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(known_hosts_path)
        .map_err(|e| format!("Failed opening {}: {e}", known_hosts_path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(known_hosts_path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed setting 0600 on {}: {e}", known_hosts_path.display()))?;
    }

    if needs_leading_newline {
        writeln!(file).map_err(|e| format!("Failed writing newline to known_hosts: {e}"))?;
    }
    writeln!(file, "{known_hosts_line}")
        .map_err(|e| format!("Failed appending host key to known_hosts: {e}"))?;

    Ok(TrustSshHostKeyResult {
        host: host.to_string(),
        port: req.port,
        known_hosts_line,
    })
}

/// Detect OpenSSH host-key verification or changed-host-key failures in stderr and return a clear,
/// redacted message including the exact `ssh-keygen -R ...` remediation command when applicable.
pub fn format_host_key_ssh_error(
    stderr: &str,
    target: &str,
    ssh_port: Option<u16>,
    config_path: Option<&str>,
) -> Option<String> {
    let lower = stderr.to_ascii_lowercase();
    let changed = lower.contains("remote host identification has changed")
        || lower.contains("offending ")
        || lower.contains("it is possible that someone is doing something nasty");
    let verification_failed = lower.contains("host key verification failed");

    if !changed && !verification_failed {
        return None;
    }

    let (host, port) = resolve_ssh_host_and_port(target, ssh_port, config_path).unwrap_or_else(|_| {
        let fallback = target.rsplit_once('@').map(|(_, h)| h).unwrap_or(target);
        (fallback.to_string(), ssh_port.unwrap_or(22))
    });
    let lookup_name = known_hosts_lookup_name(&host, port);
    let remediation = remediation_command_for(&host, port);

    if changed {
        Some(format!(
            "SSH host key changed for {lookup_name} (possible MITM or rebuilt VM). Verify the server's new fingerprint, then run `{remediation}` before reconnecting."
        ))
    } else {
        let expanded_kh = expand_tilde_path("~/.ssh/known_hosts");
        Some(format!(
            "SSH host key for {lookup_name} is not trusted in {expanded_kh}. Inspect and approve its SHA-256 fingerprint before connecting (or run `{remediation}` if the host was rebuilt)."
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Valid synthetic ssh-ed25519 public key blob (type "ssh-ed25519" + 32 zero bytes).
    const TEST_ED25519_KEY: &str =
        "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    // Distinct synthetic ssh-ed25519 public key blob (type "ssh-ed25519" + 32 0x01 bytes).
    const TEST_ED25519_KEY_B: &str =
        "AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB";

    #[test]
    fn known_hosts_lookup_and_remediation_handle_default_and_custom_ports() {
        assert_eq!(known_hosts_lookup_name("37.27.224.90", 22), "37.27.224.90");
        assert_eq!(
            known_hosts_lookup_name("37.27.224.90", 2222),
            "[37.27.224.90]:2222"
        );
        assert_eq!(
            remediation_command_for("37.27.224.90", 22),
            "ssh-keygen -R 37.27.224.90"
        );
        assert_eq!(
            remediation_command_for("37.27.224.90", 2222),
            "ssh-keygen -R '[37.27.224.90]:2222'"
        );
    }

    #[test]
    fn computes_openssh_sha256_fingerprint_and_prefers_ed25519() {
        let fp = compute_ssh_key_sha256(TEST_ED25519_KEY).unwrap();
        assert!(fp.starts_with("SHA256:"), "{fp}");
        assert!(!fp.contains('='), "OpenSSH SHA256 fingerprints omit base64 padding: {fp}");

        let scan_output = format!(
            "# comment line\n\
             37.27.224.90 ssh-rsa {TEST_ED25519_KEY_B}\n\
             37.27.224.90 ssh-ed25519 {TEST_ED25519_KEY}\n"
        );
        let parsed = parse_host_key_lines(&scan_output);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].key_type, "ssh-ed25519");
        assert_eq!(parsed[0].sha256, fp);
        assert_eq!(parsed[1].key_type, "ssh-rsa");
    }

    #[test]
    fn reconciles_unknown_known_and_changed_host_keys() {
        let fp_a = SshHostKeyFingerprint {
            key_type: "ssh-ed25519".into(),
            sha256: compute_ssh_key_sha256(TEST_ED25519_KEY).unwrap(),
            raw_key: TEST_ED25519_KEY.into(),
        };
        let fp_b = SshHostKeyFingerprint {
            key_type: "ssh-ed25519".into(),
            sha256: compute_ssh_key_sha256(TEST_ED25519_KEY_B).unwrap(),
            raw_key: TEST_ED25519_KEY_B.into(),
        };

        // First-time unknown host
        let unknown = reconcile_host_key_state("vm.example.com", 22, vec![], Some(vec![fp_a.clone()]));
        assert!(!unknown.known);
        assert!(!unknown.changed);
        assert_eq!(unknown.fingerprints.len(), 1);
        assert_eq!(
            unknown.known_hosts_line.as_deref(),
            Some(format!("vm.example.com ssh-ed25519 {TEST_ED25519_KEY}").as_str())
        );
        assert!(unknown.remediation_command.is_none());

        // Matching known host
        let known = reconcile_host_key_state(
            "vm.example.com",
            22,
            vec![fp_a.clone()],
            Some(vec![fp_a.clone()]),
        );
        assert!(known.known);
        assert!(!known.changed);
        assert!(known.remediation_command.is_none());

        // Changed host key -> must flag changed and provide ssh-keygen -R
        let changed = reconcile_host_key_state(
            "vm.example.com",
            2222,
            vec![fp_a],
            Some(vec![fp_b]),
        );
        assert!(changed.known);
        assert!(changed.changed);
        assert_eq!(
            changed.remediation_command.as_deref(),
            Some("ssh-keygen -R '[vm.example.com]:2222'")
        );
    }

    #[test]
    fn trust_ssh_host_key_verifies_fingerprint_sets_0600_and_blocks_changed_key() {
        let dir = tempfile::tempdir().unwrap();
        let kh_path = dir.path().join("known_hosts");
        let sha_a = compute_ssh_key_sha256(TEST_ED25519_KEY).unwrap();
        let sha_b = compute_ssh_key_sha256(TEST_ED25519_KEY_B).unwrap();

        // Wrong expected fingerprint must be rejected before touching disk.
        let mismatch = trust_ssh_host_key_in_file(
            &TrustSshHostKeyRequest {
                host: "10.0.0.5".into(),
                port: 2222,
                key_type: "ssh-ed25519".into(),
                raw_key: TEST_ED25519_KEY.into(),
                expected_sha256: "SHA256:wrong".into(),
            },
            &kh_path,
        );
        assert!(mismatch.is_err());
        assert!(!kh_path.exists());

        // Valid first-time trust writes known_hosts with mode 0600.
        let trusted = trust_ssh_host_key_in_file(
            &TrustSshHostKeyRequest {
                host: "10.0.0.5".into(),
                port: 2222,
                key_type: "ssh-ed25519".into(),
                raw_key: TEST_ED25519_KEY.into(),
                expected_sha256: sha_a.clone(),
            },
            &kh_path,
        )
        .unwrap();
        assert_eq!(
            trusted.known_hosts_line,
            format!("[10.0.0.5]:2222 ssh-ed25519 {TEST_ED25519_KEY}")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&kh_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Idempotent trust for same key does not duplicate the line.
        let again = trust_ssh_host_key_in_file(
            &TrustSshHostKeyRequest {
                host: "10.0.0.5".into(),
                port: 2222,
                key_type: "ssh-ed25519".into(),
                raw_key: TEST_ED25519_KEY.into(),
                expected_sha256: sha_a,
            },
            &kh_path,
        )
        .unwrap();
        assert_eq!(again.known_hosts_line, trusted.known_hosts_line);
        let content = std::fs::read_to_string(&kh_path).unwrap();
        assert_eq!(content.lines().count(), 1);

        // Conflicting key for the same host/port MUST be blocked with ssh-keygen -R guidance!
        let conflict = trust_ssh_host_key_in_file(
            &TrustSshHostKeyRequest {
                host: "10.0.0.5".into(),
                port: 2222,
                key_type: "ssh-ed25519".into(),
                raw_key: TEST_ED25519_KEY_B.into(),
                expected_sha256: sha_b,
            },
            &kh_path,
        )
        .unwrap_err();
        assert!(
            conflict.contains("REMOTE HOST IDENTIFICATION HAS CHANGED")
                && conflict.contains("ssh-keygen -R '[10.0.0.5]:2222'"),
            "unexpected conflict error: {conflict}"
        );
    }

    #[test]
    fn formats_changed_host_key_ssh_stderr_with_remediation_command() {
        let stderr = "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n\
                      @    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n\
                      @@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n\
                      Host key verification failed.\n";
        let formatted = format_host_key_ssh_error(stderr, "root@37.27.224.90", Some(2222), None)
            .expect("should detect changed host key");
        assert!(formatted.contains("ssh-keygen -R '[37.27.224.90]:2222'"), "{formatted}");

        assert!(format_host_key_ssh_error("Permission denied (publickey).", "root@37.27.224.90", None, None).is_none());
    }
}
