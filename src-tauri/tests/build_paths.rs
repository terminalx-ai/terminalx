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
