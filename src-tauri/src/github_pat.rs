//! Local GitHub personal access token (PRO-260).
//!
//! Stored in the OS secret store (`keychain.rs`) and kept in memory only as a
//! zeroizing buffer so `gh`, `git`, and new agent panes receive `GH_TOKEN`
//! without calling the Keychain on the main thread or writing the token to
//! disk, command-line arguments, logs, or transcripts.

use std::path::Path;
use std::process::Command;
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::keychain::{Keychain, SecretStore};

pub(crate) const GITHUB_PAT_SERVICE: &str = "com.terminalx.next.integrations";
pub(crate) const GITHUB_PAT_ACCOUNT: &str = "github-pat";
const GITHUB_API_BASE: &str = "https://api.github.com";
const MIN_PAT_LEN: usize = 30;
const MAX_PAT_LEN: usize = 512;

#[cfg(test)]
thread_local! {
    static TEST_GITHUB_API: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn with_github_api<T>(url: String, test: impl FnOnce() -> T) -> T {
    struct Reset(Option<String>);
    impl Drop for Reset {
        fn drop(&mut self) {
            TEST_GITHUB_API.with(|slot| *slot.borrow_mut() = self.0.take());
        }
    }
    let _reset = Reset(TEST_GITHUB_API.with(|slot| slot.replace(Some(url))));
    test()
}

fn github_api_base() -> std::borrow::Cow<'static, str> {
    #[cfg(test)]
    if let Some(url) = TEST_GITHUB_API.with(|slot| slot.borrow().clone()) {
        return url.into();
    }
    GITHUB_API_BASE.into()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PatKind {
    FineGrained,
    Classic,
}

impl PatKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::FineGrained => "fine-grained",
            Self::Classic => "classic",
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredPat {
    token: String,
    login: String,
    #[serde(default)]
    scopes: Vec<String>,
    #[serde(default)]
    token_kind: String,
}

impl std::fmt::Debug for StoredPat {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredPat")
            .field("token", &"[REDACTED]")
            .field("login", &self.login)
            .field("scopes", &self.scopes)
            .field("token_kind", &self.token_kind)
            .finish()
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubPatStatus {
    pub configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<String>,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_kind: Option<String>,
}

#[derive(Default)]
struct CachedPat {
    loaded: bool,
    token: Option<Zeroizing<String>>,
    login: Option<String>,
    scopes: Vec<String>,
    token_kind: Option<String>,
}

impl CachedPat {
    fn status(&self) -> GitHubPatStatus {
        match &self.token {
            Some(_) => GitHubPatStatus {
                configured: true,
                login: self.login.clone(),
                scopes: self.scopes.clone(),
                token_kind: self.token_kind.clone(),
            },
            None => GitHubPatStatus::default(),
        }
    }

    fn clear(&mut self) {
        self.token = None;
        self.login = None;
        self.scopes.clear();
        self.token_kind = None;
        self.loaded = true;
    }

    fn set(&mut self, token: Zeroizing<String>, login: String, scopes: Vec<String>, token_kind: String) {
        self.token = Some(token);
        self.login = Some(login);
        self.scopes = scopes;
        self.token_kind = Some(token_kind);
        self.loaded = true;
    }
}

static CACHE: LazyLock<Mutex<CachedPat>> = LazyLock::new(Default::default);

fn lock_cache() -> std::sync::MutexGuard<'static, CachedPat> {
    CACHE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Validates GitHub personal access token shape without leaking the value.
pub fn validate_pat_format(raw: &str) -> Result<PatKind> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("Enter a GitHub personal access token.");
    }
    if trimmed.len() > MAX_PAT_LEN || trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("That does not look like a GitHub personal access token. Paste a fine-grained (github_pat_…) or classic (ghp_…) token.");
    }
    let kind = if let Some(rest) = trimmed.strip_prefix("github_pat_") {
        if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            bail!("That does not look like a valid fine-grained GitHub token.");
        }
        PatKind::FineGrained
    } else if let Some(rest) = trimmed.strip_prefix("ghp_") {
        if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            bail!("That does not look like a valid classic GitHub token.");
        }
        PatKind::Classic
    } else {
        bail!("GitHub personal access tokens start with github_pat_ or ghp_.");
    };
    if trimmed.len() < MIN_PAT_LEN {
        bail!("That token looks incomplete. Paste the full token from GitHub.");
    }
    Ok(kind)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedPat {
    pub login: String,
    pub scopes: Vec<String>,
    pub kind: PatKind,
}

fn github_http_agent() -> &'static ureq::Agent {
    static AGENT: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    AGENT.get_or_init(|| crate::data_privacy::http_agent().timeout(Duration::from_secs(15)).build())
}

/// Verify the token against GitHub's `/user` endpoint and read its login and scopes.
pub fn verify_pat(raw: &str) -> Result<VerifiedPat> {
    let token = raw.trim();
    let kind = validate_pat_format(token)?;
    let url = format!("{}/user", github_api_base().trim_end_matches('/'));
    let response = github_http_agent()
        .get(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "TerminalX")
        .call();
    let response = match response {
        Ok(resp) => resp,
        Err(ureq::Error::Status(401, _)) => {
            bail!("GitHub rejected that token. Check that it is valid and has not expired.");
        }
        Err(ureq::Error::Status(403, _)) => {
            bail!("GitHub refused that token. Check its permissions (Contents, Pull requests, Checks) and try again.");
        }
        Err(ureq::Error::Status(code, _)) => {
            bail!("GitHub answered HTTP {code} while checking the token.");
        }
        Err(err) => {
            bail!("Could not reach GitHub to verify the token: {}", redact_value(&err.to_string(), token));
        }
    };
    let scopes: Vec<String> = response
        .header("x-oauth-scopes")
        .map(|header| {
            header
                .split(',')
                .map(str::trim)
                .filter(|scope| !scope.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let body: serde_json::Value = response.into_json().context("GitHub returned an invalid user response")?;
    let login = body["login"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("GitHub did not say which account that token belongs to."))?
        .to_string();
    Ok(VerifiedPat { login, scopes, kind })
}

/// Load any stored PAT from the secret store into the in-memory cache.
/// Must be called on a blocking thread, never the main thread.
pub fn load_with_store(store: &dyn SecretStore) -> GitHubPatStatus {
    match store.get(GITHUB_PAT_SERVICE, GITHUB_PAT_ACCOUNT) {
        Ok(Some(bytes)) => {
            if let Ok(stored) = serde_json::from_slice::<StoredPat>(&bytes) {
                if !stored.token.trim().is_empty() {
                    let kind = if stored.token_kind.is_empty() {
                        validate_pat_format(&stored.token).map(|k| k.as_str().to_string()).unwrap_or_else(|_| "fine-grained".into())
                    } else {
                        stored.token_kind
                    };
                    let mut cache = lock_cache();
                    cache.set(Zeroizing::new(stored.token), stored.login, stored.scopes, kind);
                    return cache.status();
                }
            }
            let mut cache = lock_cache();
            cache.clear();
            cache.status()
        }
        Ok(None) => {
            let mut cache = lock_cache();
            cache.clear();
            cache.status()
        }
        Err(error) => {
            log::warn!("could not read GitHub token from secret store: {error:#}");
            lock_cache().status()
        }
    }
}

/// Load the stored PAT from the OS Keychain on a blocking thread.
pub fn boot_load() -> GitHubPatStatus {
    load_with_store(&Keychain)
}

/// Ensure the cache has been populated once (from a blocking thread).
pub fn ensure_loaded() -> GitHubPatStatus {
    {
        let cache = lock_cache();
        if cache.loaded {
            return cache.status();
        }
    }
    boot_load()
}

/// Current PAT status from memory (cheap, safe anywhere).
pub fn cached_status() -> GitHubPatStatus {
    lock_cache().status()
}

/// Current PAT value in a zeroizing buffer (never calls the Keychain).
pub fn current_token() -> Option<Zeroizing<String>> {
    lock_cache().token.clone()
}

/// Verify and store a GitHub personal access token in `store`, updating the
/// in-memory cache and invalidating cached GitHub identities.
pub fn set_pat_with_store(raw: &str, store: &dyn SecretStore) -> Result<GitHubPatStatus> {
    let token = raw.trim().to_string();
    let verified = verify_pat(&token)?;
    let stored = StoredPat {
        token: token.clone(),
        login: verified.login.clone(),
        scopes: verified.scopes.clone(),
        token_kind: verified.kind.as_str().to_string(),
    };
    let payload = Zeroizing::new(serde_json::to_vec(&stored)?);
    store
        .set(GITHUB_PAT_SERVICE, GITHUB_PAT_ACCOUNT, &payload)
        .context("Could not store the GitHub token in the Keychain.")?;
    let status = {
        let mut cache = lock_cache();
        cache.set(Zeroizing::new(token), verified.login, verified.scopes, verified.kind.as_str().to_string());
        cache.status()
    };
    crate::github_identity::invalidate_cache();
    Ok(status)
}

pub fn set_pat(raw: &str) -> Result<GitHubPatStatus> {
    set_pat_with_store(raw, &Keychain)
}

/// Remove the GitHub personal access token from `store` and restore `gh`'s login.
pub fn remove_pat_with_store(store: &dyn SecretStore) -> Result<GitHubPatStatus> {
    store
        .delete(GITHUB_PAT_SERVICE, GITHUB_PAT_ACCOUNT)
        .context("Could not remove the GitHub token from the Keychain.")?;
    let status = {
        let mut cache = lock_cache();
        cache.clear();
        cache.status()
    };
    crate::github_identity::invalidate_cache();
    Ok(status)
}

pub fn remove_pat() -> Result<GitHubPatStatus> {
    remove_pat_with_store(&Keychain)
}

/// Inject `GH_TOKEN` into a `gh` command when a PAT is configured.
pub(crate) fn apply_to_command(command: &mut Command) {
    if let Some(token) = current_token() {
        command.env("GH_TOKEN", token.as_str());
    }
}

/// Inject `GH_TOKEN` into a `git` command when a PAT is configured.
/// Never passes the token in arguments or config values.
pub(crate) fn apply_to_git_env(command: &mut Command) {
    if let Some(token) = current_token() {
        command.env("GH_TOKEN", token.as_str());
    }
}

/// For HTTPS GitHub remotes, wire a credential helper that reads `$GH_TOKEN`
/// from the child environment so `git push`, `git pull`, and `git fetch` use
/// the PAT's account without requiring `gh auth setup-git` and without putting
/// the token into command arguments or config text.
pub(crate) fn apply_git_https_helper(command: &mut Command, cwd: &Path) {
    let Some(token) = current_token() else { return };
    command.env("GH_TOKEN", token.as_str());
    let is_https_github = crate::git::remote_url(cwd)
        .as_deref()
        .is_some_and(|url| {
            let trimmed = url.trim().to_ascii_lowercase();
            trimmed.starts_with("https://github.com/") || trimmed.starts_with("http://github.com/")
        });
    if !is_https_github {
        return;
    }
    let existing = std::env::var("GIT_CONFIG_COUNT")
        .ok()
        .and_then(|count| count.parse::<usize>().ok())
        .unwrap_or(0);
    #[cfg(windows)]
    let base = existing + 1; // git() adds core.longpaths at `existing` on Windows.
    #[cfg(not(windows))]
    let base = existing;
    command
        .env("GIT_CONFIG_COUNT", (base + 2).to_string())
        .env(format!("GIT_CONFIG_KEY_{base}"), "credential.https://github.com.helper")
        .env(format!("GIT_CONFIG_VALUE_{base}"), "")
        .env(format!("GIT_CONFIG_KEY_{}", base + 1), "credential.https://github.com.helper")
        .env(
            format!("GIT_CONFIG_VALUE_{}", base + 1),
            "!f() { echo username=x-access-token; echo password=$GH_TOKEN; }; f",
        );
}

/// Scrub the active PAT (if any) from error messages, logs, or command output.
pub fn redact(text: &str) -> String {
    let Some(token) = current_token() else {
        return text.to_string();
    };
    redact_value(text, token.as_str())
}

fn redact_value(text: &str, token: &str) -> String {
    if token.is_empty() || !text.contains(token) {
        return text.to_string();
    }
    text.replace(token, "[REDACTED]")
}

#[cfg(test)]
pub(crate) fn clear_for_tests() {
    lock_cache().clear();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keychain::testing::MemorySecrets;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    static TEST_LOCK: LazyLock<Mutex<()>> = LazyLock::new(Default::default);

    fn mock_github_server(status_line: &str, headers: &str, body: &str) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let response = format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            let _ = stream.write_all(response.as_bytes());
            String::from_utf8_lossy(&buf[..n]).into_owned()
        });
        (format!("http://{addr}"), handle)
    }

    #[test]
    fn validates_fine_grained_and_classic_pat_formats() {
        assert_eq!(
            validate_pat_format("github_pat_11ABCDEFG0123456789_abcdefghijklmnop").unwrap(),
            PatKind::FineGrained
        );
        assert_eq!(
            validate_pat_format("ghp_0123456789abcdefghijklmnopqrstuvwxyz").unwrap(),
            PatKind::Classic
        );
        for bad in [
            "",
            "   ",
            "ghp_short",
            "github_pat_short",
            "not_a_github_token_12345678901234567890",
            "ghp_0123456789abcdefgh ijklmnopqrstuvwxyz",
            "ghp_0123456789abcdef\nghijklmnopqrstuvwxyz",
        ] {
            assert!(validate_pat_format(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn stores_verifies_injects_redacts_and_removes_pat() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        clear_for_tests();
        let store = MemorySecrets::default();
        let token = "github_pat_11TESTTOKEN0123456789_ABCDEFGHIJKLMNOP";

        let (url, handle) = mock_github_server(
            "200 OK",
            "X-OAuth-Scopes: repo, read:org, workflow\r\n",
            r#"{"login":"pareshd","name":"Paresh"}"#,
        );
        let status = with_github_api(url, || set_pat_with_store(token, &store)).unwrap();
        let request = handle.join().unwrap();
        assert!(request.contains(&format!("Authorization: Bearer {token}")));
        assert!(status.configured);
        assert_eq!(status.login.as_deref(), Some("pareshd"));
        assert_eq!(status.scopes, vec!["repo", "read:org", "workflow"]);
        assert_eq!(status.token_kind.as_deref(), Some("fine-grained"));
        assert!(store.stored(GITHUB_PAT_SERVICE, GITHUB_PAT_ACCOUNT).is_some());
        assert_eq!(current_token().as_deref().map(String::as_str), Some(token));

        // Redaction removes the active token from any error or log string.
        let leaked = format!("fatal: Authentication failed for https://{token}@github.com/org/repo.git");
        let safe = redact(&leaked);
        assert!(!safe.contains(token));
        assert!(safe.contains("[REDACTED]"));

        // Injecting into commands puts the token in GH_TOKEN env only.
        let mut cmd = Command::new("gh");
        apply_to_command(&mut cmd);
        let envs: Vec<_> = cmd.get_envs().collect();
        assert!(envs.iter().any(|(k, v)| *k == "GH_TOKEN" && *v == Some(std::ffi::OsStr::new(token))));

        // Reload from store into fresh cache works.
        clear_for_tests();
        assert!(current_token().is_none());
        let reloaded = load_with_store(&store);
        assert!(reloaded.configured);
        assert_eq!(reloaded.login.as_deref(), Some("pareshd"));
        assert_eq!(current_token().as_deref().map(String::as_str), Some(token));

        // Removing clears Keychain and memory.
        let removed = remove_pat_with_store(&store).unwrap();
        assert!(!removed.configured);
        assert!(removed.login.is_none());
        assert!(current_token().is_none());
        assert!(store.stored(GITHUB_PAT_SERVICE, GITHUB_PAT_ACCOUNT).is_none());
    }

    #[test]
    fn rejected_pat_returns_clean_error_without_leaking_token() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        clear_for_tests();
        let store = MemorySecrets::default();
        let token = "ghp_REJECTEDTOKEN0123456789ABCDEFGHIJKLMN";
        let (url, handle) = mock_github_server("401 Unauthorized", "", r#"{"message":"Bad credentials"}"#);
        let err = with_github_api(url, || set_pat_with_store(token, &store)).unwrap_err().to_string();
        let _ = handle.join();
        assert!(err.contains("rejected"), "{err}");
        assert!(!err.contains(token), "token must never appear in error");
        assert!(store.stored(GITHUB_PAT_SERVICE, GITHUB_PAT_ACCOUNT).is_none());
    }
}
