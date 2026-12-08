//! OpenSSH `~/.ssh/config` discovery, `Include` expansion, and `ssh -G` resolution.
//!
//! Adapted from MIT-licensed OpenSSH config parsing patterns (t3code / Orca),
//! rewritten in idiomatic Rust for TerminalX with zero external runtime dependencies.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const MAX_INCLUDE_DEPTH: usize = 8;
const SSH_G_TIMEOUT: Duration = Duration::from_secs(3);

/// A discovered SSH host entry resolved from `~/.ssh/config` and optionally `ssh -G`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredSshHost {
    /// Concrete `Host` alias from the SSH config (never a wildcard pattern).
    pub alias: String,
    /// Effective `HostName` (or `alias` if none was configured).
    pub host_name: String,
    /// Effective `User`, if configured.
    pub user: Option<String>,
    /// Effective `Port` (defaults to 22).
    pub port: u16,
    /// Resolved `IdentityFile` paths (in config precedence order, `~` expanded).
    pub identity_files: Vec<String>,
    /// Effective `ProxyJump` directive, if configured.
    pub proxy_jump: Option<String>,
    /// Effective `ForwardAgent` setting, if configured.
    pub forward_agent: Option<bool>,
    /// Config file where this alias was declared.
    pub source_file: String,
    /// Whether values were enriched by running `ssh -G <alias>`.
    pub resolved_via_ssh_g: bool,
}

/// Options controlling SSH host discovery.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverSshHostsOptions {
    /// Override path to the root SSH config file (defaults to `~/.ssh/config`).
    pub config_path: Option<String>,
    /// Whether to invoke `ssh -G <alias>` to obtain OpenSSH's exact effective resolution.
    #[serde(default = "default_true")]
    pub resolve_with_ssh_g: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone)]
struct ParsedLine {
    directive: String,
    args: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
enum HostCondition {
    Patterns(Vec<String>),
    /// Match blocks or malformed Host lines whose truth value cannot be statically decided.
    Uncertain,
}

#[derive(Debug, Clone)]
struct DirectiveRule {
    conditions: Vec<HostCondition>,
    directive: String,
    values: Vec<String>,
}

/// Discover SSH hosts from `~/.ssh/config` (or an explicit path), expanding `Include`
/// directives and optionally resolving each alias via `ssh -G`.
pub fn discover_ssh_hosts(options: &DiscoverSshHostsOptions) -> Result<Vec<DiscoveredSshHost>, String> {
    let home_dir = dirs::home_dir().ok_or_else(|| "Unable to locate user home directory".to_string())?;
    let config_path = match options.config_path.as_deref() {
        Some(raw) if !raw.trim().is_empty() => PathBuf::from(expand_tilde(raw.trim(), &home_dir)),
        _ => home_dir.join(".ssh").join("config"),
    };

    let mut hosts = discover_hosts_from_file(&config_path, &home_dir)?;

    if options.resolve_with_ssh_g {
        let custom_config = options.config_path.as_deref().map(|_| config_path.as_path());
        for host in &mut hosts {
            if let Ok(resolved) = resolve_alias_with_ssh_g(&host.alias, custom_config, &home_dir) {
                apply_ssh_g_resolution(host, resolved);
            }
        }
    }

    Ok(hosts)
}

/// Pure-filesystem discovery from `config_path` with `home_dir` used for `~` and relative `Include`s.
pub fn discover_hosts_from_file(
    config_path: &Path,
    home_dir: &Path,
) -> Result<Vec<DiscoveredSshHost>, String> {
    if !config_path.exists() {
        return Ok(Vec::new());
    }

    let mut visited = HashSet::new();
    let mut alias_sources: BTreeMap<String, String> = BTreeMap::new();
    let mut rules: Vec<DirectiveRule> = Vec::new();

    collect_from_file(
        config_path,
        home_dir,
        0,
        &mut visited,
        &mut alias_sources,
        &mut rules,
        &[],
    )?;

    let mut hosts = Vec::with_capacity(alias_sources.len());
    for (alias, source_file) in alias_sources {
        let host_name = resolve_first_value(&alias, "hostname", &rules)
            .map(|raw| expand_hostname_tokens(&raw, &alias))
            .unwrap_or_else(|| alias.clone());
        let user = resolve_first_value(&alias, "user", &rules);
        let port = resolve_first_value(&alias, "port", &rules)
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|p| *p > 0)
            .unwrap_or(22);
        let proxy_jump = resolve_first_value(&alias, "proxyjump", &rules)
            .filter(|v| !v.eq_ignore_ascii_case("none"));
        let forward_agent = resolve_first_value(&alias, "forwardagent", &rules)
            .and_then(|v| parse_ssh_bool(&v));
        let identity_files = resolve_all_values(&alias, "identityfile", &rules)
            .into_iter()
            .map(|p| expand_tilde(&p, home_dir))
            .collect();

        hosts.push(DiscoveredSshHost {
            alias,
            host_name,
            user,
            port,
            identity_files,
            proxy_jump,
            forward_agent,
            source_file,
            resolved_via_ssh_g: false,
        });
    }

    Ok(hosts)
}

fn collect_from_file(
    file_path: &Path,
    home_dir: &Path,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    alias_sources: &mut BTreeMap<String, String>,
    rules: &mut Vec<DirectiveRule>,
    inherited_conditions: &[HostCondition],
) -> Result<(), String> {
    if depth > MAX_INCLUDE_DEPTH {
        return Ok(());
    }
    let canonical = std::fs::canonicalize(file_path).unwrap_or_else(|_| file_path.to_path_buf());
    if !visited.insert(canonical.clone()) {
        return Ok(());
    }
    let metadata = match std::fs::metadata(&canonical) {
        Ok(meta) => meta,
        Err(_) => return Ok(()),
    };
    if !metadata.is_file() {
        return Ok(());
    }

    let raw = std::fs::read_to_string(&canonical)
        .map_err(|e| format!("Failed to read SSH config {}: {e}", canonical.display()))?;

    let mut current_condition = HostCondition::Patterns(vec!["*".to_string()]);
    let source_display = canonical.to_string_lossy().to_string();

    for line in raw.lines() {
        let Some(parsed) = parse_ssh_config_line(line) else {
            continue;
        };
        let mut conditions = Vec::with_capacity(inherited_conditions.len() + 1);
        conditions.extend_from_slice(inherited_conditions);
        conditions.push(current_condition.clone());

        match parsed.directive.as_str() {
            "host" => {
                if let Some(args) = parsed.args {
                    for token in &args {
                        if !token.is_empty() && !has_ssh_pattern(token) {
                            alias_sources
                                .entry(token.clone())
                                .or_insert_with(|| source_display.clone());
                        }
                    }
                    current_condition = HostCondition::Patterns(args);
                } else {
                    current_condition = HostCondition::Uncertain;
                }
            }
            "match" => {
                current_condition = HostCondition::Uncertain;
            }
            "include" => {
                if let Some(patterns) = parsed.args {
                    for pattern in patterns {
                        let resolved_pattern = resolve_include_pattern(&pattern, home_dir);
                        let matched_files = expand_include_glob(&resolved_pattern);
                        for included in matched_files {
                            collect_from_file(
                                &included,
                                home_dir,
                                depth + 1,
                                visited,
                                alias_sources,
                                rules,
                                &conditions,
                            )?;
                        }
                    }
                }
            }
            "hostname" | "user" | "port" | "identityfile" | "proxyjump" | "forwardagent" => {
                if let Some(args) = parsed.args {
                    if !args.is_empty() {
                        rules.push(DirectiveRule {
                            conditions,
                            directive: parsed.directive,
                            values: args,
                        });
                    }
                }
            }
            _ => {}
        }
    }

    Ok(())
}

/// Mirrors OpenSSH `readconf`: optional `=` separator, quotes, escapes (`\\`, `\"`, `\'`, `\ `),
/// and `#` starting a comment when at the beginning of a token.
fn parse_ssh_config_line(line: &str) -> Option<ParsedLine> {
    let trimmed = line.trim_start_matches([' ', '\t', '\r']).trim_end_matches([' ', '\t', '\r', '\x0c']);
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }

    let mut chars = trimmed.char_indices().peekable();
    let mut keyword_end = trimmed.len();
    while let Some((idx, ch)) = chars.peek().copied() {
        if ch == ' ' || ch == '\t' || ch == '=' {
            keyword_end = idx;
            break;
        }
        chars.next();
    }
    let directive = trimmed[..keyword_end].to_ascii_lowercase();
    if directive.is_empty() {
        return None;
    }

    let mut rest = &trimmed[keyword_end..];
    rest = rest.trim_start_matches([' ', '\t']);
    if let Some(after_eq) = rest.strip_prefix('=') {
        rest = after_eq.trim_start_matches([' ', '\t']);
    }

    let mut args = Vec::new();
    let mut token: Option<String> = None;
    let mut quote: Option<char> = None;
    let bytes: Vec<char> = rest.chars().collect();
    let mut i = 0;

    while i < bytes.len() {
        let ch = bytes[i];
        let next = bytes.get(i + 1).copied();
        if ch == '\\'
            && matches!(next, Some('"' | '\'' | '\\'))
            || (ch == '\\' && quote.is_none() && next == Some(' '))
        {
            let target = token.get_or_insert_with(String::new);
            if let Some(n) = next {
                target.push(n);
            }
            i += 2;
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                token.get_or_insert_with(String::new).push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            quote = Some(ch);
            token.get_or_insert_with(String::new);
        } else if ch == ' ' || ch == '\t' {
            if let Some(t) = token.take() {
                args.push(t);
            }
        } else if ch == '#' && token.is_none() {
            break;
        } else {
            token.get_or_insert_with(String::new).push(ch);
        }
        i += 1;
    }

    if quote.is_some() {
        return Some(ParsedLine {
            directive,
            args: None,
        });
    }
    if let Some(t) = token {
        args.push(t);
    }

    Some(ParsedLine {
        directive,
        args: Some(args),
    })
}

fn has_ssh_pattern(value: &str) -> bool {
    value.contains('*') || value.contains('?') || value.starts_with('!')
}

fn expand_tilde(input: &str, home_dir: &Path) -> String {
    if input == "~" {
        return home_dir.to_string_lossy().to_string();
    }
    if let Some(rest) = input.strip_prefix("~/").or_else(|| input.strip_prefix("~\\")) {
        let home_str = home_dir.to_string_lossy();
        if home_str.starts_with('/') && !home_str.contains('\\') {
            return format!(
                "{}/{}",
                home_str.trim_end_matches('/'),
                rest.replace('\\', "/")
            );
        }
        return home_dir.join(rest).to_string_lossy().to_string();
    }
    input.to_string()
}

fn resolve_include_pattern(pattern: &str, home_dir: &Path) -> PathBuf {
    let expanded = expand_tilde(pattern, home_dir);
    let path = PathBuf::from(&expanded);
    if path.is_absolute() {
        path
    } else {
        home_dir.join(".ssh").join(path)
    }
}

fn expand_include_glob(pattern: &Path) -> Vec<PathBuf> {
    let pattern_str = pattern.to_string_lossy();
    if !pattern_str.contains('*') && !pattern_str.contains('?') {
        return if pattern.exists() {
            vec![pattern.to_path_buf()]
        } else {
            Vec::new()
        };
    }

    let Some(parent) = pattern.parent() else {
        return Vec::new();
    };
    let Some(file_name) = pattern.file_name().and_then(|n| n.to_str()) else {
        return Vec::new();
    };

    let parent_str = parent.to_string_lossy();
    let parent_dirs = if parent_str.contains('*') || parent_str.contains('?') {
        expand_include_glob(parent)
    } else {
        vec![parent.to_path_buf()]
    };

    let mut matches = Vec::new();
    for dir in parent_dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if name_str.starts_with('.') && !file_name.starts_with('.') {
                continue;
            }
            if wildcard_match(file_name, name_str) {
                matches.push(entry.path());
            }
        }
    }
    matches.sort_by(|a, b| a.as_os_str().as_encoded_bytes().cmp(b.as_os_str().as_encoded_bytes()));
    matches
}

/// OpenSSH-style wildcard matching supporting `*` (any sequence) and `?` (single byte/char).
pub fn wildcard_match(pattern: &str, value: &str) -> bool {
    let p = pattern.as_bytes();
    let v = value.as_bytes();
    let (mut pi, mut vi) = (0usize, 0usize);
    let (mut star_idx, mut match_idx) = (None, 0usize);

    while vi < v.len() {
        if pi < p.len() && (p[pi] == b'?' || p[pi] == v[vi]) {
            pi += 1;
            vi += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star_idx = Some(pi);
            match_idx = vi;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            vi = match_idx;
        } else {
            return false;
        }
    }

    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }

    pi == p.len()
}

fn matches_host_patterns(alias: &str, patterns: &[String]) -> bool {
    let mut matched = false;
    for raw in patterns {
        let (negated, pat) = match raw.strip_prefix('!') {
            Some(stripped) => (true, stripped),
            None => (false, raw.as_str()),
        };
        let is_match = if pat == "*" {
            true
        } else if pat.contains('*') || pat.contains('?') {
            wildcard_match(pat, alias)
        } else {
            pat == alias
        };
        if !is_match {
            continue;
        }
        if negated {
            return false;
        }
        matched = true;
    }
    matched
}

fn rule_applies(alias: &str, rule: &DirectiveRule) -> bool {
    rule.conditions.iter().all(|cond| match cond {
        HostCondition::Patterns(pats) => matches_host_patterns(alias, pats),
        HostCondition::Uncertain => false,
    })
}

fn resolve_first_value(alias: &str, directive: &str, rules: &[DirectiveRule]) -> Option<String> {
    for rule in rules {
        if rule.directive == directive && rule_applies(alias, rule) {
            return rule.values.first().cloned();
        }
    }
    None
}

fn resolve_all_values(alias: &str, directive: &str, rules: &[DirectiveRule]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for rule in rules {
        if rule.directive == directive && rule_applies(alias, rule) {
            for value in &rule.values {
                if seen.insert(value.clone()) {
                    out.push(value.clone());
                }
            }
        }
    }
    out
}

fn expand_hostname_tokens(raw: &str, alias: &str) -> String {
    raw.replace("%h", alias)
}

fn parse_ssh_bool(value: &str) -> Option<bool> {
    match value.to_ascii_lowercase().as_str() {
        "yes" | "true" | "1" => Some(true),
        "no" | "false" | "0" => Some(false),
        _ => None,
    }
}

/// Parsed fields from `ssh -G <alias>`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SshGResolution {
    pub host_name: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_files: Vec<String>,
    pub proxy_jump: Option<String>,
    pub forward_agent: Option<bool>,
}

/// Parse stdout of `ssh -G <alias>` into effective connection parameters.
pub fn parse_ssh_g_output(output: &str, home_dir: &Path) -> SshGResolution {
    let mut res = SshGResolution::default();
    let mut seen_identities = BTreeSet::new();

    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((key, value)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        match key.to_ascii_lowercase().as_str() {
            "hostname" => res.host_name = Some(value.to_string()),
            "user" => res.user = Some(value.to_string()),
            "port" => {
                if let Ok(port) = value.parse::<u16>() {
                    if port > 0 {
                        res.port = Some(port);
                    }
                }
            }
            "identityfile" => {
                let expanded = expand_tilde(value, home_dir);
                if seen_identities.insert(expanded.clone()) {
                    res.identity_files.push(expanded);
                }
            }
            "proxyjump" => {
                if !value.eq_ignore_ascii_case("none") {
                    res.proxy_jump = Some(value.to_string());
                }
            }
            "forwardagent" => {
                res.forward_agent = parse_ssh_bool(value);
            }
            _ => {}
        }
    }

    res
}

fn apply_ssh_g_resolution(host: &mut DiscoveredSshHost, resolved: SshGResolution) {
    if let Some(host_name) = resolved.host_name {
        host.host_name = host_name;
    }
    if let Some(user) = resolved.user {
        host.user = Some(user);
    }
    if let Some(port) = resolved.port {
        host.port = port;
    }
    if !resolved.identity_files.is_empty() {
        host.identity_files = resolved.identity_files;
    }
    if resolved.proxy_jump.is_some() {
        host.proxy_jump = resolved.proxy_jump;
    }
    if resolved.forward_agent.is_some() {
        host.forward_agent = resolved.forward_agent;
    }
    host.resolved_via_ssh_g = true;
}

/// Invoke `ssh -G` with a strict wall-clock timeout so a broken config cannot stall discovery.
pub fn resolve_alias_with_ssh_g(
    alias: &str,
    config_file: Option<&Path>,
    home_dir: &Path,
) -> Result<SshGResolution, String> {
    if alias.starts_with('-') || alias.trim().is_empty() {
        return Err(format!("Refusing unsafe SSH alias for ssh -G: {alias:?}"));
    }
    let mut cmd = Command::new("ssh");
    cmd.arg("-G");
    if let Some(cfg) = config_file {
        cmd.arg("-F").arg(cfg);
    }
    cmd.arg("--").arg(alias);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn ssh -G for {alias}: {e}"))?;

    let deadline = Instant::now() + SSH_G_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err(format!("ssh -G {alias} exited with {status}"));
                }
                let output = child
                    .wait_with_output()
                    .map_err(|e| format!("Failed reading ssh -G output: {e}"))?;
                let stdout = String::from_utf8_lossy(&output.stdout);
                return Ok(parse_ssh_g_output(&stdout, home_dir));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("ssh -G {alias} timed out"));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => return Err(format!("Failed polling ssh -G: {e}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn parses_config_with_includes_globs_negation_and_first_match_wins() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let ssh_dir = home.join(".ssh");
        let conf_d = ssh_dir.join("config.d");
        fs::create_dir_all(&conf_d).unwrap();

        fs::write(
            conf_d.join("10-gpu.conf"),
            r#"
# GPU boxes
Host gpu-a100 gpu-h100
    HostName %h.internal.example.com
    User ubuntu
    Port = 2222
    IdentityFile "~/.ssh/id_gpu"
    ProxyJump bastion.example.com
    ForwardAgent yes
"#,
        )
        .unwrap();

        fs::write(
            ssh_dir.join("config"),
            r#"
Include config.d/*.conf

Host gpu-a100
    Port 9999
    User should-not-override

Host bastion
    HostName 10.0.0.5
    User ops
    IdentityFile ~/.ssh/id_ops

Host * !bastion
    User fallback-user
    Port 2200
"#,
        )
        .unwrap();

        let hosts = discover_hosts_from_file(&ssh_dir.join("config"), home).unwrap();
        let names: Vec<&str> = hosts.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(names, vec!["bastion", "gpu-a100", "gpu-h100"]);

        let gpu = hosts.iter().find(|h| h.alias == "gpu-a100").unwrap();
        assert_eq!(gpu.host_name, "gpu-a100.internal.example.com");
        assert_eq!(gpu.user.as_deref(), Some("ubuntu"));
        assert_eq!(gpu.port, 2222);
        assert_eq!(gpu.proxy_jump.as_deref(), Some("bastion.example.com"));
        assert_eq!(gpu.forward_agent, Some(true));
        assert_eq!(
            gpu.identity_files,
            vec![home.join(".ssh/id_gpu").to_string_lossy().to_string()]
        );

        let bastion = hosts.iter().find(|h| h.alias == "bastion").unwrap();
        assert_eq!(bastion.host_name, "10.0.0.5");
        assert_eq!(bastion.user.as_deref(), Some("ops"));
        // Negated from `Host * !bastion` so keeps default port 22.
        assert_eq!(bastion.port, 22);
    }

    #[test]
    fn handles_cyclic_includes_without_infinite_recursion() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let ssh_dir = home.join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();

        fs::write(
            ssh_dir.join("config"),
            "Include b.conf\nHost alpha\n  HostName 192.0.2.1\n",
        )
        .unwrap();
        fs::write(
            ssh_dir.join("b.conf"),
            "Include config\nHost beta\n  HostName 192.0.2.2\n",
        )
        .unwrap();

        let hosts = discover_hosts_from_file(&ssh_dir.join("config"), home).unwrap();
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].alias, "alpha");
        assert_eq!(hosts[1].alias, "beta");
    }

    #[test]
    fn parses_ssh_g_output_fields() {
        let home = Path::new("/Users/tester");
        let sample = "\
hostname 203.0.113.42
user deploy
port 2202
identityfile ~/.ssh/id_ed25519
identityfile /etc/ssh/custom_key
identityfile ~/.ssh/id_ed25519
proxyjump jump@bastion.internal:22
forwardagent yes
";
        let resolved = parse_ssh_g_output(sample, home);
        assert_eq!(resolved.host_name.as_deref(), Some("203.0.113.42"));
        assert_eq!(resolved.user.as_deref(), Some("deploy"));
        assert_eq!(resolved.port, Some(2202));
        assert_eq!(
            resolved.identity_files,
            vec![
                "/Users/tester/.ssh/id_ed25519".to_string(),
                "/etc/ssh/custom_key".to_string(),
            ]
        );
        assert_eq!(
            resolved.proxy_jump.as_deref(),
            Some("jump@bastion.internal:22")
        );
        assert_eq!(resolved.forward_agent, Some(true));
    }

    #[test]
    fn wildcard_matching_handles_stars_and_question_marks() {
        assert!(wildcard_match("prod-*.us-east-?", "prod-web-01.us-east-1"));
        assert!(!wildcard_match("prod-*.us-east-?", "prod-web-01.us-east-10"));
        assert!(wildcard_match("*", "anything"));
    }
}
