//! Letting a phone in to a paired machine, and putting one out again
//! (`machine/11`), for the person at the machine's page in this app's window.
//!
//! The calls are sent from here alone. The web view's own way to a machine
//! (`cloud_remote_send`) refuses them, so nothing that sends through it does:
//! no `terminalx` command, no agent's tool, no swarm. The two steps that
//! change who may reach the machine are asked in a native question, which
//! names what the machine itself says is waiting, never what the page says.
//! While it is on screen computer use is refused, as for every question only
//! a person may answer (`cloud_control::Confirming`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::cloud_remote::CloudRemote;

type Remote<'a> = tauri::State<'a, Arc<CloudRemote>>;
type Connections<'a> = tauri::State<'a, Arc<super::connect::MachineConnections>>;

/// What this computer calls the machine `connection_id` goes to, from its own
/// record: a question never names what the page says.
async fn name_of(remote: &CloudRemote, connections: &super::connect::MachineConnections, connection_id: &str) -> Result<String, String> {
    const UNKNOWN: &str = "This machine is no longer paired.";
    let machine_id = remote.machine_of(connection_id).ok_or(UNKNOWN)?;
    let machines = connections.machines().clone();
    tauri::async_runtime::spawn_blocking(move || machines.list())
        .await
        .map_err(super::err)?
        .map_err(super::err)?
        .into_iter()
        .find(|machine| machine.machine_id == machine_id)
        .map(|machine| shown(&machine.name))
        .ok_or_else(|| UNKNOWN.into())
}

const ALLOW: &str = "Allow";
const REMOVE: &str = "Remove";

/// A name or fingerprint from a machine, on one line and not endless.
fn shown(text: &str) -> String {
    text.chars().filter(|c| !c.is_control()).take(80).collect::<String>().trim().to_string()
}

/// One native question; only its own button agrees. No waiting time after a
/// "no", unlike a question a command brings up: here the person began. An
/// error while another one is open.
async fn ask(app: tauri::AppHandle, title: String, message: String, agree: &'static str) -> Result<bool, String> {
    static OPEN: AtomicBool = AtomicBool::new(false);
    struct Closed;
    impl Drop for Closed {
        fn drop(&mut self) {
            OPEN.store(false, Ordering::SeqCst);
        }
    }
    if OPEN.swap(true, Ordering::SeqCst) {
        return Err("Another question about a phone is still open. Answer it first.".into());
    }
    let closed = Closed;
    tauri::async_runtime::spawn_blocking(move || {
        let _closed = closed;
        let _open = crate::cloud_control::Confirming::begin();
        let pressed = app
            .dialog()
            .message(message)
            .title(title)
            .kind(MessageDialogKind::Warning)
            .buttons(crate::commands::cloud_control_buttons(agree))
            .blocking_show_with_result();
        crate::commands::cloud_control_agreed(&pressed, agree)
    })
    .await
    .map_err(super::err)
}

/// The question about the phone `status` says is waiting, and the answer that
/// allows just that one; `None` when none waits.
fn waiting(name: &str, code_id: &str, status: &Value) -> Option<(String, Value)> {
    let (request, fingerprint) = (status["requestId"].as_str()?, status["fingerprint"].as_str()?);
    if status["state"] != "asking" || fingerprint.is_empty() {
        return None;
    }
    let message = format!(
        "A phone wants to pair with {}.\n\nFingerprint: {}\n\nAllow it only if your phone shows the same fingerprint now. It can then read and drive every session there.",
        shown(name),
        shown(fingerprint)
    );
    Some((message, json!({ "codeId": code_id, "requestId": request, "fingerprint": fingerprint })))
}

/// A code for a phone: `{ codeId, link, expiresAt }`, or `{ unreachable }`
/// with the reason when no phone could reach the machine with one.
#[tauri::command]
pub async fn machine_phone_code(remote: Remote<'_>, connection_id: String) -> Result<Value, String> {
    match remote.inner().clone().ask_for_person_or(&connection_id, "machine.phoneCode", json!({})).await {
        Err((Some(code), message)) if code == "no_address" => Ok(json!({ "unreachable": message })),
        answer => answer.map_err(|(_, message)| message),
    }
}

/// What became of it: `{ state: "waiting" | "asking" | "ended", … }`.
#[tauri::command]
pub async fn machine_phone_status(remote: Remote<'_>, connection_id: String, code_id: String) -> Result<Value, String> {
    remote.inner().clone().ask_for_person(&connection_id, "machine.phoneStatus", json!({ "codeId": code_id })).await
}

/// Ask the person about the phone waiting on `code_id`, and carry the answer
/// to the machine. Whether the phone was let in.
#[tauri::command]
pub async fn machine_phone_decide(app: tauri::AppHandle, remote: Remote<'_>, connections: Connections<'_>, connection_id: String, code_id: String) -> Result<bool, String> {
    let remote = remote.inner().clone();
    let name = name_of(&remote, connections.inner(), &connection_id).await?;
    let status = remote.ask_for_person(&connection_id, "machine.phoneStatus", json!({ "codeId": code_id })).await?;
    let (message, answer) = waiting(&name, &code_id, &status).ok_or("The phone stopped waiting. Make a new code and try again.")?;
    if ask(app, "Pair a phone".into(), message, ALLOW).await? {
        let allowed = remote.ask_for_person(&connection_id, "machine.phoneAllow", answer).await?;
        return Ok(allowed["allowed"] == true);
    }
    remote.ask_for_person(&connection_id, "machine.phoneDecline", json!({ "codeId": code_id })).await?;
    Ok(false)
}

/// The person closed the code's window: the code ends.
#[tauri::command]
pub async fn machine_phone_end(remote: Remote<'_>, connection_id: String, code_id: String) -> Result<(), String> {
    remote.inner().clone().ask_for_person(&connection_id, "machine.phoneDecline", json!({ "codeId": code_id })).await.map(|_| ())
}

/// The phones that may reach the machine, and where each was let in from.
#[tauri::command]
pub async fn machine_phones(remote: Remote<'_>, connection_id: String) -> Result<Value, String> {
    remote.inner().clone().ask_for_person(&connection_id, "machine.phones", json!({})).await
}

/// The phones in `listed` to put out, as `(id, name)`: `only` this one, if it
/// is this computer's to end, or without it every one it let in itself.
fn to_remove(listed: &Value, only: Option<&str>) -> Vec<(String, String)> {
    let rows = listed["phones"].as_array().map(Vec::as_slice).unwrap_or_default();
    rows.iter()
        .filter(|phone| match only {
            Some(id) => phone["id"] == id && (phone["from"] == "you" || phone["from"] == "gone"),
            None => phone["from"] == "you",
        })
        .filter_map(|phone| Some((phone["id"].as_str()?.to_string(), shown(phone["label"].as_str().unwrap_or("Phone")))))
        .collect()
}

/// Put out `phone_id`, or without it every phone this computer let in to the
/// machine, after the person said so. `{ asked, agreed, removed, left }`: `asked` false when there was none to
/// ask about; `left` names those that are still in, and why.
#[tauri::command]
pub async fn machine_phones_remove(app: tauri::AppHandle, remote: Remote<'_>, connections: Connections<'_>, connection_id: String, phone_id: Option<String>) -> Result<Value, String> {
    let remote = remote.inner().clone();
    let name = name_of(&remote, connections.inner(), &connection_id).await?;
    // Read now, from the machine: the question names what it is about to end.
    let phones = to_remove(&remote.ask_for_person(&connection_id, "machine.phones", json!({})).await?, phone_id.as_deref());
    if phones.is_empty() {
        return Ok(json!({ "asked": false, "agreed": true, "removed": 0, "left": [] }));
    }
    let names: Vec<&str> = phones.iter().map(|(_, label)| label.as_str()).collect();
    let message = format!("Remove from {}:\n\n{}\n\nEach has to pair again to reach it.", shown(&name), names.join("\n"));
    if !ask(app, if phones.len() == 1 { "Remove this phone?".into() } else { format!("Remove these {} phones?", phones.len()) }, message, REMOVE).await? {
        return Ok(json!({ "asked": true, "agreed": false, "removed": 0, "left": names }));
    }
    let (mut removed, mut left) = (0, Vec::new());
    for (id, label) in &phones {
        match remote.ask_for_person(&connection_id, "machine.phoneRemove", json!({ "id": id })).await {
            // Gone already is gone.
            Ok(_) => removed += 1,
            Err(error) => {
                log::warn!("machines: a phone could not be removed: {error}");
                left.push(label);
            }
        }
    }
    Ok(json!({ "asked": true, "agreed": true, "removed": removed, "left": left }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_question_and_the_answer_are_about_what_the_machine_says_is_waiting() {
        let status = json!({ "state": "asking", "requestId": "ask-1", "fingerprint": "7F3A·91C2", "expiresAt": 1 });
        let (message, answer) = waiting("dev\nserver", "code-9", &status).unwrap();
        assert!(message.contains("pair with devserver.") && message.contains("Fingerprint: 7F3A·91C2"), "{message}");
        assert_eq!(answer, json!({ "codeId": "code-9", "requestId": "ask-1", "fingerprint": "7F3A·91C2" }));
        for none in [json!({ "state": "waiting" }), json!({ "state": "ended" }), json!({ "state": "asking", "requestId": "ask-1", "fingerprint": "" }), json!({ "state": "asking", "requestId": "ask-1" })] {
            assert!(waiting("dev", "code-9", &none).is_none(), "{none}: nothing to say yes to");
        }
    }

    #[test]
    fn only_the_phones_this_computer_let_in_are_offered_for_removal() {
        let listed = json!({ "phones": [
            { "id": "a", "label": "Sam's iPhone", "from": "you" },
            { "id": "b", "label": "Old phone", "from": "unknown" },
            { "id": "c", "label": "Here", "from": "here" },
            { "id": "d", "label": "Theirs", "from": "computer", "computer": "Studio" },
            { "id": "e", "label": "Lost Mac's phone", "from": "gone", "computer": "Lost Mac" },
        ] });
        assert_eq!(to_remove(&listed, None), vec![("a".to_string(), "Sam's iPhone".to_string())]);
        assert_eq!(to_remove(&listed, Some("e")), vec![("e".to_string(), "Lost Mac's phone".to_string())]);
        for not_its in ["b", "c", "d", "nobody"] {
            assert!(to_remove(&listed, Some(not_its)).is_empty(), "{not_its}");
        }
        assert!(to_remove(&Value::Null, None).is_empty());
    }
}
