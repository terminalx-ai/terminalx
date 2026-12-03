//! Unified runtime request (approval / question / secret) state machine with
//! `live -> message` recovery across turn or process restarts.
//!
//! Adapted from t3code `RuntimeRequestService` (MIT License) with zero
//! framework lock-in and clean pure-Rust state transitions.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Category of interactive prompt requested by a structured provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeRequestKind {
    Approval,
    Question,
    Secret,
}

/// Lifecycle state of a runtime request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeRequestStatus {
    Pending,
    Resolved,
    Cancelled,
    Expired,
}

/// How a pending runtime request can currently be answered.
///
/// While the provider process that originated the request is alive, responses
/// travel over the live protocol (`Live`). If the process or turn dies while
/// waiting for user input, recoverable requests (such as `AskUserQuestion`)
/// transition to `Message` so the user's answer is preserved and delivered as a
/// structured follow-up message on the resumed session instead of bricking or
/// losing the prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum ResponseCapability {
    Live {
        provider_session_id: String,
    },
    Message {
        recovered_reason: String,
    },
}

/// Structured question item presented to the user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeQuestionItem {
    pub id: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<RuntimeQuestionOption>,
    #[serde(default)]
    pub free_text: bool,
    #[serde(default)]
    pub secret: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeQuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Unified runtime request record.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeRequest {
    pub request_id: String,
    pub session_key: String,
    pub kind: RuntimeRequestKind,
    pub status: RuntimeRequestStatus,
    pub capability: ResponseCapability,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    #[serde(default)]
    pub input: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<RuntimeQuestionItem>,
    #[serde(default)]
    pub can_allow_session: bool,
    pub created_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<String>,
}

/// User's response to a pending runtime request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum RuntimeRequestResolution {
    AllowOnce,
    AllowSession,
    Deny {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    Answers {
        answers: HashMap<String, String>,
    },
}

/// Outcome returned by [`RuntimeRequestStore::resolve`] telling the caller
/// whether to write to a live provider wire or dispatch a resumed follow-up
/// user message (`live -> message` recovery).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolutionDispatch {
    Live {
        request_id: String,
        provider_session_id: String,
        resolution: RuntimeRequestResolution,
    },
    FollowUpMessage {
        request_id: String,
        session_key: String,
        formatted_message: String,
    },
}

/// Summary of what changed when a provider process exited mid-request.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessDeathRecovery {
    /// Request IDs transitioned from `Live` to `Message` capability.
    pub recovered_to_message: Vec<String>,
    /// Request IDs cancelled because they cannot execute after process exit.
    pub cancelled: Vec<String>,
}

/// Thread-safe store managing active and recovered runtime requests.
#[derive(Default)]
pub struct RuntimeRequestStore {
    inner: Mutex<HashMap<String, RuntimeRequest>>,
}

impl RuntimeRequestStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a new live request.
    pub fn register(&self, request: RuntimeRequest) -> RuntimeRequest {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(request.request_id.clone(), request.clone());
        request
    }

    /// Fetch a snapshot of a request by id.
    pub fn get(&self, request_id: &str) -> Option<RuntimeRequest> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(request_id)
            .cloned()
    }

    /// List all pending requests for a session.
    pub fn pending_for_session(&self, session_key: &str) -> Vec<RuntimeRequest> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter(|r| r.session_key == session_key && r.status == RuntimeRequestStatus::Pending)
            .cloned()
            .collect()
    }

    /// Resolve a pending request and return the dispatch strategy (`Live` vs
    /// `FollowUpMessage`).
    pub fn resolve(
        &self,
        request_id: &str,
        resolution: RuntimeRequestResolution,
        now_ms: u64,
    ) -> anyhow::Result<ResolutionDispatch> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let req = guard
            .get_mut(request_id)
            .ok_or_else(|| anyhow::anyhow!("runtime request '{request_id}' not found"))?;
        if req.status != RuntimeRequestStatus::Pending {
            anyhow::bail!(
                "runtime request '{request_id}' is already {:?}",
                req.status
            );
        }

        let dispatch = match &req.capability {
            ResponseCapability::Live {
                provider_session_id,
            } => ResolutionDispatch::Live {
                request_id: req.request_id.clone(),
                provider_session_id: provider_session_id.clone(),
                resolution,
            },
            ResponseCapability::Message { .. } => {
                let formatted_message = format_recovered_message(req, &resolution);
                ResolutionDispatch::FollowUpMessage {
                    request_id: req.request_id.clone(),
                    session_key: req.session_key.clone(),
                    formatted_message,
                }
            }
        };

        req.status = RuntimeRequestStatus::Resolved;
        req.resolved_at_ms = Some(now_ms);
        Ok(dispatch)
    }

    /// Transition pending requests when a provider process or turn dies:
    /// - `Question` requests bound to `provider_session_id` downgrade from
    ///   `ResponseCapability::Live` -> `ResponseCapability::Message` so the
    ///   user's answer is not lost and can resume the conversation cleanly.
    /// - `Approval` and `Secret` requests bound to the dead process are marked
    ///   `Cancelled` so no stale approval card can block the chat.
    pub fn on_process_died(
        &self,
        provider_session_id: &str,
        reason: &str,
        now_ms: u64,
    ) -> ProcessDeathRecovery {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut report = ProcessDeathRecovery::default();

        for req in guard.values_mut() {
            if req.status != RuntimeRequestStatus::Pending {
                continue;
            }
            let matches_live = matches!(
                &req.capability,
                ResponseCapability::Live {
                    provider_session_id: sid
                } if sid == provider_session_id
            );
            if !matches_live {
                continue;
            }

            match req.kind {
                RuntimeRequestKind::Question => {
                    req.capability = ResponseCapability::Message {
                        recovered_reason: reason.to_string(),
                    };
                    report.recovered_to_message.push(req.request_id.clone());
                }
                RuntimeRequestKind::Approval | RuntimeRequestKind::Secret => {
                    req.status = RuntimeRequestStatus::Cancelled;
                    req.resolved_at_ms = Some(now_ms);
                    req.cancel_reason = Some(reason.to_string());
                    report.cancelled.push(req.request_id.clone());
                }
            }
        }
        report.recovered_to_message.sort();
        report.cancelled.sort();
        report
    }

    /// Cancel a single pending request (e.g. `control_cancel_request` from Claude).
    pub fn cancel(&self, request_id: &str, reason: &str, now_ms: u64) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(req) = guard.get_mut(request_id) {
            if req.status == RuntimeRequestStatus::Pending {
                req.status = RuntimeRequestStatus::Cancelled;
                req.resolved_at_ms = Some(now_ms);
                req.cancel_reason = Some(reason.to_string());
                return true;
            }
        }
        false
    }

    /// Cancel every pending request for a session (used on explicit turn cancel/stop).
    pub fn cancel_session(&self, session_key: &str, reason: &str, now_ms: u64) -> Vec<String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut cancelled = Vec::new();
        for req in guard.values_mut() {
            if req.session_key == session_key && req.status == RuntimeRequestStatus::Pending {
                req.status = RuntimeRequestStatus::Cancelled;
                req.resolved_at_ms = Some(now_ms);
                req.cancel_reason = Some(reason.to_string());
                cancelled.push(req.request_id.clone());
            }
        }
        cancelled.sort();
        cancelled
    }
}

/// Format a user's resolution to a `Message`-recovered runtime request as a
/// clean follow-up prompt that resumes the conversation with full context.
fn format_recovered_message(
    req: &RuntimeRequest,
    resolution: &RuntimeRequestResolution,
) -> String {
    match resolution {
        RuntimeRequestResolution::Answers { answers } => {
            if req.questions.is_empty() {
                let mut pairs: Vec<(&String, &String)> = answers.iter().collect();
                pairs.sort_by_key(|(k, _)| *k);
                let body = pairs
                    .into_iter()
                    .map(|(k, v)| format!("- {k}: {v}"))
                    .collect::<Vec<_>>()
                    .join("\n");
                return format!("Answers to your previous question:\n{body}");
            }
            let mut lines = Vec::new();
            for q in &req.questions {
                let answer = answers
                    .get(&q.id)
                    .or_else(|| answers.get(&q.prompt))
                    .map(String::as_str)
                    .unwrap_or("(no answer)");
                lines.push(format!("Q: {}\nA: {}", q.prompt, answer));
            }
            format!(
                "Continuing with my answers to your earlier questions:\n\n{}",
                lines.join("\n\n")
            )
        }
        RuntimeRequestResolution::AllowOnce | RuntimeRequestResolution::AllowSession => {
            format!(
                "Approved: {}. Please continue.",
                req.tool_name.as_deref().unwrap_or(&req.title)
            )
        }
        RuntimeRequestResolution::Deny { message } => {
            if let Some(msg) = message.as_deref().filter(|m| !m.trim().is_empty()) {
                format!("Declined {}: {}", req.title, msg.trim())
            } else {
                format!("Declined: {}. Please adjust your approach.", req.title)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_request(id: &str, kind: RuntimeRequestKind, provider_session_id: &str) -> RuntimeRequest {
        RuntimeRequest {
            request_id: id.to_string(),
            session_key: "s1:t1".to_string(),
            kind,
            status: RuntimeRequestStatus::Pending,
            capability: ResponseCapability::Live {
                provider_session_id: provider_session_id.to_string(),
            },
            title: match kind {
                RuntimeRequestKind::Question => "Choose database".to_string(),
                RuntimeRequestKind::Approval => "Allow Bash?".to_string(),
                RuntimeRequestKind::Secret => "Provide token".to_string(),
            },
            tool_name: Some(match kind {
                RuntimeRequestKind::Question => "AskUserQuestion".to_string(),
                RuntimeRequestKind::Approval => "Bash".to_string(),
                RuntimeRequestKind::Secret => "Secret".to_string(),
            }),
            tool_use_id: Some(format!("tu-{id}")),
            input: json!({}),
            questions: if kind == RuntimeRequestKind::Question {
                vec![RuntimeQuestionItem {
                    id: "q1".to_string(),
                    prompt: "Which database engine should we use?".to_string(),
                    header: Some("DB".to_string()),
                    multi_select: false,
                    options: vec![
                        RuntimeQuestionOption {
                            label: "SQLite".to_string(),
                            description: Some("Embedded".to_string()),
                        },
                        RuntimeQuestionOption {
                            label: "Postgres".to_string(),
                            description: Some("Client/server".to_string()),
                        },
                    ],
                    free_text: false,
                    secret: false,
                }]
            } else {
                Vec::new()
            },
            can_allow_session: kind == RuntimeRequestKind::Approval,
            created_at_ms: 1000,
            resolved_at_ms: None,
            cancel_reason: None,
        }
    }

    #[test]
    fn live_request_resolves_directly_over_provider_wire() {
        let store = RuntimeRequestStore::new();
        store.register(make_request("req-1", RuntimeRequestKind::Approval, "ps-1"));

        let dispatch = store
            .resolve("req-1", RuntimeRequestResolution::AllowOnce, 2000)
            .expect("resolve live approval");

        assert_eq!(
            dispatch,
            ResolutionDispatch::Live {
                request_id: "req-1".to_string(),
                provider_session_id: "ps-1".to_string(),
                resolution: RuntimeRequestResolution::AllowOnce,
            }
        );
        let stored = store.get("req-1").unwrap();
        assert_eq!(stored.status, RuntimeRequestStatus::Resolved);
        assert_eq!(stored.resolved_at_ms, Some(2000));
    }

    #[test]
    fn process_death_recovers_pending_question_from_live_to_message_and_cancels_approval() {
        let store = RuntimeRequestStore::new();
        store.register(make_request("q-live", RuntimeRequestKind::Question, "ps-dead"));
        store.register(make_request("a-live", RuntimeRequestKind::Approval, "ps-dead"));
        store.register(make_request("other", RuntimeRequestKind::Approval, "ps-alive"));

        let report = store.on_process_died("ps-dead", "provider process exited unexpectedly", 3000);
        assert_eq!(report.recovered_to_message, vec!["q-live".to_string()]);
        assert_eq!(report.cancelled, vec!["a-live".to_string()]);

        // Approval on dead process is cancelled so it can never hang the UI.
        let dead_approval = store.get("a-live").unwrap();
        assert_eq!(dead_approval.status, RuntimeRequestStatus::Cancelled);
        assert_eq!(
            dead_approval.cancel_reason.as_deref(),
            Some("provider process exited unexpectedly")
        );
        assert!(store
            .resolve("a-live", RuntimeRequestResolution::AllowOnce, 3100)
            .is_err());

        // Question transitioned from Live -> Message and remains answerable!
        let recovered_q = store.get("q-live").unwrap();
        assert_eq!(recovered_q.status, RuntimeRequestStatus::Pending);
        assert_eq!(
            recovered_q.capability,
            ResponseCapability::Message {
                recovered_reason: "provider process exited unexpectedly".to_string(),
            }
        );

        let mut answers = HashMap::new();
        answers.insert("q1".to_string(), "SQLite".to_string());
        let dispatch = store
            .resolve("q-live", RuntimeRequestResolution::Answers { answers }, 3200)
            .expect("resolve recovered question as message");

        match dispatch {
            ResolutionDispatch::FollowUpMessage {
                request_id,
                session_key,
                formatted_message,
            } => {
                assert_eq!(request_id, "q-live");
                assert_eq!(session_key, "s1:t1");
                assert!(formatted_message.contains("Which database engine should we use?"));
                assert!(formatted_message.contains("SQLite"));
            }
            other => panic!("expected FollowUpMessage dispatch, got {other:?}"),
        }

        // Unrelated live session was untouched.
        assert_eq!(store.get("other").unwrap().status, RuntimeRequestStatus::Pending);
    }
}
