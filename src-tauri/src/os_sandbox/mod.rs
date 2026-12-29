//! Local OS-level process sandboxing (`Seatbelt` on macOS, `bwrap` + `seccomp`
//! on Linux) and declarative [`SecurityProfile`] policy engine for TerminalX.
//!
//! Design invariants:
//! - Default profile is [`PRESET_UNRESTRICTED`] (`enforcement == off`), so
//!   existing sessions, commands, and tests incur zero behavioral regression.
//! - When `enforcement == enforce`, invalid profiles, disallowed pre-flight
//!   policies (such as `git push`), or missing OS sandbox binaries fail closed.
//! - When `enforcement == warn`, violations and missing OS sandbox binaries
//!   emit non-sensitive diagnostics without blocking execution.
//! - Environment values and secrets are never logged or embedded in preview
//!   outputs.

pub mod bwrap;
pub mod policy;
pub mod profile;
pub mod seatbelt;

#[cfg(test)]
mod tests;

use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub use policy::{
    evaluate_git_command, evaluate_mcp_server, evaluate_network_domain, get_os_sandbox_status,
    list_profiles_from_settings, preview_command, OsSandboxStatus, PolicyAction, PolicyDecision,
    SecurityProfileCommandPreview,
};
#[cfg(feature = "desktop")]
pub use policy::{
    list_security_profiles, os_sandbox_status, preview_security_profile_command,
    security_profiles_settings, set_security_profiles_settings, validate_security_profile,
};
pub use profile::{
    NetworkMode, SandboxBackend, SandboxEnforcement, SandboxError, SecurityProfile,
    SecurityProfileValidationResult, SecurityProfilesSettings, ALLOWLIST_ENFORCE_UNSUPPORTED_REASON,
    ALLOWLIST_WARN_ADVISORY_WARNING, BUILTIN_PRESET_IDS, DEFAULT_NETWORK_WRITABLE_CACHE_PATHS,
    DEFAULT_STRICT_DENIED_READ_PATHS, ENFORCEMENT_MODES, NETWORK_MODES, PRESET_UNRESTRICTED,
    PRESET_WORKSPACE_NETWORK, PRESET_WORKSPACE_STRICT,
};

/// Context describing the workspace and optional overrides for a sandboxed
/// child process launch.
#[derive(Debug, Clone)]
pub struct SandboxLaunchContext {
    /// Primary workspace directory permitted for read/write access.
    pub workspace_dir: PathBuf,
    /// Optional scoped temporary directory permitted for writes (never the
    /// entire system `/var/folders/.../T` directory on macOS).
    pub temp_dir: Option<PathBuf>,
    /// Optional home directory override used to expand `~/` paths (defaults to
    /// [`dirs::home_dir`]).
    pub home_dir: Option<PathBuf>,
    /// Attach the default seccomp-BPF syscall filter when launching under
    /// Linux `bwrap`.
    pub enable_seccomp: bool,
    /// Optional explicit OS sandbox binary path (intended for tests and custom
    /// installations).
    pub binary_override: Option<PathBuf>,
}

impl SandboxLaunchContext {
    pub fn new(workspace_dir: PathBuf) -> Self {
        Self {
            workspace_dir,
            temp_dir: None,
            home_dir: None,
            enable_seccomp: true,
            binary_override: None,
        }
    }

    pub fn with_temp_dir(mut self, temp_dir: PathBuf) -> Self {
        self.temp_dir = Some(temp_dir);
        self
    }

    pub fn with_home_dir(mut self, home_dir: PathBuf) -> Self {
        self.home_dir = Some(home_dir);
        self
    }

    pub fn with_binary_override(mut self, binary: PathBuf) -> Self {
        self.binary_override = Some(binary);
        self
    }

    pub fn with_seccomp(mut self, enable: bool) -> Self {
        self.enable_seccomp = enable;
        self
    }
}

/// RAII guard keeping per-spawn OS sandbox resources (such as a `0600`
/// temporary Seatbelt `.sb` profile or a Linux seccomp pipe descriptor) alive
/// until the child process has spawned/finished.
#[derive(Debug)]
pub enum SandboxGuard {
    Seatbelt(seatbelt::SeatbeltProfileFile),
    #[cfg(target_os = "linux")]
    Bwrap {
        seccomp: Option<bwrap::SeccompPipeGuard>,
    },
}

impl SandboxGuard {
    /// Releases parent-side pipe descriptors that have already been inherited
    /// by the spawned child process (such as the Linux seccomp BPF pipe read
    /// end), while keeping filesystem artifacts read after `execve` (such as a
    /// macOS Seatbelt `.sb` profile file) alive until [`Drop`].
    pub fn on_child_spawned(&mut self) {
        match self {
            Self::Seatbelt(_) => {}
            #[cfg(target_os = "linux")]
            Self::Bwrap { seccomp } => {
                if let Some(guard) = seccomp.as_mut() {
                    guard.close();
                }
            }
        }
    }
}

/// Result of wrapping a [`std::process::Command`] with an OS sandbox profile.
#[derive(Debug)]
pub struct WrappedStdCommand {
    pub command: std::process::Command,
    pub guard: Option<SandboxGuard>,
    pub applied: bool,
    pub backend: SandboxBackend,
    pub warnings: Vec<String>,
}

impl WrappedStdCommand {
    /// Splits this wrapper into its underlying command and optional RAII guard.
    pub fn into_parts(self) -> (std::process::Command, Option<SandboxGuard>) {
        (self.command, self.guard)
    }

    /// Executes the wrapped command and collects its output while keeping the
    /// sandbox guard alive for the entire run and releasing parent pipe FDs
    /// immediately after `spawn()`.
    pub fn output(mut self) -> std::io::Result<std::process::Output> {
        self.command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let child = self.command.spawn()?;
        if let Some(guard) = self.guard.as_mut() {
            guard.on_child_spawned();
        }
        let result = child.wait_with_output();
        drop(self.guard);
        result
    }

    /// Executes the wrapped command and returns its exit status while keeping
    /// the sandbox guard alive for the entire run and releasing parent pipe FDs
    /// immediately after `spawn()`.
    pub fn status(mut self) -> std::io::Result<std::process::ExitStatus> {
        let mut child = self.command.spawn()?;
        if let Some(guard) = self.guard.as_mut() {
            guard.on_child_spawned();
        }
        let result = child.wait();
        drop(self.guard);
        result
    }
}

/// Result of wrapping a [`tokio::process::Command`] with an OS sandbox profile.
#[derive(Debug)]
pub struct WrappedTokioCommand {
    pub command: tokio::process::Command,
    pub guard: Option<SandboxGuard>,
    pub applied: bool,
    pub backend: SandboxBackend,
    pub warnings: Vec<String>,
}

impl WrappedTokioCommand {
    /// Splits this wrapper into its underlying tokio command and optional RAII guard.
    pub fn into_parts(self) -> (tokio::process::Command, Option<SandboxGuard>) {
        (self.command, self.guard)
    }

    /// Executes the wrapped tokio command and collects its output while keeping
    /// the sandbox guard alive until completion and releasing parent pipe FDs
    /// immediately after `spawn()`.
    pub async fn output(mut self) -> std::io::Result<std::process::Output> {
        self.command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let child = self.command.spawn()?;
        if let Some(guard) = self.guard.as_mut() {
            guard.on_child_spawned();
        }
        let result = child.wait_with_output().await;
        drop(self.guard);
        result
    }
}

/// Result of wrapping a [`portable_pty::CommandBuilder`] with an OS sandbox
/// profile.
pub struct WrappedPtyCommand {
    pub command: portable_pty::CommandBuilder,
    pub guard: Option<SandboxGuard>,
    pub applied: bool,
    pub backend: SandboxBackend,
    pub warnings: Vec<String>,
}

/// Resolves the currently configured [`SecurityProfile`] for `workspace_dir`
/// from TerminalX user settings. Defaults to [`PRESET_UNRESTRICTED`] (`off`).
pub fn resolve_active_profile_for_workspace(workspace_dir: &Path) -> SecurityProfile {
    let settings = crate::store::settings::load();
    settings
        .security_profiles
        .resolve_for_workspace(workspace_dir)
}

struct PreparedWrap {
    program: PathBuf,
    args: Vec<OsString>,
    guard: Option<SandboxGuard>,
    #[cfg(target_os = "linux")]
    seccomp_fd: Option<i32>,
    backend: SandboxBackend,
    warnings: Vec<String>,
    applied: bool,
}

fn prepare_wrap_argv(
    orig_program: &OsString,
    orig_args: &[OsString],
    profile: &SecurityProfile,
    ctx: &SandboxLaunchContext,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] allow_seccomp_pipe: bool,
) -> Result<PreparedWrap, SandboxError> {
    let mut warnings = Vec::new();

    // 0. Fail closed when `networkMode == allowlist` is requested in `enforce`
    //    mode without a local egress proxy: neither Seatbelt nor bwrap can
    //    filter outbound connections by DNS domain at the OS layer.
    if let Some(err) = profile.allowlist_enforcement_error() {
        return Err(err);
    }

    // 1. Validate profile configuration.
    let validation = profile.validate();
    warnings.extend(validation.warnings);
    if profile.network_mode == NetworkMode::Allowlist
        && profile.enforcement == SandboxEnforcement::Warn
    {
        log::warn!(
            "os_sandbox: networkMode=allowlist under warn mode for profile={} is advisory-only at the OS sandbox layer",
            profile.id
        );
    }
    if !validation.valid {
        let reason = validation.errors.join("; ");
        if profile.enforcement == SandboxEnforcement::Enforce {
            return Err(SandboxError::InvalidProfile {
                profile_id: profile.id.clone(),
                reason,
            });
        }
        log::warn!(
            "os_sandbox: invalid security profile `{}` under warn mode; launching unsandboxed",
            profile.id
        );
        warnings.push(format!("invalid security profile `{}`: {reason}", profile.id));
        return Ok(PreparedWrap {
            program: PathBuf::from(orig_program),
            args: orig_args.to_vec(),
            guard: None,
            #[cfg(target_os = "linux")]
            seccomp_fd: None,
            backend: SandboxBackend::None,
            warnings,
            applied: false,
        });
    }

    // 2. Pre-flight git push policy evaluation.
    let mut argv_lossy = Vec::with_capacity(orig_args.len() + 1);
    argv_lossy.push(orig_program.to_string_lossy().into_owned());
    for a in orig_args {
        argv_lossy.push(a.to_string_lossy().into_owned());
    }
    let git_decision = evaluate_git_command(profile, &argv_lossy);
    match git_decision.action {
        PolicyAction::Deny => {
            return Err(SandboxError::PolicyDenied {
                rule: git_decision.rule,
                reason: git_decision.reason,
            });
        }
        PolicyAction::Warn => {
            log::warn!(
                "os_sandbox: policy warning profile={} rule={}",
                profile.id,
                git_decision.rule
            );
            warnings.push(git_decision.reason);
        }
        PolicyAction::Allow => {}
    }

    // 3. If profile only runs pre-flight checks (no OS confinement requested), pass through.
    if !profile.requires_os_sandbox() {
        return Ok(PreparedWrap {
            program: PathBuf::from(orig_program),
            args: orig_args.to_vec(),
            guard: None,
            #[cfg(target_os = "linux")]
            seccomp_fd: None,
            backend: SandboxBackend::None,
            warnings,
            applied: false,
        });
    }

    // 4. Platform OS sandbox wrapping.
    #[cfg(target_os = "macos")]
    {
        let probe = match &ctx.binary_override {
            Some(path) => seatbelt::probe_seatbelt_at(path),
            None => seatbelt::probe_seatbelt(),
        };
        if !probe.available {
            let reason = probe
                .unavailable_reason
                .unwrap_or_else(|| "Seatbelt launcher unavailable".to_owned());
            if profile.enforcement == SandboxEnforcement::Enforce {
                return Err(SandboxError::SandboxBinaryUnavailable {
                    backend: SandboxBackend::Seatbelt.as_str().to_owned(),
                    reason,
                });
            }
            log::warn!(
                "os_sandbox: Seatbelt unavailable under warn mode for profile={}",
                profile.id
            );
            warnings.push(reason);
            return Ok(PreparedWrap {
                program: PathBuf::from(orig_program),
                args: orig_args.to_vec(),
                guard: None,
                backend: SandboxBackend::Seatbelt,
                warnings,
                applied: false,
            });
        }

        let sbpl = match seatbelt::generate_sbpl(profile, ctx) {
            Ok(s) => s,
            Err(err) => {
                if profile.enforcement == SandboxEnforcement::Enforce {
                    return Err(err);
                }
                log::warn!(
                    "os_sandbox: failed to generate Seatbelt profile under warn mode for profile={}",
                    profile.id
                );
                warnings.push(err.to_string());
                return Ok(PreparedWrap {
                    program: PathBuf::from(orig_program),
                    args: orig_args.to_vec(),
                    guard: None,
                    backend: SandboxBackend::Seatbelt,
                    warnings,
                    applied: false,
                });
            }
        };

        let profile_file = match seatbelt::SeatbeltProfileFile::create(&sbpl) {
            Ok(f) => f,
            Err(err) => {
                if profile.enforcement == SandboxEnforcement::Enforce {
                    return Err(err);
                }
                log::warn!(
                    "os_sandbox: failed to write Seatbelt profile under warn mode for profile={}",
                    profile.id
                );
                warnings.push(err.to_string());
                return Ok(PreparedWrap {
                    program: PathBuf::from(orig_program),
                    args: orig_args.to_vec(),
                    guard: None,
                    backend: SandboxBackend::Seatbelt,
                    warnings,
                    applied: false,
                });
            }
        };

        let binary = probe
            .binary_path
            .unwrap_or_else(|| PathBuf::from(seatbelt::SEATBELT_BINARY));
        let mut wrapped_args = Vec::with_capacity(orig_args.len() + 4);
        wrapped_args.push(OsString::from("-f"));
        wrapped_args.push(profile_file.path().as_os_str().to_os_string());
        wrapped_args.push(OsString::from("--"));
        wrapped_args.push(orig_program.clone());
        wrapped_args.extend(orig_args.iter().cloned());

        Ok(PreparedWrap {
            program: binary,
            args: wrapped_args,
            guard: Some(SandboxGuard::Seatbelt(profile_file)),
            backend: SandboxBackend::Seatbelt,
            warnings,
            applied: true,
        })
    }

    #[cfg(target_os = "linux")]
    {
        let probe = bwrap::probe_bwrap_with(ctx.binary_override.as_deref());
        if !probe.available {
            let reason = probe
                .unavailable_reason
                .unwrap_or_else(|| "bwrap launcher unavailable".to_owned());
            if profile.enforcement == SandboxEnforcement::Enforce {
                return Err(SandboxError::SandboxBinaryUnavailable {
                    backend: SandboxBackend::Bwrap.as_str().to_owned(),
                    reason,
                });
            }
            log::warn!(
                "os_sandbox: bwrap unavailable under warn mode for profile={}",
                profile.id
            );
            warnings.push(reason);
            return Ok(PreparedWrap {
                program: PathBuf::from(orig_program),
                args: orig_args.to_vec(),
                guard: None,
                seccomp_fd: None,
                backend: SandboxBackend::Bwrap,
                warnings,
                applied: false,
            });
        }

        let seccomp_guard = if ctx.enable_seccomp {
            if !allow_seccomp_pipe {
                warnings.push(
                    "seccomp-BPF pipe attachment skipped because this launcher does not expose a child pre_exec hook to inherit FD_CLOEXEC descriptors safely"
                        .to_owned(),
                );
                None
            } else if let Some(bpf) = bwrap::build_default_seccomp_bpf() {
                match bwrap::SeccompPipeGuard::from_bpf(&bpf) {
                    Ok(g) => Some(g),
                    Err(err) => {
                        if profile.enforcement == SandboxEnforcement::Enforce {
                            return Err(err);
                        }
                        warnings.push(err.to_string());
                        None
                    }
                }
            } else {
                None
            }
        } else {
            None
        };

        let prog_str = orig_program.to_string_lossy().into_owned();
        let arg_strs: Vec<String> = orig_args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        let seccomp_fd = seccomp_guard
            .as_ref()
            .and_then(bwrap::SeccompPipeGuard::read_fd);

        let bwrap_args = match bwrap::build_bwrap_args(profile, ctx, &prog_str, &arg_strs, seccomp_fd) {
            Ok(a) => a,
            Err(err) => {
                if profile.enforcement == SandboxEnforcement::Enforce {
                    return Err(err);
                }
                warnings.push(err.to_string());
                return Ok(PreparedWrap {
                    program: PathBuf::from(orig_program),
                    args: orig_args.to_vec(),
                    guard: None,
                    seccomp_fd: None,
                    backend: SandboxBackend::Bwrap,
                    warnings,
                    applied: false,
                });
            }
        };

        let binary = probe
            .binary_path
            .unwrap_or_else(|| PathBuf::from(bwrap::DEFAULT_BWRAP_BINARY));

        Ok(PreparedWrap {
            program: binary,
            args: bwrap_args.into_iter().map(OsString::from).collect(),
            guard: Some(SandboxGuard::Bwrap {
                seccomp: seccomp_guard,
            }),
            seccomp_fd,
            backend: SandboxBackend::Bwrap,
            warnings,
            applied: true,
        })
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = ctx;
        let platform = std::env::consts::OS.to_owned();
        if profile.enforcement == SandboxEnforcement::Enforce {
            return Err(SandboxError::UnsupportedPlatform { platform });
        }
        let reason = format!("OS sandbox is unsupported on platform `{platform}`");
        log::warn!(
            "os_sandbox: unsupported platform under warn mode for profile={}",
            profile.id
        );
        warnings.push(reason);
        Ok(PreparedWrap {
            program: PathBuf::from(orig_program),
            args: orig_args.to_vec(),
            guard: None,
            backend: SandboxBackend::None,
            warnings,
            applied: false,
        })
    }
}

/// Wraps a [`std::process::Command`] according to `profile` and `ctx`.
///
/// When `profile.enforcement == Off` or `profile.is_noop()`, returns `cmd`
/// completely unmodified with `applied == false` and `guard == None`.
///
/// Note: Callers should attach `stdin`/`stdout`/`stderr` on `wrapped.command`
/// after calling `wrap_std_command`, because `std::process::Command` does not
/// expose getters for stdio handles. `program`, `args`, `current_dir`, and
/// environment edits (`env` / `env_remove`) are preserved automatically.
pub fn wrap_std_command(
    cmd: std::process::Command,
    profile: &SecurityProfile,
    ctx: &SandboxLaunchContext,
) -> Result<WrappedStdCommand, SandboxError> {
    if profile.is_noop() {
        return Ok(WrappedStdCommand {
            command: cmd,
            guard: None,
            applied: false,
            backend: SandboxBackend::None,
            warnings: Vec::new(),
        });
    }

    let orig_program = cmd.get_program().to_os_string();
    let orig_args: Vec<OsString> = cmd.get_args().map(OsString::from).collect();
    let prepared = prepare_wrap_argv(&orig_program, &orig_args, profile, ctx, true)?;

    if !prepared.applied {
        return Ok(WrappedStdCommand {
            command: cmd,
            guard: prepared.guard,
            applied: false,
            backend: prepared.backend,
            warnings: prepared.warnings,
        });
    }

    let mut wrapped = std::process::Command::new(&prepared.program);
    wrapped.args(&prepared.args);
    if let Some(dir) = cmd.get_current_dir() {
        wrapped.current_dir(dir);
    } else {
        wrapped.current_dir(&ctx.workspace_dir);
    }
    for (key, value) in cmd.get_envs() {
        match value {
            Some(v) => {
                wrapped.env(key, v);
            }
            None => {
                wrapped.env_remove(key);
            }
        }
    }

    #[cfg(target_os = "linux")]
    if let Some(seccomp_fd) = prepared.seccomp_fd {
        use std::os::unix::process::CommandExt;
        // SAFETY: `clear_cloexec_for_child` invokes only async-signal-safe
        // `fcntl(2)` in the forked child before `execve` so ONLY this `bwrap`
        // process inherits `seccomp_fd` while `FD_CLOEXEC` stays set in the
        // parent process.
        unsafe {
            wrapped.pre_exec(move || bwrap::clear_cloexec_for_child(seccomp_fd));
        }
    }

    Ok(WrappedStdCommand {
        command: wrapped,
        guard: prepared.guard,
        applied: true,
        backend: prepared.backend,
        warnings: prepared.warnings,
    })
}

/// Wraps a [`tokio::process::Command`] according to `profile` and `ctx`.
///
/// Delegates to [`wrap_std_command`] so sync and async process spawns share
/// identical fail-closed, warning, and OS-sandbox semantics.
pub fn wrap_tokio_command(
    cmd: tokio::process::Command,
    profile: &SecurityProfile,
    ctx: &SandboxLaunchContext,
) -> Result<WrappedTokioCommand, SandboxError> {
    if profile.is_noop() {
        return Ok(WrappedTokioCommand {
            command: cmd,
            guard: None,
            applied: false,
            backend: SandboxBackend::None,
            warnings: Vec::new(),
        });
    }

    let wrapped_std = wrap_std_command(cmd.into_std(), profile, ctx)?;
    Ok(WrappedTokioCommand {
        command: tokio::process::Command::from(wrapped_std.command),
        guard: wrapped_std.guard,
        applied: wrapped_std.applied,
        backend: wrapped_std.backend,
        warnings: wrapped_std.warnings,
    })
}

/// Wraps a [`portable_pty::CommandBuilder`] according to `profile` and `ctx`.
///
/// When `profile.is_noop()`, returns `cmd` untouched with `applied == false`.
pub fn wrap_pty_command(
    cmd: portable_pty::CommandBuilder,
    profile: &SecurityProfile,
    ctx: &SandboxLaunchContext,
) -> Result<WrappedPtyCommand, SandboxError> {
    if profile.is_noop() {
        return Ok(WrappedPtyCommand {
            command: cmd,
            guard: None,
            applied: false,
            backend: SandboxBackend::None,
            warnings: Vec::new(),
        });
    }

    let argv = cmd.get_argv();
    let Some(orig_program) = argv.first() else {
        return Ok(WrappedPtyCommand {
            command: cmd,
            guard: None,
            applied: false,
            backend: SandboxBackend::None,
            warnings: Vec::new(),
        });
    };
    let orig_args = &argv[1..];
    let prepared = prepare_wrap_argv(orig_program, orig_args, profile, ctx, false)?;

    if !prepared.applied {
        return Ok(WrappedPtyCommand {
            command: cmd,
            guard: prepared.guard,
            applied: false,
            backend: prepared.backend,
            warnings: prepared.warnings,
        });
    }

    let mut new_argv = Vec::with_capacity(prepared.args.len() + 1);
    new_argv.push(prepared.program.into_os_string());
    new_argv.extend(prepared.args);

    let mut wrapped = portable_pty::CommandBuilder::from_argv(new_argv);
    if let Some(dir) = cmd.get_cwd() {
        wrapped.cwd(dir);
    } else {
        wrapped.cwd(&ctx.workspace_dir);
    }

    // Preserve explicit environment additions and removals from `cmd`.
    let mut names: std::collections::BTreeSet<OsString> =
        std::env::vars_os().map(|(k, _)| k).collect();
    names.extend(
        cmd.iter_full_env_as_str()
            .map(|(k, _)| OsString::from(k)),
    );
    for name in names {
        match cmd.get_env(&name) {
            Some(val) => wrapped.env(&name, val),
            None => wrapped.env_remove(&name),
        }
    }

    Ok(WrappedPtyCommand {
        command: wrapped,
        guard: prepared.guard,
        applied: true,
        backend: prepared.backend,
        warnings: prepared.warnings,
    })
}
