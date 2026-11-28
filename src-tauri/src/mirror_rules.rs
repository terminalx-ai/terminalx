//! What a local mirror of a cloud workspace never holds (PRO-25,
//! docs/CLOUD-MIRROR.md). The runtime applies these when it lists the files
//! to mirror, so excluded bytes never leave the workspace, and the desktop
//! applies them again before it writes anything.
//!
//! The rules are by name, not by content: a file that looks like a
//! credential store or a private key is left out, whatever Git thinks of it.
//! They err towards leaving a file out. A repository adds its own
//! exclusions in `.terminalx-mirror-ignore` (gitignore syntax).
//!
//! Two more rules are about this computer, not about secrets. The workspace
//! is not trusted: other people's agents run there, and what it lists ends
//! up in a folder local tools read. So a mirror never holds
//!
//! - **anything that is a Git directory** ([`git_directories`],
//!   [`git_pointer`]): a folder with `HEAD` and any other piece of one, under
//!   any name. Git run inside it would obey its `config`, which can name a
//!   command to execute;
//! - **tool configuration that runs things by itself** ([`tool_config`]):
//!   agent settings and hooks, MCP servers, editor tasks, Git hooks, other
//!   version-control systems' own folders.
//!
//! Names are compared the way a disk that folds them does ([`fold`]): case
//! by Unicode's rules (the long s `ſ` is `s`, the Kelvin sign is `k`), and
//! composed or decomposed forms alike. That is this module's best knowledge
//! of the disk; the desktop also looks at what really landed on it after
//! every publish, so the filesystem has the last word.

/// A repository's own exclusions, at its root.
pub const IGNORE_FILE: &str = ".terminalx-mirror-ignore";
/// Git ignore file name honored alongside `.terminalx-mirror-ignore`.
pub const GITIGNORE_FILE: &str = ".gitignore";

/// Directories whose contents are credentials or keys.
const SECRET_DIRS: &[&str] = &[".ssh", ".aws", ".gnupg", ".kube", ".azure", ".gcloud", ".docker"];
/// Directory pairs: the GitHub CLI keeps its tokens in `.config/gh`.
const SECRET_DIR_PAIRS: &[(&str, &str)] = &[(".config", "gh"), (".config", "gcloud")];
/// Tool configuration that executes without being asked: agent settings and
/// hooks, MCP servers, editor tasks and run configurations, Git hooks,
/// container definitions an editor offers to start.
const TOOL_CONFIG_DIRS: &[&str] = &[
    // Agents.
    ".claude", ".codex", ".cursor", ".gemini", ".windsurf", ".continue", ".roo", ".kiro", ".amazonq", ".opencode", ".clinerules", ".factory", ".goose", ".agents",
    // Editors and their run configurations.
    ".vscode", ".idea", ".zed", ".helix", ".run", ".devcontainer",
    // Hooks and shells.
    ".husky", ".githooks", ".direnv",
    // Other version-control systems: their tools obey these as Git obeys `.git`.
    ".hg", ".jj", ".sl", ".svn",
    // Build tools that load code or settings from here.
    ".mvn",
];
const TOOL_CONFIG_NAMES: &[&str] = &[
    ".mcp.json",
    ".envrc",
    ".cursorrules",
    ".pre-commit-config.yaml",
    ".lefthook.yml",
    "lefthook.yml",
    ".yarnrc.yml",
    ".yarnrc",
    "bunfig.toml",
    ".pnpmfile.cjs",
    ".nvim.lua",
    ".exrc",
    "mise.toml",
    ".mise.toml",
    "opencode.json",
    ".aider.conf.yml",
];
/// `<dir>/<name>` pairs: Cargo runs what its config names; the Gradle
/// wrapper downloads and runs what its properties name.
const TOOL_CONFIG_PAIRS: &[(&str, &str)] = &[(".cargo", "config.toml"), (".cargo", "config"), ("wrapper", "gradle-wrapper.properties")];
/// `<dir>/<dir>` pairs: hooks an agent runs from the repository's own
/// `.github` folder.
const TOOL_CONFIG_DIR_PAIRS: &[(&str, &str)] = &[(".github", "hooks")];
/// Extensions of files an editor opens as a project of its own.
const TOOL_CONFIG_EXTENSIONS: &[&str] = &["code-workspace"];
/// Besides `HEAD`, any one of these makes a folder a Git directory: Git
/// accepts one split in two (`commondir`), and reads `config.worktree`.
const GIT_DIRECTORY_FOLDERS: &[&str] = &["objects", "refs"];
const GIT_DIRECTORY_FILES: &[&str] = &["commondir", "gitdir", "config", "config.worktree"];
/// Files that point Git at a directory elsewhere: refused wherever they are.
const GIT_POINTERS: &[&str] = &["commondir", "gitdir"];

/// A name as a disk that folds case and Unicode form compares it: composed,
/// case-folded by Unicode's rules (upper, then lower, so the long s is `s`
/// and the Kelvin sign `k`), composed again. Folded until it stops changing:
/// one round takes the capital sharp s (U+1E9E) only as far as `ß`, which a
/// second round takes to `ss`, so all three spellings agree. Names that are
/// one file on the disk must never fold apart here, or the mirror would
/// write both and then see its own file as a local change for ever.
pub fn fold(name: &str) -> String {
    let nfc = icu_normalizer::ComposingNormalizerBorrowed::new_nfc();
    let mut current = nfc.normalize(name).into_owned();
    for _ in 0..4 {
        let folded: String = current.chars().flat_map(char::to_uppercase).flat_map(char::to_lowercase).collect();
        let next = nfc.normalize(&folded).into_owned();
        if next == current {
            break;
        }
        current = next;
    }
    current
}

fn folded_parts(path: &str) -> Vec<String> {
    path.split('/').filter(|part| !part.is_empty()).map(fold).collect()
}
/// File names that hold credentials.
const SECRET_NAMES: &[&str] = &[
    ".npmrc",
    ".netrc",
    "_netrc",
    ".pypirc",
    ".git-credentials",
    ".htpasswd",
    ".dockercfg",
    "credentials",
    "credentials.json",
    ".credentials.json",
    ".terraformrc",
    "terraform.rc",
    "service-account.json",
    "secrets.json",
    "secrets.yml",
    "secrets.yaml",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
];
/// Extensions of key and credential stores.
const SECRET_EXTENSIONS: &[&str] = &["pem", "key", "p12", "pfx", "jks", "keystore", "kdbx", "ppk", "tfstate", "tfvars"];
/// `.env.<this>` is a template, not a secret.
const ENV_TEMPLATES: &[&str] = &["example", "sample", "template", "dist", "defaults"];

/// A file a mirror never holds, by its workspace-relative path.
pub fn secret(path: &str) -> bool {
    let mut parts = folded_parts(path);
    let Some(name) = parts.pop() else { return false };
    if parts.iter().any(|dir| SECRET_DIRS.contains(&dir.as_str())) {
        return true;
    }
    if parts.windows(2).any(|pair| SECRET_DIR_PAIRS.contains(&(pair[0].as_str(), pair[1].as_str()))) {
        return true;
    }
    // Agent logins, wherever the agent's folder is.
    if name == "auth.json" && parts.last().is_some_and(|dir| dir == ".codex") {
        return true;
    }
    if SECRET_NAMES.contains(&name.as_str()) {
        return true;
    }
    if name == ".env" || name == ".envrc" {
        return true;
    }
    if let Some(rest) = name.strip_prefix(".env.") {
        return !ENV_TEMPLATES.contains(&rest);
    }
    // `backup.tfstate.1`, `prod.key.bak`: any extension counts, not only the last.
    name.split('.').skip(1).any(|extension| SECRET_EXTENSIONS.contains(&extension))
}

/// Tool configuration that runs commands by itself: never part of the file
/// set, because a local editor, shell or agent opened in the mirror would
/// obey it.
pub fn tool_config(path: &str) -> bool {
    let mut parts = folded_parts(path);
    let Some(name) = parts.pop() else { return false };
    parts.iter().any(|dir| TOOL_CONFIG_DIRS.contains(&dir.as_str()))
        || parts.windows(2).any(|pair| TOOL_CONFIG_DIR_PAIRS.contains(&(pair[0].as_str(), pair[1].as_str())))
        || TOOL_CONFIG_NAMES.contains(&name.as_str())
        || parts.last().is_some_and(|dir| TOOL_CONFIG_PAIRS.contains(&(dir.as_str(), name.as_str())))
        || name.rsplit_once('.').is_some_and(|(_, extension)| TOOL_CONFIG_EXTENSIONS.contains(&extension))
}

/// A file that points Git at a directory elsewhere (`commondir`, `gitdir`).
/// With one, a folder holding only `HEAD` is a repository whose objects and
/// config live in another folder.
pub fn git_pointer(path: &str) -> bool {
    folded_parts(path).last().is_some_and(|name| GIT_POINTERS.contains(&name.as_str()))
}

/// The directories among `paths` that Git would take for a repository's own
/// directory, whatever they are called (`""` is the root): one holding
/// `HEAD` and any other piece of a Git directory (`objects/`, `refs/`,
/// `commondir`, `gitdir`, `config`, `config.worktree`). Everything under one
/// is left out. Returned folded ([`fold`]): `pkg`, `PKG` and `Pkg` are one
/// folder on the disk the mirror lands on.
pub fn git_directories<'a>(paths: impl IntoIterator<Item = &'a str>) -> std::collections::BTreeSet<String> {
    use std::collections::BTreeMap;
    // Per folded directory: has HEAD, has another piece.
    let mut seen: BTreeMap<String, [bool; 2]> = BTreeMap::new();
    for path in paths {
        let parts = folded_parts(path);
        for (index, part) in parts.iter().enumerate() {
            let last = index + 1 == parts.len();
            let slot = match (part.as_str(), last) {
                ("head", true) => 0,
                (name, false) if GIT_DIRECTORY_FOLDERS.contains(&name) => 1,
                (name, true) if GIT_DIRECTORY_FILES.contains(&name) => 1,
                _ => continue,
            };
            seen.entry(parts[..index].join("/")).or_default()[slot] = true;
        }
    }
    seen.into_iter().filter(|(_, marks)| marks.iter().all(|mark| *mark)).map(|(dir, _)| dir).collect()
}

/// Is `path` inside one of `directories` (as [`git_directories`] returns them)?
pub fn inside(path: &str, directories: &std::collections::BTreeSet<String>) -> bool {
    if directories.is_empty() {
        return false;
    }
    let path = folded_parts(path).join("/");
    directories.iter().any(|dir| dir.is_empty() || path.len() > dir.len() && path.as_bytes()[dir.len()] == b'/' && path.starts_with(dir.as_str()))
}

/// Git's own metadata and the mirror's: never part of the file set.
pub fn reserved(path: &str) -> bool {
    path.split('/').any(|part| fold(part) == ".git")
}

/// Operating system metadata, atomic temp files, and local `.cloud` conflict
/// copies created by "Keep both" that should never be uploaded back to cloud.
pub fn transient_local(path: &str) -> bool {
    let Some(name) = path.rsplit('/').next() else { return false };
    let folded = fold(name);
    if folded == ".ds_store" || folded == "thumbs.db" || folded == "desktop.ini" {
        return true;
    }
    if folded.ends_with(".cloud") && folded.len() > ".cloud".len() {
        return true;
    }
    name.starts_with('.') && name.contains(".terminalx-")
}

/// Evaluates `.gitignore` and `.terminalx-mirror-ignore` files under a synced
/// folder root (PRO-139). Symlinked ignore files and directories are refused so
/// a planted link can never redirect rule loading outside the folder.
#[derive(Debug, Default)]
pub struct LocalIgnore {
    root: std::path::PathBuf,
    /// `(relative_dir_prefix, matcher)` sorted shallowest-first so nested rules
    /// override parent ones in Git's standard order.
    matchers: Vec<(String, ignore::gitignore::Gitignore)>,
}

impl LocalIgnore {
    /// Load every real `.gitignore` and `.terminalx-mirror-ignore` file under `root`.
    pub fn load(root: &std::path::Path) -> Self {
        let mut matchers = Vec::new();
        let mut frontier = vec![(root.to_path_buf(), String::new(), 0usize)];
        while let Some((dir, prefix, depth)) = frontier.pop() {
            if depth > 32 {
                continue;
            }
            if let Ok(meta) = std::fs::symlink_metadata(&dir) {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    continue;
                }
            } else {
                continue;
            }
            let mut builder = ignore::gitignore::GitignoreBuilder::new(&dir);
            let mut has_rules = false;
            for name in [GITIGNORE_FILE, IGNORE_FILE] {
                let candidate = dir.join(name);
                if std::fs::symlink_metadata(&candidate).is_ok_and(|meta| meta.is_file()) {
                    builder.add(&candidate);
                    has_rules = true;
                }
            }
            if has_rules {
                if let Ok(matcher) = builder.build() {
                    matchers.push((prefix.clone(), matcher));
                }
            }
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.filter_map(Result::ok) {
                let Ok(kind) = entry.file_type() else { continue };
                if kind.is_symlink() || !kind.is_dir() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                let next_prefix = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
                if reserved(&next_prefix) {
                    continue;
                }
                frontier.push((entry.path(), next_prefix, depth + 1));
            }
        }
        matchers.sort_by(|(a, _), (b, _)| a.matches('/').count().cmp(&b.matches('/').count()).then_with(|| a.cmp(b)));
        Self { root: root.to_path_buf(), matchers }
    }

    /// True if `relative` (workspace-relative, `/`-separated) is ignored by
    /// any applicable `.gitignore` or `.terminalx-mirror-ignore`.
    pub fn is_ignored(&self, relative: &str, is_dir: bool) -> bool {
        let relative = relative.trim_start_matches('/').trim_end_matches('/');
        if relative.is_empty() {
            return false;
        }
        let mut ignored = false;
        for (prefix, matcher) in &self.matchers {
            let scoped = if prefix.is_empty() {
                relative
            } else if let Some(rest) = relative.strip_prefix(prefix.as_str()).and_then(|rest| rest.strip_prefix('/')) {
                rest
            } else {
                continue;
            };
            let full = if prefix.is_empty() {
                self.root.join(scoped)
            } else {
                self.root.join(prefix).join(scoped)
            };
            let matched = matcher.matched_path_or_any_parents(&full, is_dir);
            if matched.is_ignore() {
                ignored = true;
            } else if matched.is_whitelist() {
                ignored = false;
            }
        }
        ignored
    }
}

/// Whether `relative` must never be uploaded from a local synced folder back
/// to the cloud workspace.
pub fn upload_forbidden(relative: &str, is_dir: bool, ignore: &LocalIgnore) -> bool {
    reserved(relative)
        || secret(relative)
        || tool_config(relative)
        || git_pointer(relative)
        || transient_local(relative)
        || ignore.is_ignored(relative, is_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_and_keys_are_secret_by_name() {
        for path in [
            ".env",
            "app/.env",
            ".env.local",
            ".env.production",
            ".envrc",
            "deploy/prod.pem",
            "server.key",
            "certs/client.P12",
            "id_rsa",
            "keys/id_ed25519",
            ".npmrc",
            "home/.netrc",
            ".git-credentials",
            ".aws/credentials",
            "infra/.ssh/config",
            "terraform.tfstate",
            "terraform.tfstate.backup",
            "prod.tfvars",
            "secrets.yaml",
            "vault.kdbx",
            "config/credentials.json",
        ] {
            assert!(secret(path), "{path}");
        }
    }

    #[test]
    fn ordinary_files_and_env_templates_are_not() {
        for path in [
            "README.md",
            "src/main.rs",
            ".env.example",
            ".env.sample",
            "docs/keys.md",
            "id_rsa.pub",
            "src/environment.ts",
            "keyboard.key.ts.md5",
            "package.json",
            ".gitignore",
            "src/secrets.rs",
            "public/pemberton.txt",
        ] {
            // `keyboard.key.ts.md5` has a `key` extension in the middle: left out on purpose.
            assert_eq!(secret(path), path == "keyboard.key.ts.md5", "{path}");
        }
    }

    #[test]
    fn agent_logins_and_cli_tokens_are_secret() {
        for path in [".claude/.credentials.json", "home/.codex/auth.json", ".config/gh/hosts.yml", ".config/gh/config.yml", ".terraformrc", "terraform.rc"] {
            assert!(secret(path), "{path}");
        }
        assert!(!secret("src/auth.json"));
        assert!(!secret("config/gh.yml"));
    }

    #[test]
    fn tool_configuration_that_runs_by_itself_is_named() {
        for path in [
            ".claude/settings.json",
            ".claude/settings.local.json",
            "packages/app/.claude/hooks/pre.sh",
            ".mcp.json",
            "sub/.mcp.json",
            ".codex/config.toml",
            ".cursor/mcp.json",
            ".vscode/tasks.json",
            ".vscode/settings.json",
            ".idea/workspace.xml",
            ".cargo/config.toml",
            "crates/x/.cargo/config",
            ".envrc",
            ".husky/pre-commit",
            ".githooks/pre-push",
            ".devcontainer/devcontainer.json",
            ".pre-commit-config.yaml",
            ".VSCode/tasks.json",
        ] {
            assert!(tool_config(path), "{path}");
        }
        for path in ["README.md", "src/claude.ts", "docs/vscode.md", "Cargo.toml", ".cargo-ok", "cargo/config.toml", "mcp.json", "package.json", "Makefile", "CLAUDE.md"] {
            assert!(!tool_config(path), "{path}");
        }
    }

    #[test]
    fn a_git_directory_is_found_under_any_name() {
        let found = |paths: &[&str]| git_directories(paths.iter().copied()).into_iter().collect::<Vec<_>>();
        // The first reproduced attack: a bare repository committed as ordinary files.
        assert_eq!(found(&["pkg/HEAD", "pkg/config", "pkg/objects/x", "pkg/refs/x", "pkg/README", "src/a.ts"]), ["pkg"]);
        // Case does not hide it, and the answer is folded.
        assert_eq!(found(&["a/b/head", "a/b/Objects/pack/p", "a/b/REFS/heads/main"]), ["a/b"]);
        // At the root, and nested.
        assert_eq!(found(&["HEAD", "objects/1", "refs/2"]), [""]);
        assert_eq!(found(&["x/HEAD", "x/objects/1", "x/y/HEAD", "x/y/refs/2"]), ["x", "x/y"]);
        // Not one: no HEAD, or HEAD with nothing of a Git directory beside it.
        assert!(found(&["docs/refs/x", "docs/objects/a.o", "docs/config"]).is_empty());
        assert!(found(&["docs/HEAD", "docs/README.md", "docs/objects.md"]).is_empty());
        assert!(found(&["src/head.ts", "src/objects/a.ts", "src/refs/b.ts"]).is_empty());

        let dirs = git_directories(["pkg/HEAD", "pkg/objects/x"]);
        assert!(inside("pkg/config", &dirs) && inside("PKG/objects/x", &dirs));
        assert!(!inside("pkg2/config", &dirs) && !inside("pkg", &dirs) && !inside("src/pkg/HEAD", &dirs));
        assert!(inside("anything", &git_directories(["HEAD", "objects/1"])));
    }

    #[test]
    fn a_git_directory_split_across_two_folders_is_found() {
        // Second reproduced attack: one folder holds HEAD and a `commondir`
        // file pointing at a sibling that holds objects and refs. Neither
        // folder has all three, and Git still takes the first for a repository.
        let paths = ["wt/HEAD", "wt/commondir", "wt/config.worktree", "common/objects/x", "common/refs/x", "common/config"];
        assert_eq!(git_directories(paths).into_iter().collect::<Vec<_>>(), ["wt"]);
        // And the pointer is refused wherever it is, so the pair cannot be completed.
        assert!(git_pointer("wt/commondir") && git_pointer("any/where/gitdir") && git_pointer("x/COMMONDIR"));
        assert!(!git_pointer("docs/commondir.md") && !git_pointer("src/gitdir/a.ts"));
        // HEAD with any single piece is enough.
        for piece in ["d/objects/x", "d/refs/x", "d/commondir", "d/gitdir", "d/config", "d/config.worktree"] {
            assert_eq!(git_directories(["d/HEAD", piece]).len(), 1, "{piece}");
        }
    }

    #[test]
    fn names_the_disk_folds_are_folded_here_too() {
        // Third and fourth: the long s (U+017F) is `s` and the Kelvin sign
        // (U+212A) is `k` on APFS; ASCII lower-casing knew neither.
        assert_eq!(fold("objectſ"), "objects");
        assert_eq!(fold("\u{212a}elvin"), "kelvin");
        assert_eq!(fold("STRASSE"), fold("straße"));
        // The capital sharp s (U+1E9E), the small one and `ss` are one name.
        assert_eq!(fold("stra\u{1e9e}e"), "strasse");
        assert_eq!(fold("stra\u{1e9e}e"), fold("straße"));
        assert_eq!(fold(&fold("\u{1e9e}")), fold("\u{1e9e}"), "folding is stable");
        assert_eq!(fold("ΣΑΣ"), fold("σας"));
        assert_eq!(fold("cafe\u{301}"), fold("caf\u{e9}"));
        assert_eq!(git_directories(["pkg/HEAD", "pkg/objectſ/x", "pkg/refſ/x"]).into_iter().collect::<Vec<_>>(), ["pkg"]);
        for path in [".vſcode/taſkſ.json", ".mcp.jſon", ".huſky/pre-commit", ".hus\u{212a}y/pre-commit", ".curſor/mcp.json", ".CLAUDE/settings.json"] {
            assert!(tool_config(path), "{path}");
        }
        for path in [".ſsh/id_ed25519", ".aws/credentialſ", ".ENV", "prod.\u{212a}EY"] {
            assert!(secret(path), "{path}");
        }
        assert!(reserved("sub/.GIT/config") && reserved(".git/HEAD"));
        // One folder under three spellings is one folder.
        let dirs = git_directories(["pkg/HEAD", "PKG/objects/x", "Pkg/refs/x"]);
        assert_eq!(dirs.iter().collect::<Vec<_>>(), ["pkg"]);
        assert!(inside("PKG/objects/x", &dirs) && inside("Pkg/refs/x", &dirs) && inside("pkg/HEAD", &dirs));
    }

    #[test]
    fn more_tools_that_run_what_a_folder_tells_them() {
        for path in [
            ".hg/hgrc",
            ".jj/repo/config.toml",
            ".sl/config",
            ".svn/entries",
            ".yarnrc.yml",
            ".yarnrc",
            "bunfig.toml",
            ".pnpmfile.cjs",
            ".mvn/extensions.xml",
            "gradle/wrapper/gradle-wrapper.properties",
            ".helix/config.toml",
            ".nvim.lua",
            ".exrc",
            "app.code-workspace",
            ".run/Debug.run.xml",
            "mise.toml",
            "opencode.json",
            ".windsurf/rules.md",
            ".continue/config.json",
            ".aider.conf.yml",
            ".roo/mcp.json",
            ".kiro/settings.json",
            ".amazonq/mcp.json",
            ".opencode/agent/x.md",
            ".clinerules/rules.md",
            ".factory/droids/x.md",
            ".goose/config.yaml",
            ".agents/skills/x/SKILL.md",
            ".github/hooks/pre-tool.json",
            "packages/app/.github/hooks/x.sh",
        ] {
            assert!(tool_config(path), "{path}");
        }
        for path in ["gradle/wrapper/gradle-wrapper.jar", "docs/yarnrc.md", "src/run/a.ts", "workspace.code-workspace.md", ".github/workflows/ci.yml", "src/hooks/useThing.ts", "docs/agents.md"] {
            assert!(!tool_config(path), "{path}");
        }
    }

    #[test]
    fn git_metadata_is_reserved() {
        assert!(reserved(".git/config"));
        assert!(reserved("packages/app/.git/HEAD"));
        assert!(reserved("sub/.GIT/hooks/pre-commit"));
        assert!(!reserved(".github/workflows/ci.yml"));
        assert!(!reserved(".gitignore"));
    }

    #[test]
    fn local_ignore_honors_gitignore_and_mirror_ignore() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".gitignore"), "node_modules/\n*.log\n!important.log\n").unwrap();
        std::fs::write(dir.path().join(IGNORE_FILE), "scratch/\n*.tmp\n").unwrap();
        std::fs::create_dir_all(dir.path().join("packages/web")).unwrap();
        std::fs::write(dir.path().join("packages/web/.gitignore"), "dist/\n").unwrap();

        let ignore = LocalIgnore::load(dir.path());
        assert!(ignore.is_ignored("node_modules/pkg/index.js", false));
        assert!(ignore.is_ignored("node_modules", true));
        assert!(ignore.is_ignored("debug.log", false));
        assert!(!ignore.is_ignored("important.log", false));
        assert!(ignore.is_ignored("scratch/notes.txt", false));
        assert!(ignore.is_ignored("build/out.tmp", false));
        assert!(ignore.is_ignored("packages/web/dist/bundle.js", false));
        assert!(!ignore.is_ignored("packages/api/dist/bundle.js", false));
        assert!(!ignore.is_ignored("src/main.rs", false));

        assert!(upload_forbidden("node_modules/a.js", false, &ignore));
        assert!(upload_forbidden("scratch/a.txt", false, &ignore));
        assert!(upload_forbidden(".env", false, &ignore));
        assert!(upload_forbidden(".claude/settings.json", false, &ignore));
        assert!(upload_forbidden(".DS_Store", false, &ignore));
        assert!(!upload_forbidden("src/main.rs", false, &ignore));
    }
}
