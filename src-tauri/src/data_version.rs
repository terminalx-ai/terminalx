//! Which TerminalX wrote a server's data directory, so that an older one
//! never starts on it.
//!
//! An older program may read newer stores without a fault and still not do
//! what they say: it does not know a setting that came later. So the rule is
//! the version, not the format.
//!
//! - The first thing a runtime does with a data directory it holds is to
//!   write its version there ([`open`]), before it opens a store.
//! - A lower version is refused ([`Newer`]), with an exit code the service
//!   does not start again after.
//! - Before the first start of a higher version the stores are copied.
//! - An update that has to go back says so ([`ask_to_go_back`]), and the
//!   version it goes back to may start once more. **It keeps what is there
//!   now.** Putting everything back would undo what was refused or done since:
//!   a computer removed, a port closed, a ticket taken, a message sent. Only
//!   a store the older version cannot read at all, and cannot work without,
//!   comes from the copy ([`NEEDED`]).
//!
//! Only a runtime that serves a machine without the app does this: a cloud
//! workspace's version is chosen by its server, and the app's by its person.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use semver::Version;
use serde::{Deserialize, Serialize};

/// In the data directory: the highest version that has run on it.
pub(crate) const FILE: &str = "written-by.json";
/// In the data directory: the stores as each version left them.
const COPIES: &str = "before-update";
/// In the data directory's `run/`: an update that goes back ([`GoBack`]).
const GO_BACK: &str = "run/go-back.json";
/// In the data directory's `run/`: the installed service that waits for the
/// runtime serving it to end ([`Waiting`]).
const WAITS: &str = "run/service-waits.json";
/// Beside it, held locked by that service for as long as it waits.
const WAITS_LOCK: &str = "run/service-waits.lock";
/// Copies kept: of the last two updates.
const KEEP: usize = 2;
/// The folders that hold stores, and how deep: the JSON files in them are
/// copied, beside those at the top of the data directory. **A list of what is
/// one, never of what is not:** agents work in this directory too, in chats
/// without a project (`quick`), bots' homes and swarms' checkouts, and their
/// files are the person's. A copy must not take them, and going back must
/// never write over them.
const STORES: [(&str, usize); 12] = [
    ("account", 1),
    ("automations", 2),
    ("bot-changes", 2),
    ("bot-items", 2),
    ("bot-suggestions", 1),
    ("cloud-agent", 1),
    ("launch-settings", 1),
    ("machine-host", 1),
    ("sessions", 2),
    ("snippets", 1),
    ("stats-activity-pending", 1),
    ("workstreams", 1),
];

/// The other folders the runtime makes there, each looked at: people's and
/// agents' files, other programs' own homes, caches, and what is made anew.
/// A folder on neither list fails `every_folder_is_a_store_or_known_not_to_be`.
#[cfg(test)]
const NOT_STORES: [&str; 33] = [
    "Chats", "artifacts", "attachments", "backups", "bot-team", "bots", "cloud-agent-keys", "cloud-mirrors", "codex", "codex-native", "composer-drafts", "computer", "data", "diagnostics", "duty-checks", "imports",
    "inputs", "install", "local-vm", "lock-held", "models", "orchestration-archives", "outside-antigravity", "pr-attachments", "quick", "run", "run-workers", "schemas", "skill-installs", "startup", "swarms", "tools", "trash",
];

/// Whether this version can read a store's bytes.
type Readable = fn(&[u8]) -> bool;

/// What is put back when a version cannot read it: what it cannot work
/// without, and the tickets taken, whose reader would begin with an empty
/// list, so that an old one is the smaller harm. Everything else it cannot
/// read stays as it is, and stands still: rather an automation that does not
/// run than one that runs twice.
const NEEDED: [(&str, Readable); 4] = [
    (SETTINGS, |bytes| serde_json::from_slice::<crate::store::settings::Settings>(bytes).is_ok()),
    ("projects.json", crate::store::projects::readable),
    ("sessions/index.json", crate::store::index::readable),
    ("ticket-claims.json", crate::automations::ticket_claims::readable),
];

const SETTINGS: &str = "settings.json";

/// The service's exit code for a refusal that no restart mends (`EX_CONFIG`).
pub(crate) const REFUSED_EXIT_CODE: i32 = 78;

#[derive(Serialize, Deserialize)]
struct Written {
    version: Version,
}

/// `to` may start once on data `from` wrote.
#[derive(Serialize, Deserialize)]
struct GoBack {
    from: Version,
    to: Version,
}

/// This program is older than the one that wrote the data.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("this is TerminalX {own}, and TerminalX {written} has run on this data directory; an older one may not know its settings, so it does not start. Install {written} or newer.")]
pub(crate) struct Newer {
    pub(crate) own: Version,
    pub(crate) written: Version,
}

fn read(path: &Path) -> Option<Version> {
    let bytes = std::fs::read(path).ok()?;
    match serde_json::from_slice::<Written>(&bytes) {
        Ok(written) => Some(written.version),
        // A server that never starts again over a broken note helps nobody.
        Err(error) => {
            log::warn!("{} cannot be read and is written anew: {error}", path.display());
            None
        }
    }
}

fn write(path: &Path, version: &Version) -> Result<()> {
    crate::store::write_atomic(path, &serde_json::to_vec(&Written { version: version.clone() })?).with_context(|| format!("write {}", path.display()))
}

/// A service that waits for its data directory. It holds [`WAITS_LOCK`], so
/// that one that was killed, or a machine that went down, waits for nothing:
/// a process number would belong to anybody by then. The lock is a file of its
/// own because Windows lets nobody read a file another process has locked.
#[derive(Serialize, Deserialize)]
struct Waiting {
    version: Version,
}

/// Says that this process waits for `data`, until it is dropped.
pub(crate) struct Announced {
    path: PathBuf,
    _held: std::fs::File,
}

impl Drop for Announced {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

pub(crate) fn announce_waiting(data: &Path, own: &Version) -> Result<Announced> {
    let (path, lock) = (data.join(WAITS), data.join(WAITS_LOCK));
    if let Some(run) = lock.parent() {
        std::fs::create_dir_all(run).with_context(|| format!("create {}", run.display()))?;
    }
    // The lock's file stays when this ends: whoever removed it could remove
    // one that the next service holds already.
    let held = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&lock).with_context(|| format!("open {}", lock.display()))?;
    // Another service that waits, or somebody who looks right now, has it:
    // the caller tries again.
    held.try_lock().with_context(|| format!("lock {}", lock.display()))?;
    crate::store::write_atomic(&path, &serde_json::to_vec(&Waiting { version: own.clone() })?).with_context(|| format!("write {}", path.display()))?;
    Ok(Announced { path, _held: held })
}

/// The version of the service that lives and waits for `data`. `None`: nobody
/// does. An error: that cannot be told, which is not the same.
pub(crate) fn who_waits(data: &Path) -> Result<Option<Version>> {
    let (path, lock) = (data.join(WAITS), data.join(WAITS_LOCK));
    let file = match std::fs::File::open(&lock) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        opened => opened.with_context(|| format!("open {}", lock.display()))?,
    };
    match file.try_lock_shared() {
        Err(std::fs::TryLockError::WouldBlock) => {}
        Ok(()) => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("look at the lock of {}", lock.display())),
    }
    // It lives. Its word is missing only while it begins or ends to wait.
    match std::fs::read(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        said => serde_json::from_slice::<Waiting>(&said.with_context(|| format!("read {}", path.display()))?)
            .map(|waiting| Some(waiting.version))
            .with_context(|| format!("understand {}", path.display())),
    }
}

/// Whether the installed service waits for `data` and may take over from
/// `own`: it lives, and it is at least as new. An older one would refuse the
/// data, and then nobody would serve this machine.
pub(crate) fn may_take_over(data: &Path, own: &Version) -> bool {
    let waiting = match who_waits(data) {
        Ok(Some(waiting)) => waiting,
        Ok(None) => return false,
        // It may be an older one: this machine keeps the runtime it has.
        Err(error) => {
            log::warn!("whether a service waits for this data directory cannot be told, so none takes over: {error:#}");
            return false;
        }
    };
    let wanted = written_by(data).filter(|written| written > own).unwrap_or_else(|| own.clone());
    if waiting < wanted {
        log::warn!("the installed service waits for this data directory and is TerminalX {waiting}, older than {wanted}; it does not take over");
        return false;
    }
    true
}

/// The highest version that has run on `data`, when it says so.
pub(crate) fn written_by(data: &Path) -> Option<Version> {
    read(&data.join(FILE))
}

/// Whether `own` may start on `data`.
pub(crate) fn check(data: &Path, own: &Version) -> Result<(), Newer> {
    match written_by(data) {
        Some(written) if written > *own => Err(Newer { own: own.clone(), written }),
        _ => Ok(()),
    }
}

/// Take `data`, whose lock this runtime holds, for version `own`: before any
/// store is opened.
pub(crate) fn open(data: &Path, own: &Version) -> Result<()> {
    let note = data.join(FILE);
    let asked = data.join(GO_BACK);
    let written = written_by(data);
    let going_back = std::fs::read(&asked).ok().and_then(|bytes| serde_json::from_slice::<GoBack>(&bytes).ok());
    if let Some(back) = going_back.as_ref().filter(|back| back.to == *own && written.as_ref() == Some(&back.from)) {
        go_back(data, back)?;
        write(&note, own)?;
        return forget(&asked);
    }
    check(data, own)?;
    // The new version's first start leaves the note: should it die now, the
    // old one starts by it, whether or not anybody is left to ask. Every
    // other start ends it: one left lying would let the old version in weeks
    // later. A second start of the new one means that it is the installed one.
    let first_of_the_new = going_back.as_ref().is_some_and(|back| back.from == *own) && written.as_ref() != Some(own);
    if !first_of_the_new {
        forget(&asked)?;
    }
    if written.as_ref() == Some(own) {
        return Ok(());
    }
    copy_stores(data, own, written.as_ref())?;
    write(&note, own)
}

/// Before `from` takes `data` over from `to`: should it not stay up, `to` may
/// start again. Written beforehand, since nobody may be left to write it
/// afterwards: whoever hands over can end with the service, or the machine.
#[cfg(any(unix, test))]
pub(crate) fn ask_to_go_back(data: &Path, from: &Version, to: &Version) -> Result<()> {
    let asked = data.join(GO_BACK);
    let back = GoBack { from: from.clone(), to: to.clone() };
    crate::store::write_atomic(&asked, &serde_json::to_vec(&back)?).with_context(|| format!("write {}", asked.display()))
}

/// Nobody goes back any more: the update to `from` is done, or never began.
pub(crate) fn no_going_back(data: &Path) -> Result<()> {
    forget(&data.join(GO_BACK))
}

/// Where the copies are, for a person who needs one.
#[cfg(unix)]
pub(crate) fn copies(data: &Path) -> PathBuf {
    data.join(COPIES)
}

fn forget(path: &Path) -> Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error).with_context(|| format!("remove {}", path.display())),
        _ => Ok(()),
    }
}

/// The stores of `data`, by their paths in it: JSON files, which every store
/// replaces whole. Transcripts and journals (`.jsonl`) only grow, and stay.
/// A link is not followed.
fn stores(data: &Path) -> Result<Vec<PathBuf>> {
    let mut found = Vec::new();
    json_files(data, Path::new(""), 1, &mut found)?;
    for (folder, depth) in STORES {
        if data.join(folder).symlink_metadata().is_ok_and(|there| there.is_dir()) {
            json_files(data, Path::new(folder), depth, &mut found)?;
        }
    }
    found.retain(|path| path != Path::new(FILE));
    Ok(found)
}

fn json_files(data: &Path, dir: &Path, depth: usize, found: &mut Vec<PathBuf>) -> Result<()> {
    for entry in std::fs::read_dir(data.join(dir)).with_context(|| format!("list {}", data.join(dir).display()))? {
        let entry = entry?;
        let (path, kind) = (dir.join(entry.file_name()), entry.file_type()?);
        if kind.is_dir() && depth > 1 {
            json_files(data, &path, depth - 1, found)?;
        } else if kind.is_file() && path.extension().is_some_and(|extension| extension == "json") {
            found.push(path);
        }
    }
    Ok(())
}

/// Copy the stores as the version before `own` left them. Its name is that
/// version's, or `unknown` for one that did not say.
fn copy_stores(data: &Path, own: &Version, written: Option<&Version>) -> Result<()> {
    let found = stores(data)?;
    if found.is_empty() {
        return Ok(());
    }
    let from = written.map_or_else(|| "unknown".to_owned(), Version::to_string);
    let copies = data.join(COPIES);
    let copy = copies.join(format!("{from}-to-{own}"));
    let making = copies.join(format!(".{from}-to-{own}"));
    // One that was cut short is no copy.
    if making.exists() {
        std::fs::remove_dir_all(&making)?;
    }
    crate::machine_host::private_dir(&copies)?;
    crate::machine_host::private_dir(&making)?;
    for path in &found {
        let to = making.join(path);
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(data.join(path), &to).with_context(|| format!("copy {}", path.display()))?;
    }
    if copy.exists() {
        std::fs::remove_dir_all(&copy)?;
    }
    std::fs::rename(&making, &copy)?;
    log::info!("copied {} stores to {} before the first start of {own}", found.len(), copy.display());
    forget_old_copies(&copies);
    Ok(())
}

fn forget_old_copies(copies: &Path) {
    let Ok(entries) = std::fs::read_dir(copies) else { return };
    let mut kept: Vec<_> = entries.flatten().filter_map(|entry| Some((entry.metadata().ok()?.modified().ok()?, entry.path()))).collect();
    kept.sort();
    for (_, old) in kept.iter().rev().skip(KEEP) {
        if let Err(error) = std::fs::remove_dir_all(old) {
            log::warn!("remove {}: {error}", old.display());
        }
    }
}

/// Put back what version `back.to` needs and cannot read ([`NEEDED`]).
fn go_back(data: &Path, back: &GoBack) -> Result<()> {
    let copy = data.join(COPIES).join(format!("{}-to-{}", back.to, back.from));
    for (name, readable) in NEEDED {
        let path = data.join(name);
        let Ok(now) = std::fs::read(&path) else { continue };
        if now.is_empty() || readable(&now) {
            continue;
        }
        let before = std::fs::read(copy.join(name)).ok();
        let before = if name == SETTINGS {
            settings_to_go_back_to(before.as_deref(), &now, readable)
        } else if let Some(before) = before {
            before
        } else {
            log::warn!("{name} was written by TerminalX {} and cannot be read, and there is no copy of it", back.from);
            continue;
        };
        crate::store::write_atomic(&path, &before).with_context(|| format!("put back {name}"))?;
        log::info!("{name} is put back as TerminalX {} left it", back.to);
    }
    Ok(())
}

/// The settings `before`, with who may operate this machine and where it
/// listens as they are `now`. **Where that cannot be told, or this version
/// cannot read it, the doors are shut:** a person opens them again; nobody
/// opens them for them.
fn settings_to_go_back_to(before: Option<&[u8]>, now: &[u8], readable: Readable) -> Vec<u8> {
    const DOORS: &str = "machines";
    let object = |bytes: &[u8]| serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(bytes).ok();
    let with = |settings: &serde_json::Map<String, serde_json::Value>, doors: serde_json::Value| {
        let mut settings = settings.clone();
        settings.insert(DOORS.into(), doors);
        serde_json::to_vec_pretty(&settings).unwrap_or_default()
    };
    let before = before.and_then(object).unwrap_or_default();
    if let Some(doors) = object(now).and_then(|now| now.get(DOORS).cloned()).filter(serde_json::Value::is_object) {
        let settings = with(&before, doors);
        if readable(&settings) {
            return settings;
        }
    }
    log::warn!("who may operate this machine cannot be read from the newer version's settings; it listens on this computer only until somebody chooses again");
    let shut = serde_json::json!({ "allowOperating": false, "allowPublic": false, "listen": "loopback" });
    let settings = with(&before, shut.clone());
    if readable(&settings) { settings } else { with(&serde_json::Map::new(), shut) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn version(text: &str) -> Version {
        Version::parse(text).unwrap()
    }

    fn data(settings: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for folder in ["run", "sessions/s1/checkpoints", "machine-host"] {
            std::fs::create_dir_all(dir.path().join(folder)).unwrap();
        }
        for (name, text) in [("settings.json", settings), ("sessions/index.json", "[1]"), ("sessions/s1/s1.jsonl", "first\n"), ("machine-host/host-key.json", "key"), ("run/control.token", "token"), ("sessions/s1/checkpoints/c.json", "big")] {
            std::fs::write(dir.path().join(name), text).unwrap();
        }
        dir
    }

    fn text(data: &Path, name: &str) -> String {
        std::fs::read_to_string(data.join(name)).unwrap()
    }

    #[test]
    fn an_older_version_is_refused_and_touches_nothing() {
        let dir = data("new");
        open(dir.path(), &version("0.3.0")).unwrap();
        let before = text(dir.path(), FILE);
        let refused = open(dir.path(), &version("0.2.99")).unwrap_err();
        assert_eq!(refused.downcast_ref(), Some(&Newer { own: version("0.2.99"), written: version("0.3.0") }));
        assert!(refused.to_string().contains("Install 0.3.0 or newer"), "{refused}");
        assert_eq!((text(dir.path(), FILE), text(dir.path(), "settings.json")), (before, "new".into()));
        // The same one and a newer one start.
        open(dir.path(), &version("0.3.0")).unwrap();
        open(dir.path(), &version("0.3.1")).unwrap();
        assert_eq!(written_by(dir.path()), Some(version("0.3.1")));
    }

    #[test]
    fn data_that_says_nothing_is_anybodys_and_a_broken_note_stops_nobody() {
        let dir = data("old");
        check(dir.path(), &version("0.1.0")).unwrap();
        std::fs::write(dir.path().join(FILE), "{").unwrap();
        open(dir.path(), &version("0.2.83")).unwrap();
        assert_eq!(written_by(dir.path()), Some(version("0.2.83")));
    }

    const OPEN: &str = r#"{"notifications":false,"machines":{"allowOperating":true,"listen":"all"}}"#;

    /// Two versions on one directory, and the note of an update that goes back.
    fn updated(settings: &str) -> tempfile::TempDir {
        let dir = data(settings);
        for name in ["sessions/index.json", "projects.json", "ticket-claims.json"] {
            std::fs::write(dir.path().join(name), "{}").unwrap();
        }
        for step in ["0.2.83", "0.2.84"] {
            open(dir.path(), &version(step)).unwrap();
        }
        ask_to_go_back(dir.path(), &version("0.2.84"), &version("0.2.83")).unwrap();
        dir
    }

    /// What was refused or done since the update stays refused and done.
    #[test]
    fn an_update_that_goes_back_undoes_nothing() {
        let dir = updated(OPEN);
        let since = [
            ("machine-host/paired-computers.json", r#"{"computers":[]}"#),
            ("devices.json", r#"{"devices":[{"id":"p","revokedAt":1}]}"#),
            ("phone-relay-cleanup.json", r#"{"owed":["p"]}"#),
            ("data-privacy.json", r#"{"enabled":true}"#),
            ("settings.json", r#"{"notifications":false,"machines":{"allowOperating":false,"listen":"loopback"},"later":1}"#),
            ("ticket-claims.json", r#"{"holderId":"h1","claims":[],"notConnected":{"acme/api":"2026-12-26T00:00:00Z"},"later":1}"#),
            ("automations/a1/source-seen.json", r#"{"seen":[7]}"#),
            ("mobile-sends.json", r#"{"sent":["m1"]}"#),
            ("issue-pipelines.json", r#"{"pipelines":[{"state":"merged"}]}"#),
            ("sessions/s1/s1.jsonl", "first\nsecond\n"),
        ];
        for (name, text) in since {
            std::fs::create_dir_all(dir.path().join(name).parent().unwrap()).unwrap();
            std::fs::write(dir.path().join(name), text).unwrap();
        }
        // The note lets in the version it names, and no other.
        assert!(open(dir.path(), &version("0.2.82")).is_err());
        ask_to_go_back(dir.path(), &version("0.2.84"), &version("0.2.83")).unwrap();
        open(dir.path(), &version("0.2.83")).unwrap();
        for (name, now) in since {
            assert_eq!(text(dir.path(), name), now, "{name}");
        }
        assert_eq!(written_by(dir.path()), Some(version("0.2.83")));
        assert!(!dir.path().join(GO_BACK).exists(), "asked once, done once");
    }

    /// The new version dies right after it took over, and nobody is left who
    /// could ask for anything: the old one starts by what lies there already.
    #[test]
    fn the_old_version_starts_again_without_anybody_asking() {
        let dir = data(OPEN);
        let (old, new) = (version("0.2.83"), version("0.2.84"));
        open(dir.path(), &old).unwrap();
        ask_to_go_back(dir.path(), &new, &old).unwrap();
        open(dir.path(), &new).unwrap();
        assert!(dir.path().join(GO_BACK).exists(), "the new version's first start leaves it");
        open(dir.path(), &old).unwrap();
        assert_eq!(written_by(dir.path()), Some(old.clone()));
        assert!(!dir.path().join(GO_BACK).exists(), "once");
        // The machine went down before the new one had begun: nothing to go back from.
        ask_to_go_back(dir.path(), &new, &old).unwrap();
        open(dir.path(), &old).unwrap();
        assert!(!dir.path().join(GO_BACK).exists());
    }

    /// Once the new version is the installed one, the old one stays out.
    #[test]
    fn an_update_that_is_done_lets_nobody_go_back() {
        let (old, new) = (version("0.2.83"), version("0.2.84"));
        for done in ["said so", "started again"] {
            let dir = data(OPEN);
            open(dir.path(), &old).unwrap();
            ask_to_go_back(dir.path(), &new, &old).unwrap();
            open(dir.path(), &new).unwrap();
            if done == "said so" { no_going_back(dir.path()).unwrap() } else { open(dir.path(), &new).unwrap() }
            assert!(open(dir.path(), &old).is_err(), "{done}");
            assert_eq!(written_by(dir.path()), Some(new.clone()), "{done}");
        }
    }

    /// Nobody opens a door by going back a version.
    #[test]
    fn doors_that_cannot_be_told_are_shut() {
        let shut = serde_json::json!({ "allowOperating": false, "allowPublic": false, "listen": "loopback" });
        for (now, why) in [
            ("not JSON at all", "the settings of now cannot be read"),
            (r#"{"notifications":"by hour"}"#, "they say nothing of the doors"),
            (r#"{"notifications":false,"machines":{"allowOperating":"on weekdays"}}"#, "this version cannot read what they say"),
            (r#"{"notifications":"by hour","machines":7}"#, "it is something else entirely"),
        ] {
            let dir = updated(OPEN);
            std::fs::write(dir.path().join("settings.json"), now).unwrap();
            open(dir.path(), &version("0.2.83")).unwrap();
            let settings = text(dir.path(), "settings.json");
            assert_eq!(serde_json::from_str::<serde_json::Value>(&settings).unwrap()["machines"], shut, "{why}");
            assert!(serde_json::from_slice::<crate::store::settings::Settings>(settings.as_bytes()).is_ok(), "{why}");
        }
    }

    /// Only what it needs and cannot read comes from the copy, and never an
    /// older answer to who may in.
    #[test]
    fn a_store_the_older_version_cannot_read_is_put_back_with_the_doors_as_they_are() {
        let dir = updated(OPEN);
        let put = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
        put("settings.json", r#"{"notifications":"by hour","machines":{"allowOperating":false,"listen":"loopback"}}"#);
        put("projects.json", r#"{"projects":"elsewhere"}"#);
        put("automations.json", "not to be read");
        put("ticket-claims.json", "nor this");
        open(dir.path(), &version("0.2.83")).unwrap();
        let settings: serde_json::Value = serde_json::from_str(&text(dir.path(), "settings.json")).unwrap();
        assert_eq!(settings["notifications"], false);
        assert_eq!(settings["machines"], serde_json::json!({ "allowOperating": false, "listen": "loopback" }));
        assert_eq!(text(dir.path(), "projects.json"), "{}");
        assert_eq!(text(dir.path(), "ticket-claims.json"), "{}", "its reader would begin an empty list");
        assert_eq!(text(dir.path(), "automations.json"), "not to be read", "it stands still rather than run twice");
    }

    #[test]
    fn the_copy_holds_the_stores_and_nothing_else_and_is_private() {
        let dir = data("x");
        open(dir.path(), &version("0.2.83")).unwrap();
        let copy = dir.path().join(COPIES).join("unknown-to-0.2.83");
        let mut found = stores(&copy).unwrap();
        found.sort();
        assert_eq!(found, ["machine-host/host-key.json", "sessions/index.json", "settings.json"].map(PathBuf::from));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(dir.path().join(COPIES).metadata().unwrap().permissions().mode() & 0o077, 0);
        }
        // Of many updates the last two stay.
        for later in ["0.2.84", "0.2.85", "0.2.86"] {
            open(dir.path(), &version(later)).unwrap();
        }
        assert_eq!(std::fs::read_dir(dir.path().join(COPIES)).unwrap().count(), KEEP);
        assert!(dir.path().join(COPIES).join("0.2.85-to-0.2.86").is_dir());
    }

    /// A chat without a project, a bot's home and a swarm's checkout lie in
    /// the data directory; what is in them is the person's.
    #[test]
    fn what_people_and_agents_wrote_is_neither_copied_nor_put_back() {
        let dir = data("as 0.2.83 left it");
        let theirs = ["quick/s1/package.json", "bots/b1/package.json", "swarms/w1/worktrees/x/tsconfig.json", "sessions/s1/checkpoints/deep/package.json"];
        for name in theirs {
            std::fs::create_dir_all(dir.path().join(name).parent().unwrap()).unwrap();
            std::fs::write(dir.path().join(name), "before").unwrap();
        }
        open(dir.path(), &version("0.2.83")).unwrap();
        open(dir.path(), &version("0.2.84")).unwrap();
        for name in theirs {
            assert!(!dir.path().join(COPIES).join("0.2.83-to-0.2.84").join(name).exists(), "{name}");
            std::fs::write(dir.path().join(name), "an agent's work").unwrap();
        }
        ask_to_go_back(dir.path(), &version("0.2.84"), &version("0.2.83")).unwrap();
        std::fs::write(dir.path().join("settings.json"), "cannot be read").unwrap();
        open(dir.path(), &version("0.2.83")).unwrap();
        for name in theirs {
            assert_eq!(text(dir.path(), name), "an agent's work", "{name}");
        }
    }

    /// Weeks later the note must not let the old version in, nor bring back
    /// a computer that was removed since.
    #[test]
    fn a_note_to_go_back_counts_for_that_one_start_only() {
        let dir = data("as 0.2.83 left it");
        for step in ["0.2.83", "0.2.84"] {
            open(dir.path(), &version(step)).unwrap();
        }
        ask_to_go_back(dir.path(), &version("0.2.84"), &version("0.2.83")).unwrap();
        // It never came to that: a newer one was installed.
        open(dir.path(), &version("0.2.85")).unwrap();
        assert!(!dir.path().join(GO_BACK).exists());
        // Even one that is still there counts only while the version it goes
        // back from is the last that ran.
        ask_to_go_back(dir.path(), &version("0.2.84"), &version("0.2.83")).unwrap();
        std::fs::write(dir.path().join("settings.json"), "today").unwrap();
        assert!(open(dir.path(), &version("0.2.83")).is_err());
        assert_eq!(text(dir.path(), "settings.json"), "today");
    }

    /// A new folder in the data directory is put on one of the two lists.
    #[test]
    fn every_folder_is_a_store_or_known_not_to_be() {
        fn sources(dir: &Path, found: &mut Vec<PathBuf>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    sources(&path, found);
                } else if path.extension().is_some_and(|extension| extension == "rs") {
                    found.push(path);
                }
            }
        }
        let mut files = Vec::new();
        sources(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut files);
        // `run` stands for nothing if the pattern stops matching: it must be found.
        let named = regex::Regex::new(r#"root\(\)\??\.join\((?:"([A-Za-z0-9-]+)"|([A-Z_]+))\)"#).unwrap();
        let mut folders = std::collections::BTreeMap::new();
        for file in files {
            let text = std::fs::read_to_string(&file).unwrap();
            for found in named.captures_iter(&text) {
                let name = match (found.get(1), found.get(2)) {
                    (Some(literal), _) => literal.as_str().to_owned(),
                    (_, Some(constant)) => {
                        let value = regex::Regex::new(&format!(r#"const {}: &str = "([^"]+)""#, constant.as_str())).unwrap();
                        match value.captures(&text) {
                            Some(value) => value[1].to_owned(),
                            None => panic!("{}: what is {}?", file.display(), constant.as_str()),
                        }
                    }
                    _ => unreachable!(),
                };
                // Files at the top are stores when they are JSON.
                if !name.contains('.') {
                    folders.insert(name, file.clone());
                }
            }
        }
        assert!(folders.contains_key("run") && folders.contains_key("sessions"));
        for (name, file) in &folders {
            let store = STORES.iter().any(|(folder, _)| folder == name);
            assert!(store != NOT_STORES.contains(&name.as_str()), "{name} ({}) is on no list or on both: is it a store?", file.display());
        }
    }

    #[test]
    fn a_waiting_service_takes_over_only_when_it_lives_and_is_not_older() {
        let dir = data("x");
        let own = version("0.2.84");
        let ask = || may_take_over(dir.path(), &own);
        assert!(!ask(), "nobody waits");
        for (waits, takes_over) in [("0.2.83", false), ("0.2.84", true), ("0.2.85", true)] {
            let announced = announce_waiting(dir.path(), &version(waits)).unwrap();
            assert_eq!((ask(), who_waits(dir.path()).unwrap()), (takes_over, Some(version(waits))), "{waits}");
            drop(announced);
            assert!(!ask(), "it says so only while it waits");
        }
        // One that was killed leaves its files, and nobody who holds the lock.
        assert!(dir.path().join(WAITS_LOCK).exists());
        std::fs::write(dir.path().join(WAITS), r#"{"version":"0.2.85"}"#).unwrap();
        assert!(!ask());
        assert_eq!(who_waits(dir.path()).unwrap(), None);
        // A newer version than this one wrote the data: that counts.
        write(&dir.path().join(FILE), &version("0.2.86")).unwrap();
        let first = announce_waiting(dir.path(), &version("0.2.85")).unwrap();
        assert!(!ask());
        // A second service does not hang, nor take the first one's word away.
        assert!(announce_waiting(dir.path(), &version("0.2.87")).is_err());
        assert_eq!(who_waits(dir.path()).unwrap(), Some(version("0.2.85")));
        drop(first);
        let _second = announce_waiting(dir.path(), &version("0.2.87")).unwrap();
        assert!(ask());
    }

    #[test]
    fn a_service_that_cannot_be_read_is_not_taken_for_nobody() {
        let dir = data("x");
        let (path, own) = (dir.path().join(WAITS), version("0.2.84"));
        let announced = announce_waiting(dir.path(), &version("0.2.85")).unwrap();
        // It lives and has not said its version yet, or not any more.
        std::fs::remove_file(&path).unwrap();
        assert_eq!(who_waits(dir.path()).unwrap(), None);
        // Something is there that is no word of it: a folder, half a text.
        std::fs::create_dir(&path).unwrap();
        assert!(who_waits(dir.path()).is_err());
        assert!(!may_take_over(dir.path(), &own), "it could be an older one");
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, r#"{"vers"#).unwrap();
        assert!(who_waits(dir.path()).is_err());
        assert!(!may_take_over(dir.path(), &own));
        // Once it has ended, what it left is nobody's word.
        drop(announced);
        std::fs::write(&path, r#"{"vers"#).unwrap();
        assert_eq!(who_waits(dir.path()).unwrap(), None);
        // The lock itself cannot be opened.
        let lock = dir.path().join(WAITS_LOCK);
        std::fs::remove_file(&lock).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&lock, &lock).unwrap();
            assert!(who_waits(dir.path()).is_err());
            assert!(!may_take_over(dir.path(), &own));
        }
    }

    #[test]
    fn a_fresh_directory_only_says_its_version() {
        let dir = tempfile::tempdir().unwrap();
        open(dir.path(), &version("0.2.83")).unwrap();
        assert!(!dir.path().join(COPIES).exists());
        assert_eq!(written_by(dir.path()), Some(version("0.2.83")));
    }
}
