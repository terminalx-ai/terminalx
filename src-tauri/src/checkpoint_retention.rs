//! Bounded retention per checkout. Callers hold the checkpoint workspace lock.
use super::*;
use std::collections::BTreeMap;
use std::io::Write;
use std::process::Stdio;

const MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_GROUPS: usize = 50;
/// How many groups above the limit one checkpoint lets go. A turn adds one, so
/// this keeps up; many at once are for [`trim_in_steps`], since the next
/// message waits for the lock this runs under.
const EVICT_WITH_A_PIN: usize = 4;
/// How many [`trim_in_steps`] lets go under one lock, with a single Git start.
const EVICT_IN_A_STEP: usize = 20;
const BETWEEN_STEPS: std::time::Duration = std::time::Duration::from_millis(500);
/// Run expensive `git rev-list --objects --disk-usage` periodically in the
/// background rather than synchronously on every turn start/end.
const BYTE_TRIM_EVERY_PINS: u64 = 10;
const BYTE_TRIM_INTERVAL_SECS: i64 = 300;

#[cfg(test)]
thread_local! {
    static TEST_DISK_BYTES_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

#[derive(Default, Serialize, Deserialize)]
struct Ledger {
    clock: u64,
    #[serde(default)]
    last_byte_trim_clock: u64,
    #[serde(default)]
    last_byte_trim_at: i64,
    groups: BTreeMap<String, Group>,
}
#[derive(Default, Serialize, Deserialize)]
struct Group {
    touched: u64,
    // Keep the old ledger shape readable. Values used to be logical tree sizes;
    // only the ref names matter now. Git counts unique on-disk objects below.
    refs: BTreeMap<String, u64>,
}

fn run_input(cwd: &Path, args: &[&str], input: &str) -> Result<String> {
    let _permit = crate::git_limiter::acquire_current();
    let mut child = git()
        .current_dir(cwd)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let written = child.stdin.take().unwrap().write_all(input.as_bytes());
    let output = child.wait_with_output()?;
    written?;
    if !output.status.success() {
        bail!("git {}: {}", args.join(" "), String::from_utf8_lossy(&output.stderr));
    }
    Ok(String::from_utf8(output.stdout)?)
}

fn disk_bytes(cwd: &Path, ledger: &Ledger) -> Result<u64> {
    #[cfg(test)]
    TEST_DISK_BYTES_CALLS.with(|c| c.set(c.get() + 1));
    let refs: Vec<_> = ledger.groups.values().flat_map(|group| group.refs.keys().map(String::as_str)).collect();
    if refs.is_empty() {
        return Ok(0);
    }
    // Tree refs share unchanged blobs and subtrees. Count their union once, using
    // Git's on-disk sizes, rather than charging the whole checkout for every ref.
    Ok(run_input(cwd, &["rev-list", "--objects", "--disk-usage", "--stdin"], &refs.join("\n"))?
        .trim()
        .parse()?)
}

fn ledger_path(cwd: &Path) -> Result<PathBuf> {
    let dir = run(cwd, &["rev-parse", "--absolute-git-dir"])?;
    Ok(Path::new(crate::git::path_line(&dir)).join("raccoon-checkpoint-retention.json"))
}

fn root_and_ledger_path(cwd: &Path) -> Result<(String, PathBuf)> {
    let raw = run(cwd, &["rev-parse", "--show-toplevel", "--absolute-git-dir"])?;
    let mut lines = raw.split('\n');
    let root = crate::git::path_line(lines.next().context("missing checkout root")?).to_string();
    let git_dir = crate::git::path_line(lines.next().context("missing git dir")?);
    Ok((root, Path::new(git_dir).join("raccoon-checkpoint-retention.json")))
}

/// The ledger, to be written again: only under the workspace lock. It is saved
/// without a flush, so a computer that stops can leave it empty, full of zeros
/// or cut off. It only repeats what the refs and the turns say, so such a one
/// is set aside and [`pin`] builds it anew: an error here would end every later
/// checkpoint in this checkout, and with it Undo.
fn load(path: &Path) -> Result<Ledger> {
    crate::store::read_json_or_quarantine(path)
}

/// The ledger only to look at, without the lock: one that cannot be read tells
/// nothing, and stays where it is for [`load`].
fn peek(path: &Path) -> Result<Ledger> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_default()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Ledger::default()),
        Err(error) => Err(error.into()),
    }
}

/// Give the groups of a ledger that is built anew their age back, from when
/// their turns began: the next eviction takes the oldest, not just any. One no
/// turn is known for counts as the newest, so that it does not go first.
fn date_groups(ledger: &mut Ledger, began: &BTreeMap<String, i64>) {
    let mut by_age: Vec<_> = ledger.groups.iter_mut().map(|(name, group)| (began.get(name).copied().unwrap_or(i64::MAX), group)).collect();
    by_age.sort_by_key(|(began, _)| *began);
    for (_, group) in by_age {
        ledger.clock += 1;
        group.touched = ledger.clock;
    }
}

fn protected_groups(ledger: &Ledger, state: &crate::checkpoints::RetentionState) -> BTreeSet<String> {
    let mut protected = state.protected.clone();
    if state.running {
        // Unknown legacy groups cannot be safely dated relative to a running turn.
        protected.extend(ledger.groups.keys().filter(|group| !state.owned.contains(*group)).cloned());
    }
    protected
}

fn byte_trim_due(ledger: &Ledger, now_secs: i64) -> bool {
    if ledger.groups.len() <= 1 {
        return false;
    }
    if ledger.clock.saturating_sub(ledger.last_byte_trim_clock) >= BYTE_TRIM_EVERY_PINS {
        return true;
    }
    ledger.last_byte_trim_at > 0 && now_secs.saturating_sub(ledger.last_byte_trim_at) >= BYTE_TRIM_INTERVAL_SECS
}

/// Publish `input`. A ref that cannot be read cannot be replaced either, so
/// one of ours is moved aside and the whole batch, of which nothing was
/// written, is tried once more.
fn write_refs(cwd: &Path, input: &str) -> Result<()> {
    let args = [refs::DURABLE[0], refs::DURABLE[1], "update-ref", "--stdin"];
    let Err(error) = run_input(cwd, &args, input) else { return Ok(()) };
    if common_dir(cwd).is_none_or(|common| refs::set_aside_unreadable(&common).is_empty()) {
        return Err(error);
    }
    run_input(cwd, &args, input).map(|_| ())
}

pub fn pin(cwd: &Path, updates: &[(String, &str)]) -> Result<()> {
    if updates.is_empty() {
        return Ok(());
    }
    let common = refs::mend(cwd);
    let (root, path) = root_and_ledger_path(cwd)?;
    let mut ledger = load(&path)?;
    let refs = run(cwd, &["for-each-ref", "--format=%(refname)", "refs/raccoon-checkpoints/"])?;
    let present: BTreeSet<_> = refs.lines().collect();
    ledger.groups.retain(|group_name, group| {
        group.refs.retain(|name, _| {
            name.starts_with("refs/raccoon-checkpoints/")
                && name.rsplit_once('/').is_some_and(|(parent, _)| parent == group_name)
                && present.contains(name.as_str())
        });
        !group.refs.is_empty()
    });
    let state = crate::checkpoints::retention_state(&root)?;
    let mut owned = state.owned.clone();
    let current: BTreeSet<_> = updates.iter().map(|(name, _)| name.rsplit_once('/').unwrap().0.to_string()).collect();
    owned.extend(current.iter().cloned());
    // Git worktrees share refs. Adopt only refs owned by this checkout.
    for name in present {
        let Some((parent, _)) = name.rsplit_once('/') else { continue };
        if owned.contains(parent) || state.discard_prefixes.iter().any(|prefix| name.starts_with(prefix)) {
            ledger.groups.entry(parent.to_string()).or_default().refs.insert(name.to_string(), 0);
        }
    }
    // Every pin moves the clock, so only a new ledger stands at 0.
    if ledger.clock == 0 {
        date_groups(&mut ledger, &state.began);
    }
    ledger.clock = ledger.clock.saturating_add(1);
    let mut input = String::from("start\n");
    for (name, tree) in updates {
        let group = ledger.groups.entry(name.rsplit_once('/').unwrap().0.to_string()).or_default();
        group.touched = ledger.clock;
        group.refs.insert(name.clone(), 0);
        input.push_str(&format!("update {name} {tree}\n"));
    }
    input.push_str("prepare\ncommit\n");
    // Record ownership before publishing refs so a failed write cannot orphan them.
    crate::store::write_json_nosync(&path, &ledger)?;
    write_refs(cwd, &input)?;
    if let Some(common) = common {
        refs::works_again(&common, updates.iter().map(|(name, _)| name.as_str()));
    }
    let mut protected = protected_groups(&ledger, &state);
    protected.extend(current);
    let excess = ledger.groups.len().saturating_sub(MAX_GROUPS);
    let evicted = evict_oldest(cwd, &mut ledger, &protected, excess.min(EVICT_WITH_A_PIN))?;
    if evicted > 0 {
        crate::store::write_json_nosync(&path, &ledger)?;
    }
    if evicted < excess && evicted == EVICT_WITH_A_PIN {
        schedule_trim(PathBuf::from(&root));
    }
    if byte_trim_due(&ledger, chrono::Utc::now().timestamp()) {
        schedule(PathBuf::from(root), true);
    }
    Ok(())
}

/// How many more turns in this checkout `group` lasts before the count limit
/// removes it: each new turn adds a group, and past [`MAX_GROUPS`] the least
/// recently touched one goes. So with `newer` groups touched after it, it
/// goes on the `MAX_GROUPS - newer`th. None when the ledger does not hold it,
/// or when it outlived the limit already, which only a protected group does.
/// The size limit cannot be foreseen without asking Git, so it is not counted.
pub fn remaining(cwd: &Path, group: &str) -> Result<Option<usize>> {
    let ledger = peek(&ledger_path(cwd)?)?;
    Ok(remaining_in(&ledger, group, MAX_GROUPS))
}

fn remaining_in(ledger: &Ledger, group: &str, max_groups: usize) -> Option<usize> {
    let touched = ledger.groups.get(group)?.touched;
    let newer = ledger.groups.values().filter(|other| other.touched > touched).count();
    max_groups.checked_sub(newer).filter(|left| *left > 0)
}

/// Let go of the `most` oldest groups that are not protected, with one Git
/// start for all of them. Says how many there were.
fn evict_oldest(cwd: &Path, ledger: &mut Ledger, protected: &BTreeSet<String>, most: usize) -> Result<usize> {
    let mut oldest: Vec<_> = ledger.groups.iter().filter(|(name, _)| !protected.contains(*name)).map(|(name, group)| (group.touched, name.clone())).collect();
    oldest.sort();
    oldest.truncate(most);
    if oldest.is_empty() {
        return Ok(0);
    }
    let mut input = String::from("start\n");
    for name in oldest.iter().flat_map(|(_, group)| ledger.groups[group].refs.keys()) {
        input.push_str(&format!("delete {name}\n"));
    }
    input.push_str("prepare\ncommit\n");
    run_input(cwd, &["update-ref", "--stdin"], &input)?;
    for (_, group) in &oldest {
        ledger.groups.remove(group);
    }
    Ok(oldest.len())
}

/// One step of [`trim_in_steps`], under the workspace lock. Says whether there is more to do.
fn trim_step(cwd: &Path) -> Result<bool> {
    let (root, path) = root_and_ledger_path(cwd)?;
    let mut ledger = load(&path)?;
    let excess = ledger.groups.len().saturating_sub(MAX_GROUPS);
    if excess == 0 {
        return Ok(false);
    }
    let protected = protected_groups(&ledger, &crate::checkpoints::retention_state(&root)?);
    let evicted = evict_oldest(cwd, &mut ledger, &protected, excess.min(EVICT_IN_A_STEP))?;
    if evicted > 0 {
        crate::store::write_json_nosync(&path, &ledger)?;
    }
    Ok(evicted == EVICT_IN_A_STEP && excess > evicted)
}

/// Bring a checkout with far more checkpoints than the limit back to it, a few
/// at a time and with a pause between. A message that waits goes first, so one
/// waits for a single step at most.
fn trim_in_steps(root: &str, pause: &dyn Fn(), waits: &dyn Fn() -> bool) -> Result<()> {
    loop {
        while waits() {
            pause();
        }
        if !crate::checkpoints::workspace_locked(root, || trim_step(Path::new(root)))? {
            return Ok(());
        }
        pause();
    }
}

/// Bring a checkout whose checkpoints take more than `max_bytes` back to it, by
/// way of the count, which is cheaper. Measuring takes seconds in a checkout
/// with many, so it is done without the lock; under it one goes at a time.
fn trim_bytes_in_steps(root: &str, max_bytes: u64, pause: &dyn Fn(), waits: &dyn Fn() -> bool) -> Result<()> {
    trim_in_steps(root, pause, waits)?;
    let cwd = Path::new(root);
    let path = ledger_path(cwd)?;
    loop {
        // One that goes meanwhile fails the measuring. It is due again with the next checkpoint.
        let fits = disk_bytes(cwd, &peek(&path)?)? <= max_bytes;
        while waits() {
            pause();
        }
        if !crate::checkpoints::workspace_locked(root, || bytes_step(cwd, fits))? {
            return Ok(());
        }
        pause();
    }
}

/// One step of [`trim_bytes_in_steps`], under the workspace lock. Says whether there may be more to do.
fn bytes_step(cwd: &Path, fits: bool) -> Result<bool> {
    let (root, path) = root_and_ledger_path(cwd)?;
    let mut ledger = load(&path)?;
    let evicted = !fits && {
        let protected = protected_groups(&ledger, &crate::checkpoints::retention_state(&root)?);
        evict_oldest(cwd, &mut ledger, &protected, 1)? > 0
    };
    if !evicted {
        ledger.last_byte_trim_clock = ledger.clock;
        ledger.last_byte_trim_at = chrono::Utc::now().timestamp();
    }
    crate::store::write_json_nosync(&path, &ledger)?;
    Ok(evicted)
}

static TRIMMING: std::sync::LazyLock<std::sync::Mutex<BTreeSet<PathBuf>>> = std::sync::LazyLock::new(Default::default);

/// [`trim_in_steps`] in the background, once at a time for each checkout.
pub(crate) fn schedule_trim(root: PathBuf) {
    schedule(root, false);
}

/// The same, and with `bytes` [`trim_bytes_in_steps`] after it.
fn schedule(root: PathBuf, bytes: bool) {
    // A test's home is its own thread's; it takes the steps itself.
    if cfg!(test) || !TRIMMING.lock().unwrap_or_else(|e| e.into_inner()).insert(root.clone()) {
        return;
    }
    struct Done(PathBuf);
    impl Drop for Done {
        fn drop(&mut self) {
            TRIMMING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
        }
    }
    let done = Done(root);
    let spawned = std::thread::Builder::new().name("checkpoint-trim".into()).spawn(move || {
        let Some(root) = done.0.to_str().filter(|_| done.0.exists()) else { return };
        let trimmed = crate::git_limiter::with_lane(crate::git_limiter::GitLane::Checkpoint, || {
            let (pause, waits) = (|| std::thread::sleep(BETWEEN_STEPS), crate::checkpoints::message_waits);
            if bytes { trim_bytes_in_steps(root, MAX_BYTES, &pause, &waits) } else { trim_in_steps(root, &pause, &waits) }
        });
        if let Err(error) = trimmed {
            log::warn!("let old checkpoints of {root} go: {error:#}");
        }
    });
    if let Err(error) = spawned {
        log::warn!("start letting old checkpoints go: {error}");
    }
}

#[cfg(test)]
fn trim_bytes(cwd: &Path, ledger: &mut Ledger, protected: &BTreeSet<String>, max_bytes: u64) -> Result<bool> {
    let mut evicted = false;
    while disk_bytes(cwd, ledger)? > max_bytes {
        if evict_oldest(cwd, ledger, protected, 1)? == 0 {
            break;
        }
        evicted = true;
    }
    Ok(evicted)
}

#[cfg(test)]
fn trim(cwd: &Path, ledger: &mut Ledger, protected: &BTreeSet<String>, max_groups: usize, max_bytes: u64) -> Result<()> {
    // These are soft limits while a turn runs. Never sacrifice overlap evidence
    // or the current operation's backup to meet a storage target. A later pin
    // resumes eviction once the running window closes.
    let excess = ledger.groups.len().saturating_sub(max_groups);
    evict_oldest(cwd, ledger, protected, excess)?;
    trim_bytes(cwd, ledger, protected, max_bytes)?;
    Ok(())
}

#[cfg(test)]
pub fn enforce_for_test(cwd: &Path, max_groups: usize, max_bytes: u64) -> Result<()> {
    let path = ledger_path(cwd)?;
    let mut ledger = load(&path)?;
    let root = run(cwd, &["rev-parse", "--show-toplevel"])?;
    let state = crate::checkpoints::retention_state(crate::git::path_line(&root))?;
    let protected = protected_groups(&ledger, &state);
    trim(cwd, &mut ledger, &protected, max_groups, max_bytes)?;
    crate::store::write_json(&path, &ledger)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_checkpoint_says_how_many_turns_remain_before_it_expires() {
        let mut ledger = Ledger::default();
        for (n, name) in ["old", "middle", "new"].into_iter().enumerate() {
            ledger.groups.insert(name.into(), Group { touched: n as u64 + 1, refs: BTreeMap::new() });
        }
        // With room for 3, the oldest goes on the next turn, the newest in 3.
        assert_eq!(remaining_in(&ledger, "old", 3), Some(1));
        assert_eq!(remaining_in(&ledger, "middle", 3), Some(2));
        assert_eq!(remaining_in(&ledger, "new", 3), Some(3));
        assert_eq!(remaining_in(&ledger, "gone", 3), None, "a group the ledger does not hold");
        assert_eq!(remaining_in(&ledger, "old", 2), None, "one already past the limit is protected, not about to go");
    }

    #[test]
    fn a_damaged_ref_does_not_stop_the_next_pin_under_its_name() {
        let _home = crate::store::temp_home();
        let repo = super::super::super::tests::repo();
        let cwd = repo.path();
        let tree = snapshot_tree(cwd).unwrap();
        let name = "refs/raccoon-checkpoints/session/discard-backup/start";
        pin(cwd, &[(name.into(), &tree)]).unwrap();
        std::fs::write(cwd.join(".git").join(name), [0; 41]).unwrap();
        pin(cwd, &[(name.into(), &tree)]).unwrap();
        assert_eq!(run(cwd, &["rev-parse", name]).unwrap().trim(), tree);
    }

    #[test]
    fn counts_shared_objects_once_and_adopts_legacy_refs_without_other_worktrees() {
        let _home = crate::store::temp_home();
        let repo = super::super::super::tests::repo();
        std::fs::write(repo.path().join("large.txt"), vec![b'x'; 1024 * 1024]).unwrap();
        let tree = snapshot_tree(repo.path()).unwrap();
        let start = "refs/raccoon-checkpoints/session/tab-1/start";
        let foreign = "refs/raccoon-checkpoints/another-worktree/tab-1/start";
        run(repo.path(), &["update-ref", foreign, &tree]).unwrap();
        run(repo.path(), &["update-ref", start, &tree]).unwrap();
        pin(repo.path(), &[("refs/raccoon-checkpoints/session/tab-1/end".into(), &tree)]).unwrap();
        let ledger = load(&ledger_path(repo.path()).unwrap()).unwrap();
        assert_eq!(ledger.groups["refs/raccoon-checkpoints/session/tab-1"].refs.len(), 2);
        let single: u64 = run(repo.path(), &["rev-list", "--objects", "--disk-usage", &tree])
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert_eq!(
            disk_bytes(repo.path(), &ledger).unwrap(),
            single,
            "two refs must not count identical objects twice"
        );
        assert!(single < 1024 * 1024, "use disk storage, not logical file size");
        std::fs::write(repo.path().join("a.txt"), "a new version\n").unwrap();
        let changed = snapshot_tree(repo.path()).unwrap();
        pin(repo.path(), &[("refs/raccoon-checkpoints/session/tab-2/end".into(), &changed)]).unwrap();
        let combined = load(&ledger_path(repo.path()).unwrap()).unwrap();
        let changed_bytes: u64 = run(repo.path(), &["rev-list", "--objects", "--disk-usage", &changed])
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let shared_bytes = disk_bytes(repo.path(), &combined).unwrap();
        assert!(shared_bytes > single);
        assert!(
            shared_bytes < single + changed_bytes,
            "different snapshots must share the unchanged objects too"
        );
        assert_eq!(ledger.groups.len(), 1);
        assert_eq!(combined.groups.len(), 2);
        assert!(run_ok(repo.path(), &["show-ref", "--verify", foreign]));
    }

    #[test]
    fn far_too_many_checkpoints_go_in_small_steps_and_a_message_goes_first() {
        let _home = crate::store::temp_home();
        let repo = super::super::super::tests::repo();
        let cwd = repo.path();
        let tree = snapshot_tree(cwd).unwrap();
        let group = |i: usize| format!("refs/raccoon-checkpoints/session/tab-{i}");
        let mut ledger = Ledger { clock: 1000, ..Ledger::default() };
        let mut input = String::from("start\n");
        // By name another order than by age.
        for i in 0..MAX_GROUPS + 45 {
            input.push_str(&format!("create {}/start {tree}\n", group(i)));
            ledger.groups.insert(group(i), Group { touched: i as u64, refs: BTreeMap::from([(format!("{}/start", group(i)), 0)]) });
        }
        run_input(cwd, &["update-ref", "--stdin"], &(input + "prepare\ncommit\n")).unwrap();
        let path = ledger_path(cwd).unwrap();
        crate::store::write_json(&path, &ledger).unwrap();
        let kept = || load(&path).unwrap().groups.len();

        pin(cwd, &[("refs/raccoon-checkpoints/session/new/start".into(), &tree)]).unwrap();
        assert_eq!(kept(), MAX_GROUPS + 46 - EVICT_WITH_A_PIN, "the next message does not wait for all of them");

        let root = run(cwd, &["rev-parse", "--show-toplevel"]).unwrap();
        let (asked, seen) = (std::cell::Cell::new(0), std::cell::RefCell::new(Vec::new()));
        crate::git::take_starts_for_test();
        trim_in_steps(
            crate::git::path_line(&root),
            &|| seen.borrow_mut().push(kept()),
            // A message stands there before the second step, for two looks.
            &|| { asked.set(asked.get() + 1); matches!(asked.get(), 2 | 3) },
        )
        .unwrap();
        let first = MAX_GROUPS + 42 - EVICT_IN_A_STEP;
        assert_eq!(*seen.borrow(), [first, first, first, first - EVICT_IN_A_STEP], "nothing goes while a message waits");
        assert_eq!(kept(), MAX_GROUPS);
        // [`run_input`] gives its commands no name there: only these are written with it.
        let updates = crate::git::take_starts_for_test().into_iter().filter(String::is_empty).count();
        assert_eq!(updates, 3, "one start for each step");
        let there = |name: &str| run_ok(cwd, &["show-ref", "--verify", "--quiet", &format!("{name}/start")]);
        assert!(!there(&group(45)) && there(&group(46)), "the oldest went");
        assert!(there("refs/raccoon-checkpoints/session/new"));
    }

    #[test]
    fn retention_evicts_whole_oldest_groups_for_count_and_unique_bytes() {
        let _home = crate::store::temp_home();
        let repo = super::super::super::tests::repo();
        let cwd = repo.path();
        let tree = snapshot_tree(cwd).unwrap();
        let mut ledger = Ledger::default();
        for i in 0..4 {
            let group = format!("refs/raccoon-checkpoints/session/tab-{i}");
            let name = format!("{group}/start");
            let end = format!("{group}/end");
            run(cwd, &["update-ref", &name, &tree]).unwrap();
            run(cwd, &["update-ref", &end, &tree]).unwrap();
            ledger.groups.insert(
                group,
                Group {
                    touched: i,
                    refs: BTreeMap::from([(name, 0), (end, 0)]),
                },
            );
        }
        let current = "refs/raccoon-checkpoints/session/tab-3";
        let protected = BTreeSet::from([current.to_string()]);
        trim(cwd, &mut ledger, &protected, 3, u64::MAX).unwrap();
        assert_eq!(ledger.groups.len(), 3);
        assert!(!run_ok(cwd, &["show-ref", "--verify", "refs/raccoon-checkpoints/session/tab-0/start"]));
        assert!(!run_ok(cwd, &["show-ref", "--verify", "refs/raccoon-checkpoints/session/tab-0/end"]));
        trim(cwd, &mut ledger, &protected, 3, 0).unwrap();
        assert_eq!(ledger.groups.len(), 1, "even an undersized budget cannot evict the protected current group");
        assert!(run_ok(cwd, &["show-ref", "--verify", &format!("{current}/start")]));
    }

    #[cfg_attr(windows, ignore = "Windows does not allow a file name that ends in a space")]
    #[test]
    fn the_ledger_lives_in_a_git_dir_whose_name_ends_in_a_space() {
        let dir = tempfile::tempdir().unwrap();
        let (work, git_dir) = (dir.path().join("work "), dir.path().join("git dir "));
        crate::git::run(dir.path(), &["init", "-q", "--separate-git-dir", git_dir.to_str().unwrap(), work.to_str().unwrap()]).unwrap();
        let ledger = ledger_path(&work).unwrap();
        assert_eq!(crate::paths::canonicalize(ledger.parent().unwrap()).unwrap(), crate::paths::canonicalize(&git_dir).unwrap());
    }

    #[test]
    fn pin_skips_synchronous_disk_usage_and_throttles_periodic_byte_trim() {
        let _home = crate::store::temp_home();
        let repo = super::super::super::tests::repo();
        let cwd = repo.path();
        let tree = snapshot_tree(cwd).unwrap();

        TEST_DISK_BYTES_CALLS.with(|c| c.set(0));
        for i in 0..4 {
            pin(cwd, &[(format!("refs/raccoon-checkpoints/session/tab-{i}/start"), &tree)]).unwrap();
        }
        assert_eq!(
            TEST_DISK_BYTES_CALLS.with(|c| c.get()),
            0,
            "pin() must not synchronously run git rev-list --disk-usage on every turn"
        );

        let mut ledger = load(&ledger_path(cwd).unwrap()).unwrap();
        assert!(!byte_trim_due(&ledger, 1_000), "below pin threshold on fresh ledger");
        ledger.clock = BYTE_TRIM_EVERY_PINS;
        assert!(byte_trim_due(&ledger, 1_000), "due once pin threshold reached");
        ledger.last_byte_trim_clock = ledger.clock;
        ledger.last_byte_trim_at = 1_000;
        assert!(!byte_trim_due(&ledger, 1_100), "throttled before interval elapses");
        assert!(byte_trim_due(&ledger, 1_000 + BYTE_TRIM_INTERVAL_SECS), "due after interval elapses");

        // Explicit byte trim runs disk_bytes and updates ledger timestamps.
        let root = run(cwd, &["rev-parse", "--show-toplevel"]).unwrap();
        let (asked, seen) = (std::cell::Cell::new(0), std::cell::RefCell::new(Vec::new()));
        let kept = || load(&ledger_path(cwd).unwrap()).unwrap().groups.len();
        // The count is asked for once first. Then a message stands there before the second one goes.
        trim_bytes_in_steps(crate::git::path_line(&root), 0, &|| seen.borrow_mut().push(kept()), &|| { asked.set(asked.get() + 1); asked.get() == 3 }).unwrap();
        assert_eq!(*seen.borrow(), [3, 3, 2, 1, 0], "one under each lock, and none while a message waits");
        assert!(TEST_DISK_BYTES_CALLS.with(|c| c.get()) >= 1);
        let after = load(&ledger_path(cwd).unwrap()).unwrap();
        assert_eq!(after.last_byte_trim_clock, after.clock);
        assert!(after.last_byte_trim_at > 0);
    }
}
