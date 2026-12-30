//! Headless integration tests for GitHub GraphQL `createCommitOnBranch`
//! verified commits (`raccoon_lib::github::api_commit`).

use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Mutex;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use raccoon_lib::github::api_commit::{
    build_create_commit_request, collect_file_changes, publish_local_commit_with,
    publish_verified_commit_with, validate_repo_path, ApiCommitError, CommitLimits,
    CommitMessage, CommitSource, FileAddition, FileChanges, FileDeletion, GraphqlRequest,
    GraphqlTransport, HttpGraphqlTransport, PushOptions, TransportFailure, VerifiedCommitRequest,
};
use serde_json::{json, Value};
use tempfile::TempDir;

struct MockTransport {
    requests: Mutex<Vec<GraphqlRequest>>,
    reply: Mutex<Option<Result<Value, TransportFailure>>>,
}

impl MockTransport {
    fn returning_ok(value: Value) -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
            reply: Mutex::new(Some(Ok(value))),
        }
    }

    fn returning_err(failure: TransportFailure) -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
            reply: Mutex::new(Some(Err(failure))),
        }
    }

    fn captured(&self) -> Vec<GraphqlRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl GraphqlTransport for MockTransport {
    fn execute(&self, request: &GraphqlRequest) -> Result<Value, TransportFailure> {
        self.requests.lock().unwrap().push(request.clone());
        self.reply
            .lock()
            .unwrap()
            .take()
            .unwrap_or_else(|| {
                Err(TransportFailure {
                    status: Some(500),
                    message: "no mock reply configured".into(),
                })
            })
    }
}

fn git_ok(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(cwd)
        .env("GIT_AUTHOR_NAME", "Test User")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test User")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .args(args)
        .output()
        .expect("git must execute in test repo");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_temp_repo() -> (TempDir, String) {
    let dir = TempDir::new().unwrap();
    git_ok(dir.path(), &["init", "-b", "main"]);
    fs::write(dir.path().join("keep.txt"), "unchanged\n").unwrap();
    fs::write(dir.path().join("edit.txt"), "before\n").unwrap();
    fs::write(dir.path().join("delete.txt"), "to remove\n").unwrap();
    fs::write(
        dir.path().join("rename_me.txt"),
        "alpha line 1\nalpha line 2\nalpha line 3\n",
    )
    .unwrap();
    git_ok(dir.path(), &["add", "."]);
    git_ok(dir.path(), &["commit", "-m", "Initial commit"]);
    let base_oid = git_ok(dir.path(), &["rev-parse", "HEAD"]);
    (dir, base_oid)
}

#[test]
fn collects_additions_edits_renames_and_deletions_from_commit() {
    let (dir, base_oid) = init_temp_repo();

    fs::create_dir_all(dir.path().join("added")).unwrap();
    fs::write(dir.path().join("added/new.txt"), "brand new\n").unwrap();
    fs::write(dir.path().join("edit.txt"), "after\n").unwrap();
    fs::remove_file(dir.path().join("delete.txt")).unwrap();
    fs::create_dir_all(dir.path().join("renamed")).unwrap();
    fs::remove_file(dir.path().join("rename_me.txt")).unwrap();
    fs::write(
        dir.path().join("renamed/moved.txt"),
        "alpha line 1\nalpha line 2\nalpha line 3\nextra\n",
    )
    .unwrap();

    git_ok(dir.path(), &["add", "-A"]);
    git_ok(dir.path(), &["commit", "-m", "Update files"]);
    let head_oid = git_ok(dir.path(), &["rev-parse", "HEAD"]);

    let changes = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::Commit(head_oid),
        &CommitLimits::default(),
    )
    .unwrap();

    let addition_paths: Vec<&str> = changes.additions.iter().map(|a| a.path.as_str()).collect();
    assert_eq!(addition_paths, vec!["added/new.txt", "edit.txt", "renamed/moved.txt"]);
    assert_eq!(BASE64.decode(&changes.additions[0].contents).unwrap(), b"brand new\n");
    assert_eq!(BASE64.decode(&changes.additions[1].contents).unwrap(), b"after\n");
    assert_eq!(
        BASE64.decode(&changes.additions[2].contents).unwrap(),
        b"alpha line 1\nalpha line 2\nalpha line 3\nextra\n"
    );

    let deletion_paths: Vec<&str> = changes.deletions.iter().map(|d| d.path.as_str()).collect();
    assert_eq!(deletion_paths, vec!["delete.txt", "rename_me.txt"]);
}

#[test]
fn collects_working_tree_changes_including_untracked_and_respecting_gitignore() {
    let (dir, base_oid) = init_temp_repo();

    fs::write(dir.path().join(".gitignore"), "*.log\n").unwrap();
    fs::write(dir.path().join("ignored.log"), "do not commit\n").unwrap();
    fs::write(dir.path().join("edit.txt"), "working edit\n").unwrap();
    fs::remove_file(dir.path().join("delete.txt")).unwrap();
    fs::create_dir_all(dir.path().join("notes")).unwrap();
    fs::write(dir.path().join("notes/todo.txt"), "untracked file\n").unwrap();

    let changes = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::WorkingTree,
        &CommitLimits::default(),
    )
    .unwrap();

    let addition_paths: Vec<&str> = changes.additions.iter().map(|a| a.path.as_str()).collect();
    assert_eq!(addition_paths, vec![".gitignore", "edit.txt", "notes/todo.txt"]);
    assert_eq!(BASE64.decode(&changes.additions[2].contents).unwrap(), b"untracked file\n");

    let deletion_paths: Vec<&str> = changes.deletions.iter().map(|d| d.path.as_str()).collect();
    assert_eq!(deletion_paths, vec!["delete.txt"]);
}

#[test]
fn rejects_unsafe_paths_in_validator_and_request_builder() {
    for bad in [
        "",
        ".",
        "..",
        "../secret.txt",
        "src/../secret.txt",
        "./src/main.rs",
        ".git",
        ".git/config",
        "sub/.git/HEAD",
        ".GIT/hooks/pre-commit",
        "/etc/passwd",
        "src\\main.rs",
        "src//main.rs",
        "dir/",
        "bad\0path",
        "bad\npath",
    ] {
        let err = validate_repo_path(bad).unwrap_err();
        assert!(
            matches!(err, ApiCommitError::UnsafePath { .. }),
            "expected UnsafePath for {bad:?}, got {err:?}"
        );
    }

    let request = VerifiedCommitRequest {
        host: "github.com".into(),
        repository: "acme/app".into(),
        branch: "feature/test".into(),
        expected_head_oid: "0123456789abcdef0123456789abcdef01234567".into(),
        message: CommitMessage { headline: "Unsafe path test".into(), body: None },
        file_changes: FileChanges {
            additions: vec![FileAddition { path: ".git/config".into(), contents: BASE64.encode("x") }],
            deletions: vec![],
        },
    };
    assert!(matches!(
        build_create_commit_request(&request).unwrap_err(),
        ApiCommitError::UnsafePath { .. }
    ));

    let bad_deletion = VerifiedCommitRequest {
        file_changes: FileChanges {
            additions: vec![],
            deletions: vec![FileDeletion { path: "../outside.txt".into() }],
        },
        ..request
    };
    assert!(matches!(
        build_create_commit_request(&bad_deletion).unwrap_err(),
        ApiCommitError::UnsafePath { .. }
    ));
}

#[cfg(unix)]
#[test]
fn rejects_symlinks_in_working_tree_and_commits() {
    use std::os::unix::fs::symlink;

    let (dir, base_oid) = init_temp_repo();
    symlink("keep.txt", dir.path().join("link.txt")).unwrap();

    let wt_err = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::WorkingTree,
        &CommitLimits::default(),
    )
    .unwrap_err();
    assert!(matches!(wt_err, ApiCommitError::UnsupportedFileType { .. }), "{wt_err:?}");

    git_ok(dir.path(), &["add", "link.txt"]);
    git_ok(dir.path(), &["commit", "-m", "Add symlink"]);
    let head_oid = git_ok(dir.path(), &["rev-parse", "HEAD"]);

    let commit_err = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::Commit(head_oid),
        &CommitLimits::default(),
    )
    .unwrap_err();
    assert!(matches!(commit_err, ApiCommitError::UnsupportedFileType { .. }), "{commit_err:?}");
}

#[test]
fn rejects_oversized_files_total_size_and_disallowed_binary_blobs() {
    let (dir, base_oid) = init_temp_repo();
    fs::write(dir.path().join("big.txt"), vec![b'a'; 128]).unwrap();

    let single_err = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::WorkingTree,
        &CommitLimits { max_file_bytes: 64, ..Default::default() },
    )
    .unwrap_err();
    assert!(
        matches!(single_err, ApiCommitError::FileTooLarge { size: 128, limit: 64, .. }),
        "{single_err:?}"
    );

    fs::remove_file(dir.path().join("big.txt")).unwrap();
    fs::write(dir.path().join("part1.txt"), vec![b'a'; 40]).unwrap();
    fs::write(dir.path().join("part2.txt"), vec![b'b'; 40]).unwrap();

    let total_err = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::WorkingTree,
        &CommitLimits { max_file_bytes: 64, max_total_bytes: 60, ..Default::default() },
    )
    .unwrap_err();
    assert!(
        matches!(total_err, ApiCommitError::TotalSizeExceeded { limit: 60, .. }),
        "{total_err:?}"
    );

    fs::remove_file(dir.path().join("part1.txt")).unwrap();
    fs::remove_file(dir.path().join("part2.txt")).unwrap();
    let binary_bytes = vec![0x89, b'P', b'N', b'G', 0x00, 0x01, 0x02, 0x03];
    fs::write(dir.path().join("icon.bin"), &binary_bytes).unwrap();

    let disallowed_err = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::WorkingTree,
        &CommitLimits { reject_binary: true, ..Default::default() },
    )
    .unwrap_err();
    assert!(
        matches!(disallowed_err, ApiCommitError::BinaryFileDisallowed { .. }),
        "{disallowed_err:?}"
    );

    let allowed = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::WorkingTree,
        &CommitLimits::default(),
    )
    .unwrap();
    assert_eq!(allowed.additions.len(), 1);
    assert_eq!(BASE64.decode(&allowed.additions[0].contents).unwrap(), binary_bytes);
}

#[test]
fn rejects_empty_diff_cleanly() {
    let (dir, base_oid) = init_temp_repo();
    let err = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::Commit(base_oid.clone()),
        &CommitLimits::default(),
    )
    .unwrap_err();
    assert!(matches!(err, ApiCommitError::NoChanges), "{err:?}");
}

#[test]
fn builds_graphql_payload_and_parses_verified_commit_response() {
    let transport = MockTransport::returning_ok(json!({
        "data": {
            "createCommitOnBranch": {
                "commit": {
                    "oid": "fedcba9876543210fedcba9876543210fedcba98",
                    "url": "https://github.com/acme/widgets/commit/fedcba9876543210fedcba9876543210fedcba98"
                }
            }
        }
    }));

    let request = VerifiedCommitRequest {
        host: "github.com".into(),
        repository: "acme/widgets".into(),
        branch: "refs/heads/feature/api-signing".into(),
        expected_head_oid: "0123456789abcdef0123456789abcdef01234567".into(),
        message: CommitMessage {
            headline: "Publish verified commit".into(),
            body: Some("Created from unattended cloud run.".into()),
        },
        file_changes: FileChanges {
            additions: vec![FileAddition {
                path: "src/lib.rs".into(),
                contents: BASE64.encode("pub fn ok() {}\n"),
            }],
            deletions: vec![FileDeletion { path: "old.txt".into() }],
        },
    };

    let published = publish_verified_commit_with(&request, &transport).unwrap();
    assert_eq!(published.oid, "fedcba9876543210fedcba9876543210fedcba98");
    assert_eq!(
        published.url,
        "https://github.com/acme/widgets/commit/fedcba9876543210fedcba9876543210fedcba98"
    );

    let captured = transport.captured();
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0].host, "github.com");
    let query = captured[0].payload["query"].as_str().unwrap();
    assert!(query.contains("createCommitOnBranch"));
    assert!(query.contains("oid"));
    assert!(query.contains("url"));

    let input = &captured[0].payload["variables"]["input"];
    assert_eq!(input["branch"]["repositoryNameWithOwner"], "acme/widgets");
    assert_eq!(input["branch"]["branchName"], "feature/api-signing");
    assert_eq!(input["expectedHeadOid"], "0123456789abcdef0123456789abcdef01234567");
    assert_eq!(input["message"]["headline"], "Publish verified commit");
    assert_eq!(input["message"]["body"], "Created from unattended cloud run.");
    assert_eq!(input["fileChanges"]["additions"][0]["path"], "src/lib.rs");
    assert_eq!(
        input["fileChanges"]["additions"][0]["contents"],
        BASE64.encode("pub fn ok() {}\n")
    );
    assert_eq!(input["fileChanges"]["deletions"][0]["path"], "old.txt");
}

#[test]
fn handles_expected_head_oid_conflict_and_auth_and_not_found_errors() {
    let base_request = VerifiedCommitRequest {
        host: "github.com".into(),
        repository: "acme/widgets".into(),
        branch: "feature/work".into(),
        expected_head_oid: "0123456789abcdef0123456789abcdef01234567".into(),
        message: CommitMessage { headline: "Fix bug".into(), body: None },
        file_changes: FileChanges {
            additions: vec![FileAddition { path: "a.txt".into(), contents: BASE64.encode("hi") }],
            deletions: vec![],
        },
    };

    let conflict_transport = MockTransport::returning_ok(json!({
        "errors": [{
            "type": "UNPROCESSABLE",
            "message": "Expected branch to point to \"0123456789abcdef0123456789abcdef01234567\" but was \"9999999999999999999999999999999999999999\"."
        }]
    }));
    let conflict_err = publish_verified_commit_with(&base_request, &conflict_transport).unwrap_err();
    assert!(matches!(conflict_err, ApiCommitError::NonFastForward { .. }), "{conflict_err:?}");
    let rendered = conflict_err.to_string();
    assert!(rendered.contains("rebase") || rendered.contains("merge"), "{rendered}");
    assert!(rendered.contains("instead of force-pushing"), "{rendered}");

    let auth_transport = MockTransport::returning_err(TransportFailure {
        status: Some(403),
        message: "Resource not accessible by integration".into(),
    });
    let auth_err = publish_verified_commit_with(&base_request, &auth_transport).unwrap_err();
    assert!(matches!(auth_err, ApiCommitError::Unauthorized { .. }), "{auth_err:?}");

    let missing_transport = MockTransport::returning_ok(json!({
        "errors": [{
            "type": "NOT_FOUND",
            "message": "No ref found for refs/heads/feature/work"
        }]
    }));
    let missing_err = publish_verified_commit_with(&base_request, &missing_transport).unwrap_err();
    assert!(matches!(missing_err, ApiCommitError::NotFound { .. }), "{missing_err:?}");
}

#[test]
fn redacts_tokens_and_secrets_from_formatted_errors() {
    let classic = "ghp_0123456789abcdefghijklmnopqrstuvwxyzABCD";
    let fine_grained = "github_pat_11ABCDEFG0123456789_abcdefghijklmnopQRSTUV";
    let app_token = "ghs_1234567890abcdefghijklmnopqrstuvwxyzABCD";
    let bearer_secret = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload.signature";
    let url_secret = "super_secret_url_password_999";

    let request = VerifiedCommitRequest {
        host: "github.com".into(),
        repository: "acme/widgets".into(),
        branch: "main".into(),
        expected_head_oid: "0123456789abcdef0123456789abcdef01234567".into(),
        message: CommitMessage { headline: "Check redaction".into(), body: None },
        file_changes: FileChanges {
            additions: vec![FileAddition { path: "a.txt".into(), contents: BASE64.encode("ok") }],
            deletions: vec![],
        },
    };

    let leaky_transport = MockTransport::returning_err(TransportFailure {
        status: Some(401),
        message: format!(
            "Bad credentials for {classic}, {fine_grained}, {app_token}, Authorization: Bearer {bearer_secret}, https://x-access-token:{url_secret}@github.com/acme/widgets.git"
        ),
    });
    let err = publish_verified_commit_with(&request, &leaky_transport).unwrap_err();
    let display = err.to_string();
    let debug = format!("{err:?}");
    for secret in [classic, fine_grained, app_token, bearer_secret, url_secret] {
        assert!(!display.contains(secret), "secret leaked in Display: {display}");
        assert!(!debug.contains(secret), "secret leaked in Debug: {debug}");
    }
    assert!(display.contains("[REDACTED]"), "{display}");

    let leaky_graphql = MockTransport::returning_ok(json!({
        "errors": [{
            "message": format!("GraphQL failure with token {app_token} and Bearer {bearer_secret}")
        }]
    }));
    let gql_err = publish_verified_commit_with(&request, &leaky_graphql).unwrap_err();
    let gql_display = gql_err.to_string();
    assert!(!gql_display.contains(app_token), "{gql_display}");
    assert!(!gql_display.contains(bearer_secret), "{gql_display}");
}

#[test]
fn publish_local_commit_refuses_diverged_history_before_calling_transport() {
    let (dir, base_oid) = init_temp_repo();

    git_ok(dir.path(), &["checkout", "-b", "work"]);
    fs::write(dir.path().join("edit.txt"), "local work\n").unwrap();
    git_ok(dir.path(), &["add", "edit.txt"]);
    git_ok(dir.path(), &["commit", "-m", "Local work"]);
    let local_oid = git_ok(dir.path(), &["rev-parse", "HEAD"]);

    git_ok(dir.path(), &["checkout", "-b", "remote-moved", &base_oid]);
    fs::write(dir.path().join("keep.txt"), "remote change\n").unwrap();
    git_ok(dir.path(), &["add", "keep.txt"]);
    git_ok(dir.path(), &["commit", "-m", "Remote moved"]);
    let moved_remote_oid = git_ok(dir.path(), &["rev-parse", "HEAD"]);

    git_ok(dir.path(), &["checkout", "work"]);

    let transport = MockTransport::returning_ok(json!({}));
    let err = publish_local_commit_with(
        dir.path(),
        "https://github.com/acme/widgets.git",
        "work",
        &local_oid,
        &moved_remote_oid,
        &CommitLimits::default(),
        &transport,
    )
    .unwrap_err();

    assert!(matches!(err, ApiCommitError::NonFastForward { .. }), "{err:?}");
    assert!(transport.captured().is_empty(), "must not call GraphQL transport on diverged history");
}

#[test]
fn push_options_defaults_sign_via_github_api_to_false() {
    assert!(!PushOptions::default().sign_via_github_api);
    let from_empty: PushOptions = serde_json::from_str("{}").unwrap();
    assert!(!from_empty.sign_via_github_api);
    let opted_in: PushOptions = serde_json::from_str(r#"{"signViaGithubApi":true}"#).unwrap();
    assert!(opted_in.sign_via_github_api);
}

#[test]
fn publish_local_commit_extracts_message_and_publishes_verified_commit() {
    let (dir, base_oid) = init_temp_repo();

    fs::write(dir.path().join("edit.txt"), "verified update\n").unwrap();
    fs::remove_file(dir.path().join("delete.txt")).unwrap();
    git_ok(dir.path(), &["add", "-A"]);
    git_ok(
        dir.path(),
        &["commit", "-m", "Add signed update\n\nDetailed commit body.\nSecond line."],
    );
    let local_oid = git_ok(dir.path(), &["rev-parse", "HEAD"]);

    let transport = MockTransport::returning_ok(json!({
        "data": {
            "createCommitOnBranch": {
                "commit": {
                    "oid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "url": "https://github.com/acme/widgets/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                }
            }
        }
    }));

    let published = publish_local_commit_with(
        dir.path(),
        "https://github.com/acme/widgets.git",
        "feature/cloud-run",
        &local_oid,
        &base_oid,
        &CommitLimits::default(),
        &transport,
    )
    .unwrap();

    assert_eq!(published.oid, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert_eq!(
        published.url,
        "https://github.com/acme/widgets/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    );

    let captured = transport.captured();
    assert_eq!(captured.len(), 1);
    let input = &captured[0].payload["variables"]["input"];
    assert_eq!(input["branch"]["repositoryNameWithOwner"], "acme/widgets");
    assert_eq!(input["branch"]["branchName"], "feature/cloud-run");
    assert_eq!(input["expectedHeadOid"], base_oid);
    assert_eq!(input["message"]["headline"], "Add signed update");
    assert_eq!(input["message"]["body"], "Detailed commit body.\nSecond line.");
    assert_eq!(input["fileChanges"]["additions"][0]["path"], "edit.txt");
    assert_eq!(
        BASE64
            .decode(input["fileChanges"]["additions"][0]["contents"].as_str().unwrap())
            .unwrap(),
        b"verified update\n"
    );
    assert_eq!(input["fileChanges"]["deletions"][0]["path"], "delete.txt");
}

#[test]
fn parses_full_commit_messages_and_enforces_count_and_binary_limits() {
    let single = CommitMessage::from_full_message("Only headline\n").unwrap();
    assert_eq!(single.headline, "Only headline");
    assert_eq!(single.body, None);

    let full = CommitMessage::from_full_message("Headline\n\nBody paragraph.\n").unwrap();
    assert_eq!(full.headline, "Headline");
    assert_eq!(full.body.as_deref(), Some("Body paragraph."));

    assert!(CommitMessage::from_full_message("   \n\n").is_err());

    let (dir, base_oid) = init_temp_repo();
    fs::write(dir.path().join("f1.txt"), "1").unwrap();
    fs::write(dir.path().join("f2.txt"), "2").unwrap();
    let count_err = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::WorkingTree,
        &CommitLimits { max_files: 1, ..Default::default() },
    )
    .unwrap_err();
    assert!(matches!(count_err, ApiCommitError::TooManyFiles { count: 2, limit: 1 }), "{count_err:?}");

    fs::remove_file(dir.path().join("f1.txt")).unwrap();
    fs::remove_file(dir.path().join("f2.txt")).unwrap();
    let mut big_bin = vec![0u8; 64];
    big_bin[0] = 0x89;
    fs::write(dir.path().join("large.bin"), &big_bin).unwrap();
    let bin_size_err = collect_file_changes(
        dir.path(),
        &base_oid,
        &CommitSource::WorkingTree,
        &CommitLimits {
            max_file_bytes: 1024,
            max_binary_file_bytes: Some(32),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(
        matches!(bin_size_err, ApiCommitError::FileTooLarge { size: 64, limit: 32, .. }),
        "{bin_size_err:?}"
    );

    let secret = "ghp_debugRedactionToken0123456789ABCDEF";
    let http = HttpGraphqlTransport::new(secret);
    let debug = format!("{http:?}");
    assert!(!debug.contains(secret), "{debug}");
    assert!(debug.contains("[REDACTED]"), "{debug}");
}
