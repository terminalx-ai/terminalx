//! The pipeline in the desktop app: its host built from the window's state,
//! the hooks a turn ending calls, and the poller.

use std::sync::Arc;

use anyhow::{Context, Result};
use tauri::{AppHandle, Manager};

use super::host::LocalHost;
use super::{engine, store};

pub fn host(app: &AppHandle) -> Result<LocalHost> {
    let manager = app.state::<crate::AppState>().manager().context("session manager is not ready")?;
    Ok(LocalHost::new(Arc::new(app.clone()), manager))
}

fn off_thread(app: &AppHandle, work: impl FnOnce(&LocalHost) + Send + 'static) {
    let Ok(host) = host(app) else {
        return;
    };
    let _ = std::thread::Builder::new().name("issue-pipeline".into()).spawn(crate::github_process::queued(move || work(&host)));
}

/// A turn ended. Called from the hook thread, which must get back to the
/// agent at once: everything a pipeline does about it happens elsewhere.
pub fn turn_completed(app: &AppHandle, session_id: &str, tab_id: &str, final_message: Option<String>) {
    if !store::is_waited_on(session_id, tab_id) {
        // No pipeline waits for it: a worker that owes its lead a report is held to that instead.
        if crate::worker_report::expected(session_id, tab_id) {
            let (session_id, tab_id, message) = (session_id.to_string(), tab_id.to_string(), final_message.clone());
            off_thread(app, move |host| host.worker_turn_completed(&session_id, &tab_id, message.as_deref()));
        } else if let Ok(host) = host(app) {
            host.turn_ended_unowed(session_id, final_message.as_deref());
        }
    }
    // One on standby hears of it as well.
    if !store::takes_part(session_id, tab_id) { return; }
    let (session_id, tab_id) = (session_id.to_string(), tab_id.to_string());
    off_thread(app, move |host| engine::turn_completed(host, &session_id, &tab_id, final_message.as_deref()));
}

pub fn turn_failed(app: &AppHandle, session_id: &str, tab_id: &str, message: &str) {
    if !store::takes_part(session_id, tab_id) {
        return;
    }
    let (session_id, tab_id) = (session_id.to_string(), tab_id.to_string());
    let detail = message.to_string();
    off_thread(app, move |host| engine::turn_failed(host, &session_id, &tab_id, &detail));
}

/// A person answered a tab: its pipeline may be waiting on that answer.
pub fn answered(app: &AppHandle, session_id: &str, tab_id: &str) {
    if !store::takes_part(session_id, tab_id) {
        return;
    }
    let (session_id, tab_id) = (session_id.to_string(), tab_id.to_string());
    off_thread(app, move |host| engine::answered(host, &session_id, &tab_id));
}

/// A turn started in a tab from something not known to be a person.
pub fn turn_started(app: &AppHandle, session_id: &str, tab_id: &str) {
    if !store::takes_part(session_id, tab_id) {
        return;
    }
    let (session_id, tab_id) = (session_id.to_string(), tab_id.to_string());
    off_thread(app, move |host| engine::author_started(host, &session_id, &tab_id));
}

/// A person is writing to a tab, or its agent is being stopped: its pipeline takes the agent's silence for nothing then.
pub fn person_sent(app: &AppHandle, session_id: &str, tab_id: &str) {
    if !store::takes_part(session_id, tab_id) {
        return;
    }
    let (session_id, tab_id) = (session_id.to_string(), tab_id.to_string());
    off_thread(app, move |host| engine::person_sent(host, &session_id, &tab_id));
}

/// A message for a tab waits in its held queue: its pipeline waits on a person.
pub fn message_held(app: &AppHandle, session_id: &str, tab_id: &str, why: &str) {
    if !store::takes_part(session_id, tab_id) {
        return;
    }
    let (session_id, tab_id, why) = (session_id.to_string(), tab_id.to_string(), why.to_string());
    off_thread(app, move |host| engine::message_held(host, &session_id, &tab_id, &why));
}
