//! A path made absolute and resolved, in the form the rest of the system
//! reads.
//!
//! On Windows `std::fs::canonicalize` answers with a verbatim path
//! (`\\?\C:\...`). Git, the agent CLIs and the reader do not take that form:
//! git reads `\\?\c:` in a remote as an SSH host and cannot `mkdir` a
//! worktree under it. The verbatim prefix is dropped wherever the ordinary
//! path names the same file, which is every path short and plain enough for
//! the ordinary form (`dunce`). On macOS and Linux this is
//! `std::fs::canonicalize` exactly.
use std::io;
use std::path::{Path, PathBuf};

/// [`std::fs::canonicalize`], without Windows' verbatim prefix where the
/// ordinary path means the same.
pub fn canonicalize(path: impl AsRef<Path>) -> io::Result<PathBuf> {
    #[cfg(windows)]
    {
        dunce::canonicalize(path)
    }
    #[cfg(not(windows))]
    {
        std::fs::canonicalize(path)
    }
}

/// `path` in the ordinary form where that names the same file: a resolved
/// path too long for it keeps Windows' verbatim prefix (`\\?\`), and the
/// same path spelled two ways must still compare equal.
pub fn simplified(path: &Path) -> &Path {
    #[cfg(windows)]
    {
        dunce::simplified(path)
    }
    #[cfg(not(windows))]
    {
        path
    }
}

/// Whether `a` and `b` are the same path once each is [`simplified`].
pub fn same(a: &Path, b: &Path) -> bool {
    simplified(a) == simplified(b)
}

/// Whether `a` and `b` name the same program file, as a person and a
/// process command line may spell it. [`same`], and on Windows also with
/// either slash, in any letter case, and with or without `.exe`, since
/// Windows reads all of those as one file.
pub fn same_program(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    {
        if same(Path::new(a), Path::new(b)) {
            return true;
        }
        let key = |path: &str| {
            let path = simplified(Path::new(path)).to_string_lossy().replace('/', "\\").to_lowercase();
            path.strip_suffix(".exe").map(str::to_owned).unwrap_or(path)
        };
        key(a) == key(b)
    }
    #[cfg(not(windows))]
    {
        same(Path::new(a), Path::new(b))
    }
}

/// [`canonicalize`] as a method of a path, where `Path::canonicalize` would
/// be called.
pub trait Canonical {
    fn canonical(&self) -> io::Result<PathBuf>;
}

impl<P: AsRef<Path> + ?Sized> Canonical for P {
    fn canonical(&self) -> io::Result<PathBuf> {
        canonicalize(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_resolved_path_is_absolute_and_in_the_ordinary_form() {
        let dir = tempfile::tempdir().unwrap();
        let resolved = canonicalize(dir.path()).unwrap();
        assert!(resolved.is_absolute());
        assert!(!resolved.to_string_lossy().starts_with(r"\\?\"), "{}", resolved.display());
        assert_eq!(dir.path().canonical().unwrap(), resolved);
        assert_eq!(canonicalize(resolved.join("..").join(dir.path().file_name().unwrap())).unwrap(), resolved);
    }

    #[test]
    fn a_program_is_the_same_program_however_windows_lets_it_be_spelled() {
        assert!(same_program("/opt/tools/claude-dev", "/opt/tools/claude-dev"));
        assert!(!same_program("/opt/tools/claude-dev", "/opt/tools/claude"));
        #[cfg(windows)]
        {
            let chosen = r"C:\Users\sample\tools\claude-dev.exe";
            assert!(same_program(chosen, "C:/Users/sample/tools/claude-dev.exe"), "either slash");
            assert!(same_program(chosen, r"c:\users\sample\Tools\CLAUDE-DEV.EXE"), "any case");
            assert!(same_program(chosen, r"C:\Users\sample\tools\claude-dev"), "with or without .exe");
            assert!(same_program(chosen, r"\\?\C:\Users\sample\tools\claude-dev.exe"), "the verbatim prefix");
            assert!(!same_program(chosen, r"C:\Users\sample\tools\claude-dev.cmd"));
            assert!(!same_program(chosen, r"C:\Users\sample\other\claude-dev.exe"));
        }
    }
}
