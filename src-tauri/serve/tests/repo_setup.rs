use std::collections::BTreeSet;
use std::fs;

use raccoon_lib::repo_setup::{
    apply_setup_files, copy_setup_prompt, format_markdown, inspect_with_options, save_env_secret,
    CheckKind, CheckTone, ProbeOptions, SetupCheck, StepStatus,
};
use tempfile::TempDir;

fn test_options() -> ProbeOptions {
    ProbeOptions {
        check_gh_cli: false,
        gh_installed_override: Some(true),
        gh_authenticated_override: Some(true),
        github_repo_override: Some("acme/webapp".into()),
        linear_connected: Some(true),
        jira_connected: Some(false),
        extra_env_keys: BTreeSet::new(),
        read_process_env: false,
    }
}

#[test]
fn probes_node_pnpm_repo_with_missing_env_secret_and_synthesizes_agents_md_diff() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::write(
        root.join("package.json"),
        r#"{
          "name": "webapp",
          "scripts": {
            "dev": "vite",
            "test": "vitest run",
            "seed": "tsx prisma/seed.ts"
          },
          "devDependencies": { "vitest": "^4.0.0" }
        }"#,
    )
    .unwrap();
    fs::write(root.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n").unwrap();
    fs::write(
        root.join(".env.example"),
        "PORT=3000\nSTRIPE_SECRET_KEY=sk_test_your_key_here\nRESEND_API_KEY=\n",
    )
    .unwrap();
    fs::write(
        root.join(".env.local"),
        "RESEND_API_KEY=re_live_do_not_expose_this_value\n",
    )
    .unwrap();
    fs::write(root.join("AGENTS.md"), "# Webapp\n\nFollow the style guide.\n").unwrap();

    let report = inspect_with_options(root, &test_options());

    assert!(report.github.connected);
    assert_eq!(report.github.repo.as_deref(), Some("acme/webapp"));
    assert!(report.work_source.connected);
    assert!(report.work_source.sources.iter().any(|s| s == "Linear"));
    assert!(report.work_source.sources.iter().any(|s| s == "GitHub Issues"));

    let start = report.checks.iter().find(|c| c.kind == CheckKind::StartApp).expect("start check");
    assert_eq!(start.label, "Start the app");
    assert_eq!(start.detail, "pnpm dev");
    assert_eq!(start.status, "Works");
    assert_eq!(start.tone, CheckTone::Done);

    let tests = report.checks.iter().find(|c| c.kind == CheckKind::RunTests).expect("test check");
    assert_eq!(tests.label, "Run the tests");
    assert_eq!(tests.detail, "pnpm vitest run");
    assert_eq!(tests.status, "Works");

    let sign_in = report.checks.iter().find(|c| c.kind == CheckKind::SignIn).expect("sign in check");
    assert_eq!(sign_in.label, "Sign in");
    assert_eq!(sign_in.detail, "demo account");

    let secrets: Vec<&SetupCheck> = report.checks.iter().filter(|c| c.kind == CheckKind::Secret).collect();
    assert_eq!(secrets.len(), 1);
    assert_eq!(secrets[0].label, "Stripe");
    assert_eq!(secrets[0].env_key.as_deref(), Some("STRIPE_SECRET_KEY"));
    assert_eq!(secrets[0].status, "Needs a test key");
    assert_eq!(secrets[0].note.as_deref(), Some("You can add this later"));
    assert_eq!(secrets[0].tone, CheckTone::Attention);
    assert_eq!(report.missing_secrets_count, 1);

    let serialized = serde_json::to_string(&report).unwrap();
    assert!(!serialized.contains("re_live_do_not_expose_this_value"));

    assert_eq!(
        report.lead,
        "Agents can run and test this project. One check still needs a key."
    );
    assert_eq!(report.steps.len(), 4);
    assert_eq!(report.steps[0].state, StepStatus::Done);
    assert_eq!(report.steps[1].state, StepStatus::Done);
    assert_eq!(report.steps[2].state, StepStatus::Now);
    assert_eq!(report.steps[3].state, StepStatus::Later);

    assert!(report.agents_md_section.contains("## How to run and verify"));
    assert!(report.agents_md_section.contains("`pnpm dev`"));
    assert!(report.agents_md_section.contains("`pnpm vitest run`"));
    assert!(report.agents_md_diff.contains("+++ b/AGENTS.md"));
    assert!(report.agents_md_diff.contains("+## How to run and verify"));
    assert!(report.verify_json.contains("\"startCommand\": \"pnpm dev\""));
    assert!(report.verify_json_diff.contains("+++ b/.terminalx/verify.json"));
}

#[test]
fn probes_rust_repo_and_reads_verify_json_passed_count() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::write(
        root.join("Cargo.toml"),
        "[package]\nname = \"engine\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();
    fs::create_dir_all(root.join(".terminalx")).unwrap();
    fs::write(
        root.join(".terminalx/verify.json"),
        r#"{"lastTestPassedCount": 148}"#,
    )
    .unwrap();

    let report = inspect_with_options(root, &test_options());

    let start = report.checks.iter().find(|c| c.kind == CheckKind::StartApp).expect("start check");
    assert_eq!(start.detail, "cargo run");
    let tests = report.checks.iter().find(|c| c.kind == CheckKind::RunTests).expect("test check");
    assert_eq!(tests.detail, "cargo test");
    assert_eq!(tests.status, "148 passed");
    assert_eq!(tests.passed_count, Some(148));
    assert_eq!(report.missing_secrets_count, 0);
    assert_eq!(
        report.lead,
        "Agents can run and test this project. Everything is ready for a first task."
    );
}

#[test]
fn formats_markdown_status_and_setup_prompt_for_agents() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::write(
        root.join("package.json"),
        r#"{"name": "billing", "scripts": {"dev": "next dev", "test": "vitest run"}}"#,
    )
    .unwrap();
    fs::write(root.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n").unwrap();
    fs::write(root.join(".env.example"), "STRIPE_SECRET_KEY=\n").unwrap();

    let report = inspect_with_options(root, &test_options());
    let md = format_markdown(&report);
    assert!(md.starts_with("# Set up "));
    assert!(md.contains("Connect GitHub"));
    assert!(md.contains("acme/webapp"));
    assert!(md.contains("`pnpm dev`"));
    assert!(md.contains("`pnpm vitest run`"));
    assert!(md.contains("STRIPE_SECRET_KEY"));
    assert!(md.contains("Needs a test key"));
    assert!(md.contains("## How to run and verify"));

    let prompt = copy_setup_prompt(&report);
    assert!(prompt.contains("AGENTS.md"));
    assert!(prompt.contains("pnpm dev"));
    assert!(prompt.contains("pnpm vitest run"));
    assert!(prompt.contains("STRIPE_SECRET_KEY"));
}

#[test]
fn saves_env_secret_to_env_local_without_leaking_value_and_updates_status() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::write(
        root.join("package.json"),
        r#"{"name": "shop", "scripts": {"dev": "vite", "test": "vitest run"}}"#,
    )
    .unwrap();
    fs::write(root.join(".env.example"), "STRIPE_SECRET_KEY=\n").unwrap();

    assert!(save_env_secret(root, "bad-key!", "val").is_err());
    assert!(save_env_secret(root, "STRIPE_SECRET_KEY", "   ").is_err());

    save_env_secret(root, "STRIPE_SECRET_KEY", "sk_test_example_12345").unwrap();
    let env_local = fs::read_to_string(root.join(".env.local")).unwrap();
    assert!(env_local.contains("STRIPE_SECRET_KEY=sk_test_example_12345"));

    let refreshed = inspect_with_options(root, &test_options());
    assert_eq!(refreshed.missing_secrets_count, 0);
    let serialized = serde_json::to_string(&refreshed).unwrap();
    assert!(!serialized.contains("sk_test_example_12345"));
}

#[test]
fn applies_agents_md_section_idempotently_and_replaces_existing_section() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::write(
        root.join("package.json"),
        r#"{"name": "docs", "scripts": {"dev": "vite", "test": "vitest run"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("AGENTS.md"),
        "# Docs\n\n## How to run and verify\n\n- Old line\n\n## Rules\n\nKeep it plain.\n",
    )
    .unwrap();

    let applied = apply_setup_files(root, true).unwrap();
    assert!(applied.written_paths.iter().any(|p| p.ends_with("AGENTS.md")));
    assert!(applied.written_paths.iter().any(|p| p.ends_with(".terminalx/verify.json")));

    let contents = fs::read_to_string(root.join("AGENTS.md")).unwrap();
    assert!(contents.contains("## How to run and verify"));
    assert!(!contents.contains("- Old line"));
    assert!(contents.contains("## Rules\n\nKeep it plain."));
    assert!(root.join(".terminalx/verify.json").exists());
}

#[test]
fn save_env_secret_and_apply_reject_symlinks_hijack_keys_null_bytes_and_unignored_git_env_local() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();

    // Forbidden loader/shell hijack keys and null bytes are refused.
    assert!(save_env_secret(root, "LD_PRELOAD", "/tmp/evil.so").is_err());
    assert!(save_env_secret(root, "DYLD_INSERT_LIBRARIES", "/tmp/evil.dylib").is_err());
    assert!(save_env_secret(root, "PATH", "/tmp/bin").is_err());
    assert!(save_env_secret(root, "NODE_OPTIONS", "--require=/tmp/x.js").is_err());
    assert!(save_env_secret(root, "STRIPE_SECRET_KEY", "sk_test_\0bad").is_err());

    // Symlink targets are refused for .env.local, AGENTS.md, and .terminalx.
    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let outside = dir.path().join("outside-target");
        fs::write(&outside, "untouched").unwrap();
        symlink(&outside, root.join(".env.local")).unwrap();
        assert!(save_env_secret(root, "STRIPE_SECRET_KEY", "sk_test_123").is_err());
        assert_eq!(fs::read_to_string(&outside).unwrap(), "untouched");
        fs::remove_file(root.join(".env.local")).unwrap();

        // Pre-existing world-readable .env.local is tightened to 0o600 on save.
        fs::write(root.join(".env.local"), "EXISTING=1\n").unwrap();
        fs::set_permissions(root.join(".env.local"), fs::Permissions::from_mode(0o644)).unwrap();
        save_env_secret(root, "STRIPE_SECRET_KEY", "sk_test_123").unwrap();
        let mode = fs::metadata(root.join(".env.local")).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "expected .env.local mode 0600, got {:o}", mode);

        symlink(&outside, root.join(".terminalx")).unwrap();
        assert!(apply_setup_files(root, true).is_err());
        fs::remove_file(root.join(".terminalx")).unwrap();
    }

    // In a git repo, writing .env.local is refused unless .env.local is gitignored.
    let git_dir = TempDir::new().unwrap();
    let git_root = git_dir.path();
    let status = std::process::Command::new("git")
        .arg("init")
        .arg("-q")
        .current_dir(git_root)
        .status()
        .unwrap();
    assert!(status.success());
    assert!(
        save_env_secret(git_root, "STRIPE_SECRET_KEY", "sk_test_unignored").is_err(),
        "must refuse writing .env.local when not gitignored"
    );
    fs::write(git_root.join(".gitignore"), ".env.local\n").unwrap();
    save_env_secret(git_root, "STRIPE_SECRET_KEY", "sk_test_ignored").unwrap();
    assert!(fs::read_to_string(git_root.join(".env.local"))
        .unwrap()
        .contains("STRIPE_SECRET_KEY=sk_test_ignored"));
}
