//! Codex sends whole plan snapshots outside the ordinary item lifecycle.
//! Close each synthetic call immediately so a plan never counts as running work.
use crate::structured_chat::provider::{StructuredEvent, ToolCallStatus};
use serde_json::{json, Value};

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
            name: "update_plan".into(),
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
