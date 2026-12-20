//! Linux Bubblewrap (`bwrap`) argument builder, availability probe, and
//! clean-room classic BPF (`seccomp`) filter generator.
//!
//! Security invariants:
//! - Always passes `--unshare-pid`, `--die-with-parent`, and `--new-session`.
//! - Mounts root read-only (`--ro-bind / /`), isolates `/tmp` (`--tmpfs /tmp`),
//!   and bind-mounts the workspace read-write (`--bind <ws> <ws>`).
//! - Adds `--unshare-net` whenever `network_mode == NetworkMode::Deny`.
//! - Masks sensitive `denied_read_paths` with `--tmpfs` (for directories) or
//!   read-only `/dev/null` binds (for files).
//! - Supports optional `--seccomp <fd>` BPF syscall filtering to deny dangerous
//!   kernel/container-escape syscalls with `EPERM`.

use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};

use super::profile::{
    canonicalize_best_effort, resolve_sandbox_path, NetworkMode, SandboxError, SecurityProfile,
};
use super::SandboxLaunchContext;

/// Default Linux path for `bwrap` when not discovered earlier on `PATH`.
pub const DEFAULT_BWRAP_BINARY: &str = "/usr/bin/bwrap";

/// Known sensitive file basenames that should be masked with `/dev/null`
/// rather than `--tmpfs` (since `--tmpfs` requires a directory mountpoint).
const KNOWN_FILE_BASENAMES: &[&str] = &[
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
    "config.json",
    "credentials",
];

/// Result of probing `bwrap` availability on the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BwrapProbe {
    pub available: bool,
    pub binary_path: Option<PathBuf>,
    pub version: Option<String>,
    pub user_namespaces_available: bool,
    pub unavailable_reason: Option<String>,
}

/// Probes whether `bwrap` is installed and usable on Linux.
pub fn probe_bwrap() -> BwrapProbe {
    probe_bwrap_with(None)
}

/// Probes `bwrap` availability with an optional explicit binary override
/// (also used in tests to verify fail-closed / warn handling).
pub fn probe_bwrap_with(binary_override: Option<&Path>) -> BwrapProbe {
    if !cfg!(target_os = "linux") {
        return BwrapProbe {
            available: false,
            binary_path: None,
            version: None,
            user_namespaces_available: false,
            unavailable_reason: Some("bwrap is only supported on Linux".to_owned()),
        };
    }

    let resolved = if let Some(explicit) = binary_override {
        if explicit.is_file() {
            Some(explicit.to_path_buf())
        } else {
            None
        }
    } else {
        which::which("bwrap").ok().or_else(|| {
            [DEFAULT_BWRAP_BINARY, "/bin/bwrap"]
                .iter()
                .map(PathBuf::from)
                .find(|p| p.is_file())
        })
    };

    let Some(binary_path) = resolved else {
        return BwrapProbe {
            available: false,
            binary_path: None,
            version: None,
            user_namespaces_available: check_unprivileged_userns(),
            unavailable_reason: Some(
                "bubblewrap (`bwrap`) binary was not found in PATH or /usr/bin/bwrap".to_owned(),
            ),
        };
    };

    let userns = check_unprivileged_userns();
    if !userns {
        return BwrapProbe {
            available: false,
            binary_path: Some(binary_path),
            version: read_bwrap_version(&PathBuf::from(DEFAULT_BWRAP_BINARY)),
            user_namespaces_available: false,
            unavailable_reason: Some(
                "unprivileged user namespaces appear disabled (`kernel.unprivileged_userns_clone=0`)"
                    .to_owned(),
            ),
        };
    }

    let version = read_bwrap_version(&binary_path);
    BwrapProbe {
        available: true,
        binary_path: Some(binary_path),
        version,
        user_namespaces_available: true,
        unavailable_reason: None,
    }
}

fn check_unprivileged_userns() -> bool {
    // Some Debian/hardened kernels expose `unprivileged_userns_clone`; if the
    // sysctl file does not exist, user namespaces are enabled by default.
    match std::fs::read_to_string("/proc/sys/kernel/unprivileged_userns_clone") {
        Ok(val) => val.trim() != "0",
        Err(_) => true,
    }
}

fn read_bwrap_version(binary: &Path) -> Option<String> {
    let out = std::process::Command::new(binary)
        .arg("--version")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn validate_bwrap_path(path: &Path) -> Result<String, SandboxError> {
    if !path.is_absolute() {
        return Err(SandboxError::InvalidPath {
            reason: "bwrap mount path must be absolute".to_owned(),
        });
    }
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(SandboxError::InvalidPath {
            reason: "bwrap mount path must not contain `..` traversal".to_owned(),
        });
    }
    let text = path.to_str().ok_or_else(|| SandboxError::InvalidPath {
        reason: "bwrap mount path must be valid UTF-8".to_owned(),
    })?;
    if text.is_empty() || text.chars().any(char::is_control) {
        return Err(SandboxError::InvalidPath {
            reason: "bwrap mount path contains empty or control characters".to_owned(),
        });
    }
    Ok(text.to_owned())
}

fn looks_like_file_path(path: &Path) -> bool {
    if path.is_file() {
        return true;
    }
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| KNOWN_FILE_BASENAMES.contains(&name))
}

/// Builds a deterministic, argument-injection-safe `bwrap` argument vector
/// for `profile`, `ctx`, `program`, and `program_args`.
///
/// When `seccomp_fd` is `Some(fd)`, adds `--seccomp <fd>` before `--`.
pub fn build_bwrap_args(
    profile: &SecurityProfile,
    ctx: &SandboxLaunchContext,
    program: &str,
    program_args: &[String],
    seccomp_fd: Option<i32>,
) -> Result<Vec<String>, SandboxError> {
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
    if program.is_empty() || program.chars().any(char::is_control) {
        return Err(SandboxError::InvalidPath {
            reason: "target program name must be non-empty without control characters".to_owned(),
        });
    }

    let workspace = canonicalize_best_effort(&ctx.workspace_dir)?;
    let workspace_str = validate_bwrap_path(&workspace)?;

    let mut args = vec![
        "--unshare-pid".to_owned(),
        "--die-with-parent".to_owned(),
        "--new-session".to_owned(),
        "--proc".to_owned(),
        "/proc".to_owned(),
        "--dev".to_owned(),
        "/dev".to_owned(),
    ];

    if profile.confine_writes_to_workspace {
        args.extend([
            "--ro-bind".to_owned(),
            "/".to_owned(),
            "/".to_owned(),
            "--tmpfs".to_owned(),
            "/tmp".to_owned(),
            "--bind".to_owned(),
            workspace_str.clone(),
            workspace_str.clone(),
        ]);

        if let Some(temp_dir) = &ctx.temp_dir {
            let canon_temp = canonicalize_best_effort(temp_dir)?;
            let temp_str = validate_bwrap_path(&canon_temp)?;
            if temp_str != "/tmp" && !canon_temp.starts_with(&workspace) {
                args.extend(["--bind".to_owned(), temp_str.clone(), temp_str]);
            }
        }

        let home_ref = ctx.home_dir.as_deref();
        let mut extra_writable = BTreeSet::new();
        for entry in &profile.writable_paths {
            let resolved = resolve_sandbox_path(entry, &workspace, home_ref)?;
            if resolved.starts_with(&workspace) {
                continue;
            }
            let path_str = validate_bwrap_path(&resolved)?;
            extra_writable.insert((path_str, resolved.exists()));
        }
        for (path_str, exists) in extra_writable {
            let flag = if exists { "--bind" } else { "--bind-try" };
            args.extend([flag.to_owned(), path_str.clone(), path_str]);
        }
    } else {
        args.extend(["--bind".to_owned(), "/".to_owned(), "/".to_owned()]);
    }

    // Mask denied sensitive paths after base binds so masking always wins.
    let home_ref = ctx.home_dir.as_deref();
    let mut denied_paths: BTreeSet<PathBuf> = BTreeSet::new();
    for entry in &profile.denied_read_paths {
        let resolved = resolve_sandbox_path(entry, &workspace, home_ref)?;
        let _ = validate_bwrap_path(&resolved)?;
        denied_paths.insert(resolved);
    }
    for denied in denied_paths {
        let denied_str = validate_bwrap_path(&denied)?;
        if looks_like_file_path(&denied) {
            let flag = if denied.exists() {
                "--ro-bind"
            } else {
                "--ro-bind-try"
            };
            args.extend([flag.to_owned(), "/dev/null".to_owned(), denied_str]);
        } else {
            // Only mask with --tmpfs if it exists on Linux or when building a
            // portable preview; on Linux bwrap creates missing mountpoints under
            // writable parents, whereas under --ro-bind / / mounting --tmpfs on
            // a non-existent path fails unless the mountpoint exists.
            if !cfg!(target_os = "linux") || denied.exists() {
                args.extend(["--tmpfs".to_owned(), denied_str]);
            }
        }
    }

    match profile.network_mode {
        NetworkMode::Deny => {
            args.push("--unshare-net".to_owned());
        }
        NetworkMode::Allow => {}
        NetworkMode::Allowlist => {
            if let Some(err) = profile.allowlist_enforcement_error() {
                return Err(err);
            }
            // Only reachable in advisory `warn` / `off` modes: bwrap cannot
            // enforce DNS-domain allowlisting without a local egress proxy.
        }
    }

    args.extend(["--chdir".to_owned(), workspace_str]);

    if let Some(fd) = seccomp_fd {
        args.extend(["--seccomp".to_owned(), fd.to_string()]);
    }

    args.push("--".to_owned());
    args.push(program.to_owned());
    args.extend(program_args.iter().cloned());

    Ok(args)
}

// ---------------------------------------------------------------------------
// Clean-room Classic BPF Seccomp Filter (`bwrap --seccomp <fd>`)
// ---------------------------------------------------------------------------

/// Target Linux architecture for classic BPF `seccomp` filter generation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeccompArch {
    X86_64,
    Aarch64,
}

impl SeccompArch {
    /// Returns the `AUDIT_ARCH_*` constant from Linux `<linux/audit.h>`.
    pub const fn audit_arch(self) -> u32 {
        match self {
            // EM_X86_64 (62) | __AUDIT_ARCH_64BIT (0x80000000) | __AUDIT_ARCH_LE (0x40000000)
            Self::X86_64 => 0xC000_003E,
            // EM_AARCH64 (183) | __AUDIT_ARCH_64BIT (0x80000000) | __AUDIT_ARCH_LE (0x40000000)
            Self::Aarch64 => 0xC000_00B7,
        }
    }

    /// Syscall numbers denied with `EPERM` to harden sandboxed processes against
    /// kernel-attack and namespace-escape primitives.
    pub const fn denied_syscalls(self) -> &'static [u32] {
        match self {
            // Linux x86_64 syscall numbers (<asm/unistd_64.h>):
            // ptrace(101), mount(165), umount2(166), swapon(167), swapoff(168),
            // reboot(169), init_module(175), delete_module(176), kexec_load(246),
            // unshare(272), perf_event_open(298), setns(308), finit_module(313),
            // bpf(321), userfaultfd(323)
            Self::X86_64 => &[
                101, 165, 166, 167, 168, 169, 175, 176, 246, 272, 298, 308, 313, 321, 323,
            ],
            // Linux aarch64 syscall numbers (<asm-generic/unistd.h>):
            // umount2(39), mount(40), unshare(97), init_module(105),
            // delete_module(106), kexec_load(104), ptrace(117), reboot(142),
            // swapon(224), swapoff(225), perf_event_open(241), setns(268),
            // finit_module(273), bpf(280), userfaultfd(282)
            Self::Aarch64 => &[
                39, 40, 97, 104, 105, 106, 117, 142, 224, 225, 241, 268, 273, 280, 282,
            ],
        }
    }

    /// Detects the host Linux architecture if supported for seccomp BPF.
    pub const fn host() -> Option<Self> {
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        {
            Some(Self::X86_64)
        }
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        {
            Some(Self::Aarch64)
        }
        #[cfg(not(all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )))]
        {
            None
        }
    }
}

/// Returns whether this build/host supports generating and attaching a
/// seccomp-BPF filter for `bwrap --seccomp <fd>`.
pub const fn supports_seccomp_bpf() -> bool {
    SeccompArch::host().is_some()
}

// Classic BPF instruction opcodes (<linux/filter.h>).
const BPF_LD: u16 = 0x00;
const BPF_W: u16 = 0x00;
const BPF_ABS: u16 = 0x20;
const BPF_JMP: u16 = 0x05;
const BPF_JEQ: u16 = 0x10;
const BPF_K: u16 = 0x00;
const BPF_RET: u16 = 0x06;

// `struct seccomp_data` field offsets (<linux/seccomp.h>).
const SECCOMP_DATA_NR_OFFSET: u32 = 0;
const SECCOMP_DATA_ARCH_OFFSET: u32 = 4;

// Seccomp return actions (<linux/seccomp.h>).
const SECCOMP_RET_ALLOW: u32 = 0x7FFF_0000;
/// `SECCOMP_RET_ERRNO | EPERM (1)`.
const SECCOMP_RET_ERRNO_EPERM: u32 = 0x0005_0001;

#[inline]
fn push_bpf_insn(out: &mut Vec<u8>, code: u16, jt: u8, jf: u8, k: u32) {
    out.extend_from_slice(&code.to_ne_bytes());
    out.push(jt);
    out.push(jf);
    out.extend_from_slice(&k.to_ne_bytes());
}

/// Builds a classic BPF (`struct sock_filter[]`) seccomp program for `arch`
/// suitable for passing to `bwrap --seccomp <fd>`.
///
/// The filter verifies `seccomp_data.arch`, denies privileged/sandbox-escape
/// syscalls with `EPERM`, and allows all other syscalls.
pub fn build_seccomp_bpf_for_arch(arch: SeccompArch) -> Vec<u8> {
    let denied = arch.denied_syscalls();
    // Total instructions:
    //   0: LD arch
    //   1: JEQ arch -> +1 (continue) else jump to deny_ret
    //   2: LD nr
    //   3..3+N: JEQ denied[i] -> jump to deny_ret
    //   3+N: RET ALLOW
    //   4+N: RET EPERM
    let insn_count = 3 + denied.len() + 2;
    let mut out = Vec::with_capacity(insn_count * 8);

    // 0: load seccomp_data.arch
    push_bpf_insn(&mut out, BPF_LD | BPF_W | BPF_ABS, 0, 0, SECCOMP_DATA_ARCH_OFFSET);
    // 1: if arch == expected, skip 0 (fall through to insn 2); else jump to last insn (RET EPERM)
    let arch_mismatch_jump = (denied.len() + 2) as u8;
    push_bpf_insn(
        &mut out,
        BPF_JMP | BPF_JEQ | BPF_K,
        0,
        arch_mismatch_jump,
        arch.audit_arch(),
    );
    // 2: load seccomp_data.nr
    push_bpf_insn(&mut out, BPF_LD | BPF_W | BPF_ABS, 0, 0, SECCOMP_DATA_NR_OFFSET);

    // 3..3+N: check each denied syscall; if match, jump to RET EPERM
    for (idx, &nr) in denied.iter().enumerate() {
        let remaining_checks = denied.len() - 1 - idx;
        // Skip remaining checks + RET ALLOW to land on RET EPERM.
        let jump_to_deny = (remaining_checks + 1) as u8;
        push_bpf_insn(&mut out, BPF_JMP | BPF_JEQ | BPF_K, jump_to_deny, 0, nr);
    }

    // RET ALLOW
    push_bpf_insn(&mut out, BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ALLOW);
    // RET EPERM
    push_bpf_insn(&mut out, BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO_EPERM);

    out
}

/// Builds the default seccomp-BPF program for the host Linux architecture, if
/// supported.
pub fn build_default_seccomp_bpf() -> Option<Vec<u8>> {
    SeccompArch::host().map(build_seccomp_bpf_for_arch)
}

/// Clears `FD_CLOEXEC` on `fd` inside a child `pre_exec` hook right before
/// `execve`. Must ONLY be called inside the forked child process so the parent's
/// descriptor remains `FD_CLOEXEC` and is never inherited by unrelated
/// concurrent spawns.
///
/// # Safety
/// `fd` must be a valid open file descriptor inherited from the parent prior to
/// `execve`. Only async-signal-safe `fcntl(2)` calls are executed.
#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) unsafe fn clear_cloexec_for_child(fd: i32) -> std::io::Result<()> {
    let flags = libc::fcntl(fd, libc::F_GETFD);
    if flags < 0 {
        return Err(std::io::Error::last_os_error());
    }
    if libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// RAII guard owning an `O_CLOEXEC` pipe read file descriptor carrying a
/// seccomp-BPF filter for `bwrap --seccomp <fd>` on Linux.
///
/// `FD_CLOEXEC` stays set in the parent process at all times to prevent
/// unrelated concurrent spawns from inheriting the descriptor; it is cleared
/// exclusively in the target child's `pre_exec` hook right before `execve`, and
/// the parent closes its own copy immediately after `spawn()` (or on [`Drop`]).
#[cfg(target_os = "linux")]
#[derive(Debug)]
pub struct SeccompPipeGuard {
    read_fd: Option<i32>,
}

#[cfg(target_os = "linux")]
impl SeccompPipeGuard {
    /// Creates an `O_CLOEXEC` OS pipe via `pipe2(2)`, writes the compiled BPF
    /// bytes into it, closes the write end, keeps `FD_CLOEXEC` set on the read
    /// end in the parent, and returns the guard.
    pub fn from_bpf(bpf: &[u8]) -> Result<Self, SandboxError> {
        let mut fds = [0i32; 2];
        // SAFETY: `fds` is a valid 2-element i32 array for `libc::pipe2`.
        // `O_CLOEXEC` prevents any race window where concurrent spawns inherit
        // either pipe end.
        if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
            return Err(SandboxError::IoFailure {
                reason: format!(
                    "failed to create seccomp pipe: {}",
                    std::io::Error::last_os_error()
                ),
            });
        }
        let read_fd = fds[0];
        let write_fd = fds[1];

        // Verify `FD_CLOEXEC` is set on `read_fd` in the parent (defensive
        // check with explicit error handling on `fcntl`).
        // SAFETY: `read_fd` is a valid open file descriptor from `pipe2`.
        let flags = unsafe { libc::fcntl(read_fd, libc::F_GETFD) };
        if flags < 0 {
            let err = std::io::Error::last_os_error();
            unsafe {
                libc::close(write_fd);
                libc::close(read_fd);
            }
            return Err(SandboxError::IoFailure {
                reason: format!("failed to inspect seccomp pipe descriptor flags: {err}"),
            });
        }
        if (flags & libc::FD_CLOEXEC) == 0
            && unsafe { libc::fcntl(read_fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0
        {
            let err = std::io::Error::last_os_error();
            unsafe {
                libc::close(write_fd);
                libc::close(read_fd);
            }
            return Err(SandboxError::IoFailure {
                reason: format!("failed to enforce FD_CLOEXEC on seccomp pipe: {err}"),
            });
        }

        let mut written = 0usize;
        while written < bpf.len() {
            // SAFETY: writing valid slice segment to open `write_fd`.
            let n = unsafe {
                libc::write(
                    write_fd,
                    bpf[written..].as_ptr().cast::<libc::c_void>(),
                    bpf.len() - written,
                )
            };
            if n < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                unsafe {
                    libc::close(write_fd);
                    libc::close(read_fd);
                }
                return Err(SandboxError::IoFailure {
                    reason: format!("failed to write seccomp BPF program to pipe: {err}"),
                });
            }
            if n == 0 {
                unsafe {
                    libc::close(write_fd);
                    libc::close(read_fd);
                }
                return Err(SandboxError::IoFailure {
                    reason: "unexpected zero-byte write while populating seccomp pipe".to_owned(),
                });
            }
            written += n as usize;
        }

        // SAFETY: close write end so `bwrap` sees EOF after reading the filter.
        if unsafe { libc::close(write_fd) } < 0 {
            let err = std::io::Error::last_os_error();
            unsafe {
                libc::close(read_fd);
            }
            return Err(SandboxError::IoFailure {
                reason: format!("failed to close seccomp pipe write end: {err}"),
            });
        }

        Ok(Self {
            read_fd: Some(read_fd),
        })
    }

    pub fn read_fd(&self) -> Option<i32> {
        self.read_fd
    }

    /// Closes the parent's copy of the pipe read end immediately after
    /// `spawn()` so the parent never leaks an open pipe descriptor while the
    /// child runs. Safe to call multiple times.
    pub fn close(&mut self) {
        if let Some(fd) = self.read_fd.take() {
            // SAFETY: `fd` is owned exclusively by this guard.
            unsafe {
                libc::close(fd);
            }
        }
    }
}

#[cfg(target_os = "linux")]
impl Drop for SeccompPipeGuard {
    fn drop(&mut self) {
        self.close();
    }
}
