//! Install a skill from a Git repository (Skills › Install from git…).
//!
//! Two steps, as a copy between the agents (`agent_configs`) has: a preview,
//! then the install the reader chose. The preview downloads the repository
//! into a private folder under `$TERMINALX_HOME/skill-installs`: a shallow
//! clone over `https://` only, without a checkout, with no hooks, no
//! submodules and no prompt. Git's own listing of the commit is checked
//! first (links, submodules, paths, the file and size limits), and only the
//! skill folders that pass are checked out, with links written as plain
//! files so none is ever followed. The install copies the chosen folder
//! into Claude Code's or Codex's skills folder through `agent_configs`,
//! which backs up a skill of that name before it is replaced. The download
//! is removed after the install, when it fails, when the preview is put
//! away, and when it is canceled; one the app did not outlive is removed by
//! the next preview.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::agent_configs::{self, Direction, Homes, SkillPlace, Written, SKILL_BYTES_LIMIT, SKILL_FILE_LIMIT};
use crate::cloud_agents::launch::{LOW_SPEED_LIMIT, LOW_SPEED_TIME};
use crate::git::RunError;

/// How long a download may take. A stalled transfer stops long before this
/// (`LOW_SPEED_TIME`); a skill repository that is still arriving after it is
/// not one to install.
const DOWNLOAD_TIME: Duration = Duration::from_secs(10 * 60);
/// How long Git may take to list or check out what it already downloaded.
const LOCAL_STEP_TIME: Duration = Duration::from_secs(2 * 60);
/// No hook of the clone's template, or of anything else, runs.
const HOOKS_OFF: &str = "core.hooksPath=/dev/null";
/// Git's modes for a symbolic link and for a submodule in a tree.
const LINK_MODE: &str = "120000";
const SUBMODULE_MODE: &str = "160000";
const EXECUTABLE_MODE: &str = "100755";
/// The folder skills are looked for in when no folder is named.
const SKILLS_FOLDER: &str = "skills";
/// Windows keeps these names for devices; a folder cannot have one.
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

// ------------------------------------------------------------------ wire

/// The agent a skill is installed for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Agent {
    Claude,
    Codex,
}

impl Agent {
    fn side(self) -> Direction {
        match self {
            Agent::Claude => Direction::ToClaude,
            Agent::Codex => Direction::ToCodex,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoFile {
    /// Relative to the skill folder, with `/` between folders.
    pub path: String,
    pub bytes: u64,
    /// Git records it as executable, or its mode says so.
    pub executable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallTarget {
    pub agent: Agent,
    #[serde(flatten)]
    pub place: SkillPlace,
}

/// One skill folder found in the repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSkill {
    /// The folder in the repository, `/`-separated; empty for the root.
    pub folder: String,
    /// The name `SKILL.md` declares, which is also the folder it is installed as;
    /// the folder's own name when `SKILL.md` could not be read.
    pub name: String,
    pub description: String,
    pub files: Vec<RepoFile>,
    pub total_bytes: u64,
    pub has_executables: bool,
    /// Where it would land for each agent, and whether a skill of that name is there.
    pub targets: Vec<InstallTarget>,
    /// Why this folder cannot be installed, when it cannot.
    pub problem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPreview {
    /// Names this download for the install, and for putting it away.
    pub token: String,
    pub url: String,
    pub skills: Vec<RepoSkill>,
}

// ------------------------------------------------------------------ checks

/// The repository address, when it is one this install takes: `https://`
/// with a host and a path, no sign-in details, nothing Git could read as an
/// option. Other transports (`http://`, `ssh://`, `git@`, `file://`, a local
/// folder, `ext::`) are refused, as is anything else.
pub(crate) fn checked_url(input: &str) -> Result<String> {
    let input = input.trim();
    if input.is_empty() {
        bail!("Enter the repository's https:// URL.");
    }
    if input.starts_with('-') || input.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("That is not a repository URL.");
    }
    let https = input.get(..8).is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"));
    if !https {
        bail!("Only https:// repository URLs can be installed from.");
    }
    let url = url::Url::parse(input).map_err(|e| anyhow!("That is not a repository URL ({e})."))?;
    if url.scheme() != "https" {
        bail!("Only https:// repository URLs can be installed from.");
    }
    if !url.username().is_empty() || url.password().is_some() {
        bail!("Leave sign-in details out of the URL; private repositories need a stored Git credential.");
    }
    if url.host_str().is_none_or(str::is_empty) {
        bail!("The URL names no host.");
    }
    if url.query().is_some() || url.fragment().is_some() {
        bail!("A repository URL has no ? or # part.");
    }
    if url.path().trim_matches('/').is_empty() {
        bail!("The URL names no repository.");
    }
    Ok(url.to_string())
}

/// A path inside the repository or a skill folder: plain names joined by
/// `/`. Refused: anything absolute, a Windows drive (`C:`), a UNC or device
/// path (`\\server\share`, `//server/share`), a backslash, `.` and `..`,
/// empty parts, and control characters.
pub(crate) fn relative_path(input: &str) -> Result<PathBuf, String> {
    let refuse = |why: &str| Err(format!("{input} {why}"));
    if input.is_empty() {
        return Err("An empty path is not inside the folder".into());
    }
    if input.starts_with('/') || input.starts_with('\\') {
        return refuse("is not inside the folder");
    }
    if input.contains('\\') {
        return refuse("uses \\; folders are separated by /");
    }
    if input.contains(':') {
        return refuse("names a drive or a stream, not a path inside the folder");
    }
    if input.chars().any(char::is_control) {
        return refuse("has a control character in it");
    }
    let mut path = PathBuf::new();
    for part in input.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return refuse("leaves the folder or has an empty part");
        }
        path.push(part);
    }
    if path.components().any(|c| !matches!(c, Component::Normal(_))) {
        return refuse("is not inside the folder");
    }
    Ok(path)
}

/// The folder the reader named, without the `/` it may end with; none for the root.
fn checked_folder(input: &str) -> Result<Option<String>> {
    let folder = input.trim();
    let folder = folder.strip_suffix('/').unwrap_or(folder);
    if folder.is_empty() {
        return Ok(None);
    }
    relative_path(folder).map_err(|e| anyhow!("{e}."))?;
    Ok(Some(folder.to_string()))
}

/// A skill's name as the folder it is installed as: letters, digits, `-`,
/// `_` and `.`, not starting with `.`, not ending with one (Windows drops
/// it), at most 100 characters, and not a name Windows keeps for a device.
pub(crate) fn safe_skill_name(name: &str) -> Result<(), String> {
    let rule = "use only letters, digits, -, _ and ., not starting or ending with .";
    if name.is_empty() || name.len() > 100 {
        return Err(format!("The skill's name `{name}` is not a folder name: {rule}, at most 100 characters."));
    }
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) || name.starts_with('.') || name.ends_with('.') {
        return Err(format!("The skill's name `{name}` is not a folder name: {rule}."));
    }
    let stem = name.split('.').next().unwrap_or(name);
    if RESERVED_NAMES.iter().any(|reserved| stem.eq_ignore_ascii_case(reserved)) {
        return Err(format!("The skill's name `{name}` is a name Windows keeps for a device."));
    }
    Ok(())
}

// ------------------------------------------------------------------ listing

/// One file in the commit as `git ls-tree -r -l` lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Entry {
    mode: String,
    path: String,
    size: Option<u64>,
}

/// `<mode> <type> <object> <size>\t<path>`, each ended by a NUL.
fn parse_listing(text: &str) -> Vec<Entry> {
    text.split('\0')
        .filter(|record| !record.is_empty())
        .filter_map(|record| {
            let (meta, path) = record.split_once('\t')?;
            let mut fields = meta.split_whitespace();
            let mode = fields.next()?.to_string();
            let size = fields.nth(2).and_then(|size| size.parse().ok());
            Some(Entry { mode, path: path.to_string(), size })
        })
        .collect()
}

/// The folder's own part of `path`, or none when `path` is not under it.
fn under<'a>(path: &'a str, folder: &str) -> Option<&'a str> {
    if folder.is_empty() {
        return Some(path);
    }
    path.strip_prefix(folder)?.strip_prefix('/')
}

/// The skill folders of the commit: the one named, else the root and each
/// folder right under `skills/` that holds a `SKILL.md`.
fn candidates(entries: &[Entry], folder: Option<&str>) -> Result<Vec<String>> {
    let holds = |folder: &str| entries.iter().any(|e| under(&e.path, folder) == Some("SKILL.md"));
    if let Some(folder) = folder {
        if !holds(folder) {
            bail!("There is no SKILL.md in {folder}/ in this repository.");
        }
        return Ok(vec![folder.to_string()]);
    }
    let mut found = Vec::new();
    if holds("") {
        found.push(String::new());
    }
    let nested: BTreeSet<String> = entries
        .iter()
        .filter_map(|e| {
            let rest = under(&e.path, SKILLS_FOLDER)?;
            let (name, file) = rest.split_once('/')?;
            (file == "SKILL.md").then(|| format!("{SKILLS_FOLDER}/{name}"))
        })
        .collect();
    found.extend(nested);
    if found.is_empty() {
        bail!("No skill was found: this repository has no SKILL.md at its root or in a folder under {SKILLS_FOLDER}/. Name the folder that holds it.");
    }
    Ok(found)
}

/// The skill folder's files from Git's listing, or why it cannot be installed.
fn listed_files(entries: &[Entry], folder: &str) -> Result<Vec<RepoFile>, String> {
    let mut files = Vec::new();
    let mut bytes = 0u64;
    for entry in entries {
        let Some(rel) = under(&entry.path, folder) else { continue };
        if rel.split('/').any(|part| part == ".git") {
            continue;
        }
        relative_path(rel)?;
        match entry.mode.as_str() {
            LINK_MODE => return Err(format!("{rel} is a symbolic link, and a skill with links in it is not installed")),
            SUBMODULE_MODE => return Err(format!("{rel} is a submodule, which is not downloaded")),
            _ => {}
        }
        if files.len() >= SKILL_FILE_LIMIT {
            return Err(format!("more than {SKILL_FILE_LIMIT} files"));
        }
        let size = entry.size.unwrap_or(0);
        bytes += size;
        if bytes > SKILL_BYTES_LIMIT {
            return Err(format!("larger than {} MB", SKILL_BYTES_LIMIT / 1024 / 1024));
        }
        if rel == "SKILL.md" && size > crate::skills::SKILL_FILE_LIMIT {
            return Err(format!("SKILL.md is larger than {} KB", crate::skills::SKILL_FILE_LIMIT / 1024));
        }
        files.push(RepoFile { path: rel.to_string(), bytes: size, executable: entry.mode == EXECUTABLE_MODE });
    }
    Ok(files)
}

// ------------------------------------------------------------------ on disk

#[cfg(unix)]
fn mode_executable(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn mode_executable(_meta: &fs::Metadata) -> bool {
    false
}

/// A file of the checked-out skill: its path, length, content hash and mode.
#[derive(Debug, Clone, PartialEq, Eq)]
struct DiskFile {
    path: String,
    bytes: u64,
    hash: [u8; 32],
    executable: bool,
}

/// Every file under `dir`, read without following anything: a link of any
/// kind refuses the skill. `.git` is never read. The same limits as Git's
/// listing apply, so a checkout cannot be larger than what was checked.
fn disk_files(dir: &Path) -> Result<Vec<DiskFile>, String> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<DiskFile>, bytes: &mut u64) -> Result<(), String> {
        let mut entries: Vec<_> = fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            if entry.file_name() == ".git" {
                continue;
            }
            let path = entry.path();
            let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let meta = fs::symlink_metadata(&path).map_err(|e| format!("{rel}: {e}"))?;
            if meta.file_type().is_symlink() {
                return Err(format!("{rel} is a link, and a skill with links in it is not installed"));
            }
            if meta.is_dir() {
                walk(root, &path, out, bytes)?;
            } else if meta.is_file() {
                if out.len() >= SKILL_FILE_LIMIT {
                    return Err(format!("more than {SKILL_FILE_LIMIT} files"));
                }
                *bytes += meta.len();
                if *bytes > SKILL_BYTES_LIMIT {
                    return Err(format!("larger than {} MB", SKILL_BYTES_LIMIT / 1024 / 1024));
                }
                let data = fs::read(&path).map_err(|e| format!("{rel}: {e}"))?;
                out.push(DiskFile { path: rel, bytes: meta.len(), hash: Sha256::digest(&data).into(), executable: mode_executable(&meta) });
            } else {
                return Err(format!("{rel} is neither a file nor a folder"));
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(dir, dir, &mut out, &mut 0)?;
    Ok(out)
}

/// Stands for exactly these files with exactly these contents.
fn digest(files: &[DiskFile]) -> String {
    let mut hash = Sha256::new();
    for file in files {
        hash.update(file.path.as_bytes());
        hash.update([0]);
        hash.update(file.hash);
        hash.update([file.executable as u8]);
    }
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

// ------------------------------------------------------------------ git

fn run_error(what: &str, error: RunError, within: Duration) -> anyhow::Error {
    match error {
        RunError::Stopped => anyhow!("The download was canceled."),
        RunError::TimedOut => anyhow!("{what} was not finished after {} minutes and was stopped.", within.as_secs() / 60),
        RunError::Failed(stderr) => anyhow!("{what} failed: {stderr}"),
        RunError::Spawn(error) => anyhow!("Git could not be started: {error}"),
    }
}

/// A shallow clone of `source` into `dest`, without a checkout. Only
/// `protocol` is allowed, for the address and for any redirect; no hook,
/// template or submodule comes with it.
fn download(source: &str, protocol: &str, dest: &Path, within: Duration, stop: &dyn Fn() -> bool) -> Result<()> {
    let parent = dest.parent().context("the download folder has no parent")?;
    let allow = format!("protocol.{protocol}.allow=always");
    let dest_arg = dest.to_string_lossy().into_owned();
    let args = [
        "-c", "protocol.allow=never", "-c", &allow, "-c", LOW_SPEED_LIMIT, "-c", LOW_SPEED_TIME, "-c", HOOKS_OFF,
        "clone", "--depth", "1", "--no-checkout", "--no-tags", "--no-recurse-submodules", "--template=", "--quiet", "--", source, &dest_arg,
    ];
    crate::git::run_within(parent, &args, within, stop).map_err(|e| run_error("Downloading the repository", e, within))
}

fn local_git(repo: &Path, args: &[&str]) -> Result<String> {
    let mut command = crate::git::git();
    command.current_dir(repo).args(args);
    crate::git::output_within(command, LOCAL_STEP_TIME).map_err(|e| run_error("Git", e, LOCAL_STEP_TIME))
}

/// Check out only `folders` (the root as `.`), links as plain files, line
/// endings as committed, and no hook or file-system monitor run. Git LFS, if
/// the reader has it set up, is told to leave its pointer files as they are:
/// a repository's own `.gitattributes` must not start a second download that
/// nothing here has checked.
fn check_out(repo: &Path, folders: &[&str]) -> Result<()> {
    let mut args = vec![
        "-c", HOOKS_OFF, "-c", "core.symlinks=false", "-c", "core.autocrlf=false", "-c", "core.fsmonitor=false",
        "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false",
        "--literal-pathspecs", "checkout", "HEAD", "--",
    ];
    args.extend(folders.iter().map(|folder| if folder.is_empty() { "." } else { folder }));
    local_git(repo, &args).map(|_| ())
}

// ------------------------------------------------------------------ downloads

struct Staged {
    /// The download's own folder; the clone is in `repo` under it.
    dir: PathBuf,
    /// Each installable skill: its folder, name and the digest of its files.
    skills: Vec<(String, String, String)>,
}

#[derive(Default)]
struct State {
    staged: HashMap<String, Staged>,
    /// Folders of downloads still being made, which a sweep leaves alone.
    making: HashSet<PathBuf>,
    canceled: HashMap<String, Arc<AtomicBool>>,
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(Default::default)
}

fn lock() -> std::sync::MutexGuard<'static, State> {
    state().lock().unwrap_or_else(|e| e.into_inner())
}

fn downloads_root() -> Result<PathBuf> {
    crate::store::ensure_dir(crate::store::root()?.join("skill-installs"))
}

/// Remove what is in `root` that no preview of this run holds or is making:
/// downloads left by a run of the app that ended before putting them away.
fn sweep(root: &Path) {
    let keep: HashSet<PathBuf> = {
        let state = lock();
        state.staged.values().map(|s| s.dir.clone()).chain(state.making.iter().cloned()).collect()
    };
    for entry in fs::read_dir(root).into_iter().flatten().flatten() {
        let path = entry.path();
        if !keep.contains(&path) {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

/// Stop the preview started with `id`; what it downloaded is removed. A
/// cancel that arrives before the download has begun is kept for it.
pub fn cancel(id: &str) {
    lock().canceled.entry(id.to_string()).or_default().store(true, Ordering::SeqCst);
}

/// Put a preview away without installing: its download is removed.
pub fn discard(token: &str) {
    if let Some(staged) = lock().staged.remove(token) {
        let _ = fs::remove_dir_all(&staged.dir);
    }
}

// ------------------------------------------------------------------ preview

/// The one transport a download may use, for the address and any redirect.
const PROTOCOL: &str = "https";

/// The URL is checked before anything else happens: a refused one reaches
/// neither the network nor the disk.
pub fn preview(id: &str, url: &str, folder: Option<&str>) -> Result<InstallPreview> {
    let url = checked_url(url)?;
    preview_from(&Homes::current()?, &downloads_root()?, id, &url, PROTOCOL, folder, DOWNLOAD_TIME)
}

/// The preview of `source`, fetched over `protocol` only. `source` has been
/// checked by the caller: `preview` takes an `https://` URL alone.
fn preview_from(homes: &Homes, root: &Path, id: &str, source: &str, protocol: &str, folder: Option<&str>, within: Duration) -> Result<InstallPreview> {
    let folder = folder.map(checked_folder).transpose()?.flatten();
    sweep(root);
    let token = uuid::Uuid::new_v4().simple().to_string();
    let dir = root.join(&token);
    let canceled = {
        let mut state = lock();
        state.making.insert(dir.clone());
        state.canceled.entry(id.to_string()).or_default().clone()
    };
    let result = fs::create_dir(&dir)
        .with_context(|| format!("create {}", dir.display()))
        .and_then(|()| stage(homes, &dir, source, protocol, folder.as_deref(), within, &|| canceled.load(Ordering::SeqCst)));
    let mut state = lock();
    state.making.remove(&dir);
    state.canceled.remove(id);
    match result {
        Ok((skills, staged)) => {
            state.staged.insert(token.clone(), Staged { dir, skills: staged });
            Ok(InstallPreview { token, url: source.to_string(), skills })
        }
        Err(error) => {
            drop(state);
            let _ = fs::remove_dir_all(&dir);
            Err(error)
        }
    }
}

type Stage = (Vec<RepoSkill>, Vec<(String, String, String)>);

fn stage(homes: &Homes, dir: &Path, source: &str, protocol: &str, folder: Option<&str>, within: Duration, stop: &dyn Fn() -> bool) -> Result<Stage> {
    let repo = dir.join("repo");
    download(source, protocol, &repo, within, stop)?;
    if stop() {
        bail!("The download was canceled.");
    }
    let entries = parse_listing(&local_git(&repo, &["ls-tree", "-r", "-l", "-z", "--full-tree", "HEAD"])?);
    let folders = candidates(&entries, folder)?;
    let listed: Vec<(String, Result<Vec<RepoFile>, String>)> = folders.into_iter().map(|f| { let files = listed_files(&entries, &f); (f, files) }).collect();
    let wanted: Vec<&str> = listed.iter().filter(|(_, files)| files.is_ok()).map(|(f, _)| f.as_str()).collect();
    // The root holds every other folder; checking it out alone is enough.
    let wanted: Vec<&str> = if wanted.contains(&"") { vec![""] } else { wanted };
    if !wanted.is_empty() {
        check_out(&repo, &wanted)?;
    }
    let mut skills = Vec::new();
    let mut staged = Vec::new();
    for (folder, files) in listed {
        let fallback = folder.rsplit('/').next().filter(|n| !n.is_empty()).unwrap_or("skill").to_string();
        let skill = match files {
            Err(problem) => refused(folder, fallback, problem),
            Ok(files) => match inspect(homes, &repo, &folder, &files) {
                Ok((skill, sum)) => {
                    staged.push((folder, skill.name.clone(), sum));
                    skill
                }
                Err((name, description, problem)) => RepoSkill { description, ..refused(folder, name.unwrap_or(fallback), problem) },
            },
        };
        skills.push(skill);
    }
    Ok((skills, staged))
}

fn refused(folder: String, name: String, problem: String) -> RepoSkill {
    RepoSkill { folder, name, description: String::new(), files: Vec::new(), total_bytes: 0, has_executables: false, targets: Vec::new(), problem: Some(problem) }
}

type Refusal = (Option<String>, String, String);

/// The checked-out skill folder read as it will be installed: its declared
/// name and description, every file with its size, and where it would land.
fn inspect(homes: &Homes, repo: &Path, folder: &str, listed: &[RepoFile]) -> Result<(RepoSkill, String), Refusal> {
    let dir = if folder.is_empty() { repo.to_path_buf() } else { repo.join(relative_path(folder).map_err(|e| (None, String::new(), e))?) };
    let skill_md = dir.join("SKILL.md");
    let shown_md = if folder.is_empty() { "SKILL.md".to_string() } else { format!("{folder}/SKILL.md") };
    let (name, description) = crate::skills::declared(&skill_md).map_err(|e| (None, String::new(), format!("{e:#}").replace(&skill_md.display().to_string(), &shown_md)))?;
    safe_skill_name(&name).map_err(|e| (Some(name.clone()), description.clone(), e))?;
    let fail = |problem: String| (Some(name.clone()), description.clone(), problem);
    let on_disk = disk_files(&dir).map_err(fail)?;
    let disk_paths: BTreeSet<&str> = on_disk.iter().map(|f| f.path.as_str()).collect();
    let listed_paths: BTreeSet<&str> = listed.iter().map(|f| f.path.as_str()).collect();
    if disk_paths != listed_paths {
        return Err(fail("the files checked out are not the files Git listed for this folder".into()));
    }
    let files: Vec<RepoFile> = on_disk
        .iter()
        .map(|file| RepoFile {
            path: file.path.clone(),
            bytes: file.bytes,
            executable: file.executable || listed.iter().any(|l| l.path == file.path && l.executable),
        })
        .collect();
    let targets = [Agent::Claude, Agent::Codex].into_iter().map(|agent| InstallTarget { agent, place: agent_configs::skill_place(homes, agent.side(), &name) }).collect();
    let skill = RepoSkill {
        folder: folder.to_string(),
        total_bytes: files.iter().map(|f| f.bytes).sum(),
        has_executables: files.iter().any(|f| f.executable),
        files,
        name,
        description,
        targets,
        problem: None,
    };
    Ok((skill, digest(&on_disk)))
}

// ------------------------------------------------------------------ apply

pub fn apply(token: &str, folder: &str, agents: &[Agent]) -> Result<Vec<Written>> {
    apply_in(&Homes::current()?, token, folder, agents)
}

/// Install the previewed skill in `folder` for each of `agents`. The
/// download is removed afterwards whatever happened, so a second try starts
/// from a new preview.
fn apply_in(homes: &Homes, token: &str, folder: &str, agents: &[Agent]) -> Result<Vec<Written>> {
    let staged = lock().staged.remove(token).ok_or_else(|| anyhow!("Nothing was installed: this preview is no longer there. Preview the repository again."))?;
    let result = install_staged(homes, &staged, folder, agents);
    let _ = fs::remove_dir_all(&staged.dir);
    result
}

fn install_staged(homes: &Homes, staged: &Staged, folder: &str, agents: &[Agent]) -> Result<Vec<Written>> {
    let (_, name, sum) = staged.skills.iter().find(|(f, _, _)| f == folder).ok_or_else(|| anyhow!("Nothing was installed: that folder is not a skill this preview can install."))?;
    let agents: BTreeSet<Agent> = agents.iter().copied().collect();
    if agents.is_empty() {
        bail!("Nothing was installed: choose Claude Code, Codex or both.");
    }
    let repo = staged.dir.join("repo");
    let dir = if folder.is_empty() { repo } else { repo.join(relative_path(folder).map_err(|e| anyhow!("Nothing was installed: {e}"))?) };
    let now = disk_files(&dir).map_err(|e| anyhow!("Nothing was installed: {e}"))?;
    if &digest(&now) != sum {
        bail!("Nothing was installed: the downloaded files changed since the preview. Preview the repository again.");
    }
    let mut done: Vec<Written> = Vec::new();
    for agent in agents {
        match agent_configs::install_skill(homes, &dir, name, agent.side()) {
            Ok(written) => done.push(written),
            Err(error) if done.is_empty() => return Err(error),
            Err(error) => bail!("Installed {}, then stopped: {error:#}", done.iter().map(|w| w.path.as_str()).collect::<Vec<_>>().join(", ")),
        }
    }
    Ok(done)
}

#[cfg(test)]
#[path = "skill_install_tests.rs"]
mod tests;
