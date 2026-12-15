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

/// Return true when `a` and `b` are both regular (non-symlink) files with
/// identical length, matching Unix permission mode, and identical contents.
fn files_identical(a: &Path, b: &Path) -> bool {
    use std::io::Read;

    let (Ok(meta_a), Ok(meta_b)) = (std::fs::symlink_metadata(a), std::fs::symlink_metadata(b)) else {
        return false;
    };
    if !meta_a.file_type().is_file() || !meta_b.file_type().is_file() {
        return false;
    }
    if meta_a.len() != meta_b.len() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta_a.permissions().mode() & 0o777) != (meta_b.permissions().mode() & 0o777) {
            return false;
        }
    }
    let (Ok(mut fa), Ok(mut fb)) = (std::fs::File::open(a), std::fs::File::open(b)) else {
        return false;
    };
    let mut buf_a = [0u8; 64 * 1024];
    let mut buf_b = [0u8; 64 * 1024];
    loop {
        let (Ok(na), Ok(nb)) = (fa.read(&mut buf_a), fb.read(&mut buf_b)) else {
            return false;
        };
        if na != nb {
            return false;
        }
        if na == 0 {
            return true;
        }
        if buf_a[..na] != buf_b[..nb] {
            return false;
        }
    }
}

fn temp_sibling_path(target: &Path) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let name = target.file_name().and_then(OsStr::to_str).unwrap_or("file");
    let pid = std::process::id();
    target.with_file_name(format!(".{name}.tmp.{pid}.{seq}"))
}

/// Copy `from` (a file or a directory tree) to `to`, replacing what is there.
///
/// Regular files are skipped when already byte-for-byte identical, and updated
/// via copy-to-sibling-temp + atomic `rename` so macOS Apple Silicon never
/// overwrites a running Mach-O binary's inode in place (which invalidates the
/// kernel AMFI code-signature cache and kills subsequent launches with SIGKILL).
pub fn mirror(from: &Path, to: &Path) -> std::io::Result<()> {
    let kind = std::fs::symlink_metadata(from)?.file_type();
    // A link is copied as a link (an app bundle has them), never followed.
    if kind.is_symlink() {
        let _ = std::fs::remove_file(to);
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent)?;
        }
        #[cfg(unix)]
        return std::os::unix::fs::symlink(std::fs::read_link(from)?, to);
        #[cfg(not(unix))]
        return Ok(());
    }
    if kind.is_dir() {
        std::fs::create_dir_all(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            mirror(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        if files_identical(from, to) {
            return Ok(());
        }
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = temp_sibling_path(to);
        if let Err(err) = std::fs::copy(from, &tmp) {
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
        match std::fs::rename(&tmp, to) {
            Ok(()) => Ok(()),
            Err(rename_err) => {
                // On Windows, `rename` fails when `to` already exists.
                #[cfg(windows)]
                {
                    if std::fs::remove_file(to).is_ok() && std::fs::rename(&tmp, to).is_ok() {
                        return Ok(());
                    }
                    let _ = std::fs::remove_file(&tmp);
                    return std::fs::copy(from, to).map(drop);
                }
                #[cfg(not(windows))]
                {
                    let _ = std::fs::remove_file(&tmp);
                    Err(rename_err)
                }
            }
        }
    }
}
