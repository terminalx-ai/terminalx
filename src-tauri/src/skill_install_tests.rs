//! Each safety rule, the preview, the install with its backup, and every way
//! a download is removed. Repositories are made by the test in a temporary
//! folder and fetched over `file://` through `preview_from`; the public
//! `preview` is shown to refuse every address but `https://` before it
//! reaches the network or the disk.

use super::*;

struct Rig {
    dir: tempfile::TempDir,
    homes: Homes,
    root: PathBuf,
}

fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let root = dir.path().join("skill-installs");
    fs::create_dir_all(&root).unwrap();
    let homes = Homes {
        claude_json: home.join(".claude.json"),
        claude_dir: home.join(".claude"),
        codex_dir: home.join(".codex"),
        backups: dir.path().join("terminalx/backups"),
        home,
    };
    Rig { dir, homes, root }
}

fn git(dir: &Path, args: &[&str]) -> String {
    crate::git::run(dir, args).unwrap().trim().to_string()
}

fn skill_md(name: &str, description: &str) -> String {
    format!("---\nname: {name}\ndescription: {description}\n---\n\n# {name}\n")
}

/// A repository holding `files`, with `extra` index entries (`mode,path`
/// pointing at a blob of `target`) added before the commit.
fn repo_with(rig: &Rig, name: &str, files: &[(&str, &str)], extra: &[(&str, &str, &str)], executable: &[&str]) -> PathBuf {
    let repo = rig.dir.path().join("origin").join(name);
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "core.autocrlf", "false"]);
    for (path, text) in files {
        let path = repo.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    git(&repo, &["add", "."]);
    for path in executable {
        git(&repo, &["update-index", "--chmod=+x", "--", path]);
    }
    for (mode, path, target) in extra {
        let object = if *mode == SUBMODULE_MODE {
            "1111111111111111111111111111111111111111".to_string()
        } else {
            let blob = rig.dir.path().join("blob.txt");
            fs::write(&blob, target).unwrap();
            git(&repo, &["hash-object", "-w", "--", &blob.to_string_lossy()])
        };
        git(&repo, &["update-index", "--add", "--cacheinfo", &format!("{mode},{object},{path}")]);
    }
    git(&repo, &["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "first"]);
    repo
}

fn repo(rig: &Rig, name: &str, files: &[(&str, &str)]) -> PathBuf {
    repo_with(rig, name, files, &[], &[])
}

fn file_url(path: &Path) -> String {
    url::Url::from_file_path(path).unwrap().to_string()
}

fn preview_of(rig: &Rig, id: &str, repo: &Path, folder: Option<&str>) -> Result<InstallPreview> {
    preview_from(&rig.homes, &rig.root, id, &file_url(repo), "file", folder, Duration::from_secs(120))
}

fn downloads(rig: &Rig) -> usize {
    fs::read_dir(&rig.root).unwrap().count()
}

fn skill<'a>(preview: &'a InstallPreview, folder: &str) -> &'a RepoSkill {
    preview.skills.iter().find(|s| s.folder == folder).unwrap_or_else(|| panic!("no skill in {folder}"))
}

fn two_skills(rig: &Rig) -> PathBuf {
    repo_with(
        rig,
        "toolbox",
        &[
            ("README.md", "toolbox\n"),
            ("skills/pdf/SKILL.md", &skill_md("pdf-tools", "Read and fill PDF forms.")),
            ("skills/pdf/run.sh", "#!/bin/sh\necho pdf\n"),
            ("skills/pdf/docs/forms.md", "forms\n"),
            ("skills/notes/SKILL.md", &skill_md("notes", "Keep notes.")),
        ],
        &[],
        &["skills/pdf/run.sh"],
    )
}

// ------------------------------------------------------------------ addresses

#[test]
fn only_https_urls_are_taken() {
    assert_eq!(checked_url(" https://example.com/team/skills.git ").unwrap(), "https://example.com/team/skills.git");
    assert!(checked_url("HTTPS://example.com/team/skills").is_ok());
    for refused in [
        "",
        "http://example.com/team/skills.git",
        "ssh://git@example.com/team/skills.git",
        "git@example.com:team/skills.git",
        "git://example.com/team/skills.git",
        "file:///work/repo",
        "/work/repo",
        "C:\\work\\repo",
        "\\\\server\\share\\repo",
        "./repo",
        "ext::sh -c touch% /tmp/x",
        "-uhttps://example.com/x",
        "--upload-pack=touch",
        "https://user:secret@example.com/team/skills.git",
        "https://token@example.com/team/skills.git",
        "https://example.com/team/skills.git?ref=x",
        "https://example.com/team/skills.git#main",
        "https://example.com/",
        "https://example.com/team skills",
    ] {
        assert!(checked_url(refused).is_err(), "{refused} was taken");
    }
    assert!(checked_url("https://user:secret@example.com/x").unwrap_err().to_string().contains("sign-in"));
    // Git's prompts are off here: the refusal says what works, never that Git asks for them.
    let said = checked_url("https://user:secret@example.com/x").unwrap_err().to_string();
    assert!(said.contains("private repositories need a stored Git credential"), "{said}");
    assert!(!said.contains("asks"), "{said}");
}

#[test]
fn the_public_preview_refuses_every_other_transport_before_doing_anything() {
    assert_eq!(PROTOCOL, "https");
    for refused in ["file:///work/repo", "http://example.com/a/b", "ssh://example.com/a/b", "git@example.com:a/b", "/work/repo", "C:\\work\\repo", "-c", "https://u:p@example.com/a/b"] {
        let error = preview("public-refusal", refused, None).unwrap_err().to_string();
        assert!(!error.contains("Downloading"), "{refused}: {error}");
    }
}

// ------------------------------------------------------------------ paths and names

#[test]
fn paths_that_leave_the_folder_are_refused() {
    assert_eq!(relative_path("skills/pdf").unwrap(), Path::new("skills").join("pdf"));
    for refused in ["", "..", "../x", "skills/../../x", "./x", "/work/repo", "C:\\work", "C:/work", "C:work", "\\\\server\\share", "//server/share", "skills\\pdf", "a//b", "a/./b", "file:x", "a\u{0}b"] {
        assert!(relative_path(refused).is_err(), "{refused:?} was taken");
    }
    assert_eq!(checked_folder(" skills/pdf/ ").unwrap().as_deref(), Some("skills/pdf"));
    assert_eq!(checked_folder("  ").unwrap(), None);
    assert!(checked_folder("../outside").is_err());
}

#[test]
fn unsafe_names_are_refused() {
    for name in ["pdf-tools", "pdf_tools.v2", "A1"] {
        assert!(safe_skill_name(name).is_ok(), "{name}");
    }
    let long = "a".repeat(101);
    for name in ["", "..", "../evil", ".hidden", "trailing.", "a/b", "a\\b", "a b", "c:x", "CON", "con", "nul.txt", "Com1", "lpt9", "naïve", long.as_str()] {
        assert!(safe_skill_name(name).is_err(), "{name} was taken");
    }
}

// ------------------------------------------------------------------ limits

fn entry(path: &str, size: u64) -> Entry {
    Entry { mode: "100644".into(), path: path.into(), size: Some(size) }
}

#[test]
fn the_listing_keeps_the_file_byte_and_skill_md_limits() {
    let mut many = vec![entry("s/SKILL.md", 10)];
    many.extend((0..SKILL_FILE_LIMIT).map(|n| entry(&format!("s/f{n}"), 1)));
    assert!(listed_files(&many, "s").unwrap_err().contains("more than 2048 files"));
    assert_eq!(listed_files(&many[..SKILL_FILE_LIMIT], "s").unwrap().len(), SKILL_FILE_LIMIT);

    let big = [entry("s/SKILL.md", 10), entry("s/a.bin", SKILL_BYTES_LIMIT - 10), entry("s/b.bin", 1)];
    assert!(listed_files(&big, "s").unwrap_err().contains("larger than 32 MB"));
    assert!(listed_files(&big[..2], "s").is_ok());

    let md = [entry("s/SKILL.md", crate::skills::SKILL_FILE_LIMIT + 1)];
    assert!(listed_files(&md, "s").unwrap_err().contains("SKILL.md is larger"));
    // Another folder's files do not count.
    assert!(listed_files(&[entry("other/x", SKILL_BYTES_LIMIT + 1), entry("s/SKILL.md", 1)], "s").is_ok());
}

#[test]
fn the_listing_refuses_links_submodules_and_paths_out_of_the_folder() {
    let link = Entry { mode: LINK_MODE.into(), path: "s/link".into(), size: Some(3) };
    assert!(listed_files(&[entry("s/SKILL.md", 1), link], "s").unwrap_err().contains("symbolic link"));
    let sub = Entry { mode: SUBMODULE_MODE.into(), path: "s/sub".into(), size: None };
    assert!(listed_files(&[entry("s/SKILL.md", 1), sub], "s").unwrap_err().contains("submodule"));
    for path in ["s/../x", "s/C:x", "s/a\\b"] {
        assert!(listed_files(&[entry("s/SKILL.md", 1), entry(path, 1)], "s").is_err(), "{path}");
    }
    let files = listed_files(&[entry("s/SKILL.md", 1), entry("s/.git/config", 1), entry("s/x/.git", 1)], "s").unwrap();
    assert_eq!(files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["SKILL.md"]);
}

#[test]
fn a_checkout_on_disk_keeps_the_file_and_byte_limits() {
    let dir = tempfile::tempdir().unwrap();
    let many = dir.path().join("many");
    fs::create_dir(&many).unwrap();
    for n in 0..=SKILL_FILE_LIMIT {
        fs::write(many.join(format!("f{n}")), "x").unwrap();
    }
    assert!(disk_files(&many).unwrap_err().contains("more than 2048 files"));

    let big = dir.path().join("big");
    fs::create_dir(&big).unwrap();
    fs::File::create(big.join("a.bin")).unwrap().set_len(SKILL_BYTES_LIMIT + 1).unwrap();
    assert!(disk_files(&big).unwrap_err().contains("larger than 32 MB"));

    let skip = dir.path().join("skip");
    fs::create_dir_all(skip.join(".git")).unwrap();
    fs::write(skip.join(".git/config"), "x").unwrap();
    fs::write(skip.join("SKILL.md"), "x").unwrap();
    assert_eq!(disk_files(&skip).unwrap().iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["SKILL.md"]);
}

#[cfg(unix)]
#[test]
fn a_link_on_disk_is_refused_and_never_followed() {
    let dir = tempfile::tempdir().unwrap();
    let outside = dir.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("secret"), "secret").unwrap();
    let skill = dir.path().join("skill");
    fs::create_dir(&skill).unwrap();
    fs::write(skill.join("SKILL.md"), "x").unwrap();
    std::os::unix::fs::symlink(&outside, skill.join("escape")).unwrap();
    assert!(disk_files(&skill).unwrap_err().contains("escape is a link"));
}

// ------------------------------------------------------------------ preview

#[test]
fn a_preview_lists_each_skill_with_its_files_and_places() {
    let rig = rig();
    let repo = two_skills(&rig);
    let preview = preview_of(&rig, "lists", &repo, None).unwrap();
    assert_eq!(preview.skills.iter().map(|s| s.folder.as_str()).collect::<Vec<_>>(), ["skills/notes", "skills/pdf"]);
    let pdf = skill(&preview, "skills/pdf");
    assert_eq!(pdf.name, "pdf-tools");
    assert_eq!(pdf.description, "Read and fill PDF forms.");
    assert_eq!(pdf.problem, None);
    assert_eq!(pdf.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["SKILL.md", "docs/forms.md", "run.sh"]);
    assert_eq!(pdf.files[1].bytes, 6);
    assert_eq!(pdf.total_bytes, pdf.files.iter().map(|f| f.bytes).sum::<u64>());
    assert!(pdf.has_executables);
    assert!(pdf.files.iter().find(|f| f.path == "run.sh").unwrap().executable);
    assert!(!skill(&preview, "skills/notes").has_executables);
    assert_eq!(pdf.targets.iter().map(|t| t.agent).collect::<Vec<_>>(), [Agent::Claude, Agent::Codex]);
    assert_eq!(pdf.targets[0].place.path, "~/.claude/skills/pdf-tools/");
    assert_eq!(pdf.targets[1].place.path, "~/.codex/skills/pdf-tools/");
    assert!(pdf.targets.iter().all(|t| !t.place.exists && t.place.backup.is_none()));
    // Only the skill folders were checked out, and the download is kept for the install.
    let staged = lock().staged.get(&preview.token).map(|s| s.dir.clone()).unwrap();
    assert!(staged.join("repo/skills/pdf/SKILL.md").is_file());
    assert!(!staged.join("repo/README.md").exists());

    discard(&preview.token);
    assert_eq!(downloads(&rig), 0);
    assert!(!lock().staged.contains_key(&preview.token));
}

#[test]
fn a_named_folder_is_the_only_one_looked_at() {
    let rig = rig();
    let repo = two_skills(&rig);
    let preview = preview_of(&rig, "named", &repo, Some("skills/notes/")).unwrap();
    assert_eq!(preview.skills.len(), 1);
    assert_eq!(preview.skills[0].name, "notes");
    discard(&preview.token);

    let error = preview_of(&rig, "named-missing", &repo, Some("skills/none")).unwrap_err();
    assert!(error.to_string().contains("no SKILL.md in skills/none/"), "{error:#}");
    assert!(preview_of(&rig, "named-out", &repo, Some("../outside")).is_err());
    assert_eq!(downloads(&rig), 0);

    let bare = self::repo(&rig, "plain", &[("README.md", "plain\n")]);
    assert!(preview_of(&rig, "none", &bare, None).unwrap_err().to_string().contains("No skill was found"));
    assert_eq!(downloads(&rig), 0);
}

#[test]
fn a_skill_with_a_link_or_submodule_is_shown_but_not_installable() {
    let rig = rig();
    let repo = repo_with(
        &rig,
        "linked",
        &[("skills/pdf/SKILL.md", &skill_md("pdf-tools", "PDF.")), ("skills/subbed/SKILL.md", &skill_md("subbed", "Sub.")), ("skills/ok/SKILL.md", &skill_md("ok", "Fine."))],
        &[(LINK_MODE, "skills/pdf/escape", "../../../outside/secret"), (SUBMODULE_MODE, "skills/subbed/vendor", "")],
        &[],
    );
    let preview = preview_of(&rig, "linked", &repo, None).unwrap();
    assert!(skill(&preview, "skills/pdf").problem.as_deref().unwrap().contains("escape is a symbolic link"));
    assert!(skill(&preview, "skills/subbed").problem.as_deref().unwrap().contains("vendor is a submodule"));
    assert_eq!(skill(&preview, "skills/ok").problem, None);
    // Neither refused folder was written to disk.
    let staged = lock().staged.get(&preview.token).map(|s| s.dir.clone()).unwrap();
    assert!(!staged.join("repo/skills/pdf").exists());
    assert!(!staged.join("repo/skills/subbed").exists());

    let error = apply_in(&rig.homes, &preview.token, "skills/pdf", &[Agent::Claude]).unwrap_err();
    assert!(error.to_string().contains("not a skill this preview can install"), "{error:#}");
    assert!(!rig.homes.skills_dir(Direction::ToClaude).join("pdf-tools").exists());
    assert_eq!(downloads(&rig), 0);
}

#[test]
fn a_skill_whose_name_is_not_a_safe_folder_name_is_not_installable() {
    let rig = rig();
    let repo = repo(&rig, "names", &[("skills/a/SKILL.md", &skill_md("../evil", "Escapes.")), ("skills/b/SKILL.md", &skill_md("CON", "Device."))]);
    let preview = preview_of(&rig, "names", &repo, None).unwrap();
    for skill in &preview.skills {
        assert!(skill.problem.as_deref().unwrap().contains("The skill's name"), "{skill:?}");
        assert!(skill.targets.is_empty());
    }
    discard(&preview.token);
}

#[test]
fn a_root_skill_never_lists_or_copies_git() {
    let rig = rig();
    let repo = repo(&rig, "rooted", &[("SKILL.md", &skill_md("rooted", "At the root.")), ("lib/helper.py", "print(1)\n")]);
    let preview = preview_of(&rig, "rooted", &repo, None).unwrap();
    let root = skill(&preview, "");
    assert_eq!(root.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["SKILL.md", "lib/helper.py"]);
    let written = apply_in(&rig.homes, &preview.token, "", &[Agent::Codex]).unwrap();
    assert_eq!(written.len(), 1);
    let target = rig.homes.skills_dir(Direction::ToCodex).join("rooted");
    assert!(target.join("SKILL.md").is_file());
    assert!(target.join("lib/helper.py").is_file());
    assert!(!target.join(".git").exists());
    assert_eq!(downloads(&rig), 0);
}

// ------------------------------------------------------------------ install

#[test]
fn an_install_backs_up_a_skill_of_that_name_and_replaces_it_whole() {
    let rig = rig();
    let repo = two_skills(&rig);
    let existing = rig.homes.skills_dir(Direction::ToClaude).join("pdf-tools");
    fs::create_dir_all(&existing).unwrap();
    fs::write(existing.join("SKILL.md"), skill_md("pdf-tools", "The old one.")).unwrap();
    fs::write(existing.join("old-only.txt"), "old").unwrap();

    let preview = preview_of(&rig, "replace", &repo, None).unwrap();
    let pdf = skill(&preview, "skills/pdf");
    assert!(pdf.targets[0].place.exists);
    let shown_backup = pdf.targets[0].place.backup.clone().unwrap();
    // The backups folder is outside the home here, so it is shown in full, in the platform's own separators.
    assert!(shown_backup.replace('\\', "/").contains("backups/skills/claude/pdf-tools.bak-"), "{shown_backup}");
    assert!(!pdf.targets[1].place.exists);

    let written = apply_in(&rig.homes, &preview.token, "skills/pdf", &[Agent::Codex, Agent::Claude, Agent::Claude]).unwrap();
    assert_eq!(written.len(), 2);
    assert_eq!(written[0].path, "~/.claude/skills/pdf-tools");
    assert_eq!(written[0].backup.as_deref(), Some(shown_backup.as_str()));
    assert_eq!(written[1].path, "~/.codex/skills/pdf-tools");
    assert_eq!(written[1].backup, None);

    // Replaced whole: the old skill's own file is gone, and kept in the backup.
    assert!(!existing.join("old-only.txt").exists());
    assert!(fs::read_to_string(existing.join("SKILL.md")).unwrap().contains("Read and fill PDF forms."));
    assert!(existing.join("docs/forms.md").is_file());
    let backups = rig.homes.backups.join("skills/claude");
    let backup = fs::read_dir(&backups).unwrap().flatten().next().unwrap().path();
    assert_eq!(fs::read_to_string(backup.join("old-only.txt")).unwrap(), "old");
    assert!(fs::read_to_string(backup.join("SKILL.md")).unwrap().contains("The old one."));
    // Nothing moved aside is left in the skills folder.
    let left: Vec<_> = fs::read_dir(rig.homes.skills_dir(Direction::ToClaude)).unwrap().flatten().map(|e| e.file_name()).collect();
    assert_eq!(left, ["pdf-tools"]);
    assert!(rig.homes.skills_dir(Direction::ToCodex).join("pdf-tools/run.sh").is_file());
    assert_eq!(downloads(&rig), 0);
}

#[test]
fn an_install_that_cannot_start_leaves_the_skill_there_as_it_was() {
    let rig = rig();
    let existing = rig.homes.skills_dir(Direction::ToClaude).join("pdf-tools");
    fs::create_dir_all(&existing).unwrap();
    fs::write(existing.join("old-only.txt"), "old").unwrap();
    let source = rig.dir.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("SKILL.md"), skill_md("pdf-tools", "New.")).unwrap();
    let refused = agent_configs::install_skill(&rig.homes, &rig.dir.path().join("missing"), "pdf-tools", Direction::ToClaude);
    assert!(refused.unwrap_err().to_string().starts_with("Nothing was written"));
    assert_eq!(fs::read_to_string(existing.join("old-only.txt")).unwrap(), "old");
    assert!(!rig.homes.backups.exists());
    assert!(agent_configs::install_skill(&rig.homes, &source, "../escape", Direction::ToClaude).is_err());
    assert!(!rig.homes.home.join(".claude/escape").exists());
    let written = agent_configs::install_skill(&rig.homes, &source, "pdf-tools", Direction::ToClaude).unwrap();
    assert!(written.backup.is_some());
    assert!(!existing.join("old-only.txt").exists());
}

// ------------------------------------------------------------------ cleanup

#[test]
fn the_download_is_removed_after_a_failed_install_and_cannot_be_reused() {
    let rig = rig();
    let repo = two_skills(&rig);
    let preview = preview_of(&rig, "no-agent", &repo, None).unwrap();
    assert_eq!(downloads(&rig), 1);
    assert!(apply_in(&rig.homes, &preview.token, "skills/pdf", &[]).unwrap_err().to_string().contains("choose Claude Code, Codex or both"));
    assert_eq!(downloads(&rig), 0);
    assert!(apply_in(&rig.homes, &preview.token, "skills/pdf", &[Agent::Claude]).unwrap_err().to_string().contains("no longer there"));

    // A file where the skill folder would go stops the install; the download still goes.
    let preview = preview_of(&rig, "blocked", &repo, None).unwrap();
    let skills = rig.homes.skills_dir(Direction::ToClaude);
    fs::create_dir_all(&skills).unwrap();
    fs::write(skills.join("notes"), "a file").unwrap();
    assert!(apply_in(&rig.homes, &preview.token, "skills/notes", &[Agent::Claude]).unwrap_err().to_string().contains("is a file"));
    assert_eq!(fs::read_to_string(skills.join("notes")).unwrap(), "a file");
    assert_eq!(downloads(&rig), 0);
}

#[test]
fn files_changed_after_the_preview_are_not_installed() {
    let rig = rig();
    let repo = two_skills(&rig);
    let preview = preview_of(&rig, "changed", &repo, None).unwrap();
    let staged = lock().staged.get(&preview.token).map(|s| s.dir.clone()).unwrap();
    fs::write(staged.join("repo/skills/notes/SKILL.md"), skill_md("notes", "Changed.")).unwrap();
    assert!(apply_in(&rig.homes, &preview.token, "skills/notes", &[Agent::Claude]).unwrap_err().to_string().contains("changed since the preview"));
    assert!(!rig.homes.skills_dir(Direction::ToClaude).join("notes").exists());
    assert_eq!(downloads(&rig), 0);
}

#[test]
fn a_failed_or_canceled_preview_leaves_nothing_and_a_stale_download_is_swept() {
    let rig = rig();
    let missing = rig.dir.path().join("origin").join("gone");
    assert!(preview_of(&rig, "missing", &missing, None).is_err());
    assert_eq!(downloads(&rig), 0);

    let repo = two_skills(&rig);
    cancel("early");
    let error = preview_of(&rig, "early", &repo, None).unwrap_err();
    assert!(error.to_string().contains("canceled"), "{error:#}");
    assert_eq!(downloads(&rig), 0);
    assert!(!lock().canceled.contains_key("early"));

    // Left by a run of the app that ended before putting it away.
    let stale = rig.root.join("0123456789abcdef");
    fs::create_dir_all(stale.join("repo")).unwrap();
    fs::write(stale.join("repo/file"), "x").unwrap();
    let preview = preview_of(&rig, "sweeps", &repo, None).unwrap();
    assert!(!stale.exists());
    assert_eq!(downloads(&rig), 1);
    discard(&preview.token);
    assert_eq!(downloads(&rig), 0);
}

#[test]
fn listing_parses_git_output() {
    let records = ["100644 blob 0123 12\tskills/a/SKILL.md", "100755 blob 4567      3\tskills/a/run.sh", "160000 commit 89ab       -\tskills/a/sub"];
    let text: String = records.iter().map(|record| format!("{record}\0")).collect();
    let entries = parse_listing(&text);
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[1], Entry { mode: "100755".into(), path: "skills/a/run.sh".into(), size: Some(3) });
    assert_eq!(entries[2].size, None);
}
