//! Codex slash commands: version-keyed built-ins, custom prompts from
//! `$CODEX_HOME/prompts/*.md`, and discovered Codex skills (PRO-211).

use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::Result;

use crate::harness::claude::commands::SlashCommand;

/// Commands TerminalX owns directly or that would restart/retitle/sign out
/// behind the app's back.
pub const WITHHELD: &[&str] = &[
    "clear", "compact", "exit", "fast", "login", "logout", "model", "new", "quit", "rename", "resume",
];

const PROMPT_FILE_LIMIT: u64 = 64 * 1024;
const VERSION_TTL: Duration = Duration::from_secs(300);

/// Parsed Codex semantic version `(major, minor, patch)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct CodexVersion(pub u32, pub u32, pub u32);

/// Parse a `codex --version` output line such as `"codex-cli 0.169.0"`.
pub fn parse_version(output: &str) -> Option<CodexVersion> {
    for token in output.split_whitespace() {
        let cleaned = token.trim_start_matches('v').split('-').next().unwrap_or("");
        let mut parts = cleaned.split('.');
        let (Some(a), Some(b), Some(c)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        if let (Ok(major), Ok(minor), Ok(patch)) = (a.parse(), b.parse(), c.parse()) {
            return Some(CodexVersion(major, minor, patch));
        }
    }
    None
}

type VersionCacheEntry = (Instant, Option<CodexVersion>);

fn version_cache() -> &'static Mutex<Option<VersionCacheEntry>> {
    static CACHE: OnceLock<Mutex<Option<VersionCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn detected_version() -> Option<CodexVersion> {
    let mut guard = version_cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, version)) = *guard {
        if at.elapsed() < VERSION_TTL {
            return version;
        }
    }
    let version = super::pty::program().and_then(|program| {
        let mut cmd = crate::binpath::command_for(program);
        cmd.arg("--version")
            .env("PATH", crate::binpath::login_path())
            .env("NO_COLOR", "1");
        crate::git::output_within(cmd, Duration::from_secs(3))
            .ok()
            .and_then(|text| parse_version(&text))
    });
    *guard = Some((Instant::now(), version));
    version
}

/// Built-in Codex slash commands keyed to the installed CLI version.
/// When the version is unknown (e.g. CLI not installed yet), returns the
/// baseline set verified against Codex 0.164+.
pub fn builtins_for_version(version: Option<CodexVersion>) -> Vec<SlashCommand> {
    let mut raw: Vec<(&str, &str, Option<&str>)> = vec![
        ("approvals", "Choose when Codex asks for approval", None),
        ("diff", "Show git diff including untracked files", None),
        ("fork", "Fork the current conversation", None),
        ("init", "Create an AGENTS.md file with instructions for Codex", None),
        ("mcp", "List configured MCP tools", None),
        ("mention", "Attach a file to the conversation", Some("<file>")),
        ("permissions", "Choose what Codex is allowed to do", None),
        ("review", "Review current changes and find issues", Some("[instructions]")),
        ("status", "Show session configuration and token usage", None),
    ];

    // Commands introduced in Codex 0.164+ (or default when version is unknown).
    if version.is_none_or(|v| v >= CodexVersion(0, 164, 0)) {
        raw.extend([
            ("agents", "Browse and manage Codex agents", None),
            ("goal", "Set a standing goal for this session", Some("<objective>")),
            ("plugins", "Browse and manage Codex plugins", None),
        ]);
    }

    let mut out: Vec<SlashCommand> = raw
        .into_iter()
        .filter(|(name, _, _)| !WITHHELD.contains(name))
        .map(|(name, description, argument_hint)| SlashCommand {
            name: name.to_string(),
            description: description.to_string(),
            argument_hint: argument_hint.map(String::from),
            source: "builtin".to_string(),
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn read_prompt_file(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    if file.metadata().ok()?.len() > PROMPT_FILE_LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(PROMPT_FILE_LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > PROMPT_FILE_LIMIT {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn parse_prompt_metadata(content: &str) -> (String, Option<String>) {
    let normalized = content.replace("\r\n", "\n");
    let mut description: Option<String> = None;
    let mut argument_hint: Option<String> = None;
    let body = if let Some(rest) = normalized.strip_prefix("---\n") {
        if let Some(end) = rest.find("\n---") {
            let frontmatter = &rest[..end];
            for line in frontmatter.lines() {
                if let Some((key, value)) = line.split_once(':') {
                    let key = key.trim();
                    let val = value.trim().trim_matches('"').trim_matches('\'').trim();
                    if val.is_empty() {
                        continue;
                    }
                    match key {
                        "description" => description = Some(val.to_string()),
                        "argument-hint" | "argument_hint" | "argumentHint" => {
                            argument_hint = Some(val.to_string());
                        }
                        _ => {}
                    }
                }
            }
            let after = &rest[end + "\n---".len()..];
            after.strip_prefix('\n').unwrap_or(after)
        } else {
            normalized.as_str()
        }
    } else {
        normalized.as_str()
    };

    let desc = description.unwrap_or_else(|| {
        body.lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(|line| line.trim_start_matches('#').trim())
            .filter(|line| !line.is_empty())
            .map(|line| line.chars().take(120).collect())
            .unwrap_or_else(|| "Custom prompt".to_string())
    });
    (desc, argument_hint)
}

/// Read custom prompts from `<codex_home>/prompts/*.md`.
pub fn load_prompts_from(codex_home: &Path) -> Vec<SlashCommand> {
    let prompts_dir = codex_home.join("prompts");
    let Ok(entries) = std::fs::read_dir(&prompts_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_md = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"));
        if !is_md {
            continue;
        }
        let Some(name) = path.file_stem().and_then(|s| s.to_str()).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if WITHHELD.contains(&name) {
            continue;
        }
        let Some(content) = read_prompt_file(&path) else {
            continue;
        };
        let (description, argument_hint) = parse_prompt_metadata(&content);
        out.push(SlashCommand {
            name: name.to_string(),
            description,
            argument_hint,
            source: "user".to_string(),
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Assemble the full Codex slash command list from version-keyed built-ins,
/// custom prompts under `codex_home`, and discovered skills for Codex.
pub fn assemble(
    version: Option<CodexVersion>,
    codex_home: Option<&Path>,
    skills: &[crate::skills::DiscoveredSkill],
) -> Vec<SlashCommand> {
    let mut out = builtins_for_version(version);
    let mut seen: HashSet<String> = out.iter().map(|c| c.name.clone()).collect();

    if let Some(home) = codex_home {
        for prompt in load_prompts_from(home) {
            if seen.insert(prompt.name.clone()) {
                out.push(prompt);
            }
        }
    }

    for skill in skills {
        if !skill.agents.iter().any(|agent| agent == "codex") {
            continue;
        }
        if WITHHELD.contains(&skill.name.as_str()) {
            continue;
        }
        if let Some(existing) = out.iter_mut().find(|c| c.name == skill.name) {
            existing.source = "skill".to_string();
        } else if seen.insert(skill.name.clone()) {
            out.push(SlashCommand {
                name: skill.name.clone(),
                description: skill.description.clone(),
                argument_hint: None,
                source: "skill".to_string(),
            });
        }
    }

    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

pub fn list(cwd: &Path) -> Result<Vec<SlashCommand>> {
    let version = detected_version();
    let home = super::home::user_root();
    let skills = crate::skills::discover(cwd.to_str(), false).unwrap_or_default();
    Ok(assemble(version, home.as_deref(), &skills))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skills::{DiscoveredSkill, SkillSource};

    #[test]
    fn parses_codex_version_strings() {
        assert_eq!(parse_version("codex-cli 0.169.0\n"), Some(CodexVersion(0, 169, 0)));
        assert_eq!(parse_version("v0.152.0-beta.1"), Some(CodexVersion(0, 152, 0)));
        assert_eq!(parse_version("not a version"), None);
    }

    #[test]
    fn builtins_key_to_codex_version_and_respect_withheld_list() {
        let older = builtins_for_version(Some(CodexVersion(0, 153, 4)));
        let older_names: Vec<_> = older.iter().map(|c| c.name.as_str()).collect();
        assert!(older_names.contains(&"review"));
        assert!(older_names.contains(&"mcp"));
        assert!(older_names.contains(&"permissions"));
        assert!(!older_names.contains(&"goal"), "goal arrived in 0.164+");
        assert!(!older_names.contains(&"plugins"), "plugins arrived in 0.164+");

        let newer = builtins_for_version(Some(CodexVersion(0, 169, 0)));
        let newer_names: Vec<_> = newer.iter().map(|c| c.name.as_str()).collect();
        assert!(newer_names.contains(&"goal"));
        assert!(newer_names.contains(&"plugins"));
        assert!(newer_names.contains(&"agents"));
        for withheld in WITHHELD {
            assert!(!newer_names.contains(withheld), "{withheld} must stay withheld");
        }
    }

    #[test]
    fn loads_custom_prompts_from_codex_home_and_merges_codex_skills() {
        let home = tempfile::tempdir().unwrap();
        let prompts = home.path().join("prompts");
        std::fs::create_dir_all(&prompts).unwrap();
        std::fs::write(
            prompts.join("release.md"),
            "---\ndescription: Cut a release build\nargument-hint: <version>\n---\nRun release steps.\n",
        )
        .unwrap();
        std::fs::write(prompts.join("triage.md"), "# Triage incoming bugs\nCheck Linear first.\n").unwrap();
        std::fs::write(prompts.join("clear.md"), "Should be withheld\n").unwrap();
        std::fs::write(prompts.join("notes.txt"), "Not markdown\n").unwrap();

        let skills = vec![
            DiscoveredSkill {
                name: "tdd".into(),
                description: "Test-driven development".into(),
                dir_path: "/skills/tdd".into(),
                skill_file_path: "/skills/tdd/SKILL.md".into(),
                source: SkillSource::Personal,
                source_label: "~/.agents/skills".into(),
                roots: vec!["~/.agents/skills".into()],
                agents: vec!["claude".into(), "codex".into()],
                install_id: None,
                updated_at: "2026-11-01T00:00:00Z".into(),
                has_executables: false,
            },
            DiscoveredSkill {
                name: "claude-only".into(),
                description: "Only for Claude".into(),
                dir_path: "/skills/claude-only".into(),
                skill_file_path: "/skills/claude-only/SKILL.md".into(),
                source: SkillSource::Personal,
                source_label: "~/.claude/skills".into(),
                roots: vec!["~/.claude/skills".into()],
                agents: vec!["claude".into()],
                install_id: None,
                updated_at: "2026-11-01T00:00:00Z".into(),
                has_executables: false,
            },
        ];

        let listed = assemble(Some(CodexVersion(0, 169, 0)), Some(home.path()), &skills);
        let release = listed.iter().find(|c| c.name == "release").expect("release prompt");
        assert_eq!(release.source, "user");
        assert_eq!(release.description, "Cut a release build");
        assert_eq!(release.argument_hint.as_deref(), Some("<version>"));

        let triage = listed.iter().find(|c| c.name == "triage").expect("triage prompt");
        assert_eq!(triage.source, "user");
        assert_eq!(triage.description, "Triage incoming bugs");

        assert!(listed.iter().all(|c| c.name != "clear"), "withheld prompt stays out");
        assert!(listed.iter().all(|c| c.name != "notes"), "non-md file ignored");

        let tdd = listed.iter().find(|c| c.name == "tdd").expect("codex skill included");
        assert_eq!(tdd.source, "skill");
        assert!(listed.iter().all(|c| c.name != "claude-only"), "claude-only skill excluded");
    }
}
