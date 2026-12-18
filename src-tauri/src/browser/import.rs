//! Import cookies and logged-in sessions from local desktop browsers
//! (Chrome, Arc, Brave, Edge, Chromium, Vivaldi, Dia, Opera, Firefox) into a
//! managed TerminalX browser profile.
//!
//! Safety guarantees:
//! - Source databases are always copied into a private temporary directory
//!   before reading so a running browser is never locked or mutated.
//! - Domain previews read only host counts from the copied database and never
//!   touch the OS keychain.
//! - Callers select a discovered `source_id` rather than an arbitrary file
//!   path, and decrypted cookie values are never logged or returned to the UI.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zeroize::Zeroize;

use super::{cdp, BrowserError, BrowserResult, BrowserRuntime};

/// Chromium timestamps count microseconds since 1601-01-01T00:00:00Z.
const WEBKIT_EPOCH_OFFSET_SECS: i64 = 11_644_473_600;
/// Chromium's AES-128-CBC initialization vector: 16 ASCII space bytes.
const CHROMIUM_CBC_IV: [u8; 16] = [b' '; 16];
/// Chromium's PBKDF2 salt on macOS and Linux.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
const CHROMIUM_PBKDF2_SALT: &[u8] = b"saltysalt";
/// Maximum cookie count per source import to keep CDP responsive.
const MAX_IMPORT_COOKIES: usize = 5_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BrowserFamily {
    Chromium,
    Firefox,
}

/// A discovered desktop browser profile that TerminalX can import cookies from.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedBrowserSource {
    pub id: String,
    pub browser_id: String,
    pub browser_name: String,
    pub family: BrowserFamily,
    pub profile_dir_name: String,
    pub profile_label: String,
    pub requires_keychain: bool,
    #[serde(skip_serializing)]
    pub cookie_db_path: PathBuf,
    #[serde(skip_serializing)]
    pub user_data_dir: Option<PathBuf>,
    #[serde(skip_serializing)]
    pub keychain_service: Option<String>,
    #[serde(skip_serializing)]
    pub keychain_account: Option<String>,
}

/// Aggregated cookie count per normalized domain for selective import UI.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserImportDomain {
    pub domain: String,
    pub count: usize,
}

/// Summary returned to the UI after importing cookies into a managed profile.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserImportResult {
    pub source_id: String,
    pub profile_id: String,
    pub imported: usize,
    pub skipped: usize,
    #[serde(default)]
    pub skipped_v20: usize,
    #[serde(default)]
    pub used_live_cdp: bool,
    pub domains_imported: usize,
}

#[derive(Debug, Clone)]
struct ChromiumBrowserSpec {
    browser_id: &'static str,
    browser_name: &'static str,
    /// Relative path under the platform's browser config/application-support root.
    rel_dir: &'static str,
    mac_keychain_service: &'static str,
    mac_keychain_account: &'static str,
    linux_keyring_app: &'static str,
}

#[cfg(target_os = "macos")]
const CHROMIUM_SPECS: &[ChromiumBrowserSpec] = &[
    ChromiumBrowserSpec {
        browser_id: "chrome",
        browser_name: "Google Chrome",
        rel_dir: "Google/Chrome",
        mac_keychain_service: "Chrome Safe Storage",
        mac_keychain_account: "Chrome",
        linux_keyring_app: "chrome",
    },
    ChromiumBrowserSpec {
        browser_id: "chrome-beta",
        browser_name: "Google Chrome Beta",
        rel_dir: "Google/Chrome Beta",
        mac_keychain_service: "Chrome Safe Storage",
        mac_keychain_account: "Chrome",
        linux_keyring_app: "chrome",
    },
    ChromiumBrowserSpec {
        browser_id: "chrome-canary",
        browser_name: "Google Chrome Canary",
        rel_dir: "Google/Chrome Canary",
        mac_keychain_service: "Chrome Canary Safe Storage",
        mac_keychain_account: "Chrome Canary",
        linux_keyring_app: "chrome",
    },
    ChromiumBrowserSpec {
        browser_id: "arc",
        browser_name: "Arc",
        rel_dir: "Arc/User Data",
        mac_keychain_service: "Arc Safe Storage",
        mac_keychain_account: "Arc",
        linux_keyring_app: "arc",
    },
    ChromiumBrowserSpec {
        browser_id: "brave",
        browser_name: "Brave",
        rel_dir: "BraveSoftware/Brave-Browser",
        mac_keychain_service: "Brave Safe Storage",
        mac_keychain_account: "Brave",
        linux_keyring_app: "brave",
    },
    ChromiumBrowserSpec {
        browser_id: "edge",
        browser_name: "Microsoft Edge",
        rel_dir: "Microsoft Edge",
        mac_keychain_service: "Microsoft Edge Safe Storage",
        mac_keychain_account: "Microsoft Edge",
        linux_keyring_app: "microsoft-edge",
    },
    ChromiumBrowserSpec {
        browser_id: "chromium",
        browser_name: "Chromium",
        rel_dir: "Chromium",
        mac_keychain_service: "Chromium Safe Storage",
        mac_keychain_account: "Chromium",
        linux_keyring_app: "chromium",
    },
    ChromiumBrowserSpec {
        browser_id: "vivaldi",
        browser_name: "Vivaldi",
        rel_dir: "Vivaldi",
        mac_keychain_service: "Vivaldi Safe Storage",
        mac_keychain_account: "Vivaldi",
        linux_keyring_app: "vivaldi",
    },
    ChromiumBrowserSpec {
        browser_id: "dia",
        browser_name: "Dia",
        rel_dir: "Dia/User Data",
        mac_keychain_service: "Dia Safe Storage",
        mac_keychain_account: "Dia",
        linux_keyring_app: "dia",
    },
    ChromiumBrowserSpec {
        browser_id: "opera",
        browser_name: "Opera",
        rel_dir: "com.operasoftware.Opera",
        mac_keychain_service: "Opera Safe Storage",
        mac_keychain_account: "Opera",
        linux_keyring_app: "opera",
    },
];

#[cfg(target_os = "linux")]
const CHROMIUM_SPECS: &[ChromiumBrowserSpec] = &[
    ChromiumBrowserSpec {
        browser_id: "chrome",
        browser_name: "Google Chrome",
        rel_dir: "google-chrome",
        mac_keychain_service: "Chrome Safe Storage",
        mac_keychain_account: "Chrome",
        linux_keyring_app: "chrome",
    },
    ChromiumBrowserSpec {
        browser_id: "chrome-beta",
        browser_name: "Google Chrome Beta",
        rel_dir: "google-chrome-beta",
        mac_keychain_service: "Chrome Safe Storage",
        mac_keychain_account: "Chrome",
        linux_keyring_app: "chrome",
    },
    ChromiumBrowserSpec {
        browser_id: "brave",
        browser_name: "Brave",
        rel_dir: "BraveSoftware/Brave-Browser",
        mac_keychain_service: "Brave Safe Storage",
        mac_keychain_account: "Brave",
        linux_keyring_app: "brave",
    },
    ChromiumBrowserSpec {
        browser_id: "chromium",
        browser_name: "Chromium",
        rel_dir: "chromium",
        mac_keychain_service: "Chromium Safe Storage",
        mac_keychain_account: "Chromium",
        linux_keyring_app: "chromium",
    },
    ChromiumBrowserSpec {
        browser_id: "edge",
        browser_name: "Microsoft Edge",
        rel_dir: "microsoft-edge",
        mac_keychain_service: "Microsoft Edge Safe Storage",
        mac_keychain_account: "Microsoft Edge",
        linux_keyring_app: "microsoft-edge",
    },
    ChromiumBrowserSpec {
        browser_id: "vivaldi",
        browser_name: "Vivaldi",
        rel_dir: "vivaldi",
        mac_keychain_service: "Vivaldi Safe Storage",
        mac_keychain_account: "Vivaldi",
        linux_keyring_app: "vivaldi",
    },
];

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
const CHROMIUM_SPECS: &[ChromiumBrowserSpec] = &[
    ChromiumBrowserSpec {
        browser_id: "chrome",
        browser_name: "Google Chrome",
        rel_dir: "Google/Chrome/User Data",
        mac_keychain_service: "",
        mac_keychain_account: "",
        linux_keyring_app: "",
    },
    ChromiumBrowserSpec {
        browser_id: "brave",
        browser_name: "Brave",
        rel_dir: "BraveSoftware/Brave-Browser/User Data",
        mac_keychain_service: "",
        mac_keychain_account: "",
        linux_keyring_app: "",
    },
    ChromiumBrowserSpec {
        browser_id: "edge",
        browser_name: "Microsoft Edge",
        rel_dir: "Microsoft/Edge/User Data",
        mac_keychain_service: "",
        mac_keychain_account: "",
        linux_keyring_app: "",
    },
];

/// Discover all readable Chromium and Firefox profiles on this computer.
pub fn detect_sources() -> Vec<DetectedBrowserSource> {
    let mut out = Vec::new();
    if let Some(root) = browser_data_root() {
        for spec in CHROMIUM_SPECS {
            let user_data_dir = root.join(spec.rel_dir);
            if user_data_dir.is_dir() {
                out.extend(detect_chromium_profiles(&user_data_dir, spec));
            }
        }
    }
    if let Some(firefox_root) = firefox_data_root() {
        if firefox_root.is_dir() {
            out.extend(detect_firefox_profiles(&firefox_root));
        }
    }
    out
}

fn browser_data_root() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        dirs::data_dir() // ~/Library/Application Support
    }
    #[cfg(target_os = "linux")]
    {
        dirs::config_dir() // ~/.config
    }
    #[cfg(target_os = "windows")]
    {
        dirs::data_local_dir() // %LOCALAPPDATA%
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        None
    }
}

fn firefox_data_root() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        dirs::data_dir().map(|d| d.join("Firefox"))
    }
    #[cfg(target_os = "linux")]
    {
        dirs::home_dir().map(|h| h.join(".mozilla/firefox"))
    }
    #[cfg(target_os = "windows")]
    {
        dirs::data_dir().map(|d| d.join("Mozilla/Firefox"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        None
    }
}

/// Parse Chromium's `Local State` JSON (`profile.info_cache`) to map profile
/// directory names (`Default`, `Profile 1`, ...) to human-readable labels.
pub(crate) fn parse_chromium_local_state(content: &str) -> BTreeMap<String, String> {
    let mut labels = BTreeMap::new();
    let Ok(val) = serde_json::from_str::<Value>(content) else {
        return labels;
    };
    let Some(cache) = val
        .get("profile")
        .and_then(|p| p.get("info_cache"))
        .and_then(Value::as_object)
    else {
        return labels;
    };
    for (dir_name, entry) in cache {
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let user = entry
            .get("user_name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let label = match (name, user) {
            (Some(n), Some(u)) if !n.eq_ignore_ascii_case(u) => format!("{n} ({u})"),
            (Some(n), _) => n.to_string(),
            (None, Some(u)) => u.to_string(),
            (None, None) => dir_name.clone(),
        };
        labels.insert(dir_name.clone(), label);
    }
    labels
}

fn detect_chromium_profiles(user_data_dir: &Path, spec: &ChromiumBrowserSpec) -> Vec<DetectedBrowserSource> {
    let label_map = std::fs::read_to_string(user_data_dir.join("Local State"))
        .map(|raw| parse_chromium_local_state(&raw))
        .unwrap_or_default();

    let mut candidate_dirs: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(user_data_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if name == "Default" || name.starts_with("Profile ") || label_map.contains_key(&name) {
                candidate_dirs.push(name);
            }
        }
    }
    candidate_dirs.sort_by(|a, b| match (a.as_str(), b.as_str()) {
        ("Default", "Default") => std::cmp::Ordering::Equal,
        ("Default", _) => std::cmp::Ordering::Less,
        (_, "Default") => std::cmp::Ordering::Greater,
        _ => a.cmp(b),
    });

    let mut sources = Vec::new();
    for dir_name in candidate_dirs {
        let profile_path = user_data_dir.join(&dir_name);
        let cookies_path = if profile_path.join("Cookies").is_file() {
            profile_path.join("Cookies")
        } else if profile_path.join("Network").join("Cookies").is_file() {
            profile_path.join("Network").join("Cookies")
        } else {
            continue;
        };
        let profile_label = label_map
            .get(&dir_name)
            .cloned()
            .unwrap_or_else(|| dir_name.clone());
        let id = format!("{}:{}", spec.browser_id, dir_name);
        let requires_keychain = cfg!(target_os = "macos");
        sources.push(DetectedBrowserSource {
            id,
            browser_id: spec.browser_id.to_string(),
            browser_name: spec.browser_name.to_string(),
            family: BrowserFamily::Chromium,
            profile_dir_name: dir_name,
            profile_label,
            requires_keychain,
            cookie_db_path: cookies_path,
            user_data_dir: Some(user_data_dir.to_path_buf()),
            keychain_service: Some(spec.mac_keychain_service.to_string()),
            keychain_account: Some(if cfg!(target_os = "linux") {
                spec.linux_keyring_app.to_string()
            } else {
                spec.mac_keychain_account.to_string()
            }),
        });
    }
    sources
}

/// Parse Firefox's `profiles.ini` into `(name, path, is_relative)` tuples.
pub(crate) fn parse_firefox_profiles_ini(content: &str) -> Vec<(String, String, bool)> {
    let mut out = Vec::new();
    let mut in_profile = false;
    let mut name: Option<String> = None;
    let mut path: Option<String> = None;
    let mut is_relative = true;

    let flush = |out: &mut Vec<(String, String, bool)>,
                 name: &mut Option<String>,
                 path: &mut Option<String>,
                 is_relative: &mut bool| {
        if let Some(p) = path.take() {
            let label = name.take().unwrap_or_else(|| p.clone());
            out.push((label, p, *is_relative));
        } else {
            *name = None;
        }
        *is_relative = true;
    };

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            if in_profile {
                flush(&mut out, &mut name, &mut path, &mut is_relative);
            }
            let section = &line[1..line.len() - 1];
            in_profile = section.starts_with("Profile");
            continue;
        }
        if !in_profile {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            match k.trim() {
                "Name" => name = Some(v.trim().to_string()),
                "Path" => path = Some(v.trim().to_string()),
                "IsRelative" => is_relative = v.trim() != "0",
                _ => {}
            }
        }
    }
    if in_profile {
        flush(&mut out, &mut name, &mut path, &mut is_relative);
    }
    out
}

fn detect_firefox_profiles(firefox_root: &Path) -> Vec<DetectedBrowserSource> {
    let ini_path = firefox_root.join("profiles.ini");
    let entries = std::fs::read_to_string(&ini_path)
        .map(|raw| parse_firefox_profiles_ini(&raw))
        .unwrap_or_default();

    let mut sources = Vec::new();
    let mut seen_paths = HashSet::new();
    for (label, rel_or_abs, is_relative) in entries {
        let profile_dir = if is_relative {
            firefox_root.join(&rel_or_abs)
        } else {
            PathBuf::from(&rel_or_abs)
        };
        let cookies_path = profile_dir.join("cookies.sqlite");
        if !cookies_path.is_file() || !seen_paths.insert(cookies_path.clone()) {
            continue;
        }
        let dir_name = profile_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&rel_or_abs)
            .to_string();
        sources.push(DetectedBrowserSource {
            id: format!("firefox:{dir_name}"),
            browser_id: "firefox".into(),
            browser_name: "Firefox".into(),
            family: BrowserFamily::Firefox,
            profile_dir_name: dir_name,
            profile_label: label,
            requires_keychain: false,
            cookie_db_path: cookies_path,
            user_data_dir: None,
            keychain_service: None,
            keychain_account: None,
        });
    }
    sources
}

fn find_source(source_id: &str) -> BrowserResult<DetectedBrowserSource> {
    detect_sources()
        .into_iter()
        .find(|s| s.id == source_id)
        .ok_or_else(|| {
            BrowserError::new(
                "browser_import_source_not_found",
                format!("No installed browser profile matches {source_id:?}."),
            )
        })
}

/// Copy a SQLite database (plus optional `-wal` and `-shm` files) into a
/// private temporary directory so reading never locks an active browser.
fn copy_sqlite_snapshot(source_db: &Path) -> BrowserResult<(tempfile::TempDir, PathBuf)> {
    let dir = tempfile::tempdir()
        .map_err(|e| BrowserError::new("browser_import_error", format!("create temp dir: {e}")))?;
    let dest = dir.path().join("cookies.sqlite");
    std::fs::copy(source_db, &dest).map_err(|e| {
        BrowserError::new(
            "browser_import_error",
            format!("Could not read browser cookies database: {e}"),
        )
    })?;
    for suffix in ["-wal", "-shm"] {
        let mut sidecar = source_db.as_os_str().to_os_string();
        sidecar.push(suffix);
        let sidecar_path = PathBuf::from(sidecar);
        if sidecar_path.is_file() {
            let mut dest_sidecar = dest.as_os_str().to_os_string();
            dest_sidecar.push(suffix);
            let _ = std::fs::copy(&sidecar_path, PathBuf::from(dest_sidecar));
        }
    }
    Ok((dir, dest))
}

fn hide_console_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

fn run_python_script(script: &str, db_path: &Path, sql: &str) -> std::io::Result<std::process::Output> {
    let candidates: &[(&str, &[&str])] = if cfg!(windows) {
        &[("python3", &[]), ("python", &[]), ("py", &["-3"])]
    } else {
        &[("python3", &[])]
    };
    let mut last_err = None;
    for (bin, prefix) in candidates {
        let mut cmd = Command::new(bin);
        hide_console_window(&mut cmd);
        cmd.args(*prefix).arg("-c").arg(script).arg(db_path).arg(sql);
        match cmd.output() {
            Ok(out) => return Ok(out),
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "python3 not found")))
}

/// Execute a fixed read-only SQL query against a copied SQLite file, returning
/// parsed JSON rows. Prefers the system `sqlite3` CLI (`-json -readonly`) and
/// falls back to `python3` stdlib `sqlite3`.
fn query_sqlite_json(db_path: &Path, sql: &str) -> BrowserResult<Vec<Value>> {
    if let Some(sqlite_bin) = find_sqlite3_binary() {
        let mut cmd = Command::new(&sqlite_bin);
        hide_console_window(&mut cmd);
        let output = cmd
            .arg("-readonly")
            .arg("-json")
            .arg(db_path)
            .arg(sql)
            .output()
            .map_err(|e| BrowserError::new("browser_import_error", format!("sqlite3 failed: {e}")))?;
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let trimmed = stdout.trim();
            if trimmed.is_empty() {
                return Ok(Vec::new());
            }
            if let Ok(Value::Array(rows)) = serde_json::from_str::<Value>(trimmed) {
                return Ok(rows);
            }
        }
    }

    // Fallback: Python 3 stdlib sqlite3 (available on macOS/Linux/dev machines).
    let py = r#"
import json, sqlite3, sys
con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
con.row_factory = sqlite3.Row
cur = con.execute(sys.argv[2])
rows = []
for r in cur.fetchall():
    d = {}
    for k in r.keys():
        v = r[k]
        if isinstance(v, bytes):
            d[k] = v.hex().upper()
        else:
            d[k] = v
    rows.append(d)
print(json.dumps(rows))
"#;
    let output = run_python_script(py, db_path, sql).map_err(|e| {
        BrowserError::new(
            "browser_import_error",
            format!("Neither sqlite3 nor python3 is available to read browser cookies: {e}"),
        )
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(BrowserError::new(
            "browser_import_error",
            format!("Reading browser cookies failed: {}", stderr.trim()),
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Array(rows)) => Ok(rows),
        _ => Err(BrowserError::new("browser_import_error", "Unexpected cookie query output.")),
    }
}

fn find_sqlite3_binary() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let sys = PathBuf::from("/usr/bin/sqlite3");
        if sys.is_file() {
            return Some(sys);
        }
    }
    which::which("sqlite3").ok()
}

/// Normalize a cookie domain (`".GitHub.COM"` -> `"github.com"`).
pub(crate) fn normalize_domain(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

/// RFC 6265 dot-boundary match: selecting `"github.com"` matches
/// `"github.com"`, `".github.com"`, and `"api.github.com"`, never `"notgithub.com"`.
pub(crate) fn domain_matches_filter(cookie_host: &str, selected_domains: &[String]) -> bool {
    if selected_domains.is_empty() {
        return true;
    }
    let host = normalize_domain(cookie_host);
    if host.is_empty() {
        return false;
    }
    selected_domains.iter().any(|sel| {
        let target = normalize_domain(sel);
        !target.is_empty() && (host == target || host.ends_with(&format!(".{target}")))
    })
}

/// Preview available domains and non-expired cookie counts in a source profile
/// without decrypting values or accessing the OS keychain.
pub fn list_domains(source_id: &str) -> BrowserResult<Vec<BrowserImportDomain>> {
    let source = find_source(source_id)?;
    list_domains_from_db(&source.cookie_db_path, source.family)
}

pub(crate) fn list_domains_from_db(db_path: &Path, family: BrowserFamily) -> BrowserResult<Vec<BrowserImportDomain>> {
    let (_tmp, copied) = copy_sqlite_snapshot(db_path)?;
    let now_unix = chrono::Utc::now().timestamp();
    let sql = match family {
        BrowserFamily::Chromium => {
            "SELECT host_key AS host, expires_utc AS expires FROM cookies"
        }
        BrowserFamily::Firefox => {
            "SELECT host AS host, expiry AS expires FROM moz_cookies"
        }
    };
    let rows = query_sqlite_json(&copied, sql)?;
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for row in rows {
        let Some(raw_host) = row.get("host").and_then(Value::as_str) else {
            continue;
        };
        let expired = match family {
            BrowserFamily::Chromium => {
                let raw_exp = row.get("expires").and_then(Value::as_i64).unwrap_or(0);
                chromium_expiry_unix(raw_exp).is_some_and(|exp| exp < now_unix)
            }
            BrowserFamily::Firefox => {
                let raw_exp = row.get("expires").and_then(Value::as_i64).unwrap_or(0);
                raw_exp > 0 && raw_exp < now_unix
            }
        };
        if expired {
            continue;
        }
        let domain = normalize_domain(raw_host);
        if !domain.is_empty() {
            *counts.entry(domain).or_insert(0) += 1;
        }
    }
    let mut out: Vec<BrowserImportDomain> = counts
        .into_iter()
        .map(|(domain, count)| BrowserImportDomain { domain, count })
        .collect();
    out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.domain.cmp(&b.domain)));
    Ok(out)
}

/// Convert Chromium WebKit microsecond expiry into Unix epoch seconds.
/// Returns `None` for session cookies (`0`).
pub(crate) fn chromium_expiry_unix(expires_utc: i64) -> Option<i64> {
    if expires_utc <= 0 {
        return None;
    }
    Some((expires_utc / 1_000_000) - WEBKIT_EPOCH_OFFSET_SECS)
}

fn decode_hex(hex: &str) -> Option<Vec<u8>> {
    let clean = hex.trim();
    if !clean.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(clean.len() / 2);
    let bytes = clean.as_bytes();
    for chunk in bytes.as_chunks::<2>().0 {
        let hi = hex_nibble(chunk[0])?;
        let lo = hex_nibble(chunk[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Derive Chromium's 16-byte AES-128 key via PBKDF2-HMAC-SHA1 (macOS and Linux;
/// Windows Chromium keys come from DPAPI instead).
#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub(crate) fn derive_chromium_aes_key(password: &[u8], iterations: u32) -> [u8; 16] {
    use std::num::NonZeroU32;
    let mut key = [0u8; 16];
    let iters = NonZeroU32::new(iterations).unwrap_or(NonZeroU32::MIN);
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA1,
        iters,
        CHROMIUM_PBKDF2_SALT,
        password,
        &mut key,
    );
    key
}

#[derive(Clone)]
pub(crate) enum ChromiumKey {
    #[cfg_attr(target_os = "windows", allow(dead_code))]
    Aes128Cbc([u8; 16]),
    #[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
    Aes256Gcm([u8; 32]),
}

impl Zeroize for ChromiumKey {
    fn zeroize(&mut self) {
        match self {
            Self::Aes128Cbc(k) => k.zeroize(),
            Self::Aes256Gcm(k) => k.zeroize(),
        }
    }
}

/// Strip Chromium DB v24+'s 32-byte `SHA256(host_key)` prefix when present.
fn strip_v24_host_prefix<'a>(decrypted: &'a [u8], host_key: &str, db_version: i64) -> &'a [u8] {
    let expected_hash = Sha256::digest(host_key.as_bytes());
    if decrypted.len() >= 32 && decrypted[..32] == expected_hash[..] {
        &decrypted[32..]
    } else if db_version >= 24 && decrypted.len() >= 32 {
        // Guard against an unexpected v24+ prefix mismatch returning binary garbage.
        if std::str::from_utf8(decrypted).is_ok() {
            decrypted
        } else {
            &decrypted[32..]
        }
    } else {
        decrypted
    }
}

/// Decrypt a Chromium `v10` / `v11` AES-128-CBC encrypted cookie blob (macOS / Linux)
/// and strip Chromium DB v24+'s 32-byte `SHA256(host_key)` prefix when present.
pub(crate) fn decrypt_chromium_cbc_cookie(
    encrypted: &[u8],
    key: &[u8; 16],
    host_key: &str,
    db_version: i64,
) -> Option<String> {
    use aes::Aes128;
    use cbc::cipher::block_padding::Pkcs7;
    use cbc::cipher::{BlockModeDecrypt, KeyIvInit};

    if encrypted.len() <= 3 {
        return None;
    }
    let prefix = &encrypted[..3];
    if prefix != b"v10" && prefix != b"v11" {
        return None;
    }
    let ciphertext = &encrypted[3..];
    if ciphertext.is_empty() || !ciphertext.len().is_multiple_of(16) {
        return None;
    }
    let mut buf = ciphertext.to_vec();
    let decrypted = cbc::Decryptor::<Aes128>::new_from_slices(key, &CHROMIUM_CBC_IV)
        .ok()?
        .decrypt_padded::<Pkcs7>(&mut buf)
        .ok()?;

    let payload = strip_v24_host_prefix(decrypted, host_key, db_version);
    std::str::from_utf8(payload).ok().map(str::to_string)
}

/// Decrypt a Windows Chromium `v10` / `v11` AES-256-GCM encrypted cookie blob
/// (`"v10"` || 12-byte nonce || ciphertext+16-byte tag) and strip DB v24+'s
/// 32-byte `SHA256(host_key)` prefix when present.
pub(crate) fn decrypt_chromium_gcm_cookie(
    encrypted: &[u8],
    key: &[u8; 32],
    host_key: &str,
    db_version: i64,
) -> Option<String> {
    use aes_gcm::aead::Aead;
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce};

    // 3-byte version prefix + 12-byte GCM nonce + 16-byte GCM auth tag.
    if encrypted.len() < 3 + 12 + 16 {
        return None;
    }
    let prefix = &encrypted[..3];
    if prefix != b"v10" && prefix != b"v11" {
        return None;
    }
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    let nonce = Nonce::from_slice(&encrypted[3..15]);
    let decrypted = cipher.decrypt(nonce, &encrypted[15..]).ok()?;
    let payload = strip_v24_host_prefix(&decrypted, host_key, db_version);
    std::str::from_utf8(payload).ok().map(str::to_string)
}

pub(crate) fn decrypt_chromium_cookie(
    encrypted: &[u8],
    key: &ChromiumKey,
    host_key: &str,
    db_version: i64,
) -> Option<String> {
    match key {
        ChromiumKey::Aes128Cbc(k) => decrypt_chromium_cbc_cookie(encrypted, k, host_key, db_version),
        ChromiumKey::Aes256Gcm(k) => decrypt_chromium_gcm_cookie(encrypted, k, host_key, db_version),
    }
}

/// Extract the raw DPAPI-protected key blob from Windows Chromium's `Local State`
/// (`os_crypt.encrypted_key` base64-decoded with its 5-byte `"DPAPI"` prefix stripped).
#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_windows_local_state_dpapi_blob(content: &str) -> Option<Vec<u8>> {
    use base64::{engine::general_purpose, Engine};
    let val: Value = serde_json::from_str(content).ok()?;
    let b64 = val
        .get("os_crypt")
        .and_then(|o| o.get("encrypted_key"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let raw = general_purpose::STANDARD.decode(b64).ok()?;
    raw.strip_prefix(b"DPAPI").map(|rest| rest.to_vec())
}

#[cfg(target_os = "macos")]
fn load_chromium_keys(source: &DetectedBrowserSource) -> BrowserResult<Vec<ChromiumKey>> {
    let service = source
        .keychain_service
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BrowserError::new("browser_import_error", "Missing keychain service for Chromium source."))?;
    let account = source.keychain_account.as_deref().unwrap_or("");
    let mut password = read_macos_keychain_password(service, account)?;
    let key = derive_chromium_aes_key(&password, 1003);
    password.zeroize();
    Ok(vec![ChromiumKey::Aes128Cbc(key)])
}

#[cfg(target_os = "macos")]
fn read_macos_keychain_password(service: &str, account: &str) -> BrowserResult<Vec<u8>> {
    if let Ok(secret) = security_framework::passwords::get_generic_password(service, account) {
        if !secret.is_empty() {
            return Ok(secret);
        }
    }
    // Fallback to the `security` CLI in case the Keychain entry's account label differs.
    let output = Command::new("/usr/bin/security")
        .args(["find-generic-password", "-w", "-s", service])
        .output()
        .map_err(|e| BrowserError::new("browser_import_keychain", format!("Keychain lookup failed: {e}")))?;
    if output.status.success() {
        let mut trimmed = String::from_utf8_lossy(&output.stdout).trim().as_bytes().to_vec();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
        trimmed.zeroize();
    }
    Err(BrowserError::new(
        "browser_import_keychain",
        format!("Could not read {service} from macOS Keychain. Allow access if prompted, then retry."),
    ))
}

#[cfg(target_os = "linux")]
fn read_linux_secret_tool_password(app: &str) -> Option<Vec<u8>> {
    if app.is_empty() {
        return None;
    }
    let queries: &[&[&str]] = &[
        &["lookup", "application", app],
        &["lookup", "xdg:schema", "chrome_libsecret_os_crypt_password_v2", "application", app],
    ];
    for args in queries {
        let Ok(output) = Command::new("secret-tool").args(*args).output() else {
            return None;
        };
        if output.status.success() {
            let trimmed = String::from_utf8_lossy(&output.stdout).trim().as_bytes().to_vec();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn load_chromium_keys(source: &DetectedBrowserSource) -> BrowserResult<Vec<ChromiumKey>> {
    let mut keys = Vec::new();
    // Try Linux Secret Service (GNOME Keyring / KWallet) for Chromium v11 cookies first.
    if let Some(app) = source.keychain_account.as_deref() {
        if let Some(mut secret) = read_linux_secret_tool_password(app) {
            let v11 = derive_chromium_aes_key(&secret, 1);
            secret.zeroize();
            keys.push(ChromiumKey::Aes128Cbc(v11));
        }
    }
    // Always include the static v10 fallback key ("peanuts", 1 PBKDF2 iteration).
    let peanuts = derive_chromium_aes_key(b"peanuts", 1);
    keys.push(ChromiumKey::Aes128Cbc(peanuts));
    Ok(keys)
}

#[cfg(target_os = "windows")]
fn load_chromium_keys(source: &DetectedBrowserSource) -> BrowserResult<Vec<ChromiumKey>> {
    let user_data_dir = source
        .user_data_dir
        .as_deref()
        .ok_or_else(|| BrowserError::new("browser_import_error", "Missing Chromium User Data directory."))?;
    let local_state_path = user_data_dir.join("Local State");
    let raw_state = std::fs::read_to_string(&local_state_path).map_err(|e| {
        BrowserError::new(
            "browser_import_error",
            format!("Could not read Chromium Local State ({}): {e}", local_state_path.display()),
        )
    })?;
    let dpapi_blob = parse_windows_local_state_dpapi_blob(&raw_state).ok_or_else(|| {
        BrowserError::new(
            "browser_import_error",
            "Chromium Local State does not contain a DPAPI-encrypted os_crypt key.",
        )
    })?;
    let mut plain = crate::win::dpapi::unprotect_default(&dpapi_blob).map_err(|e| {
        BrowserError::new(
            "browser_import_keychain",
            format!("Windows DPAPI could not decrypt the Chromium cookie key: {e}"),
        )
    })?;
    if plain.len() != 32 {
        plain.zeroize();
        return Err(BrowserError::new(
            "browser_import_error",
            "Unexpected Chromium AES-256-GCM key length from Windows DPAPI.",
        ));
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&plain);
    plain.zeroize();
    Ok(vec![ChromiumKey::Aes256Gcm(key)])
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn load_chromium_keys(_source: &DetectedBrowserSource) -> BrowserResult<Vec<ChromiumKey>> {
    Err(BrowserError::new(
        "browser_import_unsupported",
        "Chromium cookie decryption is not supported on this platform. Firefox import works on all platforms.",
    ))
}

fn samesite_str(code: i64, family: BrowserFamily) -> Option<&'static str> {
    match (family, code) {
        (BrowserFamily::Chromium, 0) | (BrowserFamily::Firefox, 0) => Some("None"),
        (BrowserFamily::Chromium, 1) | (BrowserFamily::Firefox, 1) => Some("Lax"),
        (BrowserFamily::Chromium, 2) | (BrowserFamily::Firefox, 2) => Some("Strict"),
        _ => None,
    }
}

/// Extract non-expired cookies from a copied source DB as CDP `CookieParam` JSON values.
/// Returns `(cookies, domains, skipped_app_bound_v20)`.
pub(crate) fn extract_cookies_from_db(
    db_path: &Path,
    family: BrowserFamily,
    chromium_keys: &[ChromiumKey],
    selected_domains: &[String],
) -> BrowserResult<(Vec<Value>, HashSet<String>, usize)> {
    let (_tmp, copied) = copy_sqlite_snapshot(db_path)?;
    let now_unix = chrono::Utc::now().timestamp();
    let mut cookies = Vec::new();
    let mut domains = HashSet::new();
    let mut skipped_v20 = 0usize;

    match family {
        BrowserFamily::Chromium => {
            let db_version = query_sqlite_json(&copied, "SELECT value FROM meta WHERE key = 'version'")
                .ok()
                .and_then(|rows| {
                    rows.first()
                        .and_then(|r| r.get("value"))
                        .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                })
                .unwrap_or(0);
            let rows = query_sqlite_json(
                &copied,
                "SELECT host_key, name, value, hex(encrypted_value) AS encrypted_hex, path, expires_utc, is_secure, is_httponly, samesite FROM cookies",
            )?;
            for row in rows {
                if cookies.len() >= MAX_IMPORT_COOKIES {
                    break;
                }
                let Some(host_key) = row.get("host_key").and_then(Value::as_str) else {
                    continue;
                };
                let Some(name) = row.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                    continue;
                };
                if !domain_matches_filter(host_key, selected_domains) {
                    continue;
                }
                let expires_utc = row.get("expires_utc").and_then(Value::as_i64).unwrap_or(0);
                let expires = chromium_expiry_unix(expires_utc);
                if expires.is_some_and(|e| e < now_unix) {
                    continue;
                }
                let plain = row.get("value").and_then(Value::as_str).unwrap_or("");
                let value = if !plain.is_empty() {
                    plain.to_string()
                } else {
                    let Some(hex_str) = row.get("encrypted_hex").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    let Some(blob) = decode_hex(hex_str) else {
                        continue;
                    };
                    if blob.starts_with(b"v20") {
                        skipped_v20 += 1;
                        continue;
                    }
                    let Some(dec) = chromium_keys
                        .iter()
                        .find_map(|key| decrypt_chromium_cookie(&blob, key, host_key, db_version))
                    else {
                        continue;
                    };
                    dec
                };

                let path = row.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("/");
                let secure = row.get("is_secure").and_then(Value::as_i64).unwrap_or(0) != 0;
                let http_only = row.get("is_httponly").and_then(Value::as_i64).unwrap_or(0) != 0;
                let same_site = row
                    .get("samesite")
                    .and_then(Value::as_i64)
                    .and_then(|c| samesite_str(c, BrowserFamily::Chromium));

                let mut param = json!({
                    "name": name,
                    "value": value,
                    "domain": host_key,
                    "path": path,
                    "secure": secure,
                    "httpOnly": http_only,
                });
                if let Some(ss) = same_site {
                    if ss != "None" || secure {
                        param["sameSite"] = Value::String(ss.into());
                    }
                }
                if let Some(exp) = expires {
                    param["expires"] = json!(exp);
                }
                domains.insert(normalize_domain(host_key));
                cookies.push(param);
            }
        }
        BrowserFamily::Firefox => {
            let rows = query_sqlite_json(
                &copied,
                "SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite FROM moz_cookies",
            )?;
            for row in rows {
                if cookies.len() >= MAX_IMPORT_COOKIES {
                    break;
                }
                let Some(host) = row.get("host").and_then(Value::as_str) else {
                    continue;
                };
                let Some(name) = row.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                    continue;
                };
                if !domain_matches_filter(host, selected_domains) {
                    continue;
                }
                let expiry = row.get("expiry").and_then(Value::as_i64).unwrap_or(0);
                if expiry > 0 && expiry < now_unix {
                    continue;
                }
                let value = row.get("value").and_then(Value::as_str).unwrap_or("");
                let path = row.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("/");
                let secure = row.get("isSecure").and_then(Value::as_i64).unwrap_or(0) != 0;
                let http_only = row.get("isHttpOnly").and_then(Value::as_i64).unwrap_or(0) != 0;
                let same_site = row
                    .get("sameSite")
                    .and_then(Value::as_i64)
                    .and_then(|c| samesite_str(c, BrowserFamily::Firefox));

                let mut param = json!({
                    "name": name,
                    "value": value,
                    "domain": host,
                    "path": path,
                    "secure": secure,
                    "httpOnly": http_only,
                });
                if let Some(ss) = same_site {
                    if ss != "None" || secure {
                        param["sameSite"] = Value::String(ss.into());
                    }
                }
                if expiry > 0 {
                    param["expires"] = json!(expiry);
                }
                domains.insert(normalize_domain(host));
                cookies.push(param);
            }
        }
    }

    Ok((cookies, domains, skipped_v20))
}

const LIVE_CDP_PROBE_PORTS: &[u16] = &[9222, 9223, 9224, 9229];

fn filter_live_cdp_cookies(raw_cookies: Vec<Value>, selected_domains: &[String]) -> (Vec<Value>, HashSet<String>) {
    let mut cookies = Vec::new();
    let mut domains = HashSet::new();
    for raw in raw_cookies {
        if cookies.len() >= MAX_IMPORT_COOKIES {
            break;
        }
        let Some(domain) = raw.get("domain").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(name) = raw.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        if !domain_matches_filter(domain, selected_domains) {
            continue;
        }
        let value = raw.get("value").and_then(Value::as_str).unwrap_or("");
        let path = raw.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("/");
        let secure = raw.get("secure").and_then(Value::as_bool).unwrap_or(false);
        let http_only = raw.get("httpOnly").and_then(Value::as_bool).unwrap_or(false);
        let mut param = json!({
            "name": name,
            "value": value,
            "domain": domain,
            "path": path,
            "secure": secure,
            "httpOnly": http_only,
        });
        if let Some(ss) = raw.get("sameSite").and_then(Value::as_str) {
            if ss != "None" || secure {
                param["sameSite"] = Value::String(ss.to_string());
            }
        }
        if let Some(expires) = raw.get("expires").and_then(Value::as_f64) {
            if expires > 0.0 {
                param["expires"] = json!(expires);
            }
        }
        domains.insert(normalize_domain(domain));
        cookies.push(param);
    }
    (cookies, domains)
}

fn try_live_cdp_cookies(selected_domains: &[String]) -> Option<(Vec<Value>, HashSet<String>)> {
    let raw = cdp::fetch_live_cdp_cookies(LIVE_CDP_PROBE_PORTS)?;
    let (cookies, domains) = filter_live_cdp_cookies(raw, selected_domains);
    if cookies.is_empty() {
        None
    } else {
        Some((cookies, domains))
    }
}

/// Import cookies from a discovered desktop browser profile into a managed
/// TerminalX browser profile via CDP `Storage.setCookies`.
pub fn import_cookies(
    rt: &BrowserRuntime,
    source_id: &str,
    target_profile: &str,
    domains: Option<Vec<String>>,
) -> BrowserResult<BrowserImportResult> {
    let source = find_source(source_id)?;
    let profile = rt.profiles.get(target_profile)?;
    let selected_domains = domains.unwrap_or_default();

    let mut keys = match source.family {
        BrowserFamily::Chromium => load_chromium_keys(&source)?,
        BrowserFamily::Firefox => Vec::new(),
    };
    let extracted = extract_cookies_from_db(&source.cookie_db_path, source.family, &keys, &selected_domains);
    for key in &mut keys {
        key.zeroize();
    }
    let (cookies, domain_set, skipped_v20) = extracted?;
    if cookies.is_empty() {
        if skipped_v20 > 0 {
            if let Some((live_cookies, live_domains)) = try_live_cdp_cookies(&selected_domains) {
                let session = rt.session_for(&profile.id)?;
                let (imported, skipped) = cdp::inject_cookies_for_session(rt, &session, live_cookies)?;
                return Ok(BrowserImportResult {
                    source_id: source.id,
                    profile_id: profile.id,
                    imported,
                    skipped: skipped + skipped_v20,
                    skipped_v20,
                    used_live_cdp: true,
                    domains_imported: live_domains.len(),
                });
            }
            return Err(BrowserError::new(
                "browser_import_app_bound",
                format!(
                    "Skipped {skipped_v20} cookie(s) protected by Windows App-Bound Encryption (v20), which cannot be decrypted without elevation. Import from Firefox, launch Chrome with --remote-debugging-port=9222, or sign in directly in the TerminalX browser."
                ),
            ));
        }
        return Ok(BrowserImportResult {
            source_id: source.id,
            profile_id: profile.id,
            imported: 0,
            skipped: 0,
            skipped_v20: 0,
            used_live_cdp: false,
            domains_imported: 0,
        });
    }

    let session = rt.session_for(&profile.id)?;
    let (imported, skipped) = cdp::inject_cookies_for_session(rt, &session, cookies)?;
    Ok(BrowserImportResult {
        source_id: source.id,
        profile_id: profile.id,
        imported,
        skipped: skipped + skipped_v20,
        skipped_v20,
        used_live_cdp: false,
        domains_imported: domain_set.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes::Aes128;
    use cbc::cipher::block_padding::Pkcs7;
    use cbc::cipher::{BlockModeEncrypt, KeyIvInit};

    fn encrypt_v10(key: &[u8; 16], plaintext: &[u8]) -> Vec<u8> {
        let mut buf = vec![0u8; plaintext.len() + 16];
        buf[..plaintext.len()].copy_from_slice(plaintext);
        let ct = cbc::Encryptor::<Aes128>::new_from_slices(key, &CHROMIUM_CBC_IV)
            .unwrap()
            .encrypt_padded::<Pkcs7>(&mut buf, plaintext.len())
            .unwrap();
        let mut out = b"v10".to_vec();
        out.extend_from_slice(ct);
        out
    }

    #[test]
    fn decrypts_chromium_v10_cookies_both_legacy_and_v24_host_prefix() {
        let key = derive_chromium_aes_key(b"test-keychain-secret", 1003);

        // Legacy (< v24): raw UTF-8 value.
        let legacy_blob = encrypt_v10(&key, b"session_token_abc123");
        assert_eq!(
            decrypt_chromium_cbc_cookie(&legacy_blob, &key, ".github.com", 20).as_deref(),
            Some("session_token_abc123")
        );

        // Modern (>= v24): SHA256(host_key) || value.
        let mut prefixed = Sha256::digest(b".github.com").to_vec();
        prefixed.extend_from_slice(b"modern_cookie_xyz789");
        let v24_blob = encrypt_v10(&key, &prefixed);
        assert_eq!(
            decrypt_chromium_cbc_cookie(&v24_blob, &key, ".github.com", 24).as_deref(),
            Some("modern_cookie_xyz789")
        );
    }

    #[test]
    fn parses_chromium_local_state_and_firefox_profiles_ini() {
        let local_state = r#"{
            "profile": {
                "info_cache": {
                    "Default": { "name": "Personal", "user_name": "alice@example.com" },
                    "Profile 1": { "name": "Work" }
                }
            }
        }"#;
        let labels = parse_chromium_local_state(local_state);
        assert_eq!(labels.get("Default").map(String::as_str), Some("Personal (alice@example.com)"));
        assert_eq!(labels.get("Profile 1").map(String::as_str), Some("Work"));

        let ini = r#"
[General]
StartWithLastProfile=1

[Profile0]
Name=default-release
IsRelative=1
Path=Profiles/abcd1234.default-release
Default=1

[Profile1]
Name=dev-edition
IsRelative=0
Path=/tmp/custom-ff
"#;
        let parsed = parse_firefox_profiles_ini(ini);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0], ("default-release".into(), "Profiles/abcd1234.default-release".into(), true));
        assert_eq!(parsed[1], ("dev-edition".into(), "/tmp/custom-ff".into(), false));
    }

    #[test]
    fn domain_matching_enforces_dot_boundaries() {
        let filter = vec!["github.com".to_string(), "linear.app".to_string()];
        assert!(domain_matches_filter("github.com", &filter));
        assert!(domain_matches_filter(".github.com", &filter));
        assert!(domain_matches_filter("api.github.com", &filter));
        assert!(domain_matches_filter("LINEAR.APP", &filter));
        assert!(!domain_matches_filter("evilgithub.com", &filter));
        assert!(!domain_matches_filter("example.com", &filter));
        assert!(domain_matches_filter("anything.dev", &[]));
    }

    #[test]
    fn converts_webkit_timestamps_and_reads_temp_sqlite_databases() {
        let future_unix = chrono::Utc::now().timestamp() + 86_400;
        let past_unix = chrono::Utc::now().timestamp() - 86_400;
        let future_webkit = (future_unix + WEBKIT_EPOCH_OFFSET_SECS) * 1_000_000;
        let past_webkit = (past_unix + WEBKIT_EPOCH_OFFSET_SECS) * 1_000_000;
        assert_eq!(chromium_expiry_unix(0), None);
        assert_eq!(chromium_expiry_unix(future_webkit), Some(future_unix));

        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("Cookies");
        let key = derive_chromium_aes_key(b"unit-test-pass", 1003);
        let mut prefixed = Sha256::digest(b".github.com").to_vec();
        prefixed.extend_from_slice(b"gh_session_val");
        let blob_hex: String = encrypt_v10(&key, &prefixed)
            .iter()
            .map(|b| format!("{b:02X}"))
            .collect();

        let setup_sql = format!(
            "CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
             INSERT INTO meta VALUES('version','24');
             CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER);
             INSERT INTO cookies VALUES('.github.com','user_session','',X'{blob_hex}','/',{future_webkit},1,1,1);
             INSERT INTO cookies VALUES('expired.example','old','stale','', '/',{past_webkit},0,0,1);
             INSERT INTO cookies VALUES('localhost','dev_sid','plain_val',X'','/',0,0,0,1);"
        );
        // Use sqlite3 or python3 to seed the temp SQLite file.
        if let Some(bin) = find_sqlite3_binary() {
            let status = Command::new(bin).arg(&db).arg(&setup_sql).status().unwrap();
            assert!(status.success());
        } else {
            let py = "import sqlite3, sys; con = sqlite3.connect(sys.argv[1]); con.executescript(sys.argv[2]); con.commit()";
            let out = run_python_script(py, &db, &setup_sql).unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        }

        let domains = list_domains_from_db(&db, BrowserFamily::Chromium).unwrap();
        assert_eq!(domains.len(), 2, "expired cookie should be omitted");
        assert!(domains.iter().any(|d| d.domain == "github.com" && d.count == 1));
        assert!(domains.iter().any(|d| d.domain == "localhost" && d.count == 1));

        let (cookies, domain_set, skipped_v20) = extract_cookies_from_db(
            &db,
            BrowserFamily::Chromium,
            &[ChromiumKey::Aes128Cbc(key)],
            &["github.com".into()],
        )
        .unwrap();
        assert_eq!(skipped_v20, 0);
        assert_eq!(cookies.len(), 1);
        assert_eq!(cookies[0]["name"], "user_session");
        assert_eq!(cookies[0]["value"], "gh_session_val");
        assert_eq!(cookies[0]["secure"], true);
        assert_eq!(cookies[0]["httpOnly"], true);
        assert_eq!(cookies[0]["sameSite"], "Lax");
        assert!(domain_set.contains("github.com"));
    }

    #[test]
    fn decrypts_windows_chromium_aes_256_gcm_v10_cookies_and_parses_local_state() {
        use aes_gcm::aead::Aead;
        use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
        use base64::{engine::general_purpose, Engine};

        let key = [0x42u8; 32];
        let nonce_bytes = [0x11u8; 12];
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();

        // Legacy (< v24) AES-256-GCM v10 blob.
        let ct_legacy = cipher.encrypt(Nonce::from_slice(&nonce_bytes), b"win_session_123".as_ref()).unwrap();
        let mut blob_legacy = b"v10".to_vec();
        blob_legacy.extend_from_slice(&nonce_bytes);
        blob_legacy.extend_from_slice(&ct_legacy);
        assert_eq!(
            decrypt_chromium_gcm_cookie(&blob_legacy, &key, ".github.com", 20).as_deref(),
            Some("win_session_123")
        );

        // Modern (>= v24) AES-256-GCM v10 blob with 32-byte SHA256(host_key) prefix.
        let mut prefixed = Sha256::digest(b".github.com").to_vec();
        prefixed.extend_from_slice(b"win_v24_cookie_xyz");
        let ct_v24 = cipher.encrypt(Nonce::from_slice(&nonce_bytes), prefixed.as_ref()).unwrap();
        let mut blob_v24 = b"v10".to_vec();
        blob_v24.extend_from_slice(&nonce_bytes);
        blob_v24.extend_from_slice(&ct_v24);
        assert_eq!(
            decrypt_chromium_cookie(&blob_v24, &ChromiumKey::Aes256Gcm(key), ".github.com", 24).as_deref(),
            Some("win_v24_cookie_xyz")
        );

        // App-Bound Encryption v20 blob is rejected cleanly by GCM decryptor.
        let mut v20_blob = b"v20".to_vec();
        v20_blob.extend_from_slice(&nonce_bytes);
        v20_blob.extend_from_slice(&ct_v24);
        assert_eq!(decrypt_chromium_gcm_cookie(&v20_blob, &key, ".github.com", 24), None);

        // Local State os_crypt.encrypted_key parsing strips "DPAPI" prefix.
        let mut dpapi_raw = b"DPAPI".to_vec();
        dpapi_raw.extend_from_slice(b"sealed_bytes");
        let local_state = json!({
            "os_crypt": {
                "encrypted_key": general_purpose::STANDARD.encode(&dpapi_raw)
            }
        })
        .to_string();
        assert_eq!(parse_windows_local_state_dpapi_blob(&local_state).as_deref(), Some(b"sealed_bytes".as_slice()));
    }

    #[test]
    fn browser_import_result_serializes_v20_and_live_cdp_fields() {
        let result = BrowserImportResult {
            source_id: "chrome-default".into(),
            profile_id: "default".into(),
            imported: 4,
            skipped: 2,
            skipped_v20: 2,
            used_live_cdp: true,
            domains_imported: 1,
        };
        let serialized = serde_json::to_value(&result).unwrap();
        assert_eq!(serialized["skippedV20"], json!(2));
        assert_eq!(serialized["usedLiveCdp"], json!(true));

        let roundtrip: BrowserImportResult = serde_json::from_value(json!({
            "sourceId": "chrome-default",
            "profileId": "default",
            "imported": 1,
            "skipped": 0,
            "domainsImported": 1
        }))
        .unwrap();
        assert_eq!(roundtrip.skipped_v20, 0);
        assert!(!roundtrip.used_live_cdp);
    }

    #[test]
    fn extract_cookies_counts_v20_skips_alongside_decryptable_cookies() {
        use aes_gcm::aead::Aead;
        use aes_gcm::{Aes256Gcm, KeyInit};

        let key = [7u8; 32];
        let nonce = [3u8; 12];
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let ct = cipher.encrypt((&nonce).into(), b"ok_cookie".as_slice()).unwrap();
        let mut v10_blob = b"v10".to_vec();
        v10_blob.extend_from_slice(&nonce);
        v10_blob.extend_from_slice(&ct);

        let mut v20_blob = b"v20".to_vec();
        v20_blob.extend_from_slice(&nonce);
        v20_blob.extend_from_slice(&ct);

        let v10_hex: String = v10_blob.iter().map(|b| format!("{b:02x}")).collect();
        let v20_hex: String = v20_blob.iter().map(|b| format!("{b:02x}")).collect();

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("Cookies");
        let setup_sql = format!(
            "CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER);
             INSERT INTO cookies VALUES('.github.com','ok','',X'{v10_hex}','/',0,1,1,0);
             INSERT INTO cookies VALUES('.github.com','app_bound','',X'{v20_hex}','/',0,1,1,0);"
        );
        if let Some(bin) = find_sqlite3_binary() {
            let status = Command::new(bin).arg(&db_path).arg(&setup_sql).status().unwrap();
            assert!(status.success());
        } else {
            let py = "import sqlite3, sys; con = sqlite3.connect(sys.argv[1]); con.executescript(sys.argv[2]); con.commit()";
            let out = run_python_script(py, &db_path, &setup_sql).unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        }

        let (cookies, domains, skipped_v20) = extract_cookies_from_db(
            &db_path,
            BrowserFamily::Chromium,
            &[ChromiumKey::Aes256Gcm(key)],
            &[],
        )
        .unwrap();
        assert_eq!(cookies.len(), 1);
        assert_eq!(domains.len(), 1);
        assert_eq!(skipped_v20, 1);
    }

    #[test]
    fn filter_live_cdp_cookies_respects_selected_domains() {
        let raw = vec![
            json!({ "name": "sid", "value": "123", "domain": ".github.com", "path": "/", "secure": true, "httpOnly": true, "sameSite": "Lax" }),
            json!({ "name": "other", "value": "456", "domain": ".example.com", "path": "/" }),
        ];
        let (filtered, domains) = filter_live_cdp_cookies(raw, &["github.com".into()]);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0]["name"], "sid");
        assert!(domains.contains("github.com"));
    }
}
