use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// Where `tauri-build` placed copied resources/sidecars and every profile
/// directory beside an executable that needs a mirrored copy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TauriOutputPlan {
    pub source: PathBuf,
    pub destinations: Vec<PathBuf>,
}

fn same_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

/// Resolve where `tauri-build` copied bundle resources and every profile
/// directory where the built app executable may look for them.
///
/// Handles both Cargo's `build/<pkg>/<hash>/out` and `build/<pkg>-<hash>/out`
/// layouts, as well as split `build.build-dir` configurations where `OUT_DIR`
/// lives outside `CARGO_MANIFEST_DIR/target/<profile>/` (or `CARGO_TARGET_DIR`).
pub fn resolve_tauri_output_plan(
    out_dir: &Path,
    package: &str,
    manifest_dir: &Path,
    cargo_target_dir: Option<&Path>,
    target_triple: Option<&str>,
) -> Option<TauriOutputPlan> {
    let build_parent = out_dir.parent().and_then(Path::parent)?;
    // `tauri-build` always places resources three levels above `OUT_DIR`.
    let source = build_parent.parent()?;
    let out_profile = if !package.is_empty()
        && build_parent.file_name() == Some(OsStr::new(package))
    {
        // Newer Cargo `build/<pkg>/<hash>/out`: `source` is `<profile>/build`.
        source.parent()?
    } else {
        // Older Cargo `build/<pkg>-<hash>/out`: `source` is `<profile>`.
        source
    };

    let profile_name = out_profile.file_name()?;
    let target_root = match cargo_target_dir.filter(|p| !p.as_os_str().is_empty()) {
        Some(dir) if dir.is_absolute() => dir.to_path_buf(),
        Some(dir) => manifest_dir.join(dir),
        None => manifest_dir.join("target"),
    };

    let target_profile = match (
        target_triple.filter(|t| !t.is_empty()),
        out_profile.parent().and_then(Path::file_name),
    ) {
        (Some(triple), Some(parent_name)) if parent_name == OsStr::new(triple) => {
            target_root.join(triple).join(profile_name)
        }
        _ => target_root.join(profile_name),
    };

    let mut destinations = Vec::new();
    for candidate in [out_profile.to_path_buf(), target_profile] {
        if same_path(&candidate, source) {
            continue;
        }
        if !destinations.iter().any(|existing: &PathBuf| same_path(existing, &candidate)) {
            destinations.push(candidate);
        }
    }

    Some(TauriOutputPlan {
        source: source.to_path_buf(),
        destinations,
    })
}
