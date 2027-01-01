//! Prompts no CLI ever took (#663).
//!
//! The app mints a Claude Code conversation's id before the CLI has written a
//! byte, and the CLI makes the conversation's file only once it takes a
//! prompt. A tab whose first prompt never got there still holds the id of a
//! conversation that does not exist, and `--resume` of it exits at once.
//! Codex names its rollout the same way, once a prompt makes one. So a
//! launch whose conversation has no file starts it afresh, and the tab's own
//! log says what that cost:
//!
//! - nothing, when nothing was ever said in it;
//! - the prompts the CLI never took, when its agent never answered. One that
//!   carried another conversation's context in (Continue in New Session) is
//!   the tab's whole brief, and is sent again at once. Any other is offered
//!   back to the reader, as the recovery banner's "Resend last prompt";
//! - the whole conversation, when its agent did answer and its file has gone
//!   since.
//!
//! A fork with no file of its own is made from its parent again, so what its
//! agent answered is still there, in the parent's.

use super::*;

/// A prompt the tab sent, as its log has it.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Sent {
    pub seq: u64,
    pub text: String,
    pub images: Vec<ImageRef>,
    /// Its attached files (PRO-290), typed again as the block they went in.
    pub files: Vec<FileRef>,
    pub unconfirmed: bool,
}

/// What a tab's log says of one of its conversations.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Said {
    /// Whether its agent ever said anything in it.
    pub answered: bool,
    /// Unanswered prompts, including queued messages not yet acknowledged by
    /// their identity. Earlier-turn output cannot answer a later queued prompt.
    pub since: Vec<Sent>,
}

/// What a launch whose conversation has no file has to do about it.
#[derive(Debug, PartialEq)]
pub(super) enum Restart {
    /// Its agent answered in it once, and its file has gone since.
    Lost,
    /// A forked tab could not load its parent conversation; the agent starts fresh.
    ForkLost,
    /// The CLI never took the prompt that briefs the tab: it is sent again.
    Resend(Sent),
    /// The CLI never took the reader's prompts. The last is offered again.
    Unsent(Sent),
    /// Delivery may have happened; never automatically replay this prompt.
    Unconfirmed(Sent),
}

/// What the app writes into a conversation itself, and the window size a CLI
/// reports as it starts. None of it says a CLI ever had the conversation;
/// anything else there came from its agent.
fn the_apps_own(payload: &Value) -> bool {
    match payload["type"].as_str() {
        Some("status" | "recovery" | "error" | "settings_changed" | "context_window_changed" | "prompt_withdrawn") => true,
        // A CLI that exits with a turn open has the turn closed for it.
        Some("turn_completed") => payload["status"].as_str() != Some("ok"),
        _ => false,
    }
}

/// Whether a tab's log holds nothing but what its agent's start leaves there:
/// nobody asked it anything, and it did nothing. `last` is the number of the
/// tab's last event: a log that cannot be read up to there does not say so.
/// Reading stops at the first other event, which in a chat that was used is
/// near its beginning.
///
/// `transcript_known`: Codex names its transcript through a hook. Where its
/// hooks could not be installed nothing does, and what was typed into its
/// terminal is not known here. The log has a status line about that, so without
/// a transcript one of those is enough not to say so.
pub(super) fn only_started(log: &Path, last: u64, transcript_known: bool) -> bool {
    let mut read = 0;
    match crate::store::log_lines(log, u64::MAX) {
        Ok(mut lines) => lines.all(|line| {
            let Ok(event) = serde_json::from_str::<Value>(&line) else { return false };
            read = event["seq"].as_u64().unwrap_or(read);
            match event["payload"]["type"].as_str() {
                Some("settings_changed" | "context_window_changed") => true,
                Some("status") => transcript_known,
                _ => false,
            }
        }) && read == last,
        Err(error) => error.kind() == std::io::ErrorKind::NotFound && last == 0,
    }
}

/// One of a tab's conversations, read from the tab's log. `conversation` is
/// the marker its events come under, absent for the one the tab began with.
/// Only a launch that finds no file reads this, so the cost of reading a
/// long log is paid only when something has already gone wrong.
pub(super) fn said_in(log: &Path, conversation: Option<&str>) -> Said {
    let mut said = Said::default();
    let mut messages: HashMap<u64, Sent> = HashMap::new();
    let mut pending = std::collections::HashSet::new();
    let mut withdrawn = std::collections::HashSet::new();
    let Ok(lines) = crate::store::log_lines(log, u64::MAX) else { return said };
    let mut under: Option<String> = None;
    for line in lines {
        let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
        let payload = &event["payload"];
        if payload["type"] == "conversation" {
            under = payload["id"].as_str().map(String::from);
            continue;
        }
        if under.as_deref() != conversation {
            continue;
        }
        let subagent = !event["subagent"].is_null();
        let prompt_seq = payload["promptSeq"].as_u64();
        if !subagent {
            match payload["type"].as_str() {
                Some("prompt_withdrawn") => {
                    if let Some(seq) = prompt_seq {
                        pending.insert(seq);
                        withdrawn.insert(seq);
                        if let Some(sent) = messages.get(&seq) {
                            let mut sent: Sent = sent.clone();
                            sent.unconfirmed = payload["unconfirmed"].as_bool().unwrap_or(false);
                            said.since.retain(|sent| sent.seq != seq);
                            said.since.push(sent);
                            said.since.sort_by_key(|sent| sent.seq);
                        }
                    }
                    continue;
                }
                Some("prompt_absorbed" | "turn_started" | "prompt_joined" | "prompt_replaced") => {
                    if let Some(seq) = prompt_seq {
                        pending.remove(&seq);
                        withdrawn.remove(&seq);
                        said.since.retain(|sent| sent.seq != seq);
                    }
                }
                _ => {}
            }
        }
        match event["seq"].as_u64() {
            Some(seq) if payload["type"] == "user_message" && !subagent => {
                // A deliberate new send moves past withdrawn prompts. Until
                // then even late output/checkpoints must retain their text.
                said.since.retain(|sent| !withdrawn.contains(&sent.seq));
                pending.retain(|seq| !withdrawn.contains(seq));
                withdrawn.clear();
                let sent = Sent {
                    seq,
                    text: payload["text"].as_str().unwrap_or_default().to_string(),
                    images: serde_json::from_value(payload["images"].clone()).unwrap_or_default(),
                    files: serde_json::from_value(payload["files"].clone()).unwrap_or_default(),
                    unconfirmed: false,
                };
                if payload["queued"].as_bool() == Some(true) { pending.insert(seq); }
                messages.insert(seq, sent.clone());
                said.since.push(sent);
            }
            _ if subagent || !the_apps_own(payload) => {
                said.answered = true;
                said.since.retain(|sent| pending.contains(&sent.seq));
            }
            _ => {}
        }
    }
    said
}

/// The message the tab published under `seq`, as its log has it: the
/// reader's own, not a subagent's.
pub(super) fn sent_at(log: &Path, seq: u64) -> Option<Sent> {
    crate::store::log_lines(log, u64::MAX).ok()?.find_map(|line| {
        let event = serde_json::from_str::<Value>(&line).ok()?;
        let payload = &event["payload"];
        (event["seq"].as_u64() == Some(seq) && payload["type"] == "user_message" && event["subagent"].is_null()).then(|| Sent {
            seq,
            text: payload["text"].as_str().unwrap_or_default().to_string(),
            images: serde_json::from_value(payload["images"].clone()).unwrap_or_default(),
            files: serde_json::from_value(payload["files"].clone()).unwrap_or_default(),
            unconfirmed: false,
        })
    })
}

/// What became of a message the chat offers to send again.
#[derive(Debug, Default, PartialEq)]
struct Fate {
    /// The agent never took it, and that is certain.
    undelivered: bool,
    /// Another message stands for it: it went again.
    went_again: bool,
}

fn fate_of(log: &Path, seq: u64) -> Fate {
    let mut fate = Fate::default();
    let Ok(lines) = crate::store::log_lines(log, u64::MAX) else { return fate };
    for line in lines {
        if !line.contains("\"promptSeq\"") { continue; }
        let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
        let payload = &event["payload"];
        if payload["promptSeq"].as_u64() != Some(seq) { continue; }
        match payload["type"].as_str() {
            Some("prompt_withdrawn") => fate.undelivered = !payload["unconfirmed"].as_bool().unwrap_or(false),
            Some("prompt_replaced") => fate.undelivered = true,
            Some("prompt_absorbed" | "turn_started") => fate.undelivered = false,
            Some("prompt_joined") => fate.went_again = true,
            _ => {}
        }
    }
    fate
}

/// The newest message of this text after `after` that the agent did not take:
/// what a send that failed left in the chat.
fn undelivered_since(log: &Path, after: u64, text: &str) -> Option<u64> {
    let mut tried = Vec::new();
    let mut undelivered = None;
    for line in crate::store::log_lines(log, u64::MAX).ok()? {
        if !line.contains("\"user_message\"") && !line.contains("\"prompt_withdrawn\"") {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
        let payload = &event["payload"];
        match (payload["type"].as_str(), event["seq"].as_u64(), payload["promptSeq"].as_u64()) {
            (Some("user_message"), Some(seq), _) if seq > after && payload["text"].as_str() == Some(text) => tried.push(seq),
            (Some("prompt_withdrawn"), _, Some(seq)) if tried.contains(&seq) => undelivered = Some(seq),
            _ => {}
        }
    }
    undelivered
}

/// A message on its way again. Two windows can ask for the same one at once.
struct UnderWay(PathBuf, u64);

static UNDER_WAY: Mutex<Vec<(PathBuf, u64)>> = Mutex::new(Vec::new());

impl UnderWay {
    fn begin(log: &Path, seq: u64) -> Result<Self> {
        let mut under_way = UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner());
        anyhow::ensure!(!under_way.iter().any(|(path, at)| path == log && *at == seq), "This message is already being sent again.");
        under_way.push((log.to_path_buf(), seq));
        Ok(Self(log.to_path_buf(), seq))
    }
}

impl Drop for UnderWay {
    fn drop(&mut self) {
        UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner()).retain(|(path, at)| *path != self.0 || *at != self.1);
    }
}

/// What a launch does about a conversation with no file. `its_own` is
/// whether what its agent answered would have been in that file: not so for
/// a fork made again from its parent, nor for a Codex tab that never had a
/// rollout and holds a forked log. `continuation` is the tab's.
pub(super) fn restart(said: Said, continuation: Option<u64>, its_own: bool) -> Option<Restart> {
    if said.answered && its_own {
        return Some(Restart::Lost);
    }
    let mut since = said.since;
    // Prompts sent after the brief, while it went unanswered, were sent to an
    // agent that had not read it: the brief is what goes again.
    if let Some(at) = continuation.and_then(|seq| since.iter().position(|sent| sent.seq == seq)) {
        let sent = since.swap_remove(at);
        return Some(if sent.unconfirmed { Restart::Unconfirmed(sent) } else { Restart::Resend(sent) });
    }
    since.pop().map(|sent| if sent.unconfirmed { Restart::Unconfirmed(sent) } else { Restart::Unsent(sent) })
}

/// An image the reader sent, read back from where it was archived, to be
/// sent again as it was.
pub(super) fn image_input(image: &ImageRef) -> Result<ImageInput> {
    use base64::Engine as _;
    let bytes = std::fs::read(&image.url).with_context(|| format!("An image in that prompt is no longer on this machine ({}).", image.name.as_deref().unwrap_or("unnamed")))?;
    Ok(ImageInput {
        media_type: image.media_type.clone().unwrap_or_else(|| "image/png".into()),
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
        name: image.name.clone(),
    })
}

impl SessionManager {
    /// Say what a launch found, and act on it. Run once the CLI is in the
    /// tab, so a prompt sent again is typed into it. `prompting` is whether a
    /// prompt of the reader's is about to follow this launch: the banner
    /// would only be gone again the moment it is.
    pub(super) fn restarted(&self, rt: &mut TabRuntime, rt_arc: &Arc<Mutex<TabRuntime>>, restart: Restart, prompting: bool) {
        let agent = agent_name(&rt.harness);
        match restart {
            Restart::Lost => {
                let text = format!("The previous {agent} conversation is no longer on this machine; starting a new one.");
                self.publish(rt, Payload::Status { text, handoff: None }, None);
            }
            Restart::ForkLost => {
                self.publish(rt, Payload::Status { text: crate::session_fork::FORK_LOST_NOTICE.to_string(), handoff: None }, None);
            }
            Restart::Resend(sent) => {
                let text = format!("{agent} never received the context carried over from the earlier conversation; sending it again.");
                self.publish(rt, Payload::Status { text, handoff: None }, None);
                self.redeliver(rt, rt_arc, sent);
            }
            Restart::Unconfirmed(_) => self.needs_recovery(rt, RecoveryKind::DeliveryUnconfirmed, crate::recovery_log::Source::Delivery),
            Restart::Unsent(_) if prompting => {
                let text = format!("{agent} never received your earlier prompt, so its conversation starts with this one.");
                self.publish(rt, Payload::Status { text, handoff: None }, None);
            }
            // Said when the CLI was last started, or when the tab was opened
            // (`load_events`), and still standing.
            Restart::Unsent(_) if rt.recovery == Some(RecoveryKind::Unsent) => {}
            Restart::Unsent(_) => self.needs_recovery(rt, RecoveryKind::Unsent, crate::recovery_log::Source::Unsent),
        }
    }

    /// Type a prompt the chat already has into the CLI again, as the prompt
    /// it was: no second message is published, and the CLI's record of it is
    /// that message's echo. Delivery is held to the same proof as any
    /// composer prompt's.
    fn redeliver(&self, rt: &mut TabRuntime, rt_arc: &Arc<Mutex<TabRuntime>>, mut sent: Sent) {
        sent.text = crate::attachments::with_block(&sent.text, &sent.files);
        match crate::checkpoints::sent_context(&rt.session_id, &rt.tab_id, sent.seq) {
            Ok(context) if !context.is_empty() => sent.text.push_str(&format!("\n\n{context}")),
            Err(error) => {
                log::warn!("read resend context: {error:#}");
                self.needs_recovery(rt, RecoveryKind::Unsent, crate::recovery_log::Source::Unsent);
                return;
            }
            _ => {}
        }
        let Engine::Cli(p) = &rt.engine else { return };
        let (pane, ready, stops) = (p.pane_id.clone(), p.ready.clone(), p.input.stops);
        let queued = rt.turn_open && !rt.turn_by_command;
        let echo = ComposerEcho { queued, seq: sent.seq, ..ComposerEcho::new(crate::attachments::split_block(&sent.text).0, sent.images.len()) };
        self.await_composer_echo(rt, echo, &sent.text);
        let attachments = sent.images.iter().map(|image| image.url.clone()).collect();
        let portfolio_manager = rt
            .portfolio_manager_prompts
            .contains(&sent.seq)
            .then(|| (rt.session_id.clone(), sent.seq));
        let lent_grant = rt
            .lent_grant_id
            .clone()
            .map(|gid| (rt.harness.clone(), gid));
        self.type_prompt(
            rt_arc,
            &pane,
            sent.text,
            attachments,
            PromptDelivery {
                ready: Some(ready),
                seq: Some(sent.seq),
                queued,
                stops,
                portfolio_manager,
                lent_grant,
                ..Default::default()
            },
        );
    }

    /// "Resend last prompt": the last prompt the tab's agent never answered,
    /// sent again as the reader sent it, images and all. Experimental Codex
    /// sends nothing again by itself, so its unanswered brief (Continue in New
    /// Session) goes first, as a PTY launch would send it.
    pub fn resend_unsent(&self, session_id: &str, tab_id: &str, by_person: bool) -> Result<SendOutcome> {
        let sent = self.unsent_saved(session_id, tab_id)?;
        self.resend_message(session_id, tab_id, sent.seq, by_person)
    }

    /// "Send again" on a message the agent dropped unanswered, taking
    /// another prompt in its place (#722): sent as a new message, as it was
    /// sent, images and all. One the agent never took is then the new message:
    /// left in the chat, any window drawn later would offer to send it again.
    /// The prompt of a turn that did run stays where it is.
    pub fn resend_message(&self, session_id: &str, tab_id: &str, seq: u64, by_person: bool) -> Result<SendOutcome> {
        let log = store::log_path(session_id, tab_id)?;
        let sent = sent_at(&log, seq).ok_or_else(|| anyhow!("That message is no longer in this conversation's record."))?;
        let _under_way = UnderWay::begin(&log, seq)?;
        let fate = fate_of(&log, seq);
        anyhow::ensure!(!fate.went_again, "This message was already sent again.");
        let images = sent.images.iter().map(image_input).collect::<Result<Vec<_>>>()?;
        let files = crate::attachments::admit_refs(session_id, &sent.files, images.len())?;
        crate::checkpoints::requeue_sent(session_id, tab_id, seq)?;
        let rt_arc = self.runtime(session_id, tab_id)?;
        let before = rt_arc.lock().unwrap().seq;
        let text = sent.text.clone();
        // Whose it is now is who sends it again, not who wrote it.
        let outcome = if by_person {
            self.send_from_person(session_id, tab_id, sent.text, images, None, files, None)
        } else {
            self.send_pressed(session_id, tab_id, sent.text, images, None, files)
        };
        if fate.undelivered {
            // Failed, the try stands in the chat as not sent: it is the one to send again.
            let again = match &outcome {
                Ok(sent) => sent.events.iter().find(|event| matches!(event.payload, Payload::UserMessage { .. })).map(|event| event.seq),
                Err(_) => undelivered_since(&log, before, &text),
            };
            let mut rt = rt_arc.lock().unwrap();
            if let Some(into_seq) = again {
                self.publish(&mut rt, Payload::PromptJoined { prompt_seq: seq, into_seq }, None);
            } else if outcome.is_ok() {
                // A turn began in that instant, and it waits in the queue: from there it goes.
                let mut queue = rt.held_queue.clone();
                let at = queue.items.iter().rposition(|item| item.text == text && item.replaces.is_none());
                if let Some(at) = at {
                    queue.items[at].replaces = Some(seq);
                    if let Err(error) = self.save_held(&mut rt, queue) { log::warn!("link a held resend to its message: {error:#}"); }
                }
            }
        }
        outcome
    }

    /// The last prompt the tab's agent never answered, as it was sent: what
    /// "Resend last prompt" sends again, from the desktop or a phone.
    pub fn unsent_prompt(&self, session_id: &str, tab_id: &str) -> Result<(String, Vec<ImageInput>)> {
        let last = self.unsent_saved(session_id, tab_id)?;
        let images = last.images.iter().map(image_input).collect::<Result<Vec<_>>>()?;
        Ok((last.text, images))
    }

    fn unsent_saved(&self, session_id: &str, tab_id: &str) -> Result<Sent> {
        let entry = index::get(session_id)?;
        let tab = entry.tab(tab_id).ok_or_else(|| anyhow!("tab not found"))?;
        let log = store::log_path(session_id, tab_id)?;
        let mut said = said_in(&log, tab.follow.conversation.as_deref());
        let last = if codex_stdio::selected(tab) {
            match restart(said, tab.continuation, false) {
                Some(Restart::Resend(sent) | Restart::Unsent(sent) | Restart::Unconfirmed(sent)) => Some(sent),
                _ => None,
            }
        } else { said.since.pop() };
        let last = last.ok_or_else(|| anyhow!("There is no unanswered prompt to send again."))?;
        anyhow::ensure!(!last.unconfirmed, "Delivery of this prompt is unconfirmed. Check the conversation and the outcome of its work before sending it again.");
        Ok(last)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(seq: u64, payload: Value) -> String {
        format!("{}\n", serde_json::json!({ "id": format!("e{seq}"), "sessionId": "s", "tabId": "t", "harness": "claude", "seq": seq, "ts": "2026-10-29T06:13:46Z", "payload": payload }))
    }

    fn prompt(seq: u64, text: &str) -> String {
        line(seq, serde_json::json!({ "type": "user_message", "text": text, "queued": false }))
    }

    fn sent(seq: u64, text: &str) -> Sent {
        Sent { seq, text: text.into(), images: Vec::new(), files: Vec::new(), unconfirmed: false }
    }

    fn log(lines: &[String]) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tab.jsonl");
        std::fs::write(&path, lines.concat()).unwrap();
        (dir, path)
    }

    /// The tab #663 was found on, as its log had it: a handoff written and
    /// never submitted, a prompt queued behind it, hours of warnings, and
    /// "continue" sent to a CLI that exited at once.
    #[test]
    fn a_conversation_its_agent_never_answered_is_the_prompts_it_was_sent() {
        let (_dir, path) = log(&[
            prompt(1, "Continue work from the prior TerminalX conversation using the context below."),
            line(2, serde_json::json!({ "type": "user_message", "text": "yo", "queued": true })),
            line(3, serde_json::json!({ "type": "recovery", "kind": "delivery_unconfirmed" })),
            line(4, serde_json::json!({ "type": "recovery", "kind": null })),
            prompt(35, "continue"),
            line(37, serde_json::json!({ "type": "turn_completed", "status": "aborted", "durationMs": 1433 })),
            line(38, serde_json::json!({ "type": "status", "text": "Claude Code exited." })),
        ]);
        let said = said_in(&path, None);
        assert!(!said.answered);
        assert_eq!(said.since.iter().map(|sent| sent.seq).collect::<Vec<_>>(), [1, 2, 35]);
        assert_eq!(said.since[1].text, "yo");

        // The brief goes again; what was sent while it went unread does not.
        let restart_of = |continuation| restart(said_in(&path, None), continuation, true);
        assert!(matches!(restart_of(Some(1)), Some(Restart::Resend(sent)) if sent.seq == 1 && sent.text.starts_with("Continue work")));
        // With no brief, the reader's last prompt is the one offered again.
        assert_eq!(restart_of(None), Some(Restart::Unsent(sent(35, "continue"))));
        // A continuation that is not among them was taken long ago.
        assert_eq!(restart_of(Some(99)), Some(Restart::Unsent(sent(35, "continue"))));
    }

    #[test]
    fn a_message_is_known_as_undelivered_until_the_agent_takes_it_and_as_sent_again_once_another_stands_for_it() {
        let withdrawn = |seq: u64, prompt: u64, unconfirmed: bool| line(seq, serde_json::json!({ "type": "prompt_withdrawn", "promptSeq": prompt, "unconfirmed": unconfirmed }));
        let (_dir, path) = log(&[prompt(1, "A"), withdrawn(2, 1, false), prompt(3, "B"), withdrawn(4, 3, true), prompt(5, "C")]);
        assert_eq!(fate_of(&path, 1), Fate { undelivered: true, went_again: false });
        // It may have arrived: the chat keeps saying so.
        assert_eq!(fate_of(&path, 3), Fate::default());
        assert_eq!(fate_of(&path, 5), Fate::default());
        store::append_line(&path, line(6, serde_json::json!({ "type": "prompt_joined", "promptSeq": 1, "intoSeq": 5 })).trim()).unwrap();
        assert!(fate_of(&path, 1).went_again);
        assert!(!fate_of(&path, 5).went_again);
    }

    #[test]
    fn a_damaged_line_does_not_hide_that_a_message_went_again() {
        let (_dir, path) = log(&[prompt(1, "A"), line(2, serde_json::json!({ "type": "prompt_withdrawn", "promptSeq": 1 }))]);
        let mut bytes = std::fs::read(&path).unwrap();
        bytes.extend_from_slice(b"{\"seq\":3,\"text\":\"\xFF\n");
        std::fs::write(&path, bytes).unwrap();
        store::append_line(&path, prompt(4, "A").trim()).unwrap();
        assert_eq!(undelivered_since(&path, 2, "A"), None);
        store::append_line(&path, line(5, serde_json::json!({ "type": "prompt_withdrawn", "promptSeq": 4 })).trim()).unwrap();
        store::append_line(&path, line(6, serde_json::json!({ "type": "prompt_joined", "promptSeq": 1, "intoSeq": 4 })).trim()).unwrap();
        assert_eq!(undelivered_since(&path, 2, "A"), Some(4));
        assert!(fate_of(&path, 1).went_again);
        // Nor does a full disk: what waits to be saved counts as well.
        assert!(!fate_of(&path, 4).went_again);
        store::unsaved::keep(&path, line(7, serde_json::json!({ "type": "prompt_joined", "promptSeq": 4, "intoSeq": 6 })).trim(), true);
        assert!(fate_of(&path, 4).went_again);
    }

    #[test]
    fn a_try_that_failed_is_found_by_its_text_among_what_came_after() {
        let (_dir, path) = log(&[
            prompt(1, "A"),
            line(2, serde_json::json!({ "type": "prompt_withdrawn", "promptSeq": 1 })),
            prompt(3, "another"),
            line(4, serde_json::json!({ "type": "prompt_withdrawn", "promptSeq": 3 })),
            prompt(5, "A"),
        ]);
        assert_eq!(undelivered_since(&path, 2, "A"), None, "a try that is not marked as failed may have arrived");
        store::append_line(&path, line(6, serde_json::json!({ "type": "prompt_withdrawn", "promptSeq": 5 })).trim()).unwrap();
        assert_eq!(undelivered_since(&path, 2, "A"), Some(5));
    }

    #[test]
    fn a_message_is_sent_again_by_one_at_a_time() {
        let (_dir, path) = log(&[prompt(1, "A")]);
        let first = UnderWay::begin(&path, 1).unwrap();
        assert!(UnderWay::begin(&path, 1).is_err());
        assert!(UnderWay::begin(&path, 2).is_ok());
        drop(first);
        assert!(UnderWay::begin(&path, 1).is_ok());
    }

    #[test]
    fn a_delivery_failure_does_not_count_as_an_agent_answer() {
        for unconfirmed in [false, true] {
            let (_dir, path) = log(&[
                line(1, serde_json::json!({ "type": "user_message", "text": "keep me", "queued": true })),
                line(2, serde_json::json!({ "type": "prompt_withdrawn", "promptSeq": 1, "unconfirmed": unconfirmed })),
            ]);
            let mut expected = sent(1, "keep me");
            expected.unconfirmed = unconfirmed;
            let expected = if unconfirmed { Restart::Unconfirmed(expected) } else { Restart::Unsent(expected) };
            assert_eq!(restart(said_in(&path, None), None, true), Some(expected));
        }
    }

    #[test]
    fn queued_prompts_survive_other_turns_output_and_withdrawal_restores_their_identity() {
        for unconfirmed in [false, true] {
            let (_dir, path) = log(&[
                prompt(1, "A"),
                line(2, serde_json::json!({"type":"user_message","text":"B","queued":true,"images":[{"url":"/saved.png","mediaType":"image/png","name":"saved.png"}]})),
                line(3, serde_json::json!({"type":"assistant_text","text":"A's answer"})),
                line(4, serde_json::json!({"type":"turn_completed","status":"ok"})),
            ]);
            let pending = said_in(&path, None);
            assert_eq!(pending.since.len(), 1);
            assert_eq!(pending.since[0].seq, 2);
            store::append_line(&path, line(5, serde_json::json!({"type":"prompt_withdrawn","promptSeq":2,"unconfirmed":unconfirmed})).trim()).unwrap();
            store::append_line(&path, line(6, serde_json::json!({"type":"turn_completed","status":"ok"})).trim()).unwrap();
            let withdrawn = said_in(&path, None);
            assert_eq!(withdrawn.since[0].seq, 2);
            assert_eq!(withdrawn.since[0].text, "B");
            assert_eq!(withdrawn.since[0].images[0].url, "/saved.png");
            assert_eq!(withdrawn.since[0].unconfirmed, unconfirmed);
            assert!(matches!(restart(withdrawn, None, false), Some(Restart::Unsent(_)) if !unconfirmed)
                || matches!(restart(said_in(&path, None), Some(2), false), Some(Restart::Unconfirmed(_)) if unconfirmed));
            // A delayed acknowledgement settles only B, not another queued C.
            store::append_line(&path, line(7, serde_json::json!({"type":"user_message","text":"C","queued":true})).trim()).unwrap();
            store::append_line(&path, line(8, serde_json::json!({"type":"prompt_absorbed","promptSeq":2})).trim()).unwrap();
            assert_eq!(said_in(&path, None).since, [sent(7, "C")]);
        }
    }

    #[test]
    fn an_answered_conversation_with_no_file_is_lost_unless_its_answers_are_elsewhere() {
        let (_dir, path) = log(&[
            prompt(1, "first"),
            line(2, serde_json::json!({ "type": "assistant_text", "text": "done" })),
            line(3, serde_json::json!({ "type": "turn_completed", "status": "ok", "durationMs": 10 })),
            prompt(4, "and then"),
        ]);
        let said = said_in(&path, None);
        assert!(said.answered);
        assert_eq!(said.since, [sent(4, "and then")]);
        // Its file had all of it.
        assert_eq!(restart(said_in(&path, None), Some(1), true), Some(Restart::Lost));
        // A fork made again from its parent still has what was answered; only
        // what was sent since is missing.
        assert_eq!(restart(said_in(&path, None), Some(1), false), Some(Restart::Unsent(sent(4, "and then"))));
    }

    #[test]
    fn a_message_is_read_back_by_the_seq_it_was_published_under() {
        let subagent = format!("{}\n", serde_json::json!({ "id": "e3", "sessionId": "s", "tabId": "t", "harness": "claude", "seq": 3, "ts": "t", "subagent": { "id": "a", "kind": "task" }, "payload": { "type": "user_message", "text": "a task's prompt" } }));
        let (_dir, path) = log(&[
            prompt(1, "first, never answered"),
            line(2, serde_json::json!({ "type": "prompt_replaced", "promptSeq": 1 })),
            subagent,
            prompt(4, "what took its place"),
        ]);
        assert_eq!(sent_at(&path, 1), Some(sent(1, "first, never answered")));
        assert_eq!(sent_at(&path, 4), Some(sent(4, "what took its place")));
        assert_eq!(sent_at(&path, 2), None, "not a message");
        assert_eq!(sent_at(&path, 3), None, "a subagent's, not the reader's");
        assert_eq!(sent_at(&path.with_file_name("missing.jsonl"), 1), None);
    }

    #[test]
    fn nothing_said_is_nothing_lost() {
        let (_dir, path) = log(&[line(1, serde_json::json!({ "type": "status", "text": "Codex could not install its hooks here." }))]);
        assert_eq!(restart(said_in(&path, None), None, true), None);
        assert_eq!(restart(said_in(&path.with_file_name("missing.jsonl"), None), None, true), None);
        // A fork's copied history, answered, with nothing sent since.
        let (_dir, forked) = log(&[prompt(1, "first"), line(2, serde_json::json!({ "type": "assistant_text", "text": "done" }))]);
        assert_eq!(restart(said_in(&forked, None), None, false), None);
    }

    /// Claude Code names its model and the size of its context window as it
    /// starts, before anybody has written to it.
    #[test]
    fn what_an_agent_reports_as_it_starts_is_not_an_answer() {
        let window = |seq| line(seq, serde_json::json!({ "type": "context_window_changed", "contextMax": 1_000_000 }));
        let settings = |seq| line(seq, serde_json::json!({ "type": "settings_changed", "model": "opus", "effort": "medium" }));
        let (_dir, path) = log(&[window(1), settings(2)]);
        assert_eq!(said_in(&path, None), Said::default());
        assert_eq!(restart(said_in(&path, None), None, true), None, "nothing was said, so nothing is lost");
        // Nor does it answer a prompt that never arrived.
        let (_dir, path) = log(&[prompt(1, "keep me"), window(2)]);
        assert_eq!(restart(said_in(&path, None), None, true), Some(Restart::Unsent(sent(1, "keep me"))));
        // A conversation that was answered is still lost with its file.
        let (_dir, path) = log(&[window(1), prompt(2, "first"), line(3, serde_json::json!({ "type": "assistant_text", "text": "done" }))]);
        assert_eq!(restart(said_in(&path, None), None, true), Some(Restart::Lost));
    }

    #[test]
    fn a_log_says_an_agent_only_started_when_it_holds_nothing_else() {
        let started = [
            line(1, serde_json::json!({ "type": "context_window_changed", "contextMax": 1_000_000 })),
            line(2, serde_json::json!({ "type": "settings_changed", "model": "opus" })),
            line(3, serde_json::json!({ "type": "status", "text": "Claude Code exited." })),
        ];
        let (_dir, path) = log(&started);
        assert!(only_started(&path, 3, true));
        assert!(!only_started(&path, 3, false), "a status line, and no transcript to look into");
        let (_dir, silent) = log(&started[..2]);
        assert!(only_started(&silent, 2, false), "a Codex nobody wrote to has no transcript yet");
        assert!(!only_started(&path, 4, true), "what came after could not be read");
        let missing = path.with_file_name("missing.jsonl");
        assert!(only_started(&missing, 0, true), "nothing was ever written");
        assert!(!only_started(&missing, 3, true), "what was written is gone");
        let then = |last: String| {
            let (_dir, path) = log(&[started.concat(), last]);
            only_started(&path, 4, true)
        };
        assert!(!then(prompt(4, "hello")));
        assert!(!then(line(4, serde_json::json!({ "type": "tool_call_started", "callId": "c", "name": "Bash", "toolType": "shell", "input": {} }))));
        assert!(!then(line(4, serde_json::json!({ "type": "turn_completed", "status": "aborted" }))));
        // The line of a closed session also takes back a warning before it.
        assert!(!then(line(4, serde_json::json!({ "type": "recovery", "kind": "disconnected" }))));
        // What cannot be read may have been anything.
        assert!(!then("{\"id\":\"e4\",\"pay\n".into()));
    }

    /// A tab holds every conversation it had, one after another, each under
    /// its own marker (#437); only the one asked about counts.
    #[test]
    fn only_the_conversation_asked_about_is_read() {
        let (_dir, path) = log(&[
            prompt(1, "to the first"),
            line(2, serde_json::json!({ "type": "assistant_text", "text": "answered" })),
            line(3, serde_json::json!({ "type": "conversation", "id": "second", "harness": "claude", "resumed": false })),
            prompt(4, "to the second"),
            line(5, serde_json::json!({ "type": "conversation", "id": null, "harness": "claude", "resumed": true })),
            prompt(6, "to the first again"),
            line(7, serde_json::json!({ "type": "conversation", "id": "second", "harness": "claude", "resumed": true })),
            line(8, serde_json::json!({ "type": "tool_call_started", "callId": "c", "name": "Bash", "toolType": "shell", "input": {} })),
            prompt(9, "after its tool"),
        ]);
        let first = said_in(&path, None);
        assert!(first.answered);
        assert_eq!(first.since, [sent(6, "to the first again")]);
        let second = said_in(&path, Some("second"));
        assert!(second.answered, "its agent ran a tool");
        assert_eq!(second.since, [sent(9, "after its tool")]);
    }

    #[test]
    fn a_subagent_s_words_are_the_agent_s() {
        let subagent = format!("{}\n", serde_json::json!({ "id": "e2", "sessionId": "s", "tabId": "t", "harness": "claude", "seq": 2, "ts": "t", "subagent": { "id": "a", "kind": "task" }, "payload": { "type": "user_message", "text": "a task's prompt" } }));
        let (_dir, path) = log(&[prompt(1, "go"), subagent]);
        let said = said_in(&path, None);
        assert!(said.answered && said.since.is_empty(), "{said:?}");
    }

    #[test]
    fn a_prompt_s_images_are_kept_to_be_sent_again() {
        let dir = tempfile::tempdir().unwrap();
        let image = dir.path().join("shot.png");
        std::fs::write(&image, b"\x89PNG fixture").unwrap();
        let (_log_dir, path) = log(&[line(1, serde_json::json!({ "type": "user_message", "text": "look", "queued": false, "images": [{ "url": image, "mediaType": "image/png", "name": "shot.png" }] }))]);
        let said = said_in(&path, None);
        let input = image_input(&said.since[0].images[0]).unwrap();
        assert_eq!((input.media_type.as_str(), input.name.as_deref()), ("image/png", Some("shot.png")));
        use base64::Engine as _;
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(input.data).unwrap(), b"\x89PNG fixture");
        std::fs::remove_file(&image).unwrap();
        assert!(image_input(&said.since[0].images[0]).unwrap_err().to_string().contains("shot.png"));
    }
}
