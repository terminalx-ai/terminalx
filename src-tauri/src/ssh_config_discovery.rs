//! Safe, strictly read-only `~/.ssh/config` host parser for Quick Setup fleet discovery.
//!
//! Security & privacy guarantees:
//! - Strictly read-only: never spawns external commands, never modifies files, and never
//!   reads private keys, certificates, or shell commands.
//! - Returns only safe connection metadata (`alias`, `host_name`, `user`, `port`).
//! - Ignores wildcard/pattern/negated `Host` entries (`*`, `?`, `!`), `Match` blocks, and
//!   all sensitive or command-executing directives (`IdentityFile`, `CertificateFile`,
//!   `ProxyCommand`, `LocalCommand`, `RemoteCommand`, `SetEnv`, `SendEnv`, etc.).
//! - `Include` directives are bounded by recursion depth and file size and strictly confined
//!   inside the user's `.ssh` root directory; path traversal (`..`), out-of-tree paths, and
//!   symlinks escaping `.ssh` are silently refused.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Component, Path, PathBuf};

const MAX_INCLUDE_DEPTH: usize = 4;
const MAX_CONFIG_BYTES: u64 = 256 * 1024;
const MAX_DISCOVERED_HOSTS: usize = 128;

/// Safe, read-only metadata for a concrete host entry in `~/.ssh/config`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeSshHostEntry {
    /// Concrete `Host` alias declared in `~/.ssh/config` (never a wildcard or negated pattern).
    pub alias: String,
    /// Effective `HostName` (or `alias` when `HostName` is not explicitly configured).
    pub host_name: String,
    /// Effective `User`, if configured.
    pub user: Option<String>,
    /// Effective `Port` (defaults to 22).
    pub port: u16,
}

#[derive(Debug, Clone)]
enum BlockCondition {
    /// Active `Host` block with one or more OpenSSH patterns (may include wildcards/negations).
    HostPatterns(Vec<String>),
    /// Active `Match` block (always ignored for static read-only discovery).
    IgnoredMatch,
}

#[derive(Debug, Clone)]
struct SafeDirectiveRule {
    conditions: Vec<BlockCondition>,
    directive: SafeDirectiveKind,
    value: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SafeDirectiveKind {
    HostName,
    User,
    Port,
}

/// Discover safe SSH host metadata from the current user's `~/.ssh/config`.
/// Returns an empty list gracefully if the home directory or `~/.ssh/config` does not exist.
pub fn discover_default_ssh_config_hosts() -> Result<Vec<SafeSshHostEntry>, String> {
    let Some(home_dir) = dirs::home_dir() else {
        return Ok(Vec::new());
    };
    let config_path = home_dir.join(".ssh").join("config");
    discover_safe_ssh_hosts_from_path(&config_path, &home_dir)
}

/// Pure read-only discovery from `config_path`, confining any `Include` directives inside the
/// `.ssh` root directory (`config_path.parent()`, or `home_dir.join(".ssh")`).
pub fn discover_safe_ssh_hosts_from_path(
    config_path: &Path,
    home_dir: &Path,
) -> Result<Vec<SafeSshHostEntry>, String> {
    if !config_path.exists() {
        return Ok(Vec::new());
    }

    let ssh_root = config_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home_dir.join(".ssh"));
    let Ok(canonical_ssh_root) = std::fs::canonicalize(&ssh_root) else {
        return Ok(Vec::new());
    };
    let Ok(canonical_config) = std::fs::canonicalize(config_path) else {
        return Ok(Vec::new());
    };
    if !canonical_config.starts_with(&canonical_ssh_root) {
        return Ok(Vec::new());
    }

    let mut active_stack = HashSet::new();
    let mut budget = DiscoveryBudget {
        files_read: 0,
        bytes_read: 0,
    };
    let mut aliases: BTreeMap<String, ()> = BTreeMap::new();
    let mut rules: Vec<SafeDirectiveRule> = Vec::new();

    collect_config_file(
        &canonical_config,
        &canonical_ssh_root,
        home_dir,
        0,
        &mut active_stack,
        &mut budget,
        &mut aliases,
        &mut rules,
        &[],
    )?;

    let mut entries = Vec::with_capacity(aliases.len().min(MAX_DISCOVERED_HOSTS));
    for alias in aliases.into_keys().take(MAX_DISCOVERED_HOSTS) {
        let host_name = resolve_first_value(&alias, SafeDirectiveKind::HostName, &rules)
            .map(|raw| expand_safe_hostname_tokens(&raw, &alias))
            .unwrap_or_else(|| alias.clone());
        let user = resolve_first_value(&alias, SafeDirectiveKind::User, &rules);
        let port = resolve_first_value(&alias, SafeDirectiveKind::Port, &rules)
            .and_then(|raw| raw.parse::<u16>().ok())
            .filter(|port| *port > 0)
            .unwrap_or(22);

        entries.push(SafeSshHostEntry {
            alias,
            host_name,
            user,
            port,
        });
    }

    Ok(entries)
}

const MAX_INCLUDED_FILES: usize = 16;
const MAX_TOTAL_CONFIG_BYTES: u64 = 256 * 1024;

struct DiscoveryBudget {
    files_read: usize,
    bytes_read: u64,
}

/// Refuse filenames that look like private keys, known_hosts, or authorized_keys
/// so broad `Include` globs inside `~/.ssh` never read key material.
fn is_excluded_ssh_filename(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return true;
    };
    let lower = name.to_ascii_lowercase();
    lower.starts_with("id_")
        || lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower.ends_with(".pub")
        || lower.ends_with(".ppk")
        || lower.starts_with("known_hosts")
        || lower.starts_with("authorized_keys")
}

/// Open a regular file safely with `O_NOFOLLOW` on Unix to prevent symlink TOCTOU races,
/// verifying regular-file type and bounded size directly on the opened file descriptor.
fn read_safe_config_file(path: &Path, budget: &mut DiscoveryBudget) -> Option<String> {
    use std::io::Read;
    if budget.files_read >= MAX_INCLUDED_FILES || budget.bytes_read >= MAX_TOTAL_CONFIG_BYTES {
        return None;
    }
    if is_excluded_ssh_filename(path) {
        return None;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_CONFIG_BYTES {
        return None;
    }
    if budget.bytes_read.saturating_add(meta.len()) > MAX_TOTAL_CONFIG_BYTES {
        return None;
    }
    let mut raw = String::new();
    let remaining = (MAX_TOTAL_CONFIG_BYTES - budget.bytes_read).min(MAX_CONFIG_BYTES);
    file.take(remaining.saturating_add(1))
        .read_to_string(&mut raw)
        .ok()?;
    if raw.len() as u64 > remaining {
        return None;
    }
    // Defense in depth: immediately skip any file that contains PEM private-key blocks.
    if raw.contains("-----BEGIN ") {
        return None;
    }
    budget.files_read += 1;
    budget.bytes_read = budget.bytes_read.saturating_add(raw.len() as u64);
    Some(raw)
}

#[allow(clippy::too_many_arguments)]
fn collect_config_file(
    canonical_file: &Path,
    canonical_ssh_root: &Path,
    home_dir: &Path,
    depth: usize,
    active_stack: &mut HashSet<PathBuf>,
    budget: &mut DiscoveryBudget,
    aliases: &mut BTreeMap<String, ()>,
    rules: &mut Vec<SafeDirectiveRule>,
    inherited_conditions: &[BlockCondition],
) -> Result<(), String> {
    if depth > MAX_INCLUDE_DEPTH {
        return Ok(());
    }
    if !canonical_file.starts_with(canonical_ssh_root) {
        return Ok(());
    }
    // Recursion-stack cycle guard: prevents infinite cycles while preserving distinct
    // Host inclusion contexts for shared config fragments.
    if !active_stack.insert(canonical_file.to_path_buf()) {
        return Ok(());
    }
    let result = (|| -> Result<(), String> {
        let Some(raw) = read_safe_config_file(canonical_file, budget) else {
            return Ok(());
        };

        let mut current_condition = BlockCondition::HostPatterns(vec!["*".to_string()]);

        for line in raw.lines() {
            let Some((directive, args)) = parse_config_line(line) else {
                continue;
            };

            let mut combined_conditions = Vec::with_capacity(inherited_conditions.len() + 1);
            combined_conditions.extend_from_slice(inherited_conditions);
            combined_conditions.push(current_condition.clone());

            match directive.as_str() {
                "host" => {
                    if !args.is_empty() {
                        for pattern in &args {
                            if is_concrete_safe_alias(pattern) && aliases.len() < MAX_DISCOVERED_HOSTS {
                                aliases.entry(pattern.clone()).or_insert(());
                            }
                        }
                        current_condition = BlockCondition::HostPatterns(args);
                    } else {
                        current_condition = BlockCondition::IgnoredMatch;
                    }
                }
                "match" => {
                    // Match blocks are conditional/dynamic and intentionally ignored.
                    current_condition = BlockCondition::IgnoredMatch;
                }
                "include" => {
                    if combined_conditions
                        .iter()
                        .any(|cond| matches!(cond, BlockCondition::IgnoredMatch))
                    {
                        continue;
                    }
                    for raw_pattern in &args {
                        for included in
                            resolve_safe_include_paths(raw_pattern, canonical_ssh_root, home_dir)
                        {
                            collect_config_file(
                                &included,
                                canonical_ssh_root,
                                home_dir,
                                depth + 1,
                                active_stack,
                                budget,
                                aliases,
                                rules,
                                &combined_conditions,
                            )?;
                        }
                    }
                }
                "hostname" => {
                    if let Some(val) = args.first() {
                        if is_safe_metadata_value(val) {
                            rules.push(SafeDirectiveRule {
                                conditions: combined_conditions,
                                directive: SafeDirectiveKind::HostName,
                                value: val.clone(),
                            });
                        }
                    }
                }
                "user" => {
                    if let Some(val) = args.first() {
                        if is_safe_metadata_value(val) {
                            rules.push(SafeDirectiveRule {
                                conditions: combined_conditions,
                                directive: SafeDirectiveKind::User,
                                value: val.clone(),
                            });
                        }
                    }
                }
                "port" => {
                    if let Some(val) = args.first() {
                        if val.parse::<u16>().is_ok_and(|port| port > 0) {
                            rules.push(SafeDirectiveRule {
                                conditions: combined_conditions,
                                directive: SafeDirectiveKind::Port,
                                value: val.clone(),
                            });
                        }
                    }
                }
                // All other directives (IdentityFile, ProxyCommand, LocalCommand, SetEnv, etc.)
                // are intentionally ignored so secrets and command strings are never collected.
                _ => {}
            }
        }

        Ok(())
    })();
    active_stack.remove(canonical_file);
    result
}

/// Resolve an `Include` pattern strictly inside `canonical_ssh_root`.
/// Refuses any `..` traversal components, paths outside `.ssh`, or symlinks escaping `.ssh`.
fn resolve_safe_include_paths(
    raw_pattern: &str,
    canonical_ssh_root: &Path,
    home_dir: &Path,
) -> Vec<PathBuf> {
    let trimmed = raw_pattern.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Vec::new();
    }

    let expanded = if trimmed == "~" {
        home_dir.to_path_buf()
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        home_dir.join(rest)
    } else {
        let candidate = Path::new(trimmed);
        if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            canonical_ssh_root.join(candidate)
        }
    };

    // Refuse explicit parent-directory traversal anywhere in the include path.
    if expanded
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Vec::new();
    }

    let mut matched = Vec::new();
    let has_glob = trimmed.contains('*') || trimmed.contains('?');
    if !has_glob {
        if let Ok(canonical) = std::fs::canonicalize(&expanded) {
            if canonical.starts_with(canonical_ssh_root) && canonical.is_file() {
                matched.push(canonical);
            }
        }
        return matched;
    }

    // Support single-directory filename globs inside `.ssh` (e.g. `config.d/*.conf`).
    let Some(parent_dir) = expanded.parent() else {
        return Vec::new();
    };
    let Some(file_pattern) = expanded.file_name().and_then(|s| s.to_str()) else {
        return Vec::new();
    };
    // Asked of the pattern as written: the folder it is in may have such a name
    // itself, and on Windows every canonical path starts with `\\?\`.
    if Path::new(trimmed).parent().is_some_and(|parent| parent.to_string_lossy().contains(['*', '?'])) {
        return Vec::new();
    }

    let Ok(canonical_parent) = std::fs::canonicalize(parent_dir) else {
        return Vec::new();
    };
    if !canonical_parent.starts_with(canonical_ssh_root) {
        return Vec::new();
    }

    let Ok(entries) = std::fs::read_dir(&canonical_parent) else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !wildcard_match(file_pattern, name_str) {
            continue;
        }
        if let Ok(canonical) = std::fs::canonicalize(entry.path()) {
            if canonical.starts_with(canonical_ssh_root) && canonical.is_file() {
                matched.push(canonical);
            }
        }
    }

    matched.sort();
    matched
}

fn parse_config_line(raw_line: &str) -> Option<(String, Vec<String>)> {
    let stripped = strip_inline_comment(raw_line).trim();
    if stripped.is_empty() {
        return None;
    }

    // Split directive keyword from arguments on whitespace or '='.
    let mut split_idx = None;
    for (idx, ch) in stripped.char_indices() {
        if ch.is_ascii_whitespace() || ch == '=' {
            split_idx = Some(idx);
            break;
        }
    }

    let (keyword, rest) = match split_idx {
        Some(idx) => {
            let key = &stripped[..idx];
            let mut tail = stripped[idx..].trim_start();
            if let Some(after_eq) = tail.strip_prefix('=') {
                tail = after_eq.trim_start();
            }
            (key, tail)
        }
        None => (stripped, ""),
    };

    if keyword.is_empty() {
        return None;
    }

    let args = split_ssh_tokens(rest);
    Some((keyword.to_ascii_lowercase(), args))
}

fn strip_inline_comment(line: &str) -> &str {
    let mut in_quotes = false;
    for (idx, ch) in line.char_indices() {
        match ch {
            '"' => in_quotes = !in_quotes,
            '#' if !in_quotes => return &line[..idx],
            _ => {}
        }
    }
    line
}

fn split_ssh_tokens(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;

    for ch in input.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            c if c.is_ascii_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn is_concrete_safe_alias(token: &str) -> bool {
    if token.is_empty() || token.len() > 128 || token.starts_with('-') {
        return false;
    }
    if token.contains('*') || token.contains('?') || token.contains('!') {
        return false;
    }
    token
        .chars()
        .all(|ch| !ch.is_control() && !ch.is_ascii_whitespace())
}

fn is_safe_metadata_value(val: &str) -> bool {
    !val.is_empty()
        && val.len() <= 255
        && !val.starts_with('-')
        && val
            .chars()
            .all(|ch| !ch.is_control() && !ch.is_ascii_whitespace())
}

fn resolve_first_value(
    alias: &str,
    directive: SafeDirectiveKind,
    rules: &[SafeDirectiveRule],
) -> Option<String> {
    for rule in rules {
        if rule.directive != directive {
            continue;
        }
        if rule
            .conditions
            .iter()
            .all(|cond| condition_matches_alias(cond, alias))
        {
            return Some(rule.value.clone());
        }
    }
    None
}

fn condition_matches_alias(condition: &BlockCondition, alias: &str) -> bool {
    match condition {
        BlockCondition::IgnoredMatch => false,
        BlockCondition::HostPatterns(patterns) => {
            let mut matched = false;
            for pattern in patterns {
                if let Some(negated) = pattern.strip_prefix('!') {
                    if wildcard_match(negated, alias) {
                        return false;
                    }
                } else if wildcard_match(pattern, alias) {
                    matched = true;
                }
            }
            matched
        }
    }
}

fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut match_idx = 0usize;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }

    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }

    pi == p.len()
}

fn expand_safe_hostname_tokens(raw_hostname: &str, alias: &str) -> String {
    let mut out = String::with_capacity(raw_hostname.len());
    let mut chars = raw_hostname.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '%' {
            match chars.peek().copied() {
                Some('%') => {
                    chars.next();
                    out.push('%');
                }
                Some('h') | Some('n') => {
                    chars.next();
                    out.push_str(alias);
                }
                _ => out.push('%'),
            }
        } else {
            out.push(ch);
        }
    }
    out
}

/// Tauri IPC command returning safe, read-only SSH host metadata from `~/.ssh/config`.
#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn discover_ssh_config_hosts() -> Result<Vec<SafeSshHostEntry>, String> {
    tokio::task::spawn_blocking(discover_default_ssh_config_hosts)
        .await
        .map_err(|err| format!("SSH config discovery failed: {err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn missing_config_returns_empty_gracefully() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join(".ssh").join("config");
        let hosts = discover_safe_ssh_hosts_from_path(&missing, dir.path()).unwrap();
        assert!(hosts.is_empty());
    }

    #[test]
    fn parses_hosts_and_skips_wildcards_match_and_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let ssh_dir = dir.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        let config_path = ssh_dir.join("config");

        let config = r#"
# Host-specific entries precede fallback defaults (OpenSSH first-match semantics)
Host prod-box staging-box
    HostName %h.internal.example.com
    User deploy
    Port 2200
    CertificateFile ~/.ssh/prod-cert.pub
    SetEnv FOO=bar

Host gpu-* !gpu-bad dev-gpu
    HostName 10.0.0.42
    Port=2220

Match host secret-host
    HostName 192.0.2.99
    User should-not-apply
    Port 9999

Host fallback-only
    # Inherits User and Port from Host * below; HostName defaults to alias

# Global defaults (wildcard must not appear as a discovered host)
Host *
    User default-user
    Port 2222
    IdentityFile ~/.ssh/id_ed25519
    ProxyCommand ssh -W %h:%p bastion
"#;
        fs::write(&config_path, config).unwrap();

        let hosts = discover_safe_ssh_hosts_from_path(&config_path, dir.path()).unwrap();
        assert_eq!(
            hosts,
            vec![
                SafeSshHostEntry {
                    alias: "dev-gpu".into(),
                    host_name: "10.0.0.42".into(),
                    user: Some("default-user".into()),
                    port: 2220,
                },
                SafeSshHostEntry {
                    alias: "fallback-only".into(),
                    host_name: "fallback-only".into(),
                    user: Some("default-user".into()),
                    port: 2222,
                },
                SafeSshHostEntry {
                    alias: "prod-box".into(),
                    host_name: "prod-box.internal.example.com".into(),
                    user: Some("deploy".into()),
                    port: 2200,
                },
                SafeSshHostEntry {
                    alias: "staging-box".into(),
                    host_name: "staging-box.internal.example.com".into(),
                    user: Some("deploy".into()),
                    port: 2200,
                },
            ]
        );
    }

    /// Only the pattern decides what is a wildcard, not the folder it is in.
    #[cfg(unix)]
    #[test]
    fn include_finds_files_below_a_folder_with_a_wildcard_in_its_name() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("what?");
        let conf_d = home.join(".ssh/config.d");
        fs::create_dir_all(&conf_d).unwrap();
        fs::write(conf_d.join("fleet.conf"), "Host build-runner\n  HostName 10.10.0.5\n").unwrap();
        fs::write(home.join(".ssh/config"), "Include config.d/*.conf\nInclude conf*/fleet.conf\n").unwrap();
        let hosts = discover_safe_ssh_hosts_from_path(&home.join(".ssh/config"), &home).unwrap();
        assert_eq!(hosts.iter().map(|host| host.alias.as_str()).collect::<Vec<_>>(), ["build-runner"]);
        fs::write(home.join(".ssh/config"), "Include conf*/fleet.conf\n").unwrap();
        assert!(discover_safe_ssh_hosts_from_path(&home.join(".ssh/config"), &home).unwrap().is_empty(), "a folder is never matched");
    }

    #[test]
    fn include_loads_files_inside_ssh_dir_and_refuses_path_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let ssh_dir = dir.path().join(".ssh");
        let conf_d = ssh_dir.join("config.d");
        fs::create_dir_all(&conf_d).unwrap();

        // Outside file that an attacker/traversal Include attempts to read.
        let outside_file = dir.path().join("outside_ssh_config");
        fs::write(
            &outside_file,
            "Host escaped-host\n  HostName 203.0.113.10\n  User root\n",
        )
        .unwrap();

        // Valid included file inside ~/.ssh/config.d/
        fs::write(
            conf_d.join("fleet.conf"),
            "Host build-runner\n  HostName 10.10.0.5\n  User builder\n  Port 2222\n",
        )
        .unwrap();

        // Optional symlink inside .ssh pointing outside .ssh must also be refused.
        #[cfg(unix)]
        {
            let _ = std::os::unix::fs::symlink(&outside_file, conf_d.join("escape.conf"));
        }

        let config_path = ssh_dir.join("config");
        fs::write(
            &config_path,
            format!(
                "Include config.d/*.conf\nInclude ../outside_ssh_config\nInclude {}\n",
                outside_file.display()
            ),
        )
        .unwrap();

        let hosts = discover_safe_ssh_hosts_from_path(&config_path, dir.path()).unwrap();
        assert_eq!(
            hosts,
            vec![SafeSshHostEntry {
                alias: "build-runner".into(),
                host_name: "10.10.0.5".into(),
                user: Some("builder".into()),
                port: 2222,
            }]
        );
    }

    #[test]
    fn include_cycles_terminate_safely() {
        let dir = tempfile::tempdir().unwrap();
        let ssh_dir = dir.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();

        let config_a = ssh_dir.join("config");
        let config_b = ssh_dir.join("extra.conf");
        fs::write(&config_a, "Include extra.conf\nHost alpha\n  HostName 10.0.0.1\n").unwrap();
        fs::write(&config_b, "Include config\nHost beta\n  HostName 10.0.0.2\n").unwrap();

        let hosts = discover_safe_ssh_hosts_from_path(&config_a, dir.path()).unwrap();
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].alias, "alpha");
        assert_eq!(hosts[1].alias, "beta");
    }

    #[test]
    fn match_block_directives_do_not_leak_into_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let ssh_dir = dir.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        let config_path = ssh_dir.join("config");

        let config = r#"
Match all
    User match-user
    Port 9000
    Include ignored.conf

Host clean-host
    HostName 10.1.2.3
"#;
        fs::write(
            ssh_dir.join("ignored.conf"),
            "Host from-match-include\n  HostName 10.9.9.9\n",
        )
        .unwrap();
        fs::write(&config_path, config).unwrap();

        let hosts = discover_safe_ssh_hosts_from_path(&config_path, dir.path()).unwrap();
        assert_eq!(
            hosts,
            vec![SafeSshHostEntry {
                alias: "clean-host".into(),
                host_name: "10.1.2.3".into(),
                user: None,
                port: 22,
            }]
        );
    }
}
