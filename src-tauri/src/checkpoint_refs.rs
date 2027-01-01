//! The refs only this app writes, after the computer stopped at a bad moment.
//!
//! Git does not flush a ref to disk by default, so a power cut can leave a ref
//! file with nothing readable in it. One such file is enough for `git fetch`,
//! `git pull` and `git gc` to fail in every worktree of the repository, and
//! Git itself neither lists that ref nor lets it be deleted.
//!
//! A ref whose object was lost stops a fetch just the same.
//!
//! So these refs are written with [`DURABLE`] and what they point to with
//! [`DURABLE_OBJECTS`], and one that is damaged all the same is moved out of
//! `refs/` before the first fetch. Nothing is deleted, one that works is never
//! touched, and neither is any ref outside [`OURS`].
use super::*;
use std::ffi::OsString;

/// Below `refs/`: checkpoints, the root mirror's pinned trees and what a
/// transfer packs. No person and no other program writes there.
const OURS: [&str; 3] = ["raccoon-checkpoints", "terminalx/root-mirror", "terminalx-transfer"];
/// Where damaged ref files go, in the repository's shared Git directory.
const ASIDE: &str = "raccoon-damaged-refs";

/// Before `update-ref`: the ref is on disk before Git says it is written.
/// Added to Git's own defaults; a Git too old to know it ignores it.
pub(crate) const DURABLE: [&str; 2] = ["-c", "core.fsync=reference"];

/// Before a command that writes what these refs point to: a flushed ref to an
/// object that was lost stops a fetch just the same. Git for Windows flushes
/// each object by default. Elsewhere all of one command are flushed at once,
/// so that a large snapshot does not hold up the message that waits for it. Git
/// promises that this is as safe on macOS, not on Linux: what is lost there all
/// the same is found by [`mend`].
pub(crate) const DURABLE_OBJECTS: &[&str] = if cfg!(windows) { &[] } else { &["-c", "core.fsync=loose-object", "-c", "core.fsyncMethod=batch"] };

/// Folders and shared Git directories looked at since this process started,
/// each with its shared Git directory. A power cut ends the process too, so
/// once is enough.
static LOOKED_AT: std::sync::LazyLock<std::sync::Mutex<std::collections::BTreeMap<PathBuf, PathBuf>>> = std::sync::LazyLock::new(Default::default);

/// Before a fetch, and before new checkpoints: move this repository's damaged
/// refs of ours aside, once. Says where its shared Git directory is.
pub(crate) fn mend(cwd: &Path) -> Option<PathBuf> {
    let looked_at = || LOOKED_AT.lock().unwrap_or_else(|e| e.into_inner());
    let known = looked_at().get(cwd).cloned();
    if known.is_some() {
        return known;
    }
    // Git is asked without the lock: it may have to wait for its turn.
    let common = common_dir(cwd)?;
    let first = looked_at().insert(common.clone(), common.clone()).is_none();
    if first {
        set_aside_damaged(cwd, &common);
    }
    looked_at().insert(cwd.to_path_buf(), common.clone());
    Some(common)
}

/// The path below `refs/` when `name` is one of ours and safe to join onto a path or show in a command.
fn valid_ref_below(name: &str) -> Option<&str> {
    let below = name.strip_prefix("refs/")?;
    if !OURS.iter().any(|ours| below.strip_prefix(ours).is_some_and(|rest| rest.starts_with('/'))) {
        return None;
    }
    if below.bytes().any(|b| !(b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))) {
        return None;
    }
    let valid_segments = below.split('/').all(|segment| !segment.is_empty() && segment != "." && segment != "..");
    valid_segments.then_some(below)
}

/// Extract a local Git `bad object <ref>` name, ignoring `remote:` server lines.
fn local_bad_object_ref(error: &str) -> Option<&str> {
    for line in error.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("remote:") {
            continue;
        }
        let rest = trimmed
            .strip_prefix("fatal: bad object ")
            .or_else(|| trimmed.strip_prefix("error: bad object "))
            .or_else(|| trimmed.strip_prefix("bad object "));
        if let Some(name) = rest.and_then(|s| s.split_whitespace().next()) {
            return Some(name);
        }
    }
    None
}

/// Whether `name` still exists locally as a loose ref file or in `packed-refs`.
fn has_local_ref(common: &Path, below: &str, name: &str) -> bool {
    if std::fs::symlink_metadata(common.join("refs").join(below)).is_ok() {
        return true;
    }
    let suffix = format!(" {name}");
    std::fs::read_to_string(common.join("packed-refs"))
        .is_ok_and(|packed| packed.lines().any(|line| !line.starts_with('#') && line.ends_with(&suffix)))
}

/// What to say instead of Git's `bad object refs/...` when the ref is one of
/// ours. `None` for every other failure. One line: some callers show no more.
pub(crate) fn explain(cwd: &Path, error: &str) -> Option<String> {
    let name = local_bad_object_ref(error)?;
    let below = valid_ref_below(name)?;
    let common = common_dir(cwd)?;
    let moved = !set_aside_damaged(cwd, &common).is_empty();
    // Or by another fetch, while this one ran: then Git has no such ref now. One
    // it still has is in packed-refs, and trying again would not help.
    if moved || (was_damaged(cwd, name) && !run_ok(cwd, &["rev-parse", "--verify", "--quiet", name])) {
        return Some("A restore point was damaged when the computer stopped. It was set aside, so try again.".into());
    }
    if !has_local_ref(&common, below, name) {
        return None;
    }
    // One in packed-refs has no file to move, and where it is not certain that
    // its object is gone it stays. Either is a person's to decide.
    Some(format!("Git cannot fetch because a TerminalX restore point has lost its files. Your own work is not affected. To remove it, run: git update-ref -d {name}"))
}

/// Whether the ref `name` is unreadable, or was damaged and has been moved
/// aside, and not written again since.
pub(crate) fn was_damaged(cwd: &Path, name: &str) -> bool {
    let (Some(common), Some(below)) = (common_dir(cwd), valid_ref_below(name)) else { return false };
    std::fs::symlink_metadata(common.join(ASIDE).join(below)).is_ok() || unreadable(&common.join("refs").join(below))
}

/// The names in `names` were written again: what was moved aside under them no
/// longer says that they are damaged. It is kept under a number.
pub(crate) fn works_again<'a>(common: &Path, names: impl Iterator<Item = &'a str>) {
    for aside in names.filter_map(|name| name.strip_prefix("refs/")).map(|below| common.join(ASIDE).join(below)) {
        if std::fs::symlink_metadata(&aside).is_ok() {
            if let Err(error) = std::fs::rename(&aside, free_name(&aside)) {
                log::warn!("keep an old damaged ref under a number: {}: {error}", aside.display());
            }
        }
    }
}

/// `path`, or with the first number behind it that no file has.
fn free_name(path: &Path) -> PathBuf {
    let mut free = path.to_path_buf();
    let mut copy = 1;
    while std::fs::symlink_metadata(&free).is_ok() {
        copy += 1;
        free = with_ending(path, &format!(".{copy}"));
    }
    free
}

fn with_ending(path: &Path, ending: &str) -> PathBuf {
    let mut name: OsString = path.file_name().unwrap_or_default().to_owned();
    name.push(ending);
    path.with_file_name(name)
}

/// Every ref file of ours in `refs/`. Those in packed-refs have none.
fn ref_files(common: &Path) -> Vec<PathBuf> {
    let refs = common.join("refs");
    let mut files = Vec::new();
    let mut folders: Vec<PathBuf> = OURS.iter().map(|ours| refs.join(ours)).filter(|folder| std::fs::symlink_metadata(folder).is_ok_and(|meta| meta.is_dir())).collect();
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
            let path = entry.path();
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => folders.push(path),
                // A link is not followed, and Git's own lock files are not refs.
                Ok(kind) if kind.is_file() && path.extension().is_none_or(|extension| extension != "lock") => files.push(path),
                _ => {}
            }
        }
    }
    files
}

/// Move every unreadable ref file of ours, and every one whose object was lost,
/// out of `refs/` in a single pass over the ref tree.
fn set_aside_damaged(cwd: &Path, common: &Path) -> Vec<String> {
    let mut unreadable_paths = Vec::new();
    let mut readable: Vec<(PathBuf, String)> = Vec::new();
    let mut ids = BTreeSet::new();
    for path in ref_files(common) {
        let Ok(bytes) = std::fs::read(&path) else { continue };
        if bytes.starts_with(b"ref:") {
            continue;
        }
        match id_in(&bytes) {
            Some(id) => {
                ids.insert(id.clone());
                readable.push((path, id));
            }
            None => unreadable_paths.push(path),
        }
    }
    let mut moved = set_aside_where(common, unreadable_paths.into_iter(), &unreadable);
    if ids.is_empty() || !has_all_its_objects(cwd, common) {
        return moved;
    }
    let lost = lost_objects(cwd, common, &ids);
    if lost.is_empty() {
        return moved;
    }
    let lost_paths = readable.into_iter().filter_map(|(path, id)| lost.contains(&id).then_some(path));
    let still_lost = |path: &Path| object_id(path).is_some_and(|id| lost.contains(&id) && !lost_objects(cwd, common, &BTreeSet::from([id])).is_empty());
    moved.extend(set_aside_where(common, lost_paths, &still_lost));
    moved
}

/// Move every unreadable ref file of ours out of `refs/`. The names moved.
pub(crate) fn set_aside_unreadable(common: &Path) -> Vec<String> {
    set_aside_where(common, ref_files(common).into_iter().filter(|path| unreadable(path)), &unreadable)
}

/// Move every ref file of ours whose object was lost out of `refs/`. The names
/// moved. Not where objects may be somewhere else: in a partial clone, or in
/// another repository this one borrows from.
#[cfg(test)]
fn set_aside_lost(cwd: &Path, common: &Path) -> Vec<String> {
    let mut readable: Vec<(PathBuf, String)> = Vec::new();
    let mut ids = BTreeSet::new();
    for path in ref_files(common) {
        if let Some(id) = object_id(&path) {
            ids.insert(id.clone());
            readable.push((path, id));
        }
    }
    if ids.is_empty() || !has_all_its_objects(cwd, common) {
        return Vec::new();
    }
    let lost = lost_objects(cwd, common, &ids);
    if lost.is_empty() {
        return Vec::new();
    }
    let lost_paths = readable.into_iter().filter_map(|(path, id)| lost.contains(&id).then_some(path));
    let still_lost = |path: &Path| object_id(path).is_some_and(|id| lost.contains(&id) && !lost_objects(cwd, common, &BTreeSet::from([id])).is_empty());
    set_aside_where(common, lost_paths, &still_lost)
}

fn set_aside_where(common: &Path, files: impl Iterator<Item = PathBuf>, damaged: &dyn Fn(&Path) -> bool) -> Vec<String> {
    let mut moved = Vec::new();
    for path in files {
        match set_aside(common, &path, damaged) {
            Ok(Some(name)) => {
                log::warn!("{name} was damaged and was moved to {ASIDE} in the Git directory");
                moved.push(name);
            }
            Ok(None) => {}
            Err(error) => log::warn!("a damaged ref could not be moved aside: {}: {error:#}", path.display()),
        }
    }
    moved
}

/// Whether an object that is not in this repository is nowhere.
fn has_all_its_objects(cwd: &Path, common: &Path) -> bool {
    let borrows = std::fs::symlink_metadata(common.join("objects/info/alternates")).is_ok();
    // Exit code 1 is Git's word that no such setting exists.
    let partial = raw(cwd, &["config", "--get-regexp", r"^(extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))$"]);
    !borrows && matches!(partial, Some((1, _)))
}

/// Which of `ids` are lost. Git's answer alone is not enough: it calls one
/// missing that it may not open, and one there that is empty. So Git must not
/// find it, and its file must be gone, or hold nothing but the zeros a power
/// cut leaves.
fn lost_objects(cwd: &Path, common: &Path, ids: &BTreeSet<String>) -> BTreeSet<String> {
    let asked = ids.iter().map(|id| format!("{id}\n")).collect::<String>();
    let Ok(answer) = run_stdin(cwd, &["cat-file", "--batch-check"], asked.as_bytes()) else { return BTreeSet::new() };
    let answer = String::from_utf8_lossy(&answer).into_owned();
    let objects = common.join("objects");
    let mut packs_ok: Option<bool> = None;
    answer
        .lines()
        .filter_map(|line| line.strip_suffix(" missing"))
        .filter(|id| ids.contains(*id))
        .filter(|id| match std::fs::read(objects.join(&id[..2]).join(&id[2..])) {
            Ok(bytes) => bytes.iter().all(|byte| *byte == 0),
            Err(error) => error.kind() == std::io::ErrorKind::NotFound && *packs_ok.get_or_insert_with(|| packs_can_be_read(&objects)),
        })
        .map(String::from)
        .collect()
}

/// Whether every pack can be opened: in one that cannot, the object may be.
fn packs_can_be_read(objects: &Path) -> bool {
    match std::fs::read_dir(objects.join("pack")) {
        Ok(mut entries) => entries.all(|entry| {
            entry.is_ok_and(|entry| {
                let path = entry.path();
                let named = |ending: &str| path.extension().is_some_and(|extension| extension == ending);
                // `promisor` marks what a partial clone left out.
                !named("promisor") && (!(named("pack") || named("idx")) || std::fs::File::open(&path).is_ok())
            })
        }),
        // Every repository has this folder: without it, something else is wrong.
        Err(_) => false,
    }
}

/// Whether Git could read no object id from this ref file: it is empty, or
/// holds something else. One that cannot be opened now is not known to be.
fn unreadable(path: &Path) -> bool {
    std::fs::read(path).is_ok_and(|bytes| !bytes.starts_with(b"ref:") && id_in(&bytes).is_none())
}

/// The object id in this ref file, when it can be opened and holds one.
fn object_id(path: &Path) -> Option<String> {
    id_in(&std::fs::read(path).ok()?)
}

fn id_in(bytes: &[u8]) -> Option<String> {
    // Git reads up to the first white space or zero byte, so this does too.
    let id = bytes.split(|byte| *byte == 0 || byte.is_ascii_whitespace()).next().unwrap_or_default();
    (matches!(id.len(), 40 | 64) && id.iter().all(u8::is_ascii_hexdigit)).then(|| String::from_utf8_lossy(id).to_ascii_lowercase())
}

/// Move one ref file out of `refs/` if it is still `damaged` once it is locked.
fn set_aside(common: &Path, path: &Path, damaged: &dyn Fn(&Path) -> bool) -> Result<Option<String>> {
    // The lock Git takes to change this ref, so it cannot be written meanwhile.
    let lock = with_ending(path, ".lock");
    drop(std::fs::OpenOptions::new().write(true).create_new(true).open(&lock).with_context(|| format!("lock {}", path.display()))?);
    let moved = (|| -> Result<Option<String>> {
        if !damaged(path) {
            return Ok(None);
        }
        let below = path.strip_prefix(common.join("refs"))?;
        let to = free_name(&common.join(ASIDE).join(below));
        std::fs::create_dir_all(to.parent().context("no folder to move it to")?)?;
        std::fs::rename(path, &to)?;
        Ok(Some(format!("refs/{}", below.to_string_lossy().replace('\\', "/"))))
    })();
    let _ = std::fs::remove_file(&lock);
    moved
}

#[cfg(test)]
mod tests {
    use super::*;

    const TURN: &str = "refs/raccoon-checkpoints/session/tab-1/start";

    /// A repository with a remote that has one commit more, and two pinned turns.
    fn fixture() -> (tempfile::TempDir, PathBuf, String) {
        let dir = tempfile::tempdir().unwrap();
        let (remote, project, other) = (dir.path().join("remote.git"), dir.path().join("a project é"), dir.path().join("other"));
        run(dir.path(), &["init", "-q", "--bare", "-b", "main", remote.to_str().unwrap()]).unwrap();
        run(dir.path(), &["init", "-q", "-b", "main", project.to_str().unwrap()]).unwrap();
        let commit = |cwd: &Path, file: &str| {
            std::fs::write(cwd.join(file), file).unwrap();
            run(cwd, &["add", "."]).unwrap();
            run(cwd, &["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", file]).unwrap();
        };
        commit(&project, "a.txt");
        run(&project, &["remote", "add", "origin", remote.to_str().unwrap()]).unwrap();
        run(&project, &["push", "-q", "-u", "origin", "main"]).unwrap();
        run(dir.path(), &["clone", "-q", remote.to_str().unwrap(), other.to_str().unwrap()]).unwrap();
        commit(&other, "b.txt");
        run(&other, &["push", "-q", "origin", "main"]).unwrap();
        let tree = run(&project, &["rev-parse", "HEAD^{tree}"]).unwrap().trim().to_string();
        for name in [TURN, "refs/raccoon-checkpoints/session/tab-2/start"] {
            run(&project, &["update-ref", name, &tree]).unwrap();
        }
        (dir, project, tree)
    }

    fn damage(project: &Path, name: &str, bytes: &[u8]) {
        let path = project.join(".git").join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn a_ref_of_ours_that_a_power_cut_emptied_no_longer_stops_a_fetch() {
        let _home = crate::store::temp_home();
        let (_dir, project, _) = fixture();
        damage(&project, TURN, &[0; 41]);
        damage(&project, "refs/terminalx/root-mirror/tree", b"");
        // Git alone fails here: what the person ran into.
        let plain = git_in(&project, &["fetch"]).args(["fetch", "-q", "origin"]).output().unwrap();
        assert!(!plain.status.success());

        assert!(crate::branch_overview::fetch(&project));
        assert!(run_ok(&project, &["show-ref", "--verify", "--quiet", "refs/raccoon-checkpoints/session/tab-2/start"]));
        assert_eq!(std::fs::read(project.join(".git").join(ASIDE).join("raccoon-checkpoints/session/tab-1/start")).unwrap(), [0; 41]);
        assert!(was_damaged(&project, TURN));
        assert!(!was_damaged(&project, "refs/raccoon-checkpoints/session/tab-2/start"));
        assert!(!project.join(".git").join(format!("{TURN}.lock")).exists());
    }

    #[test]
    fn only_unreadable_files_of_ours_are_moved() {
        let _home = crate::store::temp_home();
        let (_dir, project, tree) = fixture();
        let missing = "1".repeat(40);
        damage(&project, "refs/raccoon-checkpoints/session/tab-3/start", format!("{missing}\n").as_bytes());
        // Git reads this one, zero byte or not.
        damage(&project, "refs/raccoon-checkpoints/session/tab-4/start", format!("{tree}\0").as_bytes());
        damage(&project, "refs/raccoon-checkpoints/session/tab-3/index.lock", b"");
        damage(&project, "refs/heads/someone", &[0; 41]);
        damage(&project, "refs/raccoon-checkpoints-of-another/start", b"");
        let common = common_dir(&project).unwrap();
        assert!(set_aside_unreadable(&common).is_empty());

        damage(&project, TURN, b"not an id\n");
        assert_eq!(set_aside_unreadable(&common), [TURN]);
        // Damaged once more under the same name: the first one is kept too.
        run(&project, &["update-ref", TURN, &tree]).unwrap();
        damage(&project, TURN, b"");
        assert_eq!(set_aside_unreadable(&common), [TURN]);
        let aside = common.join(ASIDE).join("raccoon-checkpoints/session/tab-1");
        assert_eq!(std::fs::read(aside.join("start")).unwrap(), b"not an id\n");
        assert_eq!(std::fs::read(aside.join("start.2")).unwrap(), b"");
        for kept in ["refs/raccoon-checkpoints/session/tab-3/start", "refs/raccoon-checkpoints/session/tab-4/start", "refs/raccoon-checkpoints/session/tab-3/index.lock", "refs/heads/someone", "refs/raccoon-checkpoints-of-another/start"] {
            assert!(common.join(kept).exists(), "{kept}");
        }
    }

    #[test]
    fn an_older_value_that_comes_back_is_not_taken_for_the_one_that_was_damaged() {
        let _home = crate::store::temp_home();
        let (_dir, project, tree) = fixture();
        std::fs::write(project.join("later.txt"), "later").unwrap();
        run(&project, &["add", "."]).unwrap();
        let later = run(&project, &["write-tree"]).unwrap().trim().to_string();
        run(&project, &["pack-refs", "--all"]).unwrap();
        run(&project, &["update-ref", TURN, &later]).unwrap();
        assert!(holds(&project, "session", "tab-1", "start", &later));
        damage(&project, TURN, &[0; 41]);
        assert_eq!(set_aside_unreadable(&common_dir(&project).unwrap()), [TURN]);
        assert!(exists(&project, "session", "tab-1", "start").unwrap(), "Git shows the packed one again");
        assert!(!holds(&project, "session", "tab-1", "start", &later));
        assert!(holds(&project, "session", "tab-1", "start", &tree));
    }

    /// An id no object has. With `bytes`, its file is there and holds those.
    fn lose(project: &Path, bytes: Option<&[u8]>) -> String {
        let id = "1".repeat(40);
        let file = project.join(".git/objects").join(&id[..2]).join(&id[2..]);
        let _ = std::fs::remove_file(&file);
        if let Some(bytes) = bytes {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, bytes).unwrap();
        }
        id
    }

    #[test]
    fn a_ref_of_ours_whose_object_was_lost_no_longer_stops_a_fetch() {
        let _home = crate::store::temp_home();
        for bytes in [None, Some(&b""[..]), Some(&b"\0\0\0\0\0\0\0\0"[..])] {
            let (_dir, project, tree) = fixture();
            let id = lose(&project, bytes);
            damage(&project, TURN, format!("{id}\n").as_bytes());
            let plain = git_in(&project, &["fetch"]).args(["fetch", "-q", "origin"]).output().unwrap();
            assert!(!plain.status.success(), "{bytes:?}");

            assert!(crate::branch_overview::fetch(&project), "{bytes:?}");
            assert_eq!(object_id(&project.join(".git").join(ASIDE).join("raccoon-checkpoints/session/tab-1/start")), Some(id));
            assert!(holds(&project, "session", "tab-2", "start", &tree), "one that works stays");
            assert!(was_damaged(&project, TURN));
            // Written again, it is not damaged any more, and the old one is kept.
            pin(&project, "session", "tab-1", "start", &tree).unwrap();
            assert!(!was_damaged(&project, TURN));
            assert!(project.join(".git").join(ASIDE).join("raccoon-checkpoints/session/tab-1/start.2").exists());
        }
    }

    #[test]
    fn a_ref_stays_where_it_is_not_certain_that_its_object_was_lost() {
        let _home = crate::store::temp_home();
        let (_dir, project, _) = fixture();
        let common = common_dir(&project).unwrap();
        let moved = || set_aside_lost(&project, &common);
        // Git cannot read this file, and it is not what a power cut leaves.
        let id = lose(&project, Some(b"something else"));
        damage(&project, TURN, format!("{id}\n").as_bytes());
        assert!(moved().is_empty());
        lose(&project, None);
        // The object may be in the repository this one borrows from.
        let alternates = common.join("objects/info/alternates");
        std::fs::write(&alternates, "/nowhere\n").unwrap();
        assert!(moved().is_empty());
        std::fs::remove_file(&alternates).unwrap();
        // In a partial clone it is still at the remote.
        run(&project, &["config", "remote.origin.promisor", "true"]).unwrap();
        assert!(moved().is_empty());
        run(&project, &["config", "--unset", "remote.origin.promisor"]).unwrap();
        damage(&project, "refs/heads/someone", format!("{id}\n").as_bytes());
        assert_eq!(moved(), [TURN]);
        assert!(common.join("refs/heads/someone").exists());
    }

    #[test]
    fn a_packed_ref_whose_object_was_lost_is_named_and_left_alone() {
        let _home = crate::store::temp_home();
        let (_dir, project, _) = fixture();
        std::fs::remove_file(project.join(".git").join(TURN)).unwrap();
        let packed = format!("# pack-refs with: peeled fully-peeled sorted \n{} {TURN}\n", lose(&project, None));
        std::fs::write(project.join(".git/packed-refs"), &packed).unwrap();
        let error = pull(&project).unwrap_err().to_string();
        assert!(error.contains(&format!("git update-ref -d {TURN}")), "{error}");
        assert_eq!(std::fs::read_to_string(project.join(".git/packed-refs")).unwrap(), packed);
        // One of that name was moved aside before: trying again still does not help.
        damage(&project, &format!("{ASIDE}/raccoon-checkpoints/session/tab-1/start"), b"");
        let said = explain(&project, &format!("fatal: bad object {TURN}")).unwrap();
        assert!(said.contains("git update-ref -d"), "{said}");
        std::fs::remove_file(project.join(".git/packed-refs")).unwrap();
        let said = explain(&project, &format!("fatal: bad object {TURN}")).unwrap();
        assert!(said.contains("try again"), "{said}");
        assert_eq!(explain(&project, "fatal: bad object refs/heads/main"), None);
        assert_eq!(explain(&project, "fatal: could not read from remote"), None);
    }

    #[test]
    fn remote_errors_and_unsafe_ref_names_never_produce_shell_hints_or_traverse_paths() {
        let _home = crate::store::temp_home();
        let (_dir, project, _) = fixture();
        // A malicious remote sideband message must never turn into a shell command hint.
        assert_eq!(explain(&project, &format!("remote: fatal: bad object {TURN};touch /tmp/pwn")), None);
        assert_eq!(explain(&project, &format!("remote: bad object {TURN}")), None);
        // Shell metacharacters and path traversal segments are always rejected.
        assert_eq!(explain(&project, "fatal: bad object refs/raccoon-checkpoints/a;id"), None);
        assert_eq!(explain(&project, "fatal: bad object refs/raccoon-checkpoints/../../HEAD"), None);
        assert!(!was_damaged(&project, "refs/raccoon-checkpoints/../../HEAD"));
        assert!(!was_damaged(&project, "refs/raccoon-checkpoints/a\\..\\HEAD"));
    }
}
