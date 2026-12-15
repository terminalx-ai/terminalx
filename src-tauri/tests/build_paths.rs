#[path = "../build_paths.rs"]
mod build_paths;

use std::path::{Path, PathBuf};

#[test]
fn split_build_dir_new_layout_mirrors_to_both_profile_and_manifest_target() {
    let out = Path::new("/Users/dev/.cargo/build/abc123/debug/build/raccoon/deadbeef/out");
    let manifest = Path::new("/repo/src-tauri");
    let plan = build_paths::resolve_tauri_output_plan(
        out,
        "raccoon",
        manifest,
        None,
        Some("aarch64-apple-darwin"),
    )
    .expect("plan");

    assert_eq!(plan.source, PathBuf::from("/Users/dev/.cargo/build/abc123/debug/build"));
    assert_eq!(
        plan.destinations,
        vec![
            PathBuf::from("/Users/dev/.cargo/build/abc123/debug"),
            PathBuf::from("/repo/src-tauri/target/debug"),
        ]
    );
}

#[test]
fn split_build_dir_old_layout_mirrors_to_manifest_target() {
    let out = Path::new("/Users/dev/.cargo/build/abc123/debug/build/raccoon-deadbeef/out");
    let manifest = Path::new("/repo/src-tauri");
    let plan = build_paths::resolve_tauri_output_plan(
        out,
        "raccoon",
        manifest,
        None,
        Some("aarch64-apple-darwin"),
    )
    .expect("plan");

    assert_eq!(plan.source, PathBuf::from("/Users/dev/.cargo/build/abc123/debug"));
    assert_eq!(
        plan.destinations,
        vec![PathBuf::from("/repo/src-tauri/target/debug")]
    );
}

#[test]
fn non_split_new_layout_mirrors_once_without_duplicate() {
    let out = Path::new("/repo/src-tauri/target/debug/build/raccoon/deadbeef/out");
    let manifest = Path::new("/repo/src-tauri");
    let plan = build_paths::resolve_tauri_output_plan(
        out,
        "raccoon",
        manifest,
        None,
        Some("aarch64-apple-darwin"),
    )
    .expect("plan");

    assert_eq!(plan.source, PathBuf::from("/repo/src-tauri/target/debug/build"));
    assert_eq!(
        plan.destinations,
        vec![PathBuf::from("/repo/src-tauri/target/debug")]
    );
}

#[test]
fn non_split_old_layout_is_noop() {
    let out = Path::new("/repo/src-tauri/target/debug/build/raccoon-deadbeef/out");
    let manifest = Path::new("/repo/src-tauri");
    let plan = build_paths::resolve_tauri_output_plan(
        out,
        "raccoon",
        manifest,
        None,
        Some("aarch64-apple-darwin"),
    )
    .expect("plan");

    assert_eq!(plan.source, PathBuf::from("/repo/src-tauri/target/debug"));
    assert!(plan.destinations.is_empty());
}

#[test]
fn split_build_dir_preserves_explicit_target_triple_subdir() {
    let out = Path::new("/Users/dev/.cargo/build/abc123/x86_64-apple-darwin/release/build/raccoon/deadbeef/out");
    let manifest = Path::new("/repo/src-tauri");
    let plan = build_paths::resolve_tauri_output_plan(
        out,
        "raccoon",
        manifest,
        None,
        Some("x86_64-apple-darwin"),
    )
    .expect("plan");

    assert_eq!(
        plan.source,
        PathBuf::from("/Users/dev/.cargo/build/abc123/x86_64-apple-darwin/release/build")
    );
    assert_eq!(
        plan.destinations,
        vec![
            PathBuf::from("/Users/dev/.cargo/build/abc123/x86_64-apple-darwin/release"),
            PathBuf::from("/repo/src-tauri/target/x86_64-apple-darwin/release"),
        ]
    );
}

#[test]
fn custom_cargo_target_dir_is_respected() {
    let out = Path::new("/Users/dev/.cargo/build/abc123/debug/build/raccoon/deadbeef/out");
    let manifest = Path::new("/repo/src-tauri");
    let custom_target = Path::new("/tmp/custom-target");
    let plan = build_paths::resolve_tauri_output_plan(
        out,
        "raccoon",
        manifest,
        Some(custom_target),
        Some("aarch64-apple-darwin"),
    )
    .expect("plan");

    assert_eq!(
        plan.destinations,
        vec![
            PathBuf::from("/Users/dev/.cargo/build/abc123/debug"),
            PathBuf::from("/tmp/custom-target/debug"),
        ]
    );
}

#[test]
fn mirror_skips_rewriting_identical_file_and_atomically_replaces_changed_file_on_new_inode() {
    let dir = tempfile::tempdir().expect("tempdir");
    let src = dir.path().join("src-sidecar");
    let dst_dir = dir.path().join("dest");
    let dst = dst_dir.join("agent-browser");

    std::fs::write(&src, b"sidecar-v1-payload").expect("write src v1");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&src, std::fs::Permissions::from_mode(0o755)).expect("chmod src");
    }

    build_paths::mirror(&src, &dst).expect("initial mirror");
    assert_eq!(std::fs::read(&dst).expect("read dst v1"), b"sidecar-v1-payload");

    #[cfg(unix)]
    let ino_v1 = {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(&dst).expect("stat dst v1").ino()
    };

    // Identical mirror must be a no-op (keeps the exact same inode untouched).
    build_paths::mirror(&src, &dst).expect("identical mirror");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(std::fs::metadata(&dst).expect("stat dst unchanged").ino(), ino_v1);
    }

    // Updated content must replace via a brand-new inode (never mutating the live inode in place).
    std::fs::write(&src, b"sidecar-v2-payload-updated").expect("write src v2");
    build_paths::mirror(&src, &dst).expect("updated mirror");
    assert_eq!(std::fs::read(&dst).expect("read dst v2"), b"sidecar-v2-payload-updated");

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = std::fs::metadata(&dst).expect("stat dst v2");
        assert_ne!(meta.ino(), ino_v1, "mirror must swap in a new inode rather than overwriting in place");
        assert_eq!(meta.permissions().mode() & 0o777, 0o755);
    }

    // No stray temporary sibling files left behind.
    let entries: Vec<_> = std::fs::read_dir(&dst_dir)
        .expect("read dst_dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name())
        .collect();
    assert_eq!(entries, vec![std::ffi::OsString::from("agent-browser")]);
}
