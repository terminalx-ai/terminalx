//! Which GitHub account a project is connected to.
//!
//! A reader with more than one GitHub account tells them apart by folder:
//! an SSH key per folder (through `Match exec` blocks or host aliases), and
//! a commit identity per folder (`includeIf`). So the account a project is
//! connected to is the one its pushes land as, which only the folder itself
//! can say: GitHub greets the key by its account name (`Hi name!`) when asked
//! from inside the folder. The `gh` CLI's active account is the fallback,
//! for a folder that reaches GitHub over HTTPS or has no remote yet; it is
//! what `gh` commands run as, wherever they run.
//!
//! Asking GitHub is a network round trip, so answers are kept for a while.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubIdentity {
    /// The account's login, when it could be found.
    pub login: Option<String>,
    /// Where the login came from: `ssh` (the key this folder authenticates
    /// with; its pushes land as this account) or `gh` (the CLI's active account).
    pub source: Option<String>,
    /// The email commits made in this folder carry.
    pub email: Option<String>,
    /// The origin remote as `owner/name`, when it is on GitHub.
    pub repo: Option<String>,
    /// Where the origin remote is hosted: `github`, `gitlab` or `other`;
    /// `None` for a project with no remote yet, which lives on this computer only.
    pub remote_host: Option<String>,
}

/// How long an answer stands before GitHub is asked again.
const KEEP: Duration = Duration::from_secs(10 * 60);
/// How long one SSH greeting may take before it is given up on.
const SSH_PATIENCE: Duration = Duration::from_secs(8);

static KNOWN: Mutex<Option<HashMap<PathBuf, (Instant, GithubIdentity)>>> = Mutex::new(None);
static ACCOUNT_KNOWN: Mutex<Option<(Instant, AccountGithubIdentity)>> = Mutex::new(None);

/// Summary of the GitHub identity TerminalX acts as on this computer (PRO-161, PRO-260).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountGithubIdentity {
    /// Active GitHub username TerminalX uses for local `gh`/PR operations.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<String>,
    /// Where the active login came from: `"pat"` or `"gh"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// OAuth scopes reported by `gh` or the configured PAT.
    #[serde(default)]
    pub scopes: Vec<String>,
    /// Whether a GitHub personal access token is stored in the Keychain.
    pub pat_configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pat_kind: Option<String>,
    /// Whether the `gh` CLI is installed on PATH.
    pub gh_installed: bool,
    /// Active account in `gh` itself (even when overridden by a PAT).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gh_login: Option<String>,
    pub hostname: String,
}

/// Drop cached GitHub identities after credentials change (e.g. PAT set/removed).
pub fn invalidate_cache() {
    if let Ok(mut known) = KNOWN.lock() {
        *known = None;
    }
    if let Ok(mut account) = ACCOUNT_KNOWN.lock() {
        *account = None;
    }
}

/// The global GitHub identity TerminalX acts as on this computer: PAT when
/// configured, otherwise the `gh` CLI's active account.
pub fn account_identity(refresh: bool) -> AccountGithubIdentity {
    let _request = crate::github_process::scope();
    if !refresh {
        let known = ACCOUNT_KNOWN.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, answer)) = known.as_ref() {
            if at.elapsed() < KEEP {
                return answer.clone();
            }
        }
    }
    let pat = crate::github_pat::ensure_loaded();
    let gh_installed = crate::github::available();
    let hostname = std::env::var("GH_HOST")
        .ok()
        .filter(|h| !h.trim().is_empty())
        .unwrap_or_else(|| "github.com".into());
    let (gh_login, gh_scopes) = if gh_installed {
        gh_active_status_without_pat(&hostname)
    } else {
        (None, Vec::new())
    };
    let answer = if pat.configured {
        AccountGithubIdentity {
            login: pat.login.clone(),
            source: Some("pat".into()),
            scopes: pat.scopes.clone(),
            pat_configured: true,
            pat_kind: pat.token_kind.clone(),
            gh_installed,
            gh_login,
            hostname,
        }
    } else {
        AccountGithubIdentity {
            source: gh_login.as_ref().map(|_| "gh".into()),
            login: gh_login.clone(),
            scopes: gh_scopes,
            pat_configured: false,
            pat_kind: None,
            gh_installed,
            gh_login,
            hostname,
        }
    };
    if !crate::github_process::ticket().valid() {
        return answer;
    }
    let mut known = ACCOUNT_KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    *known = Some((Instant::now(), answer.clone()));
    answer
}

/// The account the project at `cwd` is connected to; a fresh answer when `refresh`.
pub fn identity(cwd: &Path, refresh: bool) -> GithubIdentity {
    let _request = crate::github_process::scope();
    if !refresh {
        let known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, answer)) = known.as_ref().and_then(|map| map.get(cwd)) {
            if at.elapsed() < KEEP {
                return answer.clone();
            }
        }
    }
    let answer = look_up(cwd);
    // A disabled/cancelled lookup returns local metadata, without caching a
    // missing login for ten minutes after privacy is turned off again.
    if !crate::github_process::ticket().valid() { return answer; }
    let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    known.get_or_insert_with(HashMap::new).insert(cwd.to_path_buf(), (Instant::now(), answer.clone()));
    answer
}

fn look_up(cwd: &Path) -> GithubIdentity {
    let remote = crate::git::remote_url(cwd);
    let email = crate::git::run(cwd, &["config", "--get", "user.email"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let repo = remote.as_deref().and_then(crate::issues::github_repo_from_url);
    let remote_host = remote.as_deref().map(|url| remote_host_kind(url).to_string());
    // Probe SSH only when origin is an explicit SSH remote on GitHub (or an
    // explicitly configured `gh` host) with a validated hostname. Never fall
    // back to contacting github.com on `file://`, HTTPS, missing, or unknown
    // remotes.
    let configured = configured_gh_hosts();
    let greeted = ssh_probe_host(remote.as_deref(), &configured)
        .and_then(|host| ssh_greeting(cwd, &host))
        .as_deref()
        .and_then(login_in_greeting);
    match greeted {
        Some(login) => GithubIdentity { login: Some(login), source: Some("ssh".into()), email, repo, remote_host },
        None => {
            let pat = crate::github_pat::cached_status();
            if pat.configured && pat.login.is_some() {
                GithubIdentity { login: pat.login, source: Some("pat".into()), email, repo, remote_host }
            } else {
                let login = gh_active_login();
                GithubIdentity { source: login.as_ref().map(|_| "gh".into()), login, email, repo, remote_host }
            }
        }
    }
}

/// Hosts explicitly configured in `gh` (`GH_HOST`, `hosts.yml`, or legacy
/// `config.yml`). Only host names are read; tokens are ignored.
fn configured_gh_hosts() -> BTreeSet<String> {
    let mut hosts = BTreeSet::new();
    if let Ok(gh_host) = std::env::var("GH_HOST") {
        let host = gh_host.trim().trim_end_matches('.').to_ascii_lowercase();
        if !host.is_empty() && crate::ssh_containment::validate_hostname(&host).is_ok() {
            hosts.insert(host);
        }
    }
    let config_dir = [("GH_CONFIG_DIR", ""), ("XDG_CONFIG_HOME", "gh")]
        .into_iter()
        .find_map(|(key, suffix)| std::env::var_os(key).filter(|v| !v.is_empty()).map(|p| PathBuf::from(p).join(suffix)))
        .or_else(|| {
            #[cfg(windows)]
            if let Some(path) = std::env::var_os("AppData").filter(|v| !v.is_empty()) {
                return Some(PathBuf::from(path).join("GitHub CLI"));
            }
            dirs::home_dir().map(|home| home.join(".config/gh"))
        });
    if let Some(dir) = config_dir {
        hosts.extend(configured_gh_hosts_in(&dir));
    }
    hosts
}

fn configured_gh_hosts_in(config_dir: &Path) -> BTreeSet<String> {
    type Hosts = std::collections::BTreeMap<String, serde::de::IgnoredAny>;
    #[derive(Deserialize, Default)]
    struct Config { #[serde(default)] hosts: Hosts }
    let hosts: Hosts = std::fs::read(config_dir.join("hosts.yml")).ok()
        .and_then(|bytes| serde_yaml::from_slice(&bytes).ok()).unwrap_or_default();
    let hosts = if hosts.is_empty() {
        std::fs::read(config_dir.join("config.yml")).ok()
            .and_then(|bytes| serde_yaml::from_slice::<Config>(&bytes).ok()).unwrap_or_default().hosts
    } else {
        hosts
    };
    hosts.into_keys()
        .map(|host| host.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|host| crate::ssh_containment::validate_hostname(host).is_ok())
        .collect()
}

/// Whether `remote` may be probed via SSH greeting, returning the validated
/// SSH host/alias when allowed.
///
/// Multi-label `github.<other>` domains (such as `github.attacker.com`) are
/// NOT probed unless explicitly listed in `configured_gh_hosts`; only
/// `github.com`, `*.github.com` (with valid non-empty labels), single-label
/// `github` / `github-*` SSH aliases, or explicitly configured `gh` hosts are
/// permitted.
fn ssh_probe_host(remote: Option<&str>, configured_gh_hosts: &BTreeSet<String>) -> Option<String> {
    let url = remote?.trim();
    if url.is_empty() {
        return None;
    }
    let host = ssh_host(url)?;
    crate::ssh_containment::validate_hostname(&host).ok()?;
    let normalized = host.to_ascii_lowercase();
    let single_label_github_alias = !normalized.contains('.')
        && (normalized == "github"
            || normalized.strip_prefix("github").is_some_and(|suffix| suffix.starts_with('-') && suffix.len() > 1));
    let trusted_github_domain = normalized == "github.com" || normalized.ends_with(".github.com");
    let allowed = trusted_github_domain || single_label_github_alias || configured_gh_hosts.contains(&normalized);
    allowed.then_some(host)
}

/// Where a remote is hosted, by the name of its host: `github` (an SSH alias
/// such as `github-work` included), `gitlab`, or `other`.
pub fn remote_host_kind(url: &str) -> &'static str {
    match classify_remote_host(url) {
        RemoteHost::Github => "github",
        RemoteHost::Gitlab => "gitlab",
        RemoteHost::Other | RemoteHost::Unknown => "other",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RemoteHost {
    Github,
    Gitlab,
    /// A recognized non-GitHub forge or a local path.
    Other,
    /// An opaque SSH alias or custom domain; gh may know its forge.
    Unknown,
}

pub(crate) fn classify_remote_host(url: &str) -> RemoteHost {
    let url = url.trim();
    let host = if url.contains("://") {
        let Ok(parsed) = url::Url::parse(url) else { return RemoteHost::Unknown; };
        if parsed.scheme() == "file" { return RemoteHost::Other; }
        let Some(host) = parsed.host_str() else { return RemoteHost::Unknown; };
        host.to_string()
    } else {
        let Some(host) = ssh_host(url) else { return RemoteHost::Other; };
        host
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    // Match host labels and conventional single-label SSH aliases, never a
    // substring in a username, repository path or unrelated hostname.
    let alias = |name: &str| !host.contains('.') && (host == name || host.strip_prefix(name).is_some_and(|suffix| suffix.starts_with('-') && suffix.len() > 1));
    let named = |name: &str| host.split('.').any(|label| label == name) || alias(name);
    // Non-GitHub labels take precedence, e.g. github.gitlab.example.com.
    if named("gitlab") {
        RemoteHost::Gitlab
    } else if named("bitbucket") || named("gitea") || named("gogs") || host == "codeberg.org" || host.ends_with(".codeberg.org") || host == "sr.ht" || host.ends_with(".sr.ht") {
        RemoteHost::Other
    } else if host == "github.com" || host.ends_with(".github.com") || alias("github") || (host.starts_with("github.") && !host.starts_with("github.com.")) {
        RemoteHost::Github
    } else {
        RemoteHost::Unknown
    }
}

/// The host an SSH remote is reached at: `github-work` for
/// `git@github-work:owner/name.git`, `github.com` for `ssh://git@github.com/…`.
/// `None` for anything that is not SSH.
pub fn ssh_host(url: &str) -> Option<String> {
    let url = url.trim();
    if let Some(rest) = url.strip_prefix("ssh://") {
        let authority = rest.split('/').next()?;
        let host = authority.rsplit('@').next()?.split(':').next()?;
        return (!host.is_empty()).then(|| host.to_string());
    }
    if url.contains("://") {
        return None;
    }
    // scp-like: [user@]host:path
    let (before, _) = url.split_once(':')?;
    let host = before.rsplit('@').next()?;
    (!host.is_empty() && !host.contains('/')).then(|| host.to_string())
}

/// What GitHub says to a key: `Hi name! You've successfully authenticated…`.
pub fn login_in_greeting(text: &str) -> Option<String> {
    let start = text.find("Hi ")? + 3;
    let rest = &text[start..];
    let end = rest.find('!')?;
    let login = rest[..end].trim();
    (!login.is_empty() && !login.contains(char::is_whitespace)).then(|| login.to_string())
}

/// The active account in `gh auth status`: the `account name` (or older
/// `as name`) line that an `Active account: true` line follows.
pub fn active_login_in_status(text: &str) -> Option<String> {
    let mut current: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.split("Logged in to ").nth(1) {
            let words: Vec<&str> = rest.split_whitespace().collect();
            let login = words.iter().position(|w| *w == "account" || *w == "as").and_then(|i| words.get(i + 1)).map(|w| w.trim_matches(|c: char| !c.is_alphanumeric() && c != '-').to_string());
            current = login.filter(|l| !l.is_empty());
        } else if line.contains("Active account: true") && current.is_some() {
            return current;
        }
    }
    None
}

fn ssh_greeting(cwd: &Path, host: &str) -> Option<String> {
    crate::ssh_containment::validate_hostname(host).ok()?;
    let ssh = crate::binpath::resolve("ssh").unwrap_or_else(|| PathBuf::from("ssh"));
    let _request = crate::github_process::scope();
    let destination = format!("git@{host}");
    let command = || {
        let mut command = Command::new(&ssh);
        command.current_dir(cwd).env("PATH", crate::binpath::login_path())
            .args(crate::ssh_containment::IDENTITY_PROBE_OPTIONS);
        command
    };
    // Destination control options do not constrain a nested ProxyJump client.
    // Verify the effective route and read-only host-key policy before any connection.
    let mut probe = command();
    probe.args(["-G", "--", &destination]);
    let configuration = crate::github_process::output(probe, SSH_PATIENCE, None).ok()?;
    if !configuration.status.success() { return None; }
    crate::ssh_containment::direct_identity_probe_configuration(&configuration.stdout).ok()?;
    let mut command = command();
    command.args(crate::ssh_containment::OPTIONS).args(["--", &destination]);
    // GitHub closes the greeting with exit 1; it is not a success check.
    let out = crate::github_process::output(command, SSH_PATIENCE, None).ok()?;
    let mut text = String::from_utf8_lossy(&out.stderr).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stdout));
    Some(text)
}

/// The active account's token scopes in `gh auth status` (`Token scopes: 'repo', 'read:org'`).
pub fn active_scopes_in_status(text: &str) -> Vec<String> {
    let mut active_block = false;
    let mut current_scopes = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.contains("Logged in to ") {
            if active_block && !current_scopes.is_empty() {
                return current_scopes;
            }
            active_block = false;
            current_scopes.clear();
        } else if line.contains("Active account: true") {
            active_block = true;
        } else if let Some(rest) = line.split("Token scopes:").nth(1) {
            current_scopes = rest
                .split(',')
                .map(|part| part.trim().trim_matches('\'').trim_matches('"').trim())
                .filter(|scope| !scope.is_empty())
                .map(String::from)
                .collect();
        }
    }
    if active_block { current_scopes } else { Vec::new() }
}

fn gh_active_status_without_pat(hostname: &str) -> (Option<String>, Vec<String>) {
    let Some(gh) = crate::binpath::resolve("gh") else { return (None, Vec::new()); };
    let mut command = Command::new(gh);
    command
        .env("PATH", crate::binpath::login_path())
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .env_remove("GH_TOKEN")
        .env_remove("GITHUB_TOKEN")
        .args(["auth", "status", "--hostname", hostname]);
    let Ok(out) = crate::github_process::output(command, crate::github_process::TIMEOUT, None) else {
        return (None, Vec::new());
    };
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    (active_login_in_status(&text), active_scopes_in_status(&text))
}

fn gh_active_login() -> Option<String> {
    let gh = crate::binpath::resolve("gh")?;
    let mut command = Command::new(gh);
    command.env("PATH", crate::binpath::login_path())
        .env("GH_PROMPT_DISABLED", "1").env("NO_COLOR", "1")
        .args(["auth", "status", "--hostname", "github.com"]);
    crate::github_pat::apply_to_command(&mut command);
    let out = crate::github_process::output(command, crate::github_process::TIMEOUT, None).ok()?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    active_login_in_status(&text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_host_of_an_ssh_remote_is_its_alias_and_other_remotes_have_none() {
        assert_eq!(ssh_host("git@github-work:terminalx-ai/terminalx.git").as_deref(), Some("github-work"));
        assert_eq!(ssh_host("git@github.com:owner/name.git").as_deref(), Some("github.com"));
        assert_eq!(ssh_host("ssh://git@github.com/owner/name.git").as_deref(), Some("github.com"));
        assert_eq!(ssh_host("ssh://git@github.com:22/owner/name.git").as_deref(), Some("github.com"));
        assert_eq!(ssh_host("https://github.com/owner/name.git"), None);
        assert_eq!(ssh_host("/Users/me/bare.git"), None);
    }

    #[test]
    fn a_remote_is_placed_on_github_gitlab_or_elsewhere_by_its_host() {
        assert_eq!(remote_host_kind("git@github.com:owner/name.git"), "github");
        assert_eq!(remote_host_kind("git@github-work:terminalx-ai/terminalx.git"), "github");
        assert_eq!(remote_host_kind("https://github.com/owner/name"), "github");
        assert_eq!(remote_host_kind("git@gitlab.com:group/sub/name.git"), "gitlab");
        assert_eq!(remote_host_kind("https://gitlab.example.com/group/name.git"), "gitlab");
        assert_eq!(remote_host_kind("ssh://git@gitlab.com:2222/group/name.git"), "gitlab");
        assert_eq!(remote_host_kind("https://user@bitbucket.org/team/name.git"), "other");
        assert_eq!(remote_host_kind("/Users/me/bare.git"), "other");
    }

    #[test]
    fn host_classification_matches_labels_and_distinguishes_unknown_hosts() {
        for (remote, expected) in [
            ("https://GITHUB.COM./owner/name.git", RemoteHost::Github),
            ("git@github-work:owner/name.git", RemoteHost::Github),
            ("https://github.example.com/owner/name.git", RemoteHost::Github),
            ("https://github.com.evil.test/owner/name.git", RemoteHost::Unknown),
            ("https://notgithub.com/owner/name.git", RemoteHost::Unknown),
            ("git@mygithub:owner/name.git", RemoteHost::Unknown),
            ("https://github.com@code.example.com/owner/name.git", RemoteHost::Unknown),
            ("https://code.example.com/github.com/name.git", RemoteHost::Unknown),
            ("https://mirror-of-github.gitlab.example/owner/name.git", RemoteHost::Gitlab),
            ("https://github.gitlab.example.com/owner/name.git", RemoteHost::Gitlab),
            ("git@gitlab-work:owner/name.git", RemoteHost::Gitlab),
            ("https://user@BITBUCKET.ORG:443/owner/name.git", RemoteHost::Other),
            ("ssh://git@bitbucket.example.com:7999/owner/name.git", RemoteHost::Other),
            ("https://gitea.example.com/owner/name.git", RemoteHost::Other),
            ("https://codeberg.org/owner/name.git", RemoteHost::Other),
            ("git@git.sr.ht:~owner/name", RemoteHost::Other),
            ("file:///tmp/github.com/name.git", RemoteHost::Other),
            ("../github.com/name.git", RemoteHost::Other),
            ("git@work:owner/name.git", RemoteHost::Unknown),
        ] {
            assert_eq!(classify_remote_host(remote), expected, "{remote}");
        }
        assert_eq!(remote_host_kind("https://github.com.evil.test/owner/name.git"), "other");
        assert_eq!(remote_host_kind("https://mirror-of-github.gitlab.example/owner/name.git"), "gitlab");
    }

    #[test]
    fn the_greeting_names_the_account_and_nothing_else_does() {
        assert_eq!(login_in_greeting("Hi dalpattapaniya! You've successfully authenticated, but GitHub does not provide shell access.\n").as_deref(), Some("dalpattapaniya"));
        assert_eq!(login_in_greeting("Warning: Permanently added 'github.com' to the list of known hosts.\r\nHi trade100x! You've successfully authenticated").as_deref(), Some("trade100x"));
        assert_eq!(login_in_greeting("git@github.com: Permission denied (publickey)."), None);
        assert_eq!(login_in_greeting("ssh: connect to host github.com port 22: Operation timed out"), None);
        assert_eq!(login_in_greeting("Hi there friend! nope"), None);
    }

    #[test]
    fn the_active_gh_account_is_the_one_marked_active_whatever_the_wording() {
        let status = "github.com\n  ✓ Logged in to github.com account dalpattapaniya (keyring)\n  - Active account: true\n  - Git operations protocol: ssh\n\n  ✓ Logged in to github.com account trade100x (keyring)\n  - Active account: false\n";
        assert_eq!(active_login_in_status(status).as_deref(), Some("dalpattapaniya"));
        let second = "  ✓ Logged in to github.com account one (keyring)\n  - Active account: false\n  ✓ Logged in to github.com account two (keyring)\n  - Active account: true\n";
        assert_eq!(active_login_in_status(second).as_deref(), Some("two"));
        assert_eq!(active_login_in_status("  ✓ Logged in to github.com as older-gh (oauth_token)\n  - Active account: true\n").as_deref(), Some("older-gh"));
        assert_eq!(active_login_in_status("You are not logged into any GitHub hosts. Run gh auth login to authenticate.\n"), None);
    }

    #[test]
    fn active_scopes_are_parsed_from_gh_auth_status() {
        let status = "github.com\n  ✓ Logged in to github.com account pareshd (keyring)\n  - Active account: true\n  - Token scopes: 'repo', 'read:org', 'workflow'\n";
        assert_eq!(active_scopes_in_status(status), vec!["repo", "read:org", "workflow"]);
    }

    #[test]
    fn ssh_probe_is_gated_on_github_or_configured_gh_hosts_and_never_falls_back() {
        let empty = BTreeSet::new();
        assert_eq!(ssh_probe_host(Some("git@github.com:owner/repo.git"), &empty).as_deref(), Some("github.com"));
        assert_eq!(ssh_probe_host(Some("ssh://git@github.com/owner/repo.git"), &empty).as_deref(), Some("github.com"));
        assert_eq!(ssh_probe_host(Some("git@ssh.github.com:owner/repo.git"), &empty).as_deref(), Some("ssh.github.com"));
        assert_eq!(ssh_probe_host(Some("git@github-work:owner/repo.git"), &empty).as_deref(), Some("github-work"));
        for blocked in [
            None,
            Some(""),
            Some("file:///tmp/repo.git"),
            Some("/tmp/local-bare.git"),
            Some("../relative.git"),
            Some("https://github.com/owner/repo.git"),
            Some("http://github.com/owner/repo.git"),
            Some("git@gitlab.com:group/repo.git"),
            Some("git@bitbucket.org:team/repo.git"),
            Some("git@attacker.invalid:owner/repo.git"),
            Some("git@github.attacker.com:owner/repo.git"),
            Some("ssh://git@github.evil.example/owner/repo.git"),
            Some("git@.github.com:owner/repo.git"),
            Some("git@..github.com:owner/repo.git"),
            Some("ssh://git@169.254.169.254/owner/repo.git"),
            Some("git@-oProxyCommand=id:owner/repo.git"),
            Some("git@github.com.evil.test:owner/repo.git"),
        ] {
            assert_eq!(ssh_probe_host(blocked, &empty), None, "{blocked:?}");
        }
        let configured = BTreeSet::from(["ghe.corp.example".to_string(), "github.corp.example".to_string()]);
        assert_eq!(ssh_probe_host(Some("git@ghe.corp.example:org/repo.git"), &configured).as_deref(), Some("ghe.corp.example"));
        assert_eq!(ssh_probe_host(Some("git@github.corp.example:org/repo.git"), &configured).as_deref(), Some("github.corp.example"));
        assert_eq!(ssh_probe_host(Some("https://ghe.corp.example/org/repo.git"), &configured), None);
        assert_eq!(ssh_probe_host(Some("git@other.corp.example:org/repo.git"), &configured), None);
    }

    #[test]
    fn configured_gh_hosts_reads_only_valid_host_names() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("hosts.yml"),
            "ghe.corp.example:\n  user: dev\n  oauth_token: ignored\n-badhost:\n  user: bad\n",
        ).unwrap();
        let hosts = configured_gh_hosts_in(dir.path());
        assert!(hosts.contains("ghe.corp.example"));
        assert!(!hosts.contains("-badhost"));
    }
}
