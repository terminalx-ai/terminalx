//! Integration test verifying `sessions.create` with `agent: "opencode"`
//! launches a `StructuredStdio` (`opencode acp`) tab using a lightweight fake
//! `opencode` script fixture and completes turns cleanly.

#![cfg(unix)]

mod common;

use std::os::unix::fs::PermissionsExt;

use common::agent::{count, kinds, texts, AgentWorld, Serve};
use serde_json::{json, Value};

const FAKE_OPENCODE_SCRIPT: &str = r#"#!/usr/bin/env python3
import json
import os
import sys

if "--version" in sys.argv:
    print("1.19.5")
    raise SystemExit(0)

if len(sys.argv) >= 2 and sys.argv[1] != "acp":
    raise SystemExit(0)

log_path = os.environ.get("FAKE_OPENCODE_LOG")
def record(entry):
    if not log_path:
        return
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry) + "\n")

record({
    "event": "spawn",
    "args": sys.argv[1:],
    "client": os.environ.get("OPENCODE_CLIENT"),
})

sid = "fake-opencode-acp-session-1"
current_model = "local-vllm/qwen2.5-coder-32b"
current_effort = "medium"

def emit(value):
    print(json.dumps(value), flush=True)

def reply(req_id, result):
    emit({"jsonrpc": "2.0", "id": req_id, "result": result})

def config_options():
    return [
        {
            "id": "model",
            "category": "model",
            "type": "select",
            "currentValue": current_model,
            "options": [
                {"value": "local-vllm/qwen2.5-coder-32b", "name": "Qwen 2.5 Coder 32B"},
                {"value": "anthropic/claude-opus-4-5", "name": "Claude Opus 4.5"},
            ],
        },
        {
            "id": "reasoning_effort",
            "category": "thought_level",
            "type": "select",
            "currentValue": current_effort,
            "options": [
                {"value": "low", "name": "Low"},
                {"value": "medium", "name": "Medium"},
                {"value": "high", "name": "High"},
            ],
        },
    ]

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    method = req.get("method")
    req_id = req.get("id")
    params = req.get("params") or {}

    if method == "initialize":
        reply(req_id, {
            "protocolVersion": 1,
            "agentInfo": {"name": "opencode-fake", "version": "1.19.5"},
            "agentCapabilities": {"loadSession": True},
        })
    elif method in ("session/new", "session/load"):
        reply(req_id, {
            "sessionId": sid,
            "modes": {"availableModes": [{"id": "default"}], "currentModeId": "default"},
            "configOptions": config_options(),
        })
    elif method == "session/set_config_option":
        cid = params.get("configId")
        val = params.get("value")
        if cid == "model" and val:
            current_model = val
        elif cid in ("reasoning_effort", "thinking_level") and val:
            current_effort = val
        record({"event": "set_config_option", "configId": cid, "value": val})
        reply(req_id, {"configOptions": config_options()})
    elif method == "session/set_mode":
        reply(req_id, {})
    elif method == "session/prompt":
        prompt_text = "".join(
            block.get("text", "") for block in params.get("prompt", []) if isinstance(block, dict)
        )
        emit({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": f"opencode-acp: {prompt_text}"},
                },
            },
        })
        reply(req_id, {"stopReason": "end_turn"})
    elif req_id is not None:
        emit({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Unsupported method: {method}"},
        })
"#;

#[test]
fn sessions_create_with_opencode_runs_structured_acp_and_completes_turn() {
    if std::process::Command::new("python3").arg("--version").output().is_err() {
        eprintln!("skipped: python3 is not installed");
        return;
    }

    let world = AgentWorld::new();
    let fake_opencode = world.bin.join("opencode");
    std::fs::write(&fake_opencode, FAKE_OPENCODE_SCRIPT).unwrap();
    std::fs::set_permissions(&fake_opencode, std::fs::Permissions::from_mode(0o755)).unwrap();

    let log_file = world.data.join("opencode-invocations.jsonl");
    let mut cmd = world.command();
    cmd.env("FAKE_OPENCODE_LOG", &log_file)
        .env("XDG_CONFIG_HOME", world.home.join(".config"))
        .env("XDG_DATA_HOME", world.home.join(".local/share"))
        .env("XDG_CACHE_HOME", world.home.join(".cache"));

    let serve = Serve::start(cmd, &world.data);

    let final_texts = |events: &[Value]| -> Vec<String> {
        events
            .iter()
            .filter(|e| e["payload"]["type"] == "turn_completed")
            .filter_map(|e| e["payload"]["finalText"].as_str().map(str::to_owned))
            .collect()
    };

    // 1. Create an OpenCode session tab and complete the initial turn.
    let created = serve.control(
        "sessions.create",
        json!({
            "project": world.project,
            "agent": "opencode",
            "prompt": "hello from opencode cli test",
            "useWorktree": false,
            "onMain": true,
            "mode": "manual",
        }),
    );
    let tab = created["tabId"].as_str().unwrap().to_string();
    let events = serve.wait_events(&tab, "first opencode turn", |events| {
        count(events, "turn_completed") >= 1
    });
    assert_eq!(
        texts(&events, "user_message"),
        vec!["hello from opencode cli test"],
        "prompt recorded once: {:?}",
        kinds(&events)
    );
    assert!(
        final_texts(&events)
            .iter()
            .any(|t| t.contains("opencode-acp: hello from opencode cli test")),
        "expected ACP finalText reply, got finalTexts={:?}, kinds={:?}",
        final_texts(&events),
        kinds(&events)
    );
    assert_eq!(
        serve.control("wait", json!({ "target": tab, "timeoutSeconds": 30 }))["reason"],
        "stop"
    );

    // 2. Verify a follow-up turn reuses the live StructuredStdio ACP process cleanly.
    serve.control(
        "send",
        json!({ "target": tab, "text": "second opencode turn" }),
    );
    let events = serve.wait_events(&tab, "second opencode turn", |events| {
        count(events, "turn_completed") >= 2
    });
    assert!(
        final_texts(&events)
            .iter()
            .any(|t| t.contains("opencode-acp: second opencode turn")),
        "expected second ACP finalText reply, got: {:?}",
        final_texts(&events)
    );

    // 3. Verify the child process was launched via StructuredStdio (`opencode acp` with OPENCODE_CLIENT=acp).
    let log_text = std::fs::read_to_string(&log_file).expect("fake opencode invocation log");
    let entries: Vec<Value> = log_text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let spawns: Vec<&Value> = entries.iter().filter(|e| e["event"] == "spawn").collect();
    assert!(!spawns.is_empty(), "expected at least one `opencode acp` spawn");
    assert!(
        spawns
            .iter()
            .all(|s| s["args"][0] == "acp" && s["client"] == "acp"),
        "expected every spawn to be `opencode acp` with OPENCODE_CLIENT=acp: {spawns:?}"
    );
}
