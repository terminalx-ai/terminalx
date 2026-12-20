//! macOS Seatbelt (`/usr/bin/sandbox-exec`) SBPL generator and `0600` scoped
//! profile file manager.
//!
//! Security invariants:
//! - Generates deterministic Apple Sandbox Profile Language (`(version 1)`)
//!   rules using `(deny default)` with explicit allowlists and last-match-wins
//!   denies for sensitive credential paths.
//! - Rejects path traversal (`..`), control characters, NUL bytes, quotes,
//!   backslashes, parentheses, and semicolons to prevent SBPL injection.
//! - Canonicalizes paths so macOS symlink prefixes (`/var` -> `/private/var`,
//!   `/tmp` -> `/private/tmp`) match what the Darwin kernel evaluates.
//! - Writes temporary `.sb` profiles atomically with mode `0600` (`O_CREAT |
//!   O_EXCL`) and removes them automatically on [`Drop`].

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use super::profile::{
    canonicalize_best_effort, is_valid_profile_id, resolve_sandbox_path, NetworkMode, SandboxError,
    SecurityProfile,
};
use super::SandboxLaunchContext;

/// Canonical path to the macOS Seatbelt launcher binary.
pub const SEATBELT_BINARY: &str = "/usr/bin/sandbox-exec";

/// Result of probing Seatbelt availability on the local host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeatbeltProbe {
    pub available: bool,
    pub binary_path: Option<PathBuf>,
    pub unavailable_reason: Option<String>,
}

/// Probes whether `/usr/bin/sandbox-exec` is present and executable.
pub fn probe_seatbelt() -> SeatbeltProbe {
    probe_seatbelt_at(Path::new(SEATBELT_BINARY))
}

/// Probes a specific Seatbelt binary path (also used in tests to verify
/// fail-closed / warn behavior when the binary is absent).
pub fn probe_seatbelt_at(binary: &Path) -> SeatbeltProbe {
    if !cfg!(target_os = "macos") {
        return SeatbeltProbe {
            available: false,
            binary_path: None,
            unavailable_reason: Some("Seatbelt is only supported on macOS".to_owned()),
        };
    }

    match std::fs::metadata(binary) {
        Ok(meta) if meta.is_file() => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o111 == 0 {
                    return SeatbeltProbe {
                        available: false,
                        binary_path: Some(binary.to_path_buf()),
                        unavailable_reason: Some(format!(
                            "Seatbelt binary `{}` is not executable",
                            binary.display()
                        )),
                    };
                }
            }
            SeatbeltProbe {
                available: true,
                binary_path: Some(binary.to_path_buf()),
                unavailable_reason: None,
            }
        }
        Ok(_) => SeatbeltProbe {
            available: false,
            binary_path: None,
            unavailable_reason: Some(format!(
                "Seatbelt path `{}` is not a regular file",
                binary.display()
            )),
        },
        Err(_) => SeatbeltProbe {
            available: false,
            binary_path: None,
            unavailable_reason: Some(format!(
                "Seatbelt binary `{}` was not found",
                binary.display()
            )),
        },
    }
}

/// Validates and safely quotes a filesystem path for inclusion in an SBPL
/// `(subpath ...)` or `(literal ...)` clause.
///
/// Rejects relative paths, `..` traversal, non-UTF-8 bytes, control characters,
/// and any SBPL quoting/syntax hazard (`"`, `\`, `;`, `(`, `)`, `` ` ``).
pub fn validate_and_quote_sbpl_path(path: &Path) -> Result<String, SandboxError> {
    if !path.is_absolute() {
        return Err(SandboxError::InvalidPath {
            reason: "SBPL path must be absolute".to_owned(),
        });
    }
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(SandboxError::InvalidPath {
            reason: "SBPL path must not contain `..` traversal".to_owned(),
        });
    }
    let text = path.to_str().ok_or_else(|| SandboxError::InvalidPath {
        reason: "SBPL path must be valid UTF-8".to_owned(),
    })?;
    if text.is_empty() {
        return Err(SandboxError::InvalidPath {
            reason: "SBPL path must not be empty".to_owned(),
        });
    }
    if text
        .chars()
        .any(|c| c.is_control() || matches!(c, '"' | '\\' | ';' | '(' | ')' | '`'))
    {
        return Err(SandboxError::InvalidPath {
            reason: "SBPL path contains disallowed control or quoting characters".to_owned(),
        });
    }
    Ok(format!("\"{text}\""))
}

/// Generates a deterministic Apple Sandbox Profile Language (`(version 1)`)
/// profile string for `profile` and `ctx`.
pub fn generate_sbpl(
    profile: &SecurityProfile,
    ctx: &SandboxLaunchContext,
) -> Result<String, SandboxError> {
    if let Some(err) = profile.allowlist_enforcement_error() {
        return Err(err);
    }

    let validation = profile.validate();
    if !validation.valid {
        return Err(SandboxError::InvalidProfile {
            profile_id: profile.id.clone(),
            reason: validation.errors.join("; "),
        });
    }

    let safe_id = if is_valid_profile_id(&profile.id) {
        profile.id.as_str()
    } else {
        "custom"
    };

    let workspace = canonicalize_best_effort(&ctx.workspace_dir)?;
    let quoted_workspace = validate_and_quote_sbpl_path(&workspace)?;

    let mut writable_quoted: BTreeSet<String> = BTreeSet::new();
    writable_quoted.insert(quoted_workspace);

    if let Some(temp_dir) = &ctx.temp_dir {
        let canon_temp = canonicalize_best_effort(temp_dir)?;
        writable_quoted.insert(validate_and_quote_sbpl_path(&canon_temp)?);
    }

    let home_ref = ctx.home_dir.as_deref();
    for entry in &profile.writable_paths {
        let resolved = resolve_sandbox_path(entry, &workspace, home_ref)?;
        writable_quoted.insert(validate_and_quote_sbpl_path(&resolved)?);
    }

    let mut denied_quoted: BTreeSet<String> = BTreeSet::new();
    for entry in &profile.denied_read_paths {
        let resolved = resolve_sandbox_path(entry, &workspace, home_ref)?;
        denied_quoted.insert(validate_and_quote_sbpl_path(&resolved)?);
    }

    let mut sbpl = String::with_capacity(2048);
    sbpl.push_str("(version 1)\n");
    sbpl.push_str("; TerminalX OS Sandbox Seatbelt Profile (generated)\n");
    sbpl.push_str(&format!("; Profile: {safe_id}\n"));
    sbpl.push_str("(deny default)\n\n");

    // Process lifecycle, IPC, and TTY basics needed by shells and developer tools.
    sbpl.push_str("; Process execution and basic runtime primitives\n");
    sbpl.push_str("(allow process-exec)\n");
    sbpl.push_str("(allow process-fork)\n");
    sbpl.push_str("(allow signal (target self))\n");
    sbpl.push_str("(allow sysctl-read)\n");
    sbpl.push_str("(allow mach-lookup)\n");
    sbpl.push_str("(allow ipc-posix-shm-read-data)\n");
    sbpl.push_str("(allow ipc-posix-shm-write-data)\n");
    sbpl.push_str("(allow file-read-metadata)\n");
    sbpl.push_str("(allow file-ioctl)\n\n");

    // Read system libraries, toolchains, and workspace files.
    sbpl.push_str("; Filesystem reads (restricted below for sensitive paths)\n");
    sbpl.push_str("(allow file-read*)\n\n");

    // Filesystem writes.
    if profile.confine_writes_to_workspace {
        sbpl.push_str("; Confined filesystem writes\n");
        sbpl.push_str("(allow file-write*\n");
        sbpl.push_str("  (literal \"/dev/null\")\n");
        sbpl.push_str("  (literal \"/dev/zero\")\n");
        sbpl.push_str("  (literal \"/dev/dtracehelper\")\n");
        sbpl.push_str("  (literal \"/dev/tty\")\n");
        sbpl.push_str("  (literal \"/dev/ptmx\")\n");
        sbpl.push_str("  (regex #\"^/dev/ttys[0-9]+$\")\n");
        for quoted in &writable_quoted {
            sbpl.push_str(&format!("  (subpath {quoted})\n"));
        }
        sbpl.push_str(")\n\n");
    } else {
        sbpl.push_str("; Unconfined filesystem writes\n");
        sbpl.push_str("(allow file-write*)\n\n");
    }

    // Network policy.
    match profile.network_mode {
        NetworkMode::Deny => {
            sbpl.push_str("; Network denied completely\n");
            sbpl.push_str("(deny network*)\n");
        }
        NetworkMode::Allow => {
            sbpl.push_str("; Network permitted at OS sandbox layer\n");
            sbpl.push_str("(allow network*)\n");
        }
        NetworkMode::Allowlist => {
            if let Some(err) = profile.allowlist_enforcement_error() {
                return Err(err);
            }
            // Only reachable in advisory `warn` / `off` modes: Seatbelt cannot
            // filter sockets by DNS domain; pre-flight domain checks are advisory.
            sbpl.push_str("; Advisory domain allowlist (warn mode only; Seatbelt does not filter by DNS domain)\n");
            sbpl.push_str("(allow network*)\n");
        }
    }

    // Sensitive credential path denies placed LAST (Seatbelt last-match-wins).
    if !denied_quoted.is_empty() {
        sbpl.push_str("\n; Denied sensitive credential paths (last-match-wins)\n");
        sbpl.push_str("(deny file-read*\n");
        for quoted in &denied_quoted {
            sbpl.push_str(&format!("  (subpath {quoted})\n"));
        }
        sbpl.push_str(")\n");
        sbpl.push_str("(deny file-write*\n");
        for quoted in &denied_quoted {
            sbpl.push_str(&format!("  (subpath {quoted})\n"));
        }
        sbpl.push_str(")\n");
    }

    Ok(sbpl)
}

/// RAII guard for a `0600` temporary Seatbelt `.sb` profile file scoped to a
/// single child process spawn. Automatically removed on [`Drop`].
#[derive(Debug)]
pub struct SeatbeltProfileFile {
    path: PathBuf,
}

impl SeatbeltProfileFile {
    /// Atomically creates a `0600` temporary `.sb` file containing `sbpl`.
    pub fn create(sbpl: &str) -> Result<Self, SandboxError> {
        let dir = std::env::temp_dir();
        Self::create_in(&dir, sbpl)
    }

    /// Atomically creates a `0600` temporary `.sb` file in `dir`.
    pub fn create_in(dir: &Path, sbpl: &str) -> Result<Self, SandboxError> {
        let filename = format!("terminalx-seatbelt-{}.sb", uuid::Uuid::new_v4());
        let path = dir.join(filename);

        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }

        let mut file = opts.open(&path).map_err(|e| SandboxError::IoFailure {
            reason: format!("failed to create Seatbelt profile file: {e}"),
        })?;
        file.write_all(sbpl.as_bytes())
            .and_then(|()| file.flush())
            .map_err(|e| {
                let _ = std::fs::remove_file(&path);
                SandboxError::IoFailure {
                    reason: format!("failed to write Seatbelt profile file: {e}"),
                }
            })?;

        Ok(Self { path })
    }

    /// Path to the temporary `.sb` profile file.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for SeatbeltProfileFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}
