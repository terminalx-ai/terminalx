//! What a project brings along for Codex, and the word Codex is started with
//! about it.
//!
//! A project may keep settings of its own for Codex (`.codex/config.toml`,
//! hooks, rules) and an `AGENTS.md`. Every launch says for that launch alone
//! (`-c projects=…`) whether they are used, and nothing is written down:
//!
//! - no settings there: trusted, so `AGENTS.md` is read;
//! - settings there, approved in the app with exactly this content: trusted;
//! - settings there, not approved or changed since: untrusted;
//! - the reader told Codex themselves that it is untrusted: untrusted, and
//!   nothing to approve.
//!
//! It is said of every folder Codex looks in from the chat's: the `.codex` of
//! that folder and of each one above it, up to the first with a project root
//! marker (`.git`, the file of a worktree or a submodule too, unless the
//! reader's configuration names others), through symbolic links. Probed on
//! codex-cli 0.177.3, on Linux on 0.164.0 and 0.180.0 too. A conversation that
//! is open keeps what it was started with, also over a resume and in its
//! sub-agents; a new one reads again. A launch always names the sandbox and
//! what is asked (`stance`), whatever is said of the project.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use sha2::{Digest, Sha256};

/// The folder a project keeps its Codex settings in.
const FOLDER: &str = ".codex";
/// Past these a project's settings cannot be approved: nobody could look
/// through them, and hashing them at every launch would hold it up.
const MOST_ENTRIES: usize = 2_000;
const MOST_BYTES: u64 = 32 * 1024 * 1024;
const DEEPEST: usize = 12;

/// What a launch says of the project's folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Word {
    Trusted,
    Untrusted,
    /// Untrusted by the reader's own configuration.
    Theirs,
}

/// What Codex would find, looking from one folder.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Found {
    /// Every file, as it is named from the checkout's own folder.
    pub files: Vec<String>,
    /// Of names, links and contents. `None` with something there: it cannot
    /// be read whole, so it cannot be approved either.
    pub hash: Option<String>,
}

impl Found {
    pub fn nothing(&self) -> bool { self.files.is_empty() && self.hash.is_some() }
}

/// The reader's Codex configuration, as far as it decides this.
#[derive(Default)]
struct Theirs {
    /// They name their own project root markers, or it cannot be read.
    looks_further: bool,
    untrusted: Vec<PathBuf>,
}

fn theirs(home: Option<&Path>) -> Theirs {
    let Some(home) = home else { return Theirs::default() };
    let text = match std::fs::read_to_string(home.join("config.toml")) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Theirs::default(),
        Err(_) => return Theirs { looks_further: true, ..Default::default() },
    };
    let Ok(config) = text.parse::<toml::Table>() else { return Theirs { looks_further: true, ..Default::default() } };
    let untrusted = config.get("projects").and_then(|projects| projects.as_table()).into_iter().flatten()
        .filter(|(_, project)| project.get("trust_level").and_then(|level| level.as_str()) == Some("untrusted"))
        .map(|(path, _)| real(Path::new(path))).collect();
    Theirs { looks_further: config.contains_key("project_root_markers"), untrusted }
}

/// The configuration a Codex started with `env` goes by.
pub fn home_in(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    env.get("CODEX_HOME").filter(|home| *home != crate::structured_chat::provider::ENV_UNSET_SENTINEL).map(PathBuf::from).or_else(super::home::user_root)
}

fn real(path: &Path) -> PathBuf {
    crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// The checkout around `cwd`. With none, Codex looks in the folder itself alone.
fn checkout(cwd: &Path) -> &Path {
    cwd.ancestors().find(|folder| std::fs::symlink_metadata(folder.join(".git")).is_ok()).unwrap_or(cwd)
}

/// The folders Codex looks in from `cwd`, each with what it is called in the
/// project, so that one content has one name wherever a chat works in it.
/// The path as it is given is climbed like the real one; what is only above
/// the given one is called by its whole path.
fn folders(cwd: &Path, looks_further: bool) -> Vec<(PathBuf, String)> {
    let mut all = folders_above(&real(cwd), looks_further);
    let given = std::path::absolute(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    for (folder, _) in folders_above(&given, looks_further) {
        let folder = real(&folder);
        if all.iter().any(|(known, _)| *known == folder) { continue; }
        let name = format!("{}/", folder.to_string_lossy().trim_end_matches('/'));
        all.push((folder, name));
    }
    all
}

/// The configuration files of the project that Codex may read from `cwd`, with
/// the configuration in `home`: whether each exists and is trusted is not asked.
pub(super) fn configurations(cwd: &Path, home: Option<&Path>) -> Vec<PathBuf> {
    let own: Vec<PathBuf> = [home.map(Path::to_path_buf), super::home::user_root()].into_iter().flatten().map(|home| real(&home)).collect();
    folders(cwd, theirs(home).looks_further).into_iter().map(|(folder, _)| folder.join(FOLDER))
        .filter(|at| !own.contains(&real(at))).map(|at| at.join("config.toml")).collect()
}

/// Whether Codex, climbing the path as it is given, comes through no other
/// folder than along the real one.
pub fn climbs_only_its_own(cwd: &Path, home: Option<&Path>) -> bool {
    let further = theirs(home).looks_further;
    folders(cwd, further).len() == folders_above(&real(cwd), further).len()
}

fn folders_above(cwd: &Path, looks_further: bool) -> Vec<(PathBuf, String)> {
    let root = checkout(cwd);
    let above = root.ancestors().skip(1).take_while(|_| looks_further).enumerate().map(|(up, folder)| (folder.to_path_buf(), "../".repeat(up + 1)));
    let within = cwd.ancestors().take_while(|folder| folder.starts_with(root)).map(|folder| {
        let name = folder.strip_prefix(root).unwrap_or(folder).to_string_lossy().into_owned();
        (folder.to_path_buf(), if name.is_empty() { name } else { format!("{name}/") })
    });
    above.chain(within).collect()
}

/// Whether `path` is the rules file TerminalX itself puts in the checkout of
/// a run's worker (`orchestration::guard`), exactly as it writes it, or the
/// rules folder with nothing else in it. It takes from the worker and gives
/// nothing, and it is not the project's: counted as such, it would have the
/// worker started without it, and asked about a folder nobody else is.
fn only_ours(path: &Path, name: &str) -> bool {
    use crate::orchestration::guard::{codex_rules, CODEX_RULES_FILE};
    let ours = |file: &Path| std::fs::symlink_metadata(file).is_ok_and(|meta| meta.is_file()) && std::fs::read(file).is_ok_and(|bytes| bytes == codex_rules().as_bytes());
    let named = |what: &str| name == what || name.ends_with(&format!("/{what}"));
    if named(CODEX_RULES_FILE) { return ours(path); }
    let Some((folder, file)) = CODEX_RULES_FILE.rsplit_once('/') else { return false };
    named(folder)
        && std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
        && std::fs::read_dir(path).is_ok_and(|entries| entries.map(|entry| entry.ok().map(|entry| entry.file_name())).collect::<Vec<_>>() == [Some(file.into())])
        && ours(&path.join(file))
}

struct Reader { hasher: Sha256, files: Vec<String>, entries: usize, bytes: u64, whole: bool }

impl Reader {
    fn part(&mut self, kind: &[u8], bytes: &[u8]) {
        self.hasher.update(kind);
        self.hasher.update((bytes.len() as u64).to_le_bytes());
        self.hasher.update(bytes);
    }

    /// `path`, called `name`, through links: what is read is what counts.
    fn take(&mut self, path: &Path, name: &str, depth: usize) {
        if !self.whole || only_ours(path, name) { return; }
        // Folders and links count as well as files.
        self.entries += 1;
        if depth > DEEPEST || self.entries > MOST_ENTRIES { self.whole = false; return; }
        self.part(b"n", name.as_bytes());
        if let Ok(target) = std::fs::read_link(path) { self.part(b"l", target.as_os_str().as_encoded_bytes()); }
        let Ok(meta) = std::fs::metadata(path) else {
            // A link to nothing, or a file nobody may look at: named, and not approvable.
            self.files.push(name.into());
            self.whole = false;
            return;
        };
        if meta.is_dir() {
            let Ok(entries) = std::fs::read_dir(path).and_then(|entries| entries.collect::<std::io::Result<Vec<_>>>()) else {
                self.files.push(name.into());
                self.whole = false;
                return;
            };
            let mut names: Vec<_> = entries.into_iter().map(|entry| entry.file_name()).collect();
            names.sort();
            for child in names { self.take(&path.join(&child), &format!("{name}/{}", child.to_string_lossy()), depth + 1); }
            return;
        }
        self.files.push(name.into());
        self.bytes += meta.len();
        if !meta.is_file() || self.bytes > MOST_BYTES { self.whole = false; return; }
        match std::fs::read(path) {
            Ok(bytes) => self.part(b"f", &bytes),
            Err(_) => self.whole = false,
        }
    }
}

/// What Codex would use of the project, looking from `cwd` with the
/// configuration in `home`.
pub fn look(cwd: &Path, home: Option<&Path>) -> Found {
    look_with(cwd, home, &theirs(home))
}

fn look_with(cwd: &Path, home: Option<&Path>, theirs: &Theirs) -> Found {
    // The reader's own home is no project's, wherever the work is.
    let own: Vec<PathBuf> = [home.map(Path::to_path_buf), super::home::user_root()].into_iter().flatten().map(|home| real(&home)).collect();
    let mut reader = Reader { hasher: Sha256::new(), files: Vec::new(), entries: 0, bytes: 0, whole: true };
    reader.hasher.update(b"terminalx-codex-project-v1\0");
    for (folder, called) in folders(cwd, theirs.looks_further) {
        let at = folder.join(FOLDER);
        match std::fs::symlink_metadata(&at) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound || error.kind() == std::io::ErrorKind::NotADirectory => continue,
            _ if own.contains(&real(&at)) => continue,
            _ => {}
        }
        let name = format!("{called}{FOLDER}");
        let before = reader.files.len();
        reader.take(&at, &name, 0);
        // An empty folder brings nothing; one that cannot be read does.
        if reader.files.len() == before && !reader.whole { reader.files.push(name); }
    }
    let hash = reader.whole.then(|| format!("{:x}", reader.hasher.finalize()));
    Found { files: reader.files, hash }
}

fn key(cwd: &Path, hash: &str) -> String {
    let whose = crate::store::configuration::identity(cwd).unwrap_or_else(|| format!("dir:{}", cwd.to_string_lossy()));
    // Each content by itself: two branches that differ keep their own answers.
    format!("codex:{whose}:{hash}")
}

/// Whether a person approved exactly this, here or in Claude Code's own
/// question, which vouches for the settings in the working folder.
fn approved(cwd: &Path, found: &Found) -> bool {
    let Some(hash) = &found.hash else { return false };
    if crate::outside_code::waits_in(cwd) { return false; }
    if crate::store::configuration::is_approved(&key(cwd, hash), hash) { return true; }
    let vouched = [".codex/config.toml", ".codex/hooks.json", ".codex/config.json"];
    let here = |name: &String| vouched.contains(&name.as_str()) && std::fs::symlink_metadata(cwd.join(name)).is_ok_and(|meta| meta.is_file());
    let linked = std::fs::symlink_metadata(cwd.join(FOLDER)).is_ok_and(|meta| meta.file_type().is_symlink());
    !linked && found.files.iter().all(here) && crate::store::configuration::is_agent_trusted(cwd)
}

/// What to say of `cwd` to a Codex that starts now with the configuration in
/// `home`. To be asked right before the start.
pub fn word(cwd: &Path, home: Option<&Path>) -> Word {
    let (given, cwd) = (cwd, real(cwd));
    let theirs = theirs(home);
    if !theirs.untrusted.is_empty() {
        let main = crate::store::configuration::repository(&cwd).ok().map(|repository| repository.root);
        let checkouts = [checkout(&cwd), checkout(given)].map(|checkout| Some(checkout.to_path_buf()));
        if [Some(cwd.clone()), main].into_iter().chain(checkouts).flatten().any(|folder| theirs.untrusted.contains(&real(&folder))) { return Word::Theirs; }
    }
    let found = look_with(given, home, &theirs);
    if found.nothing() || approved(&cwd, &found) { Word::Trusted } else { Word::Untrusted }
}

/// `word` as Codex takes it, ahead of its subcommand: for each folder it
/// looks in with the configuration in `home`.
pub fn arguments(cwd: &Path, home: Option<&Path>, word: Word) -> Vec<String> {
    let level = match word { Word::Trusted => "trusted", Word::Untrusted | Word::Theirs => "untrusted" };
    let said: Vec<_> = folders(cwd, theirs(home).looks_further).iter()
        .map(|(folder, _)| format!(r#"{} = {{ trust_level = "{level}" }}"#, quoted(folder))).collect();
    vec!["-c".into(), format!("projects={{ {} }}", said.join(", "))]
}

/// What `args` say of `cwd` in the words of `arguments`, whatever other
/// folders were named with it then. The reader's own arguments may name
/// projects as well; Codex goes by the last.
pub fn said<'a>(args: &'a [String], cwd: &Path) -> Option<&'a str> {
    let ours = format!("{} = {{ trust_level = ", quoted(&real(cwd)));
    args.windows(2).rev().find(|pair| pair[0] == "-c" && pair[1].starts_with("projects={ ") && pair[1].contains(&ours)).map(|pair| pair[1].as_str())
}

/// A dotted -c key would split a folder such as .raccoon/worktrees.
fn quoted(folder: &Path) -> String { crate::session::toml_basic_string(&folder.to_string_lossy()) }

/// Whether a Codex started now would be told what one was told before.
pub fn still_says(cwd: &Path, home: Option<&Path>, before: &str) -> bool {
    arguments(cwd, home, word(cwd, home)).last().is_some_and(|now| now == before)
}

/// Keep a person's yes to what they were shown, and to nothing else.
pub fn approve(cwd: &Path, home: Option<&Path>, shown: &str) -> Result<()> {
    let (given, cwd) = (cwd, real(cwd));
    if let Some(why) = waits(&cwd) { anyhow::bail!(why); }
    let hash = look(given, home).hash.context("These settings cannot be read whole, so they cannot be approved.")?;
    anyhow::ensure!(hash == shown, "The project's Codex settings changed while you were looking. Look at them again.");
    crate::store::configuration::record_approval(&key(&cwd, &hash), &hash)?;
    // An added account has a configuration of its own, without the reader's
    // root markers: Codex then finds the same or less.
    match look(given, None).hash {
        Some(less) if less != hash => crate::store::configuration::record_approval(&key(&cwd, &less), &less),
        _ => Ok(()),
    }
}

/// On another repository's code there is one thing to say yes to, and not two.
pub const WITH_THE_SETUP: &str = "This project's own Codex settings and AGENTS.md wait with the setup of this workspace. Run the setup to use them.";

/// The same in a folder that is on another repository's branch.
pub const ON_THIS_BRANCH: &str = "This folder is on another repository's branch. The project's own Codex settings and AGENTS.md wait until you say yes to that branch, above the chat.";

/// Why `cwd` cannot be approved by itself, where another yes comes first.
pub fn waits(cwd: &Path) -> Option<&'static str> {
    if crate::git::setup_waits(cwd) { return Some(WITH_THE_SETUP); }
    crate::outside_code::waits_in(cwd).then_some(ON_THIS_BRANCH)
}

/// Said in the record of an Autopilot run whose agents start without them.
pub const NOT_USED_IN_A_RUN: &str = "The project's own Codex settings and AGENTS.md were not used: nobody has approved them.";

/// Said in a chat that started without them. A server has no window to approve them in.
pub const NOT_USED: &str = if cfg!(any(feature = "desktop", feature = "local-ui")) {
    "This project's own Codex settings and AGENTS.md are not used until you approve them."
} else {
    "This project's own Codex settings and AGENTS.md are not used on this server. They can be approved only in the app, for projects on its own computer."
};

#[cfg(test)]
#[path = "project_tests.rs"]
mod tests;
