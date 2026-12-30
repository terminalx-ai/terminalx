use super::*;
use crate::store;

struct World { _dir: tempfile::TempDir, repo: PathBuf, home: PathBuf }

fn git(cwd: &Path, args: &[&str]) {
    let done = std::process::Command::new("git").args(["-c", "user.name=T", "-c", "user.email=t@example.com"]).args(args).current_dir(cwd).output().unwrap();
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// A repository with one commit, and a Codex home that is the reader's.
/// Whoever makes one holds the app's own store (`store::temp_home`).
fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let root = crate::paths::canonicalize(dir.path()).unwrap();
    let (repo, home) = (root.join("outer/repo"), root.join("reader/.codex"));
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    git(&repo, &["init", "-q"]);
    write(&repo.join("src/deep/a.txt"), "a");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "Start"]);
    World { _dir: dir, repo, home }
}

impl World {
    fn word(&self, cwd: &Path) -> Word { word(cwd, Some(&self.home)) }
    fn approve(&self, cwd: &Path) { approve(cwd, Some(&self.home), look(cwd, Some(&self.home)).hash.as_deref().unwrap()).unwrap() }
    fn worktree(&self, name: &str) -> PathBuf {
        let at = self.repo.join(".raccoon/worktrees").join(name);
        git(&self.repo, &["worktree", "add", "-q", at.to_str().unwrap(), "-b", name]);
        at
    }
}

#[test]
fn a_project_that_brings_nothing_is_trusted_for_this_start_and_one_that_does_only_once_approved() {
    let _store = store::temp_home();
    let w = world();
    write(&w.repo.join("AGENTS.md"), "Say heron.");
    write(&w.repo.join(".agents/skills/s/SKILL.md"), "x");
    std::fs::create_dir_all(w.repo.join(".codex/empty")).unwrap();
    assert_eq!(w.word(&w.repo), Word::Trusted, "nothing there that Codex would use");
    write(&w.repo.join(".codex/config.toml"), "model = 'a'");
    assert_eq!(w.word(&w.repo), Word::Untrusted);
    assert_eq!(look(&w.repo, Some(&w.home)).files, [".codex/config.toml"]);
    w.approve(&w.repo);
    assert_eq!(w.word(&w.repo), Word::Trusted);
    // Any file of it, not only the ones another agent's approval knows.
    for (file, text) in [(".codex/config.toml", "model = 'b'"), (".codex/rules/default.rules", "x"), (".codex/hooks.json", "{}")] {
        write(&w.repo.join(file), text);
        assert_eq!(w.word(&w.repo), Word::Untrusted, "{file} is new or changed");
        w.approve(&w.repo);
        assert_eq!(w.word(&w.repo), Word::Trusted, "{file}");
    }
}

#[test]
fn it_looks_where_codex_looks() {
    let _store = store::temp_home();
    let w = world();
    let deep = w.repo.join("src/deep");
    for (at, seen) in [(w.repo.clone(), true), (w.repo.join("src"), true), (deep.clone(), true), (deep.join("below"), false), (w.repo.parent().unwrap().to_path_buf(), false)] {
        write(&at.join(".codex/config.toml"), "model = 'a'");
        assert_eq!(w.word(&deep) == Word::Untrusted, seen, "{}", at.display());
        std::fs::remove_dir_all(at.join(".codex")).unwrap();
    }
    // A worktree inside the main checkout has its own end; what lies in the main one is not used there.
    let tree = w.worktree("work");
    write(&w.repo.join(".codex/config.toml"), "model = 'a'");
    assert_eq!((w.word(&tree), w.word(&w.repo)), (Word::Trusted, Word::Untrusted));
    // The reader's own markers move the end, to where only Codex knows.
    std::fs::remove_dir_all(w.repo.join(".codex")).unwrap();
    write(&w.repo.parent().unwrap().join(".codex/config.toml"), "model = 'a'");
    assert_eq!(w.word(&w.repo), Word::Trusted);
    for config in ["project_root_markers = ['.top']", "not = [toml"] {
        write(&w.home.join("config.toml"), config);
        assert_eq!(w.word(&w.repo), Word::Untrusted, "{config}");
    }
    // A folder with no repository around it.
    let plain = w._dir.path().join("plain/inner");
    std::fs::create_dir_all(&plain).unwrap();
    std::fs::remove_file(w.home.join("config.toml")).unwrap();
    assert_eq!(w.word(&plain), Word::Trusted);
    write(&plain.parent().unwrap().join(".codex/config.toml"), "model = 'a'");
    assert_eq!(w.word(&plain), Word::Trusted, "Codex does not look above it");
    write(&plain.join(".codex/config.toml"), "model = 'a'");
    assert_eq!(w.word(&plain), Word::Untrusted);
}

#[test]
fn the_readers_own_home_is_no_projects() {
    let _store = store::temp_home();
    let w = world();
    write(&w.home.join("config.toml"), "project_root_markers = ['.top']");
    let inside = w.home.parent().unwrap().join("work");
    std::fs::create_dir_all(&inside).unwrap();
    assert_eq!(w.word(&inside), Word::Trusted, "{:?}", look(&inside, Some(&w.home)));
}

#[test]
fn an_approval_holds_for_its_content_on_every_branch_that_has_it() {
    let _store = store::temp_home();
    let w = world();
    write(&w.repo.join(".codex/config.toml"), "model = 'a'");
    git(&w.repo, &["add", "-A"]);
    git(&w.repo, &["commit", "-q", "-m", "Settings"]);
    let (one, two) = (w.worktree("one"), w.worktree("two"));
    w.approve(&one);
    assert_eq!((w.word(&one), w.word(&two), w.word(&w.repo)), (Word::Trusted, Word::Trusted, Word::Trusted));
    write(&two.join(".codex/config.toml"), "model = 'b'");
    assert_eq!((w.word(&one), w.word(&two)), (Word::Trusted, Word::Untrusted));
    w.approve(&two);
    assert_eq!((w.word(&one), w.word(&two)), (Word::Trusted, Word::Trusted), "each branch keeps its answer");
    // Another repository with the same files is another project.
    let other = world();
    write(&other.repo.join(".codex/config.toml"), "model = 'a'");
    assert_eq!(other.word(&other.repo), Word::Untrusted);
}

#[test]
fn only_what_was_shown_is_approved() {
    let _store = store::temp_home();
    let w = world();
    write(&w.repo.join(".codex/config.toml"), "model = 'a'");
    let shown = look(&w.repo, Some(&w.home)).hash.unwrap();
    write(&w.repo.join(".codex/config.toml"), "model = 'b'");
    assert!(approve(&w.repo, Some(&w.home), &shown).unwrap_err().to_string().contains("changed while you were looking"));
    assert_eq!(w.word(&w.repo), Word::Untrusted);
}

#[cfg(unix)]
#[test]
fn a_link_counts_with_what_is_read_through_it() {
    use std::os::unix::fs::symlink;
    let _store = store::temp_home();
    let w = world();
    let away = w._dir.path().join("away");
    write(&away.join("config.toml"), "model = 'a'");
    symlink(&away, w.repo.join(".codex")).unwrap();
    assert_eq!(w.word(&w.repo), Word::Untrusted);
    w.approve(&w.repo);
    assert_eq!(w.word(&w.repo), Word::Trusted);
    write(&away.join("config.toml"), "model = 'b'");
    assert_eq!(w.word(&w.repo), Word::Untrusted, "what the link leads to has changed");
    // What cannot be read whole can only be left out.
    std::fs::remove_file(w.repo.join(".codex")).unwrap();
    for (name, make) in [("nowhere", Box::new(|at: &Path| symlink("/nowhere/at/all", at).unwrap()) as Box<dyn Fn(&Path)>), ("itself", Box::new(|at: &Path| symlink(at.parent().unwrap(), at).unwrap()))] {
        std::fs::create_dir_all(w.repo.join(".codex")).unwrap();
        make(&w.repo.join(".codex").join(name));
        let found = look(&w.repo, Some(&w.home));
        assert!(found.hash.is_none() && !found.nothing(), "{name}: {found:?}");
        assert_eq!(w.word(&w.repo), Word::Untrusted, "{name}");
        assert!(approve(&w.repo, Some(&w.home), "").is_err());
        std::fs::remove_dir_all(w.repo.join(".codex")).unwrap();
    }
}

#[test]
fn what_nobody_could_look_through_cannot_be_approved() {
    let _store = store::temp_home();
    let w = world();
    for n in 0..=MOST_ENTRIES { write(&w.repo.join(format!(".codex/many/{n}")), "x"); }
    assert_eq!(look(&w.repo, Some(&w.home)).hash, None);
    assert_eq!(w.word(&w.repo), Word::Untrusted);
}

#[cfg(unix)]
#[test]
fn folders_and_links_count_as_well_as_files() {
    let _store = store::temp_home();
    let w = world();
    let at = |n: usize| w.repo.join(format!(".codex/d{n}"));
    for n in 0..=9 { std::fs::create_dir_all(at(n)).unwrap(); }
    // Ten links in each to the next, and no file.
    for n in 0..9 { for link in 0..10 { std::os::unix::fs::symlink(format!("../d{}", n + 1), at(n).join(link.to_string())).unwrap(); } }
    let (done, wait) = std::sync::mpsc::channel();
    let (repo, home) = (w.repo.clone(), w.home.clone());
    std::thread::spawn(move || done.send(look(&repo, Some(&home))));
    let found = wait.recv_timeout(std::time::Duration::from_secs(20)).expect("the look ends");
    assert!(found.hash.is_none() && !found.nothing(), "{found:?}");
    assert_eq!(w.word(&w.repo), Word::Untrusted);
}

#[test]
fn the_readers_no_stands_and_their_yes_is_asked_for_here() {
    let _store = store::temp_home();
    let w = world();
    let tree = w.worktree("work");
    let theirs = |folder: &Path, level: &str| write(&w.home.join("config.toml"), &format!("[projects.{}]\ntrust_level = \"{level}\"\n", crate::session::toml_basic_string(folder.to_str().unwrap())));
    for folder in [&w.repo, &tree] {
        theirs(folder, "untrusted");
        assert_eq!(w.word(&tree), Word::Theirs, "{}", folder.display());
        // Said of every folder, like a no of ours.
        assert_eq!(arguments(&tree.join("src"), Some(&w.home), Word::Theirs), arguments(&tree.join("src"), Some(&w.home), Word::Untrusted));
    }
    theirs(&w.repo, "trusted");
    assert_eq!(w.word(&tree), Word::Trusted, "nothing there");
    write(&tree.join(".codex/config.toml"), "model = 'a'");
    assert_eq!(w.word(&tree), Word::Untrusted, "a line there is no approval here");
}

#[test]
fn the_word_is_said_of_every_folder_codex_looks_in() {
    let _store = store::temp_home();
    let w = world();
    let tree = w.worktree("work");
    let says = |cwd: &Path, word| {
        let table: toml::Table = said(&arguments(cwd, Some(&w.home), word), cwd).unwrap().parse().unwrap();
        table["projects"].as_table().unwrap().iter().map(|(folder, of)| (PathBuf::from(folder), of["trust_level"].as_str().unwrap().to_owned())).collect::<Vec<_>>()
    };
    let all = |folders: &[PathBuf], level: &str| folders.iter().map(|folder| (folder.clone(), level.to_owned())).collect::<Vec<_>>();
    // Whatever the reader's configuration says of one of them.
    write(&w.home.join("config.toml"), &format!("[projects.{}]\ntrust_level = \"trusted\"\n", crate::session::toml_basic_string(w.repo.to_str().unwrap())));
    for (root, model) in [(&w.repo, "a"), (&tree, "b")] {
        write(&root.join(".codex/config.toml"), &format!("model = '{model}'"));
        let deep = root.join("src/deep");
        assert_eq!(w.word(&deep), Word::Untrusted);
        let folders = [deep.clone(), root.join("src"), root.clone()];
        let sorted = |mut said: Vec<(PathBuf, String)>| { said.sort(); said };
        assert_eq!(sorted(says(&deep, w.word(&deep))), sorted(all(&folders, "untrusted")));
        w.approve(&deep);
        assert_eq!(sorted(says(&deep, w.word(&deep))), sorted(all(&folders, "trusted")), "approved, for all of them");
    }
    // With root markers of the reader's own, the folders above the checkout too.
    write(&w.home.join("config.toml"), "project_root_markers = ['.top']");
    let named = says(&w.repo, Word::Untrusted);
    assert!(w.repo.ancestors().all(|folder| named.contains(&(folder.to_path_buf(), "untrusted".into()))), "{named:?}");
}

#[cfg(unix)]
#[test]
fn a_chat_opened_through_a_link_has_the_settings_of_both_paths_looked_at() {
    let _store = store::temp_home();
    let w = world();
    let other = w.repo.parent().unwrap().join("other");
    std::fs::create_dir_all(&other).unwrap();
    git(&other, &["init", "-q"]);
    std::os::unix::fs::symlink(w.repo.join("src"), other.join("linked")).unwrap();
    let chat = other.join("linked/deep");
    assert_eq!(w.word(&chat), Word::Trusted, "nothing on either side");
    for (project, theirs) in [(&other, format!("{}/.codex/config.toml", other.display())), (&w.repo, ".codex/config.toml".into())] {
        write(&project.join(".codex/config.toml"), "model = 'a'");
        assert_eq!(look(&chat, Some(&w.home)).files, [theirs], "each is named so that a person can tell them apart");
        let ours = arguments(&chat, Some(&w.home), w.word(&chat));
        let table: toml::Table = said(&ours, &chat).unwrap().parse().unwrap();
        for folder in [&other, &w.repo, &w.repo.join("src"), &w.repo.join("src/deep")] {
            assert_eq!(table["projects"][folder.to_str().unwrap()]["trust_level"].as_str(), Some("untrusted"), "{}", folder.display());
        }
        w.approve(&chat);
        assert_eq!(w.word(&chat), Word::Trusted);
        std::fs::remove_dir_all(project.join(".codex")).unwrap();
    }
    assert!(!climbs_only_its_own(&chat, Some(&w.home)));
    assert!(climbs_only_its_own(&w.repo.join("src/deep"), Some(&w.home)), "the same folder by its real path");
    // Opened by the link or by its own path, the project itself is one and the same, and so is a worktree in it.
    std::os::unix::fs::symlink(&w.repo, other.join("whole")).unwrap();
    let tree = w.worktree("work");
    for own in [w.repo.clone(), tree.clone(), tree.join("src/deep"), other.join("whole"), other.join("whole/src/deep"), other.join("whole/.raccoon/worktrees/work/src")] {
        assert!(climbs_only_its_own(&own, Some(&w.home)), "{}", own.display());
    }
    write(&w.repo.join(".codex/config.toml"), "model = 'b'");
    w.approve(&w.repo);
    assert_eq!(w.word(&other.join("whole")), Word::Trusted);
}

#[test]
fn claude_codes_question_vouches_for_the_files_it_knows_and_no_others() {
    let _store = store::temp_home();
    let w = world();
    write(&w.repo.join(".codex/config.toml"), "model = 'a'");
    store::configuration::approve_agent_trust(&w.repo).unwrap();
    assert_eq!(w.word(&w.repo), Word::Trusted, "an approval given before goes on counting");
    write(&w.repo.join(".codex/rules/default.rules"), "x");
    assert_eq!(w.word(&w.repo), Word::Untrusted);
    std::fs::remove_dir_all(w.repo.join(".codex/rules")).unwrap();
    write(&w.repo.join("src/.codex/config.toml"), "model = 'a'");
    store::configuration::approve_agent_trust(&w.repo.join("src/deep")).unwrap();
    assert_eq!(w.word(&w.repo.join("src/deep")), Word::Untrusted, "a folder in between is none it knows");
}

#[test]
fn a_home_that_a_start_clears_is_the_readers_own() {
    let _store = store::temp_home();
    let of = |home: &str| home_in(&[("CODEX_HOME".to_owned(), home.to_owned())].into());
    assert_eq!(of("/an/added/account"), Some("/an/added/account".into()));
    assert_eq!(of(crate::structured_chat::provider::ENV_UNSET_SENTINEL), super::super::home::user_root());
    assert_eq!(home_in(&BTreeMap::new()), super::super::home::user_root());
}

#[test]
fn the_word_names_the_whole_folder_and_is_known_again() {
    let _store = store::temp_home();
    let w = world();
    // Windows takes no double quote in a name; there it is the backslashes of
    // the path itself that have to be written with care.
    let odd = w.repo.join(if cfg!(windows) { "a 'quoted' [and] {more}.name" } else { r#"a "quoted".name"# });
    std::fs::create_dir_all(&odd).unwrap();
    // Spelled as the system spells it, with one kind of slash.
    let odd = real(&odd);
    for (word, level) in [(Word::Trusted, "trusted"), (Word::Untrusted, "untrusted")] {
        let args = arguments(&odd, Some(&w.home), word);
        let table: toml::Table = said(&args, &odd).unwrap().parse().unwrap();
        assert_eq!(table["projects"][odd.to_str().unwrap()]["trust_level"].as_str(), Some(level));
    }
    let ours = arguments(&odd, Some(&w.home), w.word(&odd));
    let before = said(&ours, &odd).unwrap().to_owned();
    // With projects named in the reader's own arguments, ours is the one that is known again.
    let theirs = ["-c".to_owned(), r#"projects={ "/elsewhere" = { trust_level = "trusted" } }"#.to_owned()];
    assert_eq!(said(&[&theirs[..], &ours[..]].concat(), &odd), Some(before.as_str()));
    assert_eq!(said(&theirs, &odd), None, "nothing was said by us");
    assert!(still_says(&odd, Some(&w.home), &before));
    write(&w.repo.join(".codex/config.toml"), "model = 'a'");
    assert!(!still_says(&odd, Some(&w.home), &before));
    // Known again too after the reader's root markers changed.
    std::fs::remove_dir_all(w.repo.join(".codex")).unwrap();
    write(&w.home.join("config.toml"), "project_root_markers = ['.top']");
    assert_eq!(said(&ours, &odd), Some(before.as_str()));
    assert!(!still_says(&odd, Some(&w.home), &before));
}

#[test]
fn the_rules_a_runs_worker_is_given_are_not_the_projects_settings() {
    let _store = store::temp_home();
    let w = world();
    let tree = w.worktree("piece");
    crate::orchestration::guard::write_codex_rules(&tree).unwrap();
    assert_eq!(w.word(&tree), Word::Trusted, "{:?}", look(&tree, Some(&w.home)));
    let rules = tree.join(crate::orchestration::guard::CODEX_RULES_FILE);
    // Beside them, or in them, what is not ours counts.
    write(&rules.with_file_name("more.rules"), "x");
    assert_eq!((w.word(&tree), look(&tree, Some(&w.home)).files), (Word::Untrusted, vec![".codex/rules/more.rules".to_string()]));
    std::fs::remove_file(rules.with_file_name("more.rules")).unwrap();
    write(&rules, "prefix_rule(pattern=[\"git\"], decision=\"allow\")");
    assert_eq!(w.word(&tree), Word::Untrusted, "changed since we wrote it");
    // What a person approved stays approved in a worker's checkout.
    write(&w.repo.join(".codex/config.toml"), "model = 'a'");
    git(&w.repo, &["add", "-A"]);
    git(&w.repo, &["commit", "-q", "-m", "Settings"]);
    w.approve(&w.repo);
    let next = w.worktree("next");
    crate::orchestration::guard::write_codex_rules(&next).unwrap();
    assert_eq!(w.word(&next), Word::Trusted);
}
