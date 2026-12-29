use std::path::{Path, PathBuf};

use super::bwrap::{
    build_bwrap_args, build_seccomp_bpf_for_arch, probe_bwrap_with, SeccompArch,
};
use super::policy::{
    domain_matches_pattern, evaluate_git_command, evaluate_mcp_server, evaluate_network_domain,
    extract_git_subcommand, get_os_sandbox_status, normalize_domain_target, preview_command,
    validate_security_profiles_settings, PolicyAction,
};
#[cfg(unix)]
use super::profile::canonicalize_best_effort;
use super::profile::{
    is_valid_profile_id, validate_configured_path_entry,
    validate_domain_pattern, NetworkMode, SandboxBackend, SandboxEnforcement, SandboxError,
    SecurityProfile, SecurityProfilesSettings, ALLOWLIST_ENFORCE_UNSUPPORTED_REASON,
    ALLOWLIST_WARN_ADVISORY_WARNING, PRESET_UNRESTRICTED, PRESET_WORKSPACE_NETWORK,
    PRESET_WORKSPACE_STRICT,
};
use super::seatbelt::{generate_sbpl, probe_seatbelt_at};
#[cfg(target_os = "macos")]
use super::wrap_tokio_command;
use super::{wrap_std_command, SandboxLaunchContext};

#[test]
fn builtin_presets_have_expected_defaults_and_validate_cleanly() {
    let builtins = SecurityProfile::builtins();
    assert_eq!(builtins.len(), 3);

    let unrestricted = SecurityProfile::unrestricted();
    assert_eq!(unrestricted.id, PRESET_UNRESTRICTED);
    assert_eq!(unrestricted.enforcement, SandboxEnforcement::Off);
    assert!(unrestricted.is_noop());
    assert!(!unrestricted.requires_os_sandbox());
    assert!(unrestricted.validate().valid);

    let ws_net = SecurityProfile::workspace_network();
    assert_eq!(ws_net.id, PRESET_WORKSPACE_NETWORK);
    assert_eq!(ws_net.enforcement, SandboxEnforcement::Enforce);
    assert!(ws_net.confine_writes_to_workspace);
    assert_eq!(ws_net.network_mode, NetworkMode::Allow);
    assert!(!ws_net.block_git_push);
    assert!(ws_net.requires_os_sandbox());
    assert!(ws_net.validate().valid);

    let ws_strict = SecurityProfile::workspace_strict();
    assert_eq!(ws_strict.id, PRESET_WORKSPACE_STRICT);
    assert_eq!(ws_strict.enforcement, SandboxEnforcement::Enforce);
    assert!(ws_strict.confine_writes_to_workspace);
    assert_eq!(ws_strict.network_mode, NetworkMode::Deny);
    assert!(ws_strict.block_git_push);
    assert!(ws_strict.denied_read_paths.iter().any(|p| p == "~/.ssh"));
    assert!(ws_strict.denied_read_paths.iter().any(|p| p == "~/.aws"));
    assert!(ws_strict.denied_read_paths.iter().any(|p| p == "~/.gnupg"));
    assert!(ws_strict
        .denied_read_paths
        .iter()
        .any(|p| p == "~/Library/Keychains"));
    assert!(ws_strict.requires_os_sandbox());
    assert!(ws_strict.validate().valid);
}

#[test]
fn profile_validation_rejects_bad_ids_traversal_and_sbpl_injection() {
    assert!(is_valid_profile_id("ci-strict_01"));
    assert!(!is_valid_profile_id(""));
    assert!(!is_valid_profile_id("-leading-dash"));
    assert!(!is_valid_profile_id("UpperCase"));
    assert!(!is_valid_profile_id("has space"));

    // Path traversal and SBPL injection payloads must all be rejected.
    for bad_path in [
        "",
        "   ",
        "~",
        "../etc/passwd",
        "/tmp/../etc/passwd",
        "~/.ssh/../.aws",
        "/tmp/foo\0bar",
        "/tmp/foo\n(allow default)",
        "/tmp\") (allow default) (subpath \"",
        "/tmp/a;b",
        "/tmp/a(b)",
        "/tmp/a\\b",
    ] {
        assert!(
            validate_configured_path_entry(bad_path).is_err(),
            "expected path `{bad_path:?}` to be rejected"
        );
    }

    // Valid paths should pass.
    for ok_path in [
        "/opt/homebrew/var/cache",
        "~/.cache/cargo",
        "target/tmp",
        "/Users/dev/My Project",
    ] {
        assert!(
            validate_configured_path_entry(ok_path).is_ok(),
            "expected path `{ok_path}` to be accepted"
        );
    }

    // Custom profile shadowing a built-in id is rejected by `validate_custom`.
    let mut shadow = SecurityProfile::workspace_strict();
    shadow.builtin = false;
    let res = shadow.validate_custom();
    assert!(!res.valid);
    assert!(res.errors.iter().any(|e| e.contains("override a built-in")));

    // Invalid domains and warnings.
    assert!(validate_domain_pattern("api.github.com").is_ok());
    assert!(validate_domain_pattern("*.crates.io").is_ok());
    assert!(validate_domain_pattern("https://github.com").is_err());
    assert!(validate_domain_pattern("api.*.github.com").is_err());
    assert!(validate_domain_pattern("github.com:443").is_err());

    let custom_enforce_allowlist = SecurityProfile {
        id: "allowlist-enforce".to_owned(),
        name: "Allowlist Enforce".to_owned(),
        description: "Test enforce-mode allowlist fail-closed".to_owned(),
        builtin: false,
        enforcement: SandboxEnforcement::Enforce,
        confine_writes_to_workspace: true,
        writable_paths: vec![],
        denied_read_paths: vec![],
        network_mode: NetworkMode::Allowlist,
        allowed_domains: vec!["crates.io".to_owned()],
        denied_domains: vec![],
        block_git_push: false,
        allowed_mcp_servers: Some(vec!["terminalx".to_owned()]),
    };
    let enforce_val = custom_enforce_allowlist.validate_custom();
    assert!(!enforce_val.valid);
    assert!(enforce_val
        .errors
        .iter()
        .any(|e| e == ALLOWLIST_ENFORCE_UNSUPPORTED_REASON));

    let custom_warn_empty = SecurityProfile {
        id: "allowlist-empty".to_owned(),
        name: "Allowlist Empty".to_owned(),
        description: "Test warnings".to_owned(),
        builtin: false,
        enforcement: SandboxEnforcement::Warn,
        confine_writes_to_workspace: true,
        writable_paths: vec![],
        denied_read_paths: vec![],
        network_mode: NetworkMode::Allowlist,
        allowed_domains: vec![],
        denied_domains: vec![],
        block_git_push: false,
        allowed_mcp_servers: Some(vec!["terminalx".to_owned()]),
    };
    let val = custom_warn_empty.validate_custom();
    assert!(val.valid);
    assert!(val
        .warnings
        .iter()
        .any(|w| w.contains("empty allowedDomains")));
    assert!(val
        .warnings
        .iter()
        .any(|w| w == ALLOWLIST_WARN_ADVISORY_WARNING));
}

#[test]
fn settings_resolution_and_backward_compat_deserialization() {
    // Empty JSON must deserialize to default `unrestricted`.
    let empty: SecurityProfilesSettings = serde_json::from_str("{}").unwrap();
    assert_eq!(empty.default_profile, PRESET_UNRESTRICTED);
    assert_eq!(empty.enforcement_override, None);
    assert!(empty.profiles.is_empty());
    assert!(empty.project_profiles.is_empty());

    let mut cfg = SecurityProfilesSettings {
        default_profile: PRESET_WORKSPACE_NETWORK.to_owned(),
        enforcement_override: None,
        profiles: vec![SecurityProfile {
            id: "team-strict".to_owned(),
            name: "Team Strict".to_owned(),
            description: "Custom team profile".to_owned(),
            builtin: false,
            enforcement: SandboxEnforcement::Enforce,
            confine_writes_to_workspace: true,
            writable_paths: vec![],
            denied_read_paths: vec!["~/.ssh".to_owned()],
            network_mode: NetworkMode::Allowlist,
            allowed_domains: vec!["*.github.com".to_owned()],
            denied_domains: vec![],
            block_git_push: true,
            allowed_mcp_servers: Some(vec!["terminalx".to_owned()]),
        }],
        project_profiles: std::collections::BTreeMap::from([
            ("/repos/app".to_owned(), PRESET_WORKSPACE_STRICT.to_owned()),
            ("/repos/app/sub".to_owned(), "team-strict".to_owned()),
        ]),
    };

    assert_eq!(
        cfg.resolve_for_workspace(Path::new("/repos/other")).id,
        PRESET_WORKSPACE_NETWORK
    );
    assert_eq!(
        cfg.resolve_for_workspace(Path::new("/repos/app/packages/a")).id,
        PRESET_WORKSPACE_STRICT
    );
    // Longest prefix wins.
    assert_eq!(
        cfg.resolve_for_workspace(Path::new("/repos/app/sub/worker")).id,
        "team-strict"
    );

    // Global enforcement override applies cleanly.
    cfg.enforcement_override = Some(SandboxEnforcement::Warn);
    let resolved = cfg.resolve_for_workspace(Path::new("/repos/app/sub/worker"));
    assert_eq!(resolved.enforcement, SandboxEnforcement::Warn);
}

#[test]
fn policy_git_push_evaluator_handles_flags_and_shell_wrappers() {
    assert_eq!(
        extract_git_subcommand(&["git".into(), "push".into(), "origin".into()]),
        Some("push")
    );
    assert_eq!(
        extract_git_subcommand(&[
            "/usr/bin/git".into(),
            "-C".into(),
            "/tmp/repo".into(),
            "-c".into(),
            "user.name=bot".into(),
            "--no-pager".into(),
            "push".into(),
            "--force".into(),
        ]),
        Some("push")
    );

    let strict = SecurityProfile::workspace_strict();

    let d1 = evaluate_git_command(&strict, &["git".into(), "push".into(), "origin".into()]);
    assert!(!d1.allowed);
    assert_eq!(d1.action, PolicyAction::Deny);
    assert_eq!(d1.rule, "git_push");

    let d2 = evaluate_git_command(
        &strict,
        &[
            "/usr/bin/git".into(),
            "-C".into(),
            "/repo".into(),
            "send-pack".into(),
        ],
    );
    assert!(!d2.allowed);
    assert_eq!(d2.action, PolicyAction::Deny);

    let d3 = evaluate_git_command(
        &strict,
        &[
            "/bin/sh".into(),
            "-c".into(),
            "echo building && git -C . push origin main".into(),
        ],
    );
    assert!(!d3.allowed);
    assert_eq!(d3.action, PolicyAction::Deny);

    // Non-push git commands are allowed.
    let d4 = evaluate_git_command(
        &strict,
        &["git".into(), "commit".into(), "-m".into(), "push fix".into()],
    );
    assert!(d4.allowed);
    assert_eq!(d4.action, PolicyAction::Allow);

    // Warn mode permits with PolicyAction::Warn.
    let mut warn_profile = strict.clone();
    warn_profile.enforcement = SandboxEnforcement::Warn;
    let d5 = evaluate_git_command(&warn_profile, &["git".into(), "push".into()]);
    assert!(d5.allowed);
    assert_eq!(d5.action, PolicyAction::Warn);

    // Off mode always allows.
    let mut off_profile = strict;
    off_profile.enforcement = SandboxEnforcement::Off;
    let d6 = evaluate_git_command(&off_profile, &["git".into(), "push".into()]);
    assert!(d6.allowed);
    assert_eq!(d6.action, PolicyAction::Allow);
}

#[test]
fn policy_mcp_and_network_domain_evaluators_are_deterministic() {
    assert_eq!(
        normalize_domain_target("https://API.GitHub.COM:443/repos/a/b"),
        Some("api.github.com".to_owned())
    );
    assert!(domain_matches_pattern("api.github.com", "*.github.com"));
    assert!(domain_matches_pattern("a.b.github.com", "*.github.com"));
    assert!(!domain_matches_pattern("github.com", "*.github.com"));
    assert!(!domain_matches_pattern("evilgithub.com", "*.github.com"));

    let profile = SecurityProfile {
        id: "net-allowlist".to_owned(),
        name: "Net Allowlist".to_owned(),
        description: "Allowlist test".to_owned(),
        builtin: false,
        enforcement: SandboxEnforcement::Enforce,
        confine_writes_to_workspace: true,
        writable_paths: vec![],
        denied_read_paths: vec![],
        network_mode: NetworkMode::Allowlist,
        allowed_domains: vec!["*.github.com".to_owned(), "crates.io".to_owned()],
        denied_domains: vec!["gist.github.com".to_owned()],
        block_git_push: false,
        allowed_mcp_servers: Some(vec!["terminalx".to_owned(), "linear".to_owned()]),
    };

    assert!(evaluate_network_domain(&profile, "https://api.github.com/user").allowed);
    assert!(evaluate_network_domain(&profile, "crates.io").allowed);
    // Denied overrides allowlist wildcard.
    let denied = evaluate_network_domain(&profile, "https://gist.github.com/secret");
    assert!(!denied.allowed);
    assert_eq!(denied.action, PolicyAction::Deny);
    // Non-listed domain is denied under allowlist mode.
    assert!(!evaluate_network_domain(&profile, "example.com").allowed);

    // MCP server allowlist.
    assert!(evaluate_mcp_server(&profile, "terminalx").allowed);
    assert!(evaluate_mcp_server(&profile, "LINEAR").allowed);
    assert!(!evaluate_mcp_server(&profile, "untrusted_mcp").allowed);

    // `workspace-strict` denies all network targets.
    let strict = SecurityProfile::workspace_strict();
    assert!(!evaluate_network_domain(&strict, "api.github.com").allowed);
}

/// Seatbelt is macOS's. Its profile refuses a backslash in a path, so there is
/// none to make from a Windows folder.
#[cfg(unix)]
#[test]
fn seatbelt_sbpl_is_deterministic_and_rejects_injection() {
    use super::seatbelt::{validate_and_quote_sbpl_path, SeatbeltProfileFile};

    let ws = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let ctx = SandboxLaunchContext::new(ws.path().to_path_buf())
        .with_home_dir(home.path().to_path_buf());

    let strict = SecurityProfile::workspace_strict();
    let sbpl1 = generate_sbpl(&strict, &ctx).unwrap();
    let sbpl2 = generate_sbpl(&strict, &ctx).unwrap();
    assert_eq!(sbpl1, sbpl2, "SBPL generation must be deterministic");

    assert!(sbpl1.starts_with("(version 1)\n"));
    assert!(sbpl1.contains("(deny default)"));
    assert!(sbpl1.contains("(deny network*)"));

    let canon_ws = canonicalize_best_effort(ws.path()).unwrap();
    assert!(sbpl1.contains(&format!("(subpath \"{}\")", canon_ws.display())));

    // Denied sensitive paths must appear AFTER `(allow file-read*)` (last-match-wins).
    let allow_read_pos = sbpl1.find("(allow file-read*)").unwrap();
    let deny_read_pos = sbpl1.find("(deny file-read*").unwrap();
    assert!(deny_read_pos > allow_read_pos);

    // Path quoting rejects injection payloads directly.
    assert!(validate_and_quote_sbpl_path(Path::new("/tmp/a\"(allow default)")).is_err());
    assert!(validate_and_quote_sbpl_path(Path::new("/tmp/../etc")).is_err());
    assert!(validate_and_quote_sbpl_path(Path::new("relative/path")).is_err());

    // Temporary `.sb` file is created with mode `0600` and removed on drop.
    let temp_dir = tempfile::tempdir().unwrap();
    let guard = SeatbeltProfileFile::create_in(temp_dir.path(), &sbpl1).unwrap();
    let file_path = guard.path().to_path_buf();
    assert!(file_path.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&file_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "Seatbelt profile temp file must be 0600");
    }
    drop(guard);
    assert!(
        !file_path.exists(),
        "Seatbelt profile temp file must be deleted on Drop"
    );
}

#[test]
fn bwrap_args_and_seccomp_bpf_are_well_formed() {
    let ws = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let ctx = SandboxLaunchContext::new(ws.path().to_path_buf())
        .with_home_dir(home.path().to_path_buf());

    let strict = SecurityProfile::workspace_strict();
    let args = build_bwrap_args(
        &strict,
        &ctx,
        "/bin/sh",
        &["-c".to_owned(), "echo hi".to_owned()],
        Some(7),
    )
    .unwrap();

    assert!(args.contains(&"--unshare-pid".to_owned()));
    assert!(args.contains(&"--die-with-parent".to_owned()));
    assert!(args.contains(&"--new-session".to_owned()));
    assert!(args.contains(&"--ro-bind".to_owned()));
    assert!(args.contains(&"--tmpfs".to_owned()));
    assert!(args.contains(&"--unshare-net".to_owned()));

    let seccomp_pos = args.iter().position(|a| a == "--seccomp").unwrap();
    assert_eq!(args[seccomp_pos + 1], "7");

    let sep_pos = args.iter().position(|a| a == "--").unwrap();
    assert_eq!(args[sep_pos + 1], "/bin/sh");
    assert_eq!(args[sep_pos + 2], "-c");
    assert_eq!(args[sep_pos + 3], "echo hi");

    // `workspace-network` must NOT pass `--unshare-net`.
    let ws_net = SecurityProfile::workspace_network();
    let net_args = build_bwrap_args(&ws_net, &ctx, "/bin/true", &[], None).unwrap();
    assert!(!net_args.contains(&"--unshare-net".to_owned()));

    // Classic BPF seccomp filter validation for both Linux x86_64 and aarch64.
    for arch in [SeccompArch::X86_64, SeccompArch::Aarch64] {
        let bpf = build_seccomp_bpf_for_arch(arch);
        assert_eq!(bpf.len() % 8, 0, "BPF program must be 8-byte sock_filter aligned");
        let expected_insns = 3 + arch.denied_syscalls().len() + 2;
        assert_eq!(bpf.len(), expected_insns * 8);
    }

    // Probing a nonexistent bwrap path reports unavailable cleanly.
    let probe = probe_bwrap_with(Some(Path::new("/nonexistent/bwrap")));
    assert!(!probe.available);
}

#[test]
fn wrap_std_command_handles_noop_fail_closed_warn_and_git_push() {
    let ws = tempfile::tempdir().unwrap();
    let ctx = SandboxLaunchContext::new(ws.path().to_path_buf());

    // 1. Unrestricted / off is a zero-modification pass-through.
    let cmd = std::process::Command::new("/bin/echo");
    let wrapped = wrap_std_command(cmd, &SecurityProfile::unrestricted(), &ctx).unwrap();
    assert!(!wrapped.applied);
    assert_eq!(wrapped.backend, SandboxBackend::None);
    assert!(wrapped.guard.is_none());
    assert_eq!(wrapped.command.get_program(), "/bin/echo");

    // 2. Missing OS sandbox binary under Enforce fails closed.
    let missing_ctx = SandboxLaunchContext::new(ws.path().to_path_buf())
        .with_binary_override(PathBuf::from("/nonexistent/terminalx-missing-sandbox-bin"));
    let strict = SecurityProfile::workspace_strict();
    let err = wrap_std_command(std::process::Command::new("/bin/echo"), &strict, &missing_ctx)
        .unwrap_err();
    match err {
        SandboxError::SandboxBinaryUnavailable { .. }
        | SandboxError::UnsupportedPlatform { .. } => {}
        other => panic!("expected fail-closed binary/platform error, got: {other:?}"),
    }

    // 3. Missing OS sandbox binary under Warn degrades with diagnostic warning.
    let mut warn_strict = strict.clone();
    warn_strict.enforcement = SandboxEnforcement::Warn;
    let wrapped_warn =
        wrap_std_command(std::process::Command::new("/bin/echo"), &warn_strict, &missing_ctx)
            .unwrap();
    assert!(!wrapped_warn.applied);
    assert!(!wrapped_warn.warnings.is_empty());

    // 4. `git push` is denied pre-flight under workspace-strict.
    let mut git_push = std::process::Command::new("git");
    git_push.args(["push", "origin", "main"]);
    let push_err = wrap_std_command(git_push, &strict, &ctx).unwrap_err();
    assert!(matches!(
        push_err,
        SandboxError::PolicyDenied { ref rule, .. } if rule == "git_push"
    ));

    // 5. Status and preview RPC helpers work deterministically.
    let status = get_os_sandbox_status();
    assert!(!status.platform.is_empty());
    let preview = preview_command(
        &strict,
        ws.path(),
        "git",
        &["push".to_owned(), "origin".to_owned()],
    )
    .unwrap();
    assert!(!preview.sandbox_applied);
    assert!(preview.blocked_reason.is_some());

    let missing_probe = probe_seatbelt_at(Path::new("/nonexistent/sandbox-exec"));
    assert!(!missing_probe.available);
}

/// LIVE macOS kernel Seatbelt smoke test.
///
/// Actually invokes `/usr/bin/sandbox-exec` in `workspace-strict` mode and proves:
/// (a) writing inside the temporary workspace directory SUCCEEDS;
/// (b) writing outside the workspace (to a sibling temp directory) is BLOCKED
///     by the macOS kernel with EPERM (`Operation not permitted`);
/// (c) reading a sensitive path listed in `denied_read_paths` is BLOCKED by the
///     macOS kernel with EPERM (`Operation not permitted`).
#[cfg(target_os = "macos")]
#[test]
fn live_macos_seatbelt_enforces_workspace_strict_kernel_eperm() {
    let workspace = tempfile::tempdir().expect("create temp workspace");
    let sibling_outside = tempfile::tempdir().expect("create sibling outside dir");
    let fake_home = tempfile::tempdir().expect("create fake home dir");

    // Create a simulated sensitive credential file inside fake_home/.ssh/id_rsa.
    let fake_ssh_dir = fake_home.path().join(".ssh");
    std::fs::create_dir_all(&fake_ssh_dir).expect("create fake .ssh dir");
    let fake_key_path = fake_ssh_dir.join("id_rsa");
    std::fs::write(&fake_key_path, "SIMULATED-TEST-KEY-MATERIAL\n").expect("write fake key");

    let profile = SecurityProfile::workspace_strict();
    let ctx = SandboxLaunchContext::new(workspace.path().to_path_buf())
        .with_home_dir(fake_home.path().to_path_buf());

    // (a) Writing inside the workspace MUST succeed under macOS Seatbelt.
    let inside_file = canonicalize_best_effort(&workspace.path().join("inside.txt")).unwrap();
    let mut allow_cmd = std::process::Command::new("/bin/sh");
    allow_cmd.args([
        "-c",
        &format!("printf 'sandbox-inside-ok' > '{}'", inside_file.display()),
    ]);
    let wrapped_allow = wrap_std_command(allow_cmd, &profile, &ctx)
        .expect("wrap inside-workspace command with Seatbelt");
    assert!(wrapped_allow.applied);
    assert_eq!(wrapped_allow.backend, SandboxBackend::Seatbelt);
    let allow_out = wrapped_allow.output().expect("execute sandboxed write inside workspace");
    assert!(
        allow_out.status.success(),
        "writing inside workspace must succeed under Seatbelt; status={:?}, stderr={}",
        allow_out.status,
        String::from_utf8_lossy(&allow_out.stderr)
    );
    assert_eq!(
        std::fs::read_to_string(&inside_file).expect("read inside file"),
        "sandbox-inside-ok"
    );

    // (b) Writing outside the workspace (sibling temp dir) MUST be blocked by macOS kernel (EPERM).
    let outside_file =
        canonicalize_best_effort(&sibling_outside.path().join("escaped.txt")).unwrap();
    let mut deny_write_cmd = std::process::Command::new("/bin/sh");
    deny_write_cmd.args([
        "-c",
        &format!("printf 'should-fail' > '{}'", outside_file.display()),
    ]);
    let wrapped_deny = wrap_std_command(deny_write_cmd, &profile, &ctx)
        .expect("wrap outside-workspace command with Seatbelt");
    assert!(wrapped_deny.applied);
    let deny_out = wrapped_deny
        .output()
        .expect("execute sandboxed write outside workspace");
    let deny_stderr = String::from_utf8_lossy(&deny_out.stderr);
    assert!(
        !deny_out.status.success(),
        "writing outside workspace MUST fail under macOS Seatbelt"
    );
    assert!(
        deny_stderr.contains("Operation not permitted"),
        "expected macOS kernel EPERM (`Operation not permitted`), got stderr: {deny_stderr}"
    );
    assert!(
        !outside_file.exists(),
        "outside file must NOT be created when blocked by Seatbelt"
    );

    // (c) Reading a sensitive denied path (~/.ssh/id_rsa) MUST be blocked by macOS kernel (EPERM).
    let canon_key = canonicalize_best_effort(&fake_key_path).unwrap();
    let mut deny_read_cmd = std::process::Command::new("/bin/cat");
    deny_read_cmd.arg(&canon_key);
    let wrapped_read = wrap_std_command(deny_read_cmd, &profile, &ctx)
        .expect("wrap sensitive-read command with Seatbelt");
    let read_out = wrapped_read
        .output()
        .expect("execute sandboxed read of denied path");
    let read_stderr = String::from_utf8_lossy(&read_out.stderr);
    assert!(
        !read_out.status.success(),
        "reading denied ~/.ssh key MUST fail under macOS Seatbelt"
    );
    assert!(
        read_stderr.contains("Operation not permitted"),
        "expected kernel EPERM reading ~/.ssh/id_rsa, got stderr: {read_stderr}"
    );
    assert!(read_out.stdout.is_empty());
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn live_macos_seatbelt_wrap_tokio_command_works() {
    let workspace = tempfile::tempdir().expect("create temp workspace");
    let profile = SecurityProfile::workspace_strict();
    let ctx = SandboxLaunchContext::new(workspace.path().to_path_buf());

    let inside_file = canonicalize_best_effort(&workspace.path().join("async-ok.txt")).unwrap();
    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.args([
        "-c",
        &format!("printf 'tokio-ok' > '{}'", inside_file.display()),
    ]);
    let wrapped = wrap_tokio_command(cmd, &profile, &ctx).expect("wrap tokio command");
    assert!(wrapped.applied);
    let out = wrapped.output().await.expect("run wrapped tokio command");
    assert!(
        out.status.success(),
        "wrapped tokio command failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(std::fs::read_to_string(&inside_file).unwrap(), "tokio-ok");
}

#[test]
fn allowlist_network_mode_fails_closed_under_enforce_and_warns_under_warn() {
    let ws = tempfile::tempdir().unwrap();
    let ctx = SandboxLaunchContext::new(ws.path().to_path_buf());

    let enforce_allowlist = SecurityProfile {
        id: "enforce-allowlist".to_owned(),
        name: "Enforce Allowlist".to_owned(),
        description: "Should fail closed until an OS egress proxy is configured".to_owned(),
        builtin: false,
        enforcement: SandboxEnforcement::Enforce,
        confine_writes_to_workspace: true,
        writable_paths: vec![],
        denied_read_paths: vec![],
        network_mode: NetworkMode::Allowlist,
        allowed_domains: vec!["crates.io".to_owned()],
        denied_domains: vec![],
        block_git_push: false,
        allowed_mcp_servers: None,
    };

    // 1. Profile validation fails closed with actionable guidance.
    let val = enforce_allowlist.validate();
    assert!(!val.valid);
    assert!(val
        .errors
        .iter()
        .any(|e| e.contains("networkMode `deny`") && e.contains("`warn`")));

    // 2. Both Seatbelt SBPL generator and Linux bwrap arg builder fail closed.
    let sbpl_err = generate_sbpl(&enforce_allowlist, &ctx).unwrap_err();
    assert!(matches!(
        sbpl_err,
        SandboxError::UnsupportedFeature { ref feature, .. } if feature == "network_allowlist"
    ));

    let bwrap_err = build_bwrap_args(&enforce_allowlist, &ctx, "/bin/true", &[], None).unwrap_err();
    assert!(matches!(
        bwrap_err,
        SandboxError::UnsupportedFeature { ref feature, .. } if feature == "network_allowlist"
    ));

    // 3. wrap_std_command fails closed even when filesystem confinement is off.
    let mut no_fs_enforce_allowlist = enforce_allowlist.clone();
    no_fs_enforce_allowlist.confine_writes_to_workspace = false;
    let wrap_err = wrap_std_command(
        std::process::Command::new("/bin/echo"),
        &no_fs_enforce_allowlist,
        &ctx,
    )
    .unwrap_err();
    assert!(matches!(
        wrap_err,
        SandboxError::UnsupportedFeature { ref feature, .. } if feature == "network_allowlist"
    ));

    // 4. preview_command surfaces blocked_reason clearly and never marks sandbox_applied.
    let preview = preview_command(&enforce_allowlist, ws.path(), "git", &["status".to_owned()])
        .expect("preview should return structured blocked preview");
    assert!(!preview.sandbox_applied);
    assert!(preview
        .blocked_reason
        .as_deref()
        .is_some_and(|r| r.contains("network_allowlist") && r.contains("networkMode `deny`")));

    // 5. Warn mode validates cleanly, emits advisory warning, and permits wrapping/preview.
    let mut warn_allowlist = enforce_allowlist.clone();
    warn_allowlist.enforcement = SandboxEnforcement::Warn;
    let warn_val = warn_allowlist.validate();
    assert!(warn_val.valid);
    assert!(warn_val
        .warnings
        .iter()
        .any(|w| w == ALLOWLIST_WARN_ADVISORY_WARNING));

    let warn_preview =
        preview_command(&warn_allowlist, ws.path(), "git", &["status".to_owned()]).unwrap();
    assert!(warn_preview.blocked_reason.is_none());
    assert!(warn_preview
        .warnings
        .iter()
        .any(|w| w == ALLOWLIST_WARN_ADVISORY_WARNING));

    let wrapped_warn = wrap_std_command(
        std::process::Command::new("/bin/echo"),
        &warn_allowlist,
        &ctx,
    )
    .unwrap();
    assert!(wrapped_warn
        .warnings
        .iter()
        .any(|w| w == ALLOWLIST_WARN_ADVISORY_WARNING));

    // 6. Settings validation rejects global enforcementOverride=enforce when a
    //    default or project profile uses networkMode=allowlist.
    let invalid_override_settings = SecurityProfilesSettings {
        default_profile: PRESET_WORKSPACE_NETWORK.to_owned(),
        enforcement_override: Some(SandboxEnforcement::Enforce),
        profiles: vec![warn_allowlist.clone()],
        project_profiles: std::collections::BTreeMap::from([(
            "/repos/payments".to_owned(),
            warn_allowlist.id.clone(),
        )]),
    };
    let settings_err = validate_security_profiles_settings(&invalid_override_settings).unwrap_err();
    assert!(settings_err.contains("allowlist") || settings_err.contains("local egress proxy"));

    // Allowing warn override keeps settings valid.
    let mut valid_warn_settings = invalid_override_settings;
    valid_warn_settings.enforcement_override = Some(SandboxEnforcement::Warn);
    assert!(validate_security_profiles_settings(&valid_warn_settings).is_ok());
}

#[cfg(unix)]
#[test]
fn clear_cloexec_for_child_checks_fcntl_errors_and_leaves_parent_cloexec() {
    use std::os::unix::process::CommandExt;

    // Invalid FD must fail cleanly instead of ignoring fcntl errors.
    let bad = unsafe { super::bwrap::clear_cloexec_for_child(-1) };
    assert!(bad.is_err());

    // Create a pipe and set FD_CLOEXEC on both ends in the parent.
    let mut fds = [0i32; 2];
    assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
    let read_fd = fds[0];
    let write_fd = fds[1];
    unsafe {
        assert!(libc::fcntl(read_fd, libc::F_SETFD, libc::FD_CLOEXEC) >= 0);
        assert!(libc::fcntl(write_fd, libc::F_SETFD, libc::FD_CLOEXEC) >= 0);
    }

    // Write a short marker and close write end so child gets EOF after reading.
    let payload = b"ok";
    assert_eq!(
        unsafe { libc::write(write_fd, payload.as_ptr().cast(), payload.len()) },
        payload.len() as isize
    );
    unsafe {
        libc::close(write_fd);
    }

    // Spawn a child whose pre_exec clears FD_CLOEXEC ONLY in the child.
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.args(["-c", &format!("cat <&{read_fd}")]);
    unsafe {
        cmd.pre_exec(move || super::bwrap::clear_cloexec_for_child(read_fd));
    }
    let out = cmd.output().expect("spawn child with pre_exec fd inheritance");
    assert!(out.status.success(), "child should read inherited fd");
    assert_eq!(out.stdout, payload);

    // Parent's FD MUST still have FD_CLOEXEC set!
    let parent_flags = unsafe { libc::fcntl(read_fd, libc::F_GETFD) };
    assert!(parent_flags >= 0);
    assert_ne!(
        parent_flags & libc::FD_CLOEXEC,
        0,
        "parent fd must retain FD_CLOEXEC after child pre_exec"
    );

    unsafe {
        libc::close(read_fd);
    }
}

#[cfg(target_os = "linux")]
#[test]
fn linux_seccomp_pipe_guard_keeps_cloexec_in_parent_and_closes_cleanly() {
    let bpf = super::bwrap::build_seccomp_bpf_for_arch(SeccompArch::X86_64);
    let mut guard = super::bwrap::SeccompPipeGuard::from_bpf(&bpf).unwrap();
    let fd = guard.read_fd().expect("read_fd should be open before close");
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    assert!(flags >= 0);
    assert_ne!(
        flags & libc::FD_CLOEXEC,
        0,
        "SeccompPipeGuard must keep FD_CLOEXEC set in parent process"
    );
    guard.close();
    assert!(guard.read_fd().is_none());
    // Double-close must be a safe no-op.
    guard.close();
}
