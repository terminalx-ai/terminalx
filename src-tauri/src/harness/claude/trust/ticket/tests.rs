#[cfg(unix)]
use std::time::SystemTime;

use super::*;
use crate::paths::Canonical;

const RUN: (&str, &str) = ("session", "author");

fn at(minute: u32) -> DateTime<Utc> {
    format!("2027-03-01T09:{minute:02}:00Z").parse().unwrap()
}

struct Worktree {
    _home: crate::store::TempHome,
    folder: tempfile::TempDir,
}

impl Worktree {
    /// A new worktree, in which the CLI's config says what `config` does.
    fn new(config: Value) -> Self {
        let new = Self { _home: crate::store::temp_home(), folder: tempfile::tempdir().unwrap() };
        let path = super::super::config_file().unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, config.to_string()).unwrap();
        new
    }

    fn cwd(&self) -> String {
        self.folder.path().canonical().unwrap().to_string_lossy().into_owned()
    }

    fn answer(&self, tab: (&str, &str), now: DateTime<Utc>) {
        answer(None, &self.cwd(), tab, now).unwrap();
    }
}

fn config() -> Value {
    serde_json::from_slice(&std::fs::read(super::super::config_file().unwrap()).unwrap()).unwrap()
}

fn accepted(folder: &str) -> bool {
    config()["projects"][folder][ACCEPTED] == json!(true)
}

/// How many answers one folder takes: Windows has a second spelling of it.
fn spellings(cwd: &str) -> usize {
    let spellings = names(cwd).len();
    assert_eq!(spellings, if cfg!(windows) { 2 } else { 1 });
    spellings
}

fn written_down() -> usize {
    crate::store::read_json::<Answers>(&file().unwrap()).unwrap().unwrap_or_default().answers.len()
}

/// The short way, [`super::super::approve`], would let this repository's hook run.
#[test]
fn the_question_is_answered_and_the_repository_not_approved() {
    let worktree = Worktree::new(json!({"hasCompletedOnboarding": true}));
    let cwd = worktree.cwd();
    std::fs::create_dir_all(worktree.folder.path().join(".claude")).unwrap();
    std::fs::write(worktree.folder.path().join(".claude/settings.json"), r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch ran"}]}]}}"#).unwrap();

    worktree.answer(RUN, at(0));

    assert!(accepted(&cwd));
    assert!(!super::super::is_trusted(&cwd), "answering a dialog approves no hook");
    let mut argv: Vec<String> = ["claude", "--session-id", "one", "--settings", "{}"].map(Into::into).into();
    crate::harness::claude::pty::harden_untrusted_launch_argv(&mut argv, &cwd);
    assert!(argv.windows(2).any(|pair| pair == ["--setting-sources", "user"]), "the repository's settings stay out: {argv:?}");
    // Its other folders are asked about as before.
    super::super::prepare("/another/worktree").unwrap();
    assert!(!accepted("/another/worktree"));
}

#[test]
fn the_answer_goes_once_no_turn_needs_it_and_nothing_else_does() {
    let worktree = Worktree::new(json!({"numStartups": 7, "projects": {"/a": {ACCEPTED: true}}}));
    let cwd = worktree.cwd();
    worktree.answer(RUN, at(0));

    take_back(at(5), |session, tab| (session, tab) == RUN).unwrap();
    assert!(accepted(&cwd), "its turn goes on");

    // What the CLI has kept of the folder meanwhile is the CLI's.
    let mut now = config();
    now["projects"][&cwd]["lastSessionId"] = json!("one");
    std::fs::write(super::super::config_file().unwrap(), now.to_string()).unwrap();
    take_back(at(6), |_, _| false).unwrap();
    assert_eq!(config(), json!({"numStartups": 7, "projects": {"/a": {ACCEPTED: true}, cwd.as_str(): {"lastSessionId": "one"}}}));
    assert_eq!(written_down(), 0);

    // The next prompt is answered for again, and leaves nothing behind either.
    let mut now = config();
    now["projects"].as_object_mut().unwrap().remove(&cwd);
    std::fs::write(super::super::config_file().unwrap(), now.to_string()).unwrap();
    worktree.answer(RUN, at(7));
    assert!(accepted(&cwd));
    take_back(at(8), |_, _| false).unwrap();
    assert_eq!(config(), json!({"numStartups": 7, "projects": {"/a": {ACCEPTED: true}}}));
}

#[test]
fn an_answer_the_person_gave_stays() {
    let worktree = Worktree::new(json!({}));
    let cwd = worktree.cwd();
    let theirs = json!({"projects": {cwd.as_str(): {ACCEPTED: true}}});
    std::fs::write(super::super::config_file().unwrap(), theirs.to_string()).unwrap();

    worktree.answer(RUN, at(0));
    take_back(at(5), |_, _| false).unwrap();

    assert_eq!(config(), theirs);
}

#[test]
fn the_reviewers_turn_keeps_it_for_the_worktree_it_shares() {
    let worktree = Worktree::new(json!({}));
    worktree.answer(RUN, at(0));
    worktree.answer(("session", "reviewer"), at(1));

    take_back(at(5), |_, tab| tab == "reviewer").unwrap();
    assert!(accepted(&worktree.cwd()));

    take_back(at(6), |_, _| false).unwrap();
    assert!(!accepted(&worktree.cwd()));
}

/// Its tab is not busy yet at that moment. The clock may have been set back.
#[test]
fn a_prompt_on_its_way_keeps_it() {
    let worktree = Worktree::new(json!({}));
    worktree.answer(RUN, at(5));
    take_back(at(5) + TimeDelta::seconds(29), |_, _| false).unwrap();
    assert!(accepted(&worktree.cwd()));
    take_back(at(1), |_, _| false).unwrap();
    assert!(!accepted(&worktree.cwd()), "an answer from the future does not stay for good");
}

#[test]
fn a_runtime_that_stops_takes_back_all_it_gave_and_nothing_a_person_did() {
    let worktree = Worktree::new(json!({"projects": {"/a": {ACCEPTED: true}}}));
    let account = tempfile::tempdir().unwrap();
    std::fs::write(account.path().join(".claude.json"), "{}").unwrap();
    worktree.answer(RUN, Utc::now());
    answer(Some(account.path()), &worktree.cwd(), ("session", "reviewer"), Utc::now()).unwrap();

    take_back_all().unwrap();

    assert_eq!(config(), json!({"projects": {"/a": {ACCEPTED: true}}}), "however new it was");
    assert_eq!(std::fs::read_to_string(account.path().join(".claude.json")).unwrap().replace(char::is_whitespace, ""), r#"{"projects":{}}"#);
    assert_eq!(written_down(), 0);
    take_back_all().unwrap();

    // One of its CLIs was killed while it wrote the config.
    worktree.answer(RUN, Utc::now());
    let lock = super::super::config_file().unwrap().with_file_name(".claude.json.lock");
    std::fs::create_dir(&lock).unwrap();
    take_back_all().unwrap();
    assert!(!accepted(&worktree.cwd()) && lock.exists());
}

/// `needed` waits for a tab that is being started, which itself waits to answer.
#[test]
fn one_asked_for_again_while_the_tabs_are_looked_at_stays() {
    let worktree = Worktree::new(json!({}));
    worktree.answer(RUN, at(0));
    take_back(at(5), |_, _| {
        std::thread::scope(|scope| scope.spawn(|| worktree.answer(RUN, at(5))).join().unwrap());
        false
    })
    .unwrap();
    assert!(accepted(&worktree.cwd()));
    assert_eq!(written_down(), spellings(&worktree.cwd()));
}

#[test]
fn an_account_of_its_own_leaves_the_persons_config_alone() {
    let worktree = Worktree::new(json!({"numStartups": 7}));
    let account = tempfile::tempdir().unwrap();
    std::fs::write(account.path().join(".claude.json"), "{}").unwrap();
    let theirs = || serde_json::from_slice::<Value>(&std::fs::read(account.path().join(".claude.json")).unwrap()).unwrap();

    answer(Some(account.path()), &worktree.cwd(), RUN, at(0)).unwrap();
    assert_eq!(theirs()["projects"][worktree.cwd()][ACCEPTED], true);
    assert_eq!(config(), json!({"numStartups": 7}));

    take_back(at(5), |_, _| false).unwrap();
    assert_eq!(theirs(), json!({"projects": {}}));
}

#[cfg(unix)]
#[test]
fn a_linked_folder_is_answered_for_by_its_real_path_too() {
    let worktree = Worktree::new(json!({}));
    let links = tempfile::tempdir().unwrap();
    let link = links.path().join("linked");
    std::os::unix::fs::symlink(worktree.folder.path(), &link).unwrap();
    let link = link.to_str().unwrap();

    answer(None, link, RUN, at(0)).unwrap();
    assert!(accepted(link) && accepted(&worktree.cwd()));

    take_back(at(5), |_, _| false).unwrap();
    assert!(!accepted(link) && !accepted(&worktree.cwd()));
}

#[test]
fn a_config_the_cli_is_writing_is_waited_for_and_an_unreadable_one_left_alone() {
    let worktree = Worktree::new(json!({}));
    worktree.answer(RUN, at(0));
    let path = super::super::config_file().unwrap();
    let lock = path.with_file_name(".claude.json.lock");
    assert!(!lock.exists(), "our own is given back");

    std::fs::create_dir(&lock).unwrap();
    assert!(take_back(at(5), |_, _| false).is_err());
    assert!(accepted(&worktree.cwd()) && lock.exists());
    assert_eq!(written_down(), spellings(&worktree.cwd()), "the next look tries again");
    std::fs::remove_dir(&lock).unwrap();

    let good = std::fs::read(&path).unwrap();
    std::fs::write(&path, "{ not json").unwrap();
    assert!(take_back(at(6), |_, _| false).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ not json");
    std::fs::write(&path, good).unwrap();

    take_back(at(7), |_, _| false).unwrap();
    assert!(!accepted(&worktree.cwd()));
    assert_eq!(written_down(), 0);
}

/// The CLI goes by the same ten seconds.
#[cfg(unix)]
#[test]
fn a_lock_a_dead_cli_left_does_not_hold_it_up() {
    let worktree = Worktree::new(json!({}));
    let lock = super::super::config_file().unwrap().with_file_name(".claude.json.lock");
    std::fs::create_dir(&lock).unwrap();
    std::fs::File::open(&lock).unwrap().set_modified(SystemTime::now() - Duration::from_secs(60)).unwrap();
    worktree.answer(RUN, at(0));
    take_back(at(5), |_, _| false).unwrap();
    assert!(!accepted(&worktree.cwd()));
    assert!(lock.exists(), "it is not ours to remove");
}
