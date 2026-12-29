//! Claude Code sub-agent discovery from `.claude/agents/*.md` and `~/.claude/agents/*.md` (PRO-213).

use std::collections::BTreeMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use serde::Serialize;

const AGENT_FILE_LIMIT: u64 = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSubagent {
    pub name: String,
    pub description: String,
    /// `"project"` or `"user"`.
    pub source: String,
    pub path: String,
}

fn read_capped(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    if file.metadata().ok()?.len() > AGENT_FILE_LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(AGENT_FILE_LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > AGENT_FILE_LIMIT {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn parse_agent_md(stem: &str, content: &str) -> (String, String) {
    let normalized = content.replace("\r\n", "\n");
    let mut name: Option<String> = None;
    let mut description: Option<String> = None;
    let body = if let Some(rest) = normalized.strip_prefix("---\n") {
        if let Some(end) = rest.find("\n---") {
            for line in rest[..end].lines() {
                if let Some((k, v)) = line.split_once(':') {
                    let val = v.trim().trim_matches('"').trim_matches('\'').trim();
                    if val.is_empty() {
                        continue;
                    }
                    match k.trim() {
                        "name" => name = Some(val.to_string()),
                        "description" => description = Some(val.to_string()),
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

    let resolved_name = name.unwrap_or_else(|| stem.to_string());
    let resolved_desc = description.unwrap_or_else(|| {
        body.lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(|line| line.trim_start_matches('#').trim())
            .filter(|line| !line.is_empty())
            .map(|line| line.chars().take(120).collect())
            .unwrap_or_else(|| "Claude sub-agent".to_string())
    });
    (resolved_name, resolved_desc)
}

fn scan_dir(dir: &Path, source: &str, out: &mut BTreeMap<String, ClaudeSubagent>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_md = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"));
        if !is_md {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(content) = read_capped(&path) else {
            continue;
        };
        let (name, description) = parse_agent_md(stem, &content);
        if name.trim().is_empty() {
            continue;
        }
        out.insert(
            name.clone(),
            ClaudeSubagent {
                name,
                description,
                source: source.to_string(),
                path: path.to_string_lossy().into_owned(),
            },
        );
    }
}

/// Discover sub-agents in `<claude_dir>/agents`, the person's own Claude folder, and `<project>/.claude/agents`.
/// Project definitions override user definitions with the same name.
pub fn discover_in(project: Option<&Path>, claude_dir: Option<&Path>) -> Vec<ClaudeSubagent> {
    let mut found = BTreeMap::new();
    if let Some(claude_dir) = claude_dir {
        scan_dir(&claude_dir.join("agents"), "user", &mut found);
    }
    if let Some(project) = project {
        scan_dir(&project.join(".claude/agents"), "project", &mut found);
    }
    found.into_values().collect()
}

pub fn list(cwd: &Path) -> Vec<ClaudeSubagent> {
    let homes = crate::agent_configs::Homes::current().ok();
    discover_in(Some(cwd), homes.as_ref().map(|homes| homes.claude_dir.as_path()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_user_and_project_subagents_with_project_precedence() {
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let user_agents = home.path().join(".claude/agents");
        let project_agents = project.path().join(".claude/agents");
        std::fs::create_dir_all(&user_agents).unwrap();
        std::fs::create_dir_all(&project_agents).unwrap();

        std::fs::write(
            user_agents.join("reviewer.md"),
            "---\nname: code-reviewer\ndescription: Global reviewer\n---\nReview carefully.\n",
        )
        .unwrap();
        std::fs::write(user_agents.join("docs.md"), "# Documentation helper\nWrites docs.\n").unwrap();
        std::fs::write(user_agents.join("ignore.txt"), "not markdown").unwrap();

        std::fs::write(
            project_agents.join("reviewer.md"),
            "---\nname: code-reviewer\ndescription: Repo reviewer\n---\nFollow repo rules.\n",
        )
        .unwrap();
        std::fs::write(
            project_agents.join("tester.md"),
            "---\ndescription: Runs targeted tests\n---\nRun tests.\n",
        )
        .unwrap();

        let agents = discover_in(Some(project.path()), Some(&home.path().join(".claude")));
        let names: Vec<_> = agents.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, vec!["code-reviewer", "docs", "tester"]);

        let reviewer = agents.iter().find(|a| a.name == "code-reviewer").unwrap();
        assert_eq!(reviewer.source, "project");
        assert_eq!(reviewer.description, "Repo reviewer");

        let docs = agents.iter().find(|a| a.name == "docs").unwrap();
        assert_eq!(docs.source, "user");
        assert_eq!(docs.description, "Documentation helper");

        let tester = agents.iter().find(|a| a.name == "tester").unwrap();
        assert_eq!(tester.source, "project");
        assert_eq!(tester.description, "Runs targeted tests");
    }

    #[test]
    fn a_claude_folder_that_is_set_holds_the_persons_own_subagents() {
        let dir = tempfile::tempdir().unwrap();
        let (home, claude) = (dir.path().join("home"), dir.path().join("claude-work"));
        for (folder, name) in [(home.join(".claude/agents"), "standard"), (claude.join("agents"), "chosen")] {
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(folder.join(format!("{name}.md")), "---\ndescription: Helps\n---\nHelp.\n").unwrap();
        }
        let homes = crate::agent_configs::Homes::at(home, Some(claude), None, dir.path().join("backups"));
        let found = discover_in(None, Some(&homes.claude_dir));
        assert_eq!(found.iter().map(|agent| agent.name.as_str()).collect::<Vec<_>>(), ["chosen"]);
    }
}
