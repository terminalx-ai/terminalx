//! The folder question of a ticket's run on a person's computer. In the
//! workspace made for a ticket it is [`super::prepare_for_ticket`]'s.
//!
//! Nobody sits in front of a run an automation started for a ticket, and in a
//! worktree it has not seen the CLI asks whether to trust the folder before
//! anything else. For such a run that question is answered here, in that one
//! worktree and for as long as a turn needs it.
//!
//! **It answers the question and approves nothing.** TerminalX's own approval
//! ([`super::approve`]) would also let the repository's hooks, `.mcp.json` and
//! helpers run. Without it `--setting-sources user` goes on holding them back.
//!
//! **The answer is taken back.** The CLI keeps it by folder, for every `claude`
//! there: one a person types in that worktree later would run the hooks of its
//! branch without a word. A CLI that is up reads the answer again for its
//! commands (probed on 2.1.358: without it `git status` becomes a question;
//! 2.1.285 keeps what it read first), so it is given before each prompt and
//! goes once the turn is over. For a prompt typed into the terminal it is given
//! from the CLI's own hook: early enough where the model thinks for half a
//! second, too late for a stand-in that answers at once.
//!
//! What is answered is written down first, in `ticket-folders.json`: one left
//! by a crash is found at the next start; a runtime that is stopped takes back
//! what it gave. An answer that was there before is the person's own, and
//! stays.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const ACCEPTED: &str = "hasTrustDialogAccepted";
/// How long an answer stays whatever is said of its tabs: a prompt is on its
/// way to the CLI for a moment before its tab counts as busy.
const ON_ITS_WAY: TimeDelta = TimeDelta::seconds(30);
const LOCK_WAIT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Answer {
    /// The CLI's config file it was written to, and the folder's name there.
    config: PathBuf,
    folder: String,
    /// The tabs it is for, each as its session and itself.
    tabs: BTreeSet<(String, String)>,
    /// When it was last asked for.
    at: DateTime<Utc>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Answers {
    #[serde(default)]
    answers: Vec<Answer>,
}

fn file() -> Result<PathBuf> {
    Ok(crate::store::root()?.join("ticket-folders.json"))
}

/// One writer at a time, in this process and in any other on the same store.
/// Before the CLI's config is touched, as [`super::prepare`] does.
fn locked<T>(work: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let _held = super::PREPARE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file = file()?;
    crate::store::transaction::run(&file.with_extension("lock"), LOCK_WAIT, || work(&file))
}

/// `None` where there is no config: one with a backup is the CLI's to restore.
fn read(config: &Path) -> Result<Option<Value>> {
    match std::fs::read_to_string(config) {
        Ok(text) => Ok(Some(serde_json::from_str(&text).context("read the Claude Code config")?)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).context("read the Claude Code config"),
    }
}

/// `cwd` as given and by its real path, which is the one the CLI looks up.
fn names(cwd: &str) -> BTreeSet<String> {
    let real = crate::paths::canonicalize(cwd).map(|path| path.to_string_lossy().into_owned());
    super::claude_project_keys(cwd).into_iter().chain(real.iter().flat_map(|real| super::claude_project_keys(real))).collect()
}

/// Answer the folder question of `cwd` for a turn of `tab`, a session's id and
/// its own, in the config of `account` or the person's. Called once
/// [`super::prepare`] has seen to the rest of that file.
pub fn answer(account: Option<&Path>, cwd: &str, tab: (&str, &str), now: DateTime<Utc>) -> Result<()> {
    let Some(config) = account.map(|dir| dir.join(".claude.json")).or_else(super::config_file) else { return Ok(()) };
    locked(|file| {
        // Not waited for longer: the CLI would ask, and nobody is there.
        let _cli = super::CliLock::take(&config);
        let Some(mut value) = read(&config)? else { return Ok(()) };
        let mut known: Answers = crate::store::read_json_or_quarantine(file)?;
        let mut missing = Vec::new();
        for folder in names(cwd) {
            let accepted = value["projects"][&folder][ACCEPTED] == json!(true);
            let who = (tab.0.to_string(), tab.1.to_string());
            match known.answers.iter_mut().find(|answer| answer.config == config && answer.folder == folder) {
                Some(answer) => {
                    answer.tabs.insert(who);
                    answer.at = now;
                }
                None if accepted => continue,
                None => known.answers.push(Answer { config: config.clone(), folder: folder.clone(), tabs: BTreeSet::from([who]), at: now }),
            }
            if !accepted {
                missing.push(folder);
            }
        }
        crate::store::write_json(file, &known)?;
        if missing.is_empty() {
            return Ok(());
        }
        for folder in missing {
            accept(&mut value, &folder)?;
        }
        crate::store::write_atomic(&config, &serde_json::to_vec_pretty(&value)?)
    })
}

fn accept(config: &mut Value, folder: &str) -> Result<()> {
    let config = config.as_object_mut().context("the Claude Code config is not an object")?;
    let projects = config.entry("projects").or_insert_with(|| json!({}));
    let projects = projects.as_object_mut().context("the Claude Code config's projects are not an object")?;
    let project = projects.entry(folder).or_insert_with(|| json!({}));
    project.as_object_mut().context("a project of the Claude Code config is not an object")?.insert(ACCEPTED.into(), json!(true));
    Ok(())
}

/// Take back every answer no turn needs any more. `needed` is asked of a
/// session and a tab whether a turn of theirs still does.
///
/// It looks at the tab, whose lock a start holds while it waits for the ones
/// taken here, so it is asked before any of them is. An answer asked for again
/// meanwhile is not the one it was asked about, and stays.
pub fn take_back(now: DateTime<Utc>, needed: impl Fn(&str, &str) -> bool) -> Result<()> {
    let known = crate::store::read_json::<Answers>(&file()?)?.unwrap_or_default().answers;
    let over: Vec<Answer> = known
        .into_iter()
        .filter(|answer| !(TimeDelta::zero()..ON_ITS_WAY).contains(&(now - answer.at)))
        .filter(|answer| !answer.tabs.iter().any(|(session, tab)| needed(session, tab)))
        .collect();
    if over.is_empty() {
        return Ok(());
    }
    forget(|answer| over.contains(answer), false)
}

/// Take back every answer at once, a new one too: the runtime stops, and none
/// of its agents is left. Nothing else would, if it is not started again. So
/// it does not give way to the CLI's lock for longer than a moment either: a
/// CLI that is alive lets go of it in milliseconds, and one that was just
/// killed may have left it.
pub fn take_back_all() -> Result<()> {
    if crate::store::read_json::<Answers>(&file()?)?.unwrap_or_default().answers.is_empty() {
        return Ok(());
    }
    forget(|_| true, true)
}

fn forget(over: impl Fn(&Answer) -> bool, at_last: bool) -> Result<()> {
    locked(|file| {
        let mut known: Answers = crate::store::read_json_or_quarantine(file)?;
        let (over, mut kept): (Vec<_>, Vec<_>) = known.answers.into_iter().partition(|answer| over(answer));
        let configs: BTreeSet<PathBuf> = over.iter().map(|answer| answer.config.clone()).collect();
        let mut failed = None;
        for config in configs {
            let of_it: Vec<Answer> = over.iter().filter(|answer| answer.config == config).cloned().collect();
            if let Err(error) = withdraw(&config, &of_it, at_last) {
                // Still written down, so the next look tries again.
                kept.extend(of_it);
                failed = Some(error);
            }
        }
        known.answers = kept;
        crate::store::write_json(file, &known)?;
        failed.map_or(Ok(()), Err)
    })
}

fn withdraw(config: &Path, answers: &[Answer], at_last: bool) -> Result<()> {
    let cli = super::CliLock::take(config);
    if cli.is_none() && !at_last {
        bail!("the Claude Code config is being written");
    }
    let Some(mut value) = read(config)? else { return Ok(()) };
    let Some(projects) = value.get_mut("projects").and_then(Value::as_object_mut) else { return Ok(()) };
    let mut changed = false;
    for answer in answers {
        let Some(project) = projects.get_mut(&answer.folder).and_then(Value::as_object_mut) else { continue };
        changed |= project.remove(ACCEPTED).is_some();
        // What the CLI itself keeps of the folder is not ours to drop.
        if project.is_empty() {
            projects.remove(&answer.folder);
        }
    }
    if !changed {
        return Ok(());
    }
    crate::store::write_atomic(config, &serde_json::to_vec_pretty(&value)?)
}

#[cfg(test)]
mod tests;
