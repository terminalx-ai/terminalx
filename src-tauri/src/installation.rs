//! User-initiated installation of the CLI links and first-party skill stub.

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::Serialize;

use crate::agent_configs::Homes;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliToolStatus {
    pub installed: bool,
    pub directory: String,
    pub commands: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillTargetStatus {
    pub path: String,
    pub installed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInstallStatus {
    pub installed: bool,
    pub targets: Vec<SkillTargetStatus>,
}

fn user_home() -> Result<PathBuf> {
    dirs::home_dir().context("no home directory")
}

fn cli_dir(home: &Path) -> PathBuf {
    home.join(".local/bin")
}

fn cli_status_at(home: &Path, target: &Path) -> CliToolStatus {
    let directory = cli_dir(home);
    let commands: Vec<String> = ["terminalx", "tnx"]
        .iter()
        .map(|name| directory.join(if cfg!(windows) { format!("{name}.cmd") } else { (*name).into() }).to_string_lossy().into_owned())
        .collect();
    let installed = commands.iter().all(|command| {
        #[cfg(windows)]
        { std::fs::read_to_string(command).ok().as_deref() == Some(&windows_shim(target)) }
        #[cfg(unix)]
        { std::fs::read_link(command)
            .map(|link| link == target)
            .unwrap_or(false) }
    });
    CliToolStatus {
        installed,
        directory: directory.to_string_lossy().into_owned(),
        commands,
    }
}

#[tauri::command]
pub fn cli_tool_status() -> Result<CliToolStatus, String> {
    let home = user_home().map_err(|error| format!("{error:#}"))?;
    let target = std::env::current_exe().map_err(|error| format!("locate this app: {error}"))?;
    Ok(cli_status_at(&home, &target))
}

#[tauri::command]
pub fn install_cli_tool() -> Result<CliToolStatus, String> {
    let home = user_home().map_err(|error| format!("{error:#}"))?;
    let target = std::env::current_exe().map_err(|error| format!("locate this app: {error}"))?;
    install_cli_links(&home, &target).map_err(|error| format!("{error:#}"))?;
    Ok(cli_status_at(&home, &target))
}

#[cfg(unix)]
fn install_cli_links(home: &Path, target: &Path) -> Result<()> {
    use std::os::unix::fs::symlink;

    let directory = cli_dir(home);
    std::fs::create_dir_all(&directory)
        .with_context(|| format!("create {}", directory.display()))?;
    for name in ["terminalx", "tnx"] {
        let link = directory.join(name);
        if let Ok(metadata) = std::fs::symlink_metadata(&link) {
            if !metadata.file_type().is_symlink() {
                bail!("{} already exists and is not a symlink", link.display());
            }
        }
    }
    for name in ["terminalx", "tnx"] {
        let link = directory.join(name);
        match std::fs::symlink_metadata(&link) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                if std::fs::read_link(&link).ok().as_deref() == Some(target) {
                    continue;
                }
                std::fs::remove_file(&link)
                    .with_context(|| format!("replace {}", link.display()))?;
            }
            Ok(_) => unreachable!("ordinary files were refused before installation"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error).with_context(|| format!("inspect {}", link.display())),
        }
        symlink(target, &link).with_context(|| format!("link {}", link.display()))?;
    }
    Ok(())
}

#[cfg(windows)]
fn windows_shim(target: &Path) -> String {
    // Percent signs expand even inside cmd quotes; delayed expansion is disabled.
    let target = target.to_string_lossy().replace('%', "%%");
    format!("@echo off\r\nrem TerminalX CLI shim\r\nsetlocal DisableDelayedExpansion\r\n\"{target}\" terminalx %*\r\n")
}

#[cfg(windows)]
fn install_cli_links(home: &Path, target: &Path) -> Result<()> {
    let directory = cli_dir(home);
    std::fs::create_dir_all(&directory)?;
    for name in ["terminalx.cmd", "tnx.cmd"] {
        let path = directory.join(name);
        if path.exists() && !std::fs::read_to_string(&path)?.contains("rem TerminalX CLI shim") {
            bail!("{} already exists and is not a TerminalX shim", path.display());
        }
    }
    for name in ["terminalx.cmd", "tnx.cmd"] {
        crate::store::write_atomic(&directory.join(name), windows_shim(target).as_bytes())?;
    }
    Ok(())
}

/// Every (path, stub) pair "Install skills" writes: each first-party skill in
/// both the Claude Code and the Codex skill homes.
fn skill_targets(homes: &Homes) -> Vec<(PathBuf, &'static str)> {
    crate::cli::SKILLS
        .iter()
        .flat_map(|(name, _, stub)| {
            [
                (homes.claude_dir.join(format!("skills/{name}/SKILL.md")), *stub),
                (homes.home.join(format!(".agents/skills/{name}/SKILL.md")), *stub),
            ]
        })
        .collect()
}

fn skill_status_at(homes: &Homes) -> SkillInstallStatus {
    let targets = skill_targets(homes)
        .into_iter()
        .map(|(path, stub)| {
            let installed = std::fs::read_to_string(&path)
                .map(|contents| contents == stub)
                .unwrap_or(false);
            SkillTargetStatus {
                path: path.to_string_lossy().into_owned(),
                installed,
            }
        })
        .collect::<Vec<_>>();
    SkillInstallStatus {
        installed: targets.iter().all(|target| target.installed),
        targets,
    }
}

#[tauri::command]
pub fn cli_skill_status() -> Result<SkillInstallStatus, String> {
    let homes = Homes::current().map_err(|error| format!("{error:#}"))?;
    Ok(skill_status_at(&homes))
}

#[tauri::command]
pub fn install_cli_skill() -> Result<SkillInstallStatus, String> {
    let homes = Homes::current().map_err(|error| format!("{error:#}"))?;
    install_skills_at(&homes).map_err(|error| format!("{error:#}"))?;
    Ok(skill_status_at(&homes))
}

fn install_skills_at(homes: &Homes) -> Result<()> {
    for (path, stub) in skill_targets(homes) {
        let parent = path.parent().context("skill target has no parent")?;
        std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
        if let Ok(metadata) = std::fs::symlink_metadata(&path) {
            if !metadata.file_type().is_file() {
                bail!("{} exists and is not a regular file", path.display());
            }
        }
        crate::store::write_atomic(&path, stub.as_bytes())
            .with_context(|| format!("install {}", path.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn installs_terminalx_and_tnx_without_replacing_a_regular_file() {
        let home = tempfile::tempdir().unwrap();
        let target = home.path().join("Raccoon.app/Contents/MacOS/raccoon");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, "binary").unwrap();
        install_cli_links(home.path(), &target).unwrap();
        let status = cli_status_at(home.path(), &target);
        assert!(status.installed);
        assert_eq!(
            status.commands,
            ["terminalx", "tnx"]
                .map(|name| cli_dir(home.path()).join(name).to_string_lossy().into_owned())
        );

        let tnx = cli_dir(home.path()).join("tnx");
        std::fs::remove_file(&tnx).unwrap();
        std::fs::write(&tnx, "mine").unwrap();
        assert!(install_cli_links(home.path(), &target).is_err());
        assert_eq!(std::fs::read_to_string(tnx).unwrap(), "mine");
    }

    #[test]
    fn installs_the_exact_discovery_stubs_in_both_skill_homes() {
        let home = tempfile::tempdir().unwrap();
        assert!(!skill_status_at(&Homes::in_home(home.path())).installed);
        install_skills_at(&Homes::in_home(home.path())).unwrap();
        let status = skill_status_at(&Homes::in_home(home.path()));
        assert!(status.installed);
        assert_eq!(status.targets.len(), 10);
        for (path, stub) in skill_targets(&Homes::in_home(home.path())) {
            let text = path.to_string_lossy();
            assert!(["/terminalx-cli/SKILL.md", "/computer-use/SKILL.md", "/local-vm/SKILL.md", "/terminalx-orchestrator/SKILL.md", "/terminalx-per-workspace-env/SKILL.md"].iter().any(|name| text.contains(name)));
            assert_eq!(std::fs::read_to_string(path).unwrap(), stub);
        }
        assert_eq!(
            std::fs::read_to_string(home.path().join(".claude/skills/computer-use/SKILL.md")).unwrap(),
            crate::cli::COMPUTER_SKILL_STUB
        );
        assert_eq!(std::fs::read_to_string(home.path().join(".agents/skills/local-vm/SKILL.md")).unwrap(), crate::cli::VM_SKILL_STUB);
        for skill_home in [".claude", ".agents"] {
            let stub = home.path().join(format!("{skill_home}/skills/terminalx-orchestrator/SKILL.md"));
            assert_eq!(std::fs::read_to_string(stub).unwrap(), crate::cli::ORCHESTRATOR_SKILL_STUB);
        }
    }

    #[test]
    fn a_claude_folder_that_is_set_gets_the_stubs_in_place_of_the_standard_one() {
        let dir = tempfile::tempdir().unwrap();
        let (home, claude) = (dir.path().join("home"), dir.path().join("claude-work"));
        let homes = Homes::at(home.clone(), Some(claude.clone()), None, dir.path().join("backups"));
        install_skills_at(&homes).unwrap();
        assert!(skill_status_at(&homes).installed);
        assert!(claude.join("skills/computer-use/SKILL.md").is_file());
        assert!(home.join(".agents/skills/computer-use/SKILL.md").is_file());
        assert!(!home.join(".claude").exists());
    }

    #[test]
    fn an_outdated_stub_reads_as_not_installed() {
        let home = tempfile::tempdir().unwrap();
        install_skills_at(&Homes::in_home(home.path())).unwrap();
        let stale = home.path().join(".agents/skills/computer-use/SKILL.md");
        std::fs::write(&stale, "old stub").unwrap();
        let status = skill_status_at(&Homes::in_home(home.path()));
        assert!(!status.installed);
        let target = status.targets.iter().find(|t| t.path == stale.to_string_lossy()).unwrap();
        assert!(!target.installed);
    }
}
