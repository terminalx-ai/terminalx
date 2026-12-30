//! Codex sends whole plan snapshots outside the ordinary item lifecycle.
//! Close each synthetic call immediately so a plan never counts as running work.
use crate::structured_chat::provider::{StructuredEvent, ToolCallStatus};
use serde_json::{json, Value};
use std::path::Path;

/// Codex's plan tool, by the name it calls it.
pub(crate) const TOOL: &str = "update_plan";

/// Codex offers its agents `update_plan` only where its configuration asks for
/// it: 0.155.0 to 0.180.0 leave it out by default, 0.142.3 still had it. 27
/// releases from 0.142.3 to 0.180.0 were run with this setting, the last patch
/// of every one that a launch here admits (`--no-daemon` in a terminal,
/// `stdio::supported` for the app server) among them. All of them started and
/// offered the tool, so the launches need no guard of their own for it.
const OFFERED: &str = "tools.update_plan.enabled=true";

/// The arguments that give a conversation's agent its plan tool, so that the
/// chat can say what is done, open and next. For a start in `cwd` with the
/// configuration in `home` and the arguments `given` so far.
///
/// None when the person's own configuration, the profile it names or the
/// project's says anything about the tool: an argument would win over all
/// three. None either when one of them cannot be read.
///
/// A home TerminalX keeps for its chats takes over only some of the person's
/// settings, and this is not one of them (`home::MIRRORED`): their own file is
/// asked too, and only a tool turned off there is left out.
pub(crate) fn arguments(cwd: &Path, home: Option<&Path>, given: &[String]) -> Vec<String> {
    arguments_beside(cwd, home, super::home::user_root().as_deref(), given)
}

fn arguments_beside(cwd: &Path, home: Option<&Path>, person: Option<&Path>, given: &[String]) -> Vec<String> {
    let named = given.windows(2).any(|pair| (pair[0] == "-c" || pair[0] == "--config") && pair[1].starts_with("tools") && pair[1].contains(TOOL));
    let files = home.map(|home| home.join("config.toml")).into_iter().chain(super::project::configurations(cwd, home));
    if named || files.into_iter().any(|file| speaks_of_it(&file)) { return Vec::new(); }
    if person.filter(|person| Some(*person) != home).is_some_and(|person| turns_it_off(&person.join("config.toml"))) { return Vec::new(); }
    vec!["-c".into(), OFFERED.into()]
}

fn speaks_of_it(file: &Path) -> bool {
    match read(file) {
        Ok(config) => config.is_some_and(|config| !said(&config).is_empty()),
        Err(()) => true,
    }
}

fn turns_it_off(file: &Path) -> bool {
    match read(file) {
        // The profile in use wins over the rest of the file.
        Ok(config) => config.is_some_and(|config| said(&config).into_iter().find_map(|tool| tool.get("enabled")).is_some_and(|enabled| enabled.as_bool() != Some(true))),
        Err(()) => true,
    }
}

/// A configuration, if there is one; an error when it cannot be read.
fn read(file: &Path) -> Result<Option<toml::Table>, ()> {
    match std::fs::read_to_string(file) {
        Ok(text) => text.parse().map(Some).map_err(drop),
        Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => Ok(None),
        Err(_) => Err(()),
    }
}

/// What `config` says of the tool: the profile it names first, then the file itself.
fn said(config: &toml::Table) -> Vec<&toml::Value> {
    let profile = config.get("profile").and_then(|name| name.as_str()).and_then(|name| config.get("profiles")?.get(name)?.get("tools")?.get(TOOL));
    profile.into_iter().chain(config.get("tools").and_then(|tools| tools.get(TOOL))).collect()
}

/// The plan a terminal Codex's `PostToolUse` hook reports.
///
/// Models that Codex knows call their tools from inside one `exec` script, and
/// the rollout then holds only that script. The hook names the call inside it,
/// under an id of Codex's own (`exec-…`). A plan called by itself has the
/// model's id and is in the rollout (`rollout::decode_value`), so each plan
/// comes by one of the two roads. A sub-agent's list is its own.
pub(crate) fn from_hook(payload: &Value) -> Option<[StructuredEvent; 2]> {
    if payload["tool_name"] != TOOL || !payload["agent_id"].is_null() { return None; }
    let id = payload["tool_use_id"].as_str().filter(|id| id.starts_with("exec-"))?;
    snapshot(&payload["tool_input"], format!("codex-plan-{id}"))
}

pub(crate) fn notification(
    params: &Value,
    active_turn: Option<&str>,
) -> Option<[StructuredEvent; 2]> {
    if params["turnId"].as_str()? != active_turn? {
        return None;
    }
    snapshot(params, format!("codex-plan-{}", uuid::Uuid::new_v4()))
}

pub(super) fn snapshot(input: &Value, call_id: String) -> Option<[StructuredEvent; 2]> {
    let plan = input["plan"].as_array()?;
    if plan.is_empty()
        || !plan
            .iter()
            .all(|item| item["step"].as_str().is_some_and(|s| !s.trim().is_empty()))
    {
        return None;
    }
    let mut args = json!({ "plan": plan });
    if let Some(explanation) = input["explanation"].as_str() {
        args["explanation"] = json!(explanation);
    }
    Some([
        StructuredEvent::ToolUse {
            call_id: call_id.clone(),
            name: TOOL.into(),
            input: args,
            status: ToolCallStatus::Completed,
        },
        StructuredEvent::ToolResult {
            call_id,
            output: String::new(),
            is_error: false,
            exit_code: None,
        },
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offered(cwd: &Path, home: &Path, given: &[&str]) -> bool {
        let args = arguments_beside(cwd, Some(home), None, &given.iter().map(|word| word.to_string()).collect::<Vec<_>>());
        assert!(args.is_empty() || args == ["-c", "tools.update_plan.enabled=true"], "{args:?}");
        !args.is_empty()
    }

    #[test]
    fn a_conversation_gets_its_plan_tool_unless_somebody_spoke_of_it() {
        let dir = tempfile::tempdir().unwrap();
        let (home, project) = (dir.path().join("home"), dir.path().join("project"));
        let cwd = project.join("inside");
        for folder in [&home, &project.join(".git"), &project.join(".codex"), &cwd] { std::fs::create_dir_all(folder).unwrap(); }
        assert!(offered(&cwd, &home, &["-c", "model_provider=\"route\""]), "no configuration at all");
        assert!(!offered(&cwd, &home, &["-c", "tools.update_plan.enabled=false"]), "said at this launch already");
        assert!(offered(&cwd, &home, &["-c", "developer_instructions=\"Use update_plan for long work.\""]), "naming it to the agent is no setting");

        let own = home.join("config.toml");
        for (config, given) in [
            ("model = \"m\"\n[tools]\nview_image = true\n", true),
            ("[tools.update_plan]\nenabled = false\n", false),
            ("[tools.update_plan]\nenabled = true\n", false),
            ("tools.update_plan = {}\n", false),
            // Only the profile in use counts.
            ("profile = \"calm\"\n[profiles.calm.tools.update_plan]\nenabled = false\n", false),
            ("profile = \"other\"\n[profiles.calm.tools.update_plan]\nenabled = false\n", true),
            // One that Codex cannot read either is left to say so itself.
            ("tools = [", false),
        ] {
            std::fs::write(&own, config).unwrap();
            assert_eq!(offered(&cwd, &home, &[]), given, "{config}");
        }
        std::fs::remove_file(&own).unwrap();

        std::fs::write(project.join(".codex/config.toml"), "[tools.update_plan]\nenabled = false\n").unwrap();
        assert!(!offered(&cwd, &home, &[]), "the project's file, above the folder of the chat");
    }

    /// The home of a chat in a terminal is TerminalX's own and does not have the person's setting in it.
    #[test]
    fn a_tool_the_person_turned_off_stays_off_in_a_home_of_terminalx() {
        let dir = tempfile::tempdir().unwrap();
        let (home, person, cwd) = (dir.path().join("managed"), dir.path().join("person"), dir.path().join("project"));
        for folder in [&home, &person, &cwd] { std::fs::create_dir_all(folder).unwrap(); }
        std::fs::write(home.join("config.toml"), "model = \"m\"\n").unwrap();
        let given = |config: Option<&str>| {
            let file = person.join("config.toml");
            match config { Some(config) => std::fs::write(&file, config).unwrap(), None => drop(std::fs::remove_file(&file)) }
            !arguments_beside(&cwd, Some(&home), Some(&person), &[]).is_empty()
        };
        assert!(given(None), "no file of the person's");
        assert!(given(Some("model = \"m\"\n")));
        assert!(!given(Some("[tools.update_plan]\nenabled = false\n")));
        // Turned on there, it would be missing here without the argument.
        assert!(given(Some("[tools.update_plan]\nenabled = true\n")));
        assert!(!given(Some("profile = \"calm\"\n[tools.update_plan]\nenabled = true\n[profiles.calm.tools.update_plan]\nenabled = false\n")));
        assert!(!given(Some("tools = [")), "one that cannot be read may say so");
    }

    /// Recorded from codex-cli 0.180.0: a plan made inside a script, one called
    /// by itself, and a sub-agent's (`plan_hooks_0180.provenance.json`).
    #[test]
    fn a_hook_gives_the_plan_that_the_rollout_cannot_show_and_no_other() {
        let read: Vec<(String, Option<Value>)> = include_str!("fixtures/plan_hooks_0180.jsonl").lines().map(|line| {
            let frame: Value = serde_json::from_str(line).unwrap();
            let plan = from_hook(&frame).map(|[used, _]| match used {
                StructuredEvent::ToolUse { input, .. } => input,
                other => panic!("{other:?}"),
            });
            let whose = if frame["agent_id"].is_null() { "" } else { " of a sub-agent" };
            (format!("{}{whose}", &frame["tool_use_id"].as_str().unwrap()[..4]), plan)
        }).collect();
        let plan = |first: &str, second: &str| Some(json!({ "plan": [{ "step": "Read the parser", "status": first }, { "step": "Mend the parser", "status": second }] }));
        assert_eq!(read, [
            ("exec".to_owned(), plan("in_progress", "pending")),
            ("exec".to_owned(), plan("completed", "in_progress")),
            ("call".to_owned(), None),
            ("exec of a sub-agent".to_owned(), None),
        ]);
    }
}
