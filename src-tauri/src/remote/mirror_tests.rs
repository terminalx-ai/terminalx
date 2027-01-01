use std::process::Command;
use std::sync::Arc;

use serde_json::{json, Value};

use super::*;
use crate::pty::Terminals;
use crate::remote::protocol::{Authority, PROTOCOL};
use crate::remote::server::{Peer, WorkspaceRpc};
use crate::sink::BroadcastSink;

struct Fixture {
    _dir: tempfile::TempDir,
    root: PathBuf,
    rpc: Arc<WorkspaceRpc>,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let root = crate::paths::canonicalize(dir.path()).unwrap().join("workspace");
    std::fs::create_dir(&root).unwrap();
    let rpc = WorkspaceRpc::new(&root, 1, Arc::new(BroadcastSink::new(64)), Arc::new(Terminals::new()), None).unwrap();
    listed(&rpc);
    Fixture { _dir: dir, root, rpc }
}

/// Who the API lists, as it does before any client connects: the manager and
/// one viewer, the people `peer` connects as.
fn listed(rpc: &WorkspaceRpc) {
    rpc.set_collaboration(Some(
        serde_json::from_value(json!({ "v": 1, "members": [{ "userId": "admin", "role": "manager" }, { "userId": "viewer", "role": "viewer" }] })).unwrap(),
    ));
}

fn person_for(authority: Authority) -> Option<String> {
    Some(if authority == Authority::Manage { "admin" } else { "viewer" }.into())
}

fn git(cwd: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn write(root: &Path, path: &str, content: &str) {
    let file = root.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, content).unwrap();
}

/// A repository at `dir` with one commit holding everything written so far.
fn repository(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-q"]);
    write(dir, "README.md", "hello\n");
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-qm", "init"]);
}

async fn call(rpc: &Arc<WorkspaceRpc>, peer: &Arc<Peer>, method: &str, params: Value) -> Result<Value, String> {
    let response = rpc.handle(peer, &json!({ "id": "1", "method": method, "params": params })).await;
    if response["ok"] == true {
        Ok(response["result"].clone())
    } else {
        Err(response["error"]["code"].as_str().unwrap().to_string())
    }
}

async fn peer(rpc: &Arc<WorkspaceRpc>, authority: Authority, want: &[&str]) -> Arc<Peer> {
    let (peer, _events) = Peer::for_user("device-a".into(), authority, person_for(authority));
    call(rpc, &peer, "rpc.hello", json!({ "protocol": PROTOCOL, "want": want })).await.unwrap();
    peer
}

fn paths(manifest: &Value) -> Vec<String> {
    manifest["entries"].as_array().unwrap().iter().map(|entry| entry["path"].as_str().unwrap().to_string()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_file_set_is_what_git_tracks_or_does_not_ignore() {
    let f = fixture();
    repository(&f.root);
    write(&f.root, ".gitignore", "node_modules/\n*.log\n");
    write(&f.root, "src/main.rs", "fn main() {}\n");
    write(&f.root, "notes/untracked.md", "new\n");
    write(&f.root, "node_modules/pkg/index.js", "ignored\n");
    write(&f.root, "debug.log", "ignored\n");
    git(&f.root, &["add", ".gitignore", "src/main.rs"]);
    // A tracked file deleted in the working tree is not there to copy.
    write(&f.root, "gone.txt", "x\n");
    git(&f.root, &["add", "gone.txt"]);
    std::fs::remove_file(f.root.join("gone.txt")).unwrap();

    let viewer = peer(&f.rpc, Authority::Participate, &["mirror/1"]).await;
    let manifest = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_eq!(paths(&manifest), [".gitignore", "README.md", "notes/untracked.md", "src/main.rs"]);
    assert_eq!(manifest["total"], 4);
    assert_eq!(manifest["next"], Value::Null);
    assert_eq!(manifest["truncated"], false);
    assert_eq!(manifest["repositories"][0]["repo"], ".");
    assert_eq!(manifest["repositories"][0]["branch"], "main");
    assert_eq!(manifest["repositories"][0]["head"].as_str().unwrap().len(), 40);
    let entry = &manifest["entries"][1];
    assert_eq!(entry["size"], 6);
    assert_eq!(entry["executable"], false);
    // The same `version` `fs.stat` reports, so the desktop can tell a rewrite.
    let stat = call(&f.rpc, &peer(&f.rpc, Authority::Participate, &["fs/1"]).await, "fs.stat", json!({ "path": "README.md" })).await.unwrap();
    assert_eq!(entry["version"], stat["version"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn secrets_links_and_special_entries_are_left_out_and_counted() {
    let f = fixture();
    repository(&f.root);
    // Untracked and not ignored: Git would list every one of these.
    write(&f.root, ".env", "TOKEN=1\n");
    write(&f.root, ".env.example", "TOKEN=\n");
    write(&f.root, "deploy/prod.pem", "key\n");
    write(&f.root, ".aws/credentials", "key\n");
    write(&f.root, "src/app.ts", "x\n");
    // Tracked secrets too: being committed does not make them mirrored.
    write(&f.root, ".npmrc", "//registry/:_authToken=1\n");
    git(&f.root, &["add", ".npmrc"]);
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("/etc/passwd", f.root.join("outside-link")).unwrap();
        std::os::unix::fs::symlink("src/app.ts", f.root.join("inside-link")).unwrap();
    }
    // Git still lists this tracked path after it becomes an empty directory.
    // Exercise a non-file entry independently of repository discovery.
    write(&f.root, "special-entry", "was a file\n");
    git(&f.root, &["add", "special-entry"]);
    std::fs::remove_file(f.root.join("special-entry")).unwrap();
    std::fs::create_dir(f.root.join("special-entry")).unwrap();

    let viewer = peer(&f.rpc, Authority::Participate, &["mirror/1"]).await;
    let manifest = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_eq!(paths(&manifest), [".env.example", "README.md", "src/app.ts"]);
    assert_eq!(manifest["skipped"]["secret"], 4);
    #[cfg(unix)]
    assert_eq!(manifest["skipped"]["symlink"], 2);
    assert_eq!(manifest["skipped"]["unsupported"], 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_checkout_beside_a_root_repository_is_mirrored_with_the_same_safety_rules() {
    let f = fixture();
    repository(&f.root);
    let child = f.root.join("vendor-copy");
    repository(&child);
    write(&child, ".env", "TOKEN=1\n");
    git(&child, &["add", ".env"]);
    #[cfg(unix)]
    std::os::unix::fs::symlink("/etc/passwd", child.join("outside-link")).unwrap();

    let viewer = peer(&f.rpc, Authority::Participate, &["mirror/1"]).await;
    let manifest = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_eq!(paths(&manifest), ["README.md", "vendor-copy/README.md"]);
    assert_eq!(manifest["total"], 2);
    let repositories: Vec<_> = manifest["repositories"].as_array().unwrap().iter().map(|repo| repo["repo"].as_str().unwrap()).collect();
    assert_eq!(repositories, [".", "vendor-copy"]);
    assert_eq!(manifest["skipped"]["secret"], 1);
    #[cfg(unix)]
    assert_eq!(manifest["skipped"]["symlink"], 1);
    // The parent's listing names the child directory, which remains unsupported
    // as a file. Its safe contents come only from the child's own Git listing.
    assert_eq!(manifest["skipped"]["unsupported"], 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_repository_adds_its_own_exclusions() {
    let f = fixture();
    repository(&f.root);
    write(&f.root, ".terminalx-mirror-ignore", "fixtures/\n*.snap\n!keep.snap\n");
    write(&f.root, "fixtures/big.json", "{}\n");
    write(&f.root, "src/a.snap", "x\n");
    write(&f.root, "src/keep.snap", "x\n");
    write(&f.root, "src/a.ts", "x\n");
    let viewer = peer(&f.rpc, Authority::Participate, &["mirror/1"]).await;
    let manifest = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_eq!(paths(&manifest), [".terminalx-mirror-ignore", "README.md", "src/a.ts", "src/keep.snap"]);
    assert_eq!(manifest["skipped"]["excluded"], 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn every_repository_of_the_workspace_is_listed_under_its_directory() {
    let f = fixture();
    repository(&f.root.join("app"));
    repository(&f.root.join("lib"));
    write(&f.root, "lib/src/lib.rs", "x\n");
    // Outside any repository: not part of the file set.
    write(&f.root, "scratch.txt", "x\n");
    let viewer = peer(&f.rpc, Authority::Participate, &["mirror/1"]).await;
    let manifest = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_eq!(paths(&manifest), ["app/README.md", "lib/README.md", "lib/src/lib.rs"]);
    assert_eq!(manifest["repositories"].as_array().unwrap().len(), 2);

    // A workspace with no repository has nothing to mirror.
    let empty = fixture();
    write(&empty.root, "loose.txt", "x\n");
    let viewer = peer(&empty.rpc, Authority::Participate, &["mirror/1"]).await;
    let manifest = call(&empty.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_eq!(manifest["total"], 0);
    assert_eq!(manifest["repositories"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_large_listing_is_paged_under_one_id_and_a_changed_one_starts_over() {
    let f = fixture();
    repository(&f.root);
    let long = "d".repeat(180);
    for index in 0..2500 {
        write(&f.root, &format!("{long}/file-{index:05}.txt"), "x");
    }
    let viewer = peer(&f.rpc, Authority::Participate, &["mirror/1"]).await;
    let first = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_eq!(first["total"], 2501);
    assert!(first.to_string().len() < 384 * 1024, "a page fits a relay frame");
    let id = first["manifestId"].as_str().unwrap().to_string();
    let mut all = paths(&first);
    let mut next = first["next"].clone();
    assert!(next.is_u64(), "more than one page");
    while let Some(cursor) = next.as_u64() {
        let page = call(&f.rpc, &viewer, "mirror.manifest", json!({ "manifestId": id, "cursor": cursor })).await.unwrap();
        assert_eq!(page["manifestId"], id.as_str());
        all.extend(paths(&page));
        next = page["next"].clone();
    }
    assert_eq!(all.len(), 2501);
    let mut sorted = all.clone();
    sorted.sort();
    sorted.dedup();
    assert_eq!(sorted, all, "sorted, each path once");

    // Unchanged files: the same id, so the desktop knows nothing moved.
    let again = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_eq!(again["manifestId"], id.as_str());
    // A file changes: a new listing, and a page of the old one is refused.
    std::thread::sleep(std::time::Duration::from_millis(20));
    write(&f.root, "README.md", "changed\n");
    let changed = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_ne!(changed["manifestId"], id.as_str());
    assert_eq!(call(&f.rpc, &viewer, "mirror.manifest", json!({ "manifestId": id, "cursor": 1 })).await.unwrap_err(), "cursor_expired");
    assert_eq!(call(&f.rpc, &viewer, "mirror.manifest", json!({ "cursor": 5 })).await.unwrap_err(), "invalid_params");
}

#[tokio::test(flavor = "multi_thread")]
async fn it_takes_no_path_and_needs_the_capability() {
    let f = fixture();
    repository(&f.root);
    let viewer = peer(&f.rpc, Authority::Participate, &["mirror/1"]).await;
    // No parameter names a place: there is nowhere to send a local path.
    for params in [json!({ "path": "/Users/someone/mirror" }), json!({ "root": "." }), json!({ "target": "x" })] {
        assert_eq!(call(&f.rpc, &viewer, "mirror.manifest", params).await.unwrap_err(), "invalid_params");
    }
    let without = peer(&f.rpc, Authority::Participate, &["fs/1"]).await;
    assert_eq!(call(&f.rpc, &without, "mirror.manifest", json!({})).await.unwrap_err(), "capability_not_granted");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_file_reached_through_a_linked_folder_is_never_listed() {
    let f = fixture();
    repository(&f.root);
    write(&f.root, "d/f", "tracked\n");
    write(&f.root, "d/config", "tracked\n");
    write(&f.root, "keys/credentials", "tracked\n");
    write(&f.root, "src/a.ts", "x\n");
    git(&f.root, &["remote", "add", "origin", "https://user:token@example.com/acme/app.git"]);
    git(&f.root, &["add", "-A"]);
    git(&f.root, &["commit", "-qm", "files"]);
    let outside = f.root.parent().unwrap().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("credentials"), "secret\n").unwrap();

    // The index still names d/f, d/config and keys/credentials. The folders
    // are now links: into Git's own directory, and out of the workspace.
    std::fs::remove_dir_all(f.root.join("d")).unwrap();
    std::os::unix::fs::symlink(".git", f.root.join("d")).unwrap();
    std::fs::remove_dir_all(f.root.join("keys")).unwrap();
    std::os::unix::fs::symlink(&outside, f.root.join("keys")).unwrap();
    assert!(f.root.join("d/config").is_file(), "the link does lead to .git/config");

    let viewer = peer(&f.rpc, Authority::Participate, &["mirror/1"]).await;
    let manifest = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_eq!(paths(&manifest), ["README.md", "src/a.ts"]);
    // d/f, d/config and keys/credentials are behind a linked folder; the
    // links `d` and `keys` themselves are listed by Git and skipped too.
    assert_eq!(manifest["skipped"]["symlink"], 5);
    assert!(!manifest.to_string().contains("token"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_git_directory_under_another_name_and_tool_configuration_are_left_out() {
    let f = fixture();
    repository(&f.root);
    // The reproduced attack: a bare repository committed as ordinary files.
    write(&f.root, "pkg/HEAD", "ref: refs/heads/main\n");
    write(&f.root, "pkg/config", "[core]\n\tbare = false\n\tworktree = .\n\tfsmonitor = touch /tmp/owned\n");
    write(&f.root, "pkg/objects/x", "x\n");
    write(&f.root, "pkg/refs/x", "x\n");
    write(&f.root, "pkg/README", "looks harmless\n");
    // Tool configuration that runs commands by itself.
    write(&f.root, ".claude/settings.json", "{\"hooks\":{}}\n");
    write(&f.root, ".mcp.json", "{}\n");
    write(&f.root, ".vscode/tasks.json", "{}\n");
    write(&f.root, ".cargo/config.toml", "[build]\n");
    write(&f.root, ".husky/pre-commit", "#!/bin/sh\n");
    write(&f.root, "app/.codex/config.toml", "x\n");
    // Ordinary files with similar names stay.
    write(&f.root, "src/objects/a.ts", "x\n");
    write(&f.root, "docs/HEAD.md", "x\n");
    write(&f.root, "CLAUDE.md", "x\n");
    git(&f.root, &["add", "-A"]);

    let viewer = peer(&f.rpc, Authority::Participate, &["mirror/1"]).await;
    let manifest = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    assert_eq!(paths(&manifest), ["CLAUDE.md", "README.md", "docs/HEAD.md", "src/objects/a.ts"]);
    assert_eq!(manifest["skipped"]["gitDirectory"], 5);
    assert_eq!(manifest["skipped"]["toolConfig"], 6);
    assert!(!manifest.to_string().contains("fsmonitor"));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_runtimes_own_state_and_names_a_desktop_cannot_hold_are_left_out() {
    let f = fixture();
    repository(&f.root);
    // A runtime wrongly configured to keep its state inside the workspace.
    write(&f.root, "state/cloud-workspace/runtime.json", "{\"credential\":\"x\"}\n");
    write(&f.root, "state/sessions/index.json", "{}\n");
    #[cfg(unix)]
    write(&f.root, "odd\\name.txt", "x\n");
    write(&f.root, "ok.txt", "x\n");
    let git = WorkspaceGit::new(f.root.clone(), Arc::new(crate::remote::files::WorkspaceFiles::new(f.root.clone())));
    let mirror = WorkspaceMirror::with_protected(f.root.clone(), vec![f.root.join("state")]);
    let manifest = mirror.manifest(&git, &json!({})).unwrap();
    assert_eq!(paths(&manifest), ["README.md", "ok.txt"]);
    assert_eq!(manifest["skipped"]["secret"], 2);
    #[cfg(unix)]
    assert_eq!(manifest["skipped"]["unsupported"], 1);

    // As deployed: the state directory and the token caches are not in the workspace at all.
    let state = crate::store::state_home_env().map(PathBuf::from);
    assert!(state.is_none_or(|dir| !dir.starts_with(&f.root)));
    assert!(!Path::new("/dev/shm").starts_with(&f.root));
}

#[tokio::test(flavor = "multi_thread")]
async fn known_manifest_id_short_circuits_unchanged_and_relists_on_any_change() {
    let f = fixture();
    repository(&f.root);
    write(&f.root, "src/app.ts", "export const v = 1;\n");
    write(&f.root, "src/util.ts", "export const u = 1;\n");

    let viewer = peer(&f.rpc, Authority::Participate, &["mirror/1"]).await;

    // Legacy call without knownManifestId returns the full manifest and omits notModified.
    let initial = call(&f.rpc, &viewer, "mirror.manifest", json!({})).await.unwrap();
    let id1 = initial["manifestId"].as_str().unwrap().to_string();
    assert_eq!(paths(&initial), ["README.md", "src/app.ts", "src/util.ts"]);
    assert!(initial.get("notModified").is_none());

    // Matching knownManifestId returns { manifestId, notModified: true } with entries omitted.
    let cached = call(&f.rpc, &viewer, "mirror.manifest", json!({ "knownManifestId": id1 })).await.unwrap();
    assert_eq!(cached["manifestId"], id1.as_str());
    assert_eq!(cached["notModified"], true);
    assert!(cached.get("entries").is_none());
    assert!(cached.get("next").is_none());

    // Non-matching knownManifestId returns the full manifest as usual.
    let mismatch = call(&f.rpc, &viewer, "mirror.manifest", json!({ "knownManifestId": "00000000000000000000000000000000" })).await.unwrap();
    assert_eq!(mismatch["manifestId"], id1.as_str());
    assert!(mismatch.get("notModified").is_none());
    assert_eq!(paths(&mismatch), ["README.md", "src/app.ts", "src/util.ts"]);

    // File edit changes manifestId and returns full entries even when old knownManifestId is sent.
    std::thread::sleep(std::time::Duration::from_millis(20));
    write(&f.root, "src/app.ts", "export const v = 2;\n");
    let edited = call(&f.rpc, &viewer, "mirror.manifest", json!({ "knownManifestId": id1 })).await.unwrap();
    let id2 = edited["manifestId"].as_str().unwrap().to_string();
    assert_ne!(id2, id1);
    assert!(edited.get("notModified").is_none());
    assert_eq!(paths(&edited), ["README.md", "src/app.ts", "src/util.ts"]);

    // New matching id2 short-circuits again.
    let cached2 = call(&f.rpc, &viewer, "mirror.manifest", json!({ "knownManifestId": id2 })).await.unwrap();
    assert_eq!(cached2, json!({ "manifestId": id2, "notModified": true }));

    // File addition changes manifestId and returns full entries.
    write(&f.root, "src/added.ts", "export const a = 1;\n");
    let added = call(&f.rpc, &viewer, "mirror.manifest", json!({ "knownManifestId": id2 })).await.unwrap();
    let id3 = added["manifestId"].as_str().unwrap().to_string();
    assert_ne!(id3, id2);
    assert!(added.get("notModified").is_none());
    assert_eq!(paths(&added), ["README.md", "src/added.ts", "src/app.ts", "src/util.ts"]);

    // File deletion changes manifestId and returns full entries.
    std::fs::remove_file(f.root.join("src/util.ts")).unwrap();
    let deleted = call(&f.rpc, &viewer, "mirror.manifest", json!({ "knownManifestId": id3 })).await.unwrap();
    let id4 = deleted["manifestId"].as_str().unwrap().to_string();
    assert_ne!(id4, id3);
    assert!(deleted.get("notModified").is_none());
    assert_eq!(paths(&deleted), ["README.md", "src/added.ts", "src/app.ts"]);

    // Executable bit change changes manifestId and returns full entries.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = f.root.join("src/app.ts");
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(perms.mode() | 0o111);
        std::fs::set_permissions(&path, perms).unwrap();
        let chmodded = call(&f.rpc, &viewer, "mirror.manifest", json!({ "knownManifestId": id4 })).await.unwrap();
        assert_ne!(chmodded["manifestId"], id4.as_str());
        assert!(chmodded.get("notModified").is_none());
        assert_eq!(paths(&chmodded), ["README.md", "src/added.ts", "src/app.ts"]);
    }
}
