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
        // The size of the model's context and its settings are told by the CLI's status line before any prompt.
        Some("status" | "recovery" | "error" | "settings_changed" | "context_window_changed" | "prompt_withdrawn") => true,
        // What the app notes beside a turn: where its files stood, what waits for it, and what held the message up.
        Some("turn_checkpoint" | "held_queue" | "input_occupied") => true,
        // The provider's no, which leaves the message unanswered.
        Some("rate_limited") => true,
        // Of nobody's message: a chat over pipes says it as soon as its agent is up.
        Some("turn_started") => payload["promptSeq"].is_null() && payload["startedBy"].is_null(),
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

/// Whether the agent had a message when its turn was cut off ([`took`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Took {
    /// It is known that it had it.
    Yes,
    /// It is known that it never had it, and "Resend last prompt" sends this one.
    Never,
    /// Neither is known.
    Unknown,
    /// The conversation it was sent into is gone.
    Gone,
}

/// What a person is asked where a turn that was cut off does not go on ([`SessionManager::asks_instead`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Instead {
    pub kind: RecoveryKind,
    source: crate::recovery_log::Source,
    /// The message native Codex certainly never had.
    never: Option<u64>,
}

impl Instead {
    /// Whether the message arrived could not be found out.
    pub(super) const UNKNOWN: Self = Self { kind: RecoveryKind::DeliveryUnconfirmed, source: crate::recovery_log::Source::Delivery, never: None };
}

/// The message `seq` in `events`, or the last one that was sent.
fn message_of(events: &[AgentEvent], seq: Option<u64>) -> Option<&AgentEvent> {
    events.iter().rev().find(|event| event.subagent.is_none() && matches!(event.payload, Payload::UserMessage { .. }) && seq.is_none_or(|seq| event.seq == seq))
}

/// Whether anything in `events` can only come from an agent that had the message `seq`. A queued one is told by its
/// number alone: what else the agent says may be about the turn before. A turn that starts without a number is no sign:
/// a chat over pipes says that when its agent is up, before it has read a word. Nor is what a subagent says or a call
/// that ends: both may have been left running by the turn before. One that was
/// received inside the prompt of an earlier message arrived. One that a later message stands for, because it was sent
/// again, arrived with that one or not at all.
fn shows_it_had(events: &[AgentEvent], seq: u64) -> bool {
    let queued = events.iter().any(|event| event.seq == seq && matches!(event.payload, Payload::UserMessage { queued: true, .. }));
    events.iter().filter(|event| event.seq > seq && event.subagent.is_none()).any(|event| match &event.payload {
        Payload::PromptAbsorbed { prompt_seq } | Payload::PromptReplaced { prompt_seq } | Payload::PromptChanged { prompt_seq, .. }
        | Payload::TurnStarted { prompt_seq: Some(prompt_seq), .. } => *prompt_seq == seq,
        Payload::PromptJoined { prompt_seq, into_seq } => *prompt_seq == seq && (*into_seq < seq || shows_it_had(events, *into_seq)),
        Payload::AssistantText { .. } | Payload::Reasoning { .. } | Payload::ToolCallStarted { .. } | Payload::SubagentStarted { .. }
        | Payload::PermissionRequested { .. } | Payload::QuestionsAsked { .. } => !queued,
        _ => false,
    })
}

/// The end of the file an agent keeps of its conversation, and where in the file it begins.
fn record_end(record: &Path) -> Option<(Vec<u8>, u64)> {
    use std::io::{Read, Seek, SeekFrom};
    const TAIL: u64 = 2 * 1024 * 1024;
    let mut file = std::fs::File::open(record).ok()?;
    let from = file.metadata().ok()?.len().saturating_sub(TAIL);
    file.seek(SeekFrom::Start(from)).ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    Some((bytes, from))
}

/// Whether `record` ends with a turn that is complete and began at `at` or later: the agent outlived its runtime and
/// did the work. Not one that ended on an error.
fn ends_complete(record: &Path, codex: bool, at: &str) -> bool {
    let time = |text: &str| chrono::DateTime::parse_from_rfc3339(text).ok();
    let (Some((bytes, _)), Some(at)) = (record_end(record), time(at)) else { return false };
    let none = std::collections::HashSet::new();
    let mut complete = false;
    for line in String::from_utf8_lossy(&bytes).lines() {
        let Ok(value) = serde_json::from_str::<Value>(line) else { continue };
        if value["timestamp"].as_str().and_then(time).is_none_or(|written| written < at) || value["isSidechain"] == true { continue; }
        let mut said = Vec::new();
        let mark = if codex { codex::rollout::decode_marked(line, &none, &mut said) } else { claude::transcript::decode_marked(line, &none, &mut said) };
        if mark == Some(tui::TurnMark::Opened) || said.iter().any(|payload| matches!(payload, Payload::UserMessage { .. })) { complete = false; }
        complete |= if codex { value["payload"]["type"] == "task_complete" && value["payload"]["last_agent_message"].is_string() }
            else { value["message"]["stop_reason"] == "end_turn" && value["isApiErrorMessage"] != true };
    }
    complete
}

/// The file `tab`'s agent keeps of its conversation, where it is one this app reads and is there.
fn record_of(tab: &TabEntry, cwd: &str) -> Option<PathBuf> {
    if !matches!(tab.harness.as_str(), "claude" | "codex") { return None; }
    let own = crate::continuation::resolve(cwd, tab).filter(|path| path.is_file());
    own.or_else(|| codex::home::find_rollout(&codex::home::native_root_if_made()?, tab.provider_session_id.as_deref().filter(|_| tab.harness == "codex")?))
}

/// Look for the conversation of `tab`, which has no name yet: a chat learns it only with its agent's first sign of life,
/// and the agent may have had the message before that. It is the one in the folder of the chat that no other chat has and
/// that begins with a message of this one, word for word and written when it was sent. The chat goes on in what is found
/// here, so it must not be another's: `None` also where there are two, and where another chat sent the same.
fn unnamed(session_id: &str, tab: &TabEntry, cwd: &str) -> Option<String> {
    const ARRIVES_WITHIN: i64 = 60;
    type Messages = Vec<(String, chrono::DateTime<chrono::FixedOffset>)>;
    let codex = tab.harness == "codex";
    let time = |text: &str| chrono::DateTime::parse_from_rfc3339(text).ok();
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let sent_in = |session: &str, tab: &str| -> Messages {
        let events: Vec<AgentEvent> = store::log_path(session, tab).and_then(|log| store::read_lines(&log)).unwrap_or_default();
        events.iter().filter(|event| event.subagent.is_none()).filter_map(|event| match &event.payload {
            Payload::UserMessage { text, .. } if !crate::session_recovery::cut_off::own_words(text) => Some((words(text), time(&event.ts)?)),
            _ => None,
        }).collect()
    };
    let sent = sent_in(session_id, &tab.id);
    let since = sent.first()?.1 - chrono::Duration::seconds(1);
    let sessions = index::load().ok()?;
    let others = || sessions.iter().flat_map(|entry| entry.tabs.iter().map(move |tab| (entry, tab)))
        .filter(move |(entry, other)| (entry.id.as_str(), other.id.as_str()) != (session_id, tab.id.as_str()));
    let taken: std::collections::HashSet<&str> = others().filter_map(|(_, other)| other.provider_session_id.as_deref()).collect();
    let twin = || others().any(|(entry, other)| other.provider_session_id.is_none() && other.harness == tab.harness && other.effective_cwd(&entry.cwd) == cwd
        && sent_in(&entry.id, &other.id).iter().any(|(text, _)| sent.iter().any(|(ours, _)| ours == text)));

    // An agent may name the folder as it is without links.
    let mut here = vec![cwd.to_string()];
    here.extend(std::fs::canonicalize(cwd).ok().map(|path| path.to_string_lossy().into_owned()));
    let folders: Vec<PathBuf> = if codex {
        // Named for the day where the computer is.
        let days: Vec<String> = (-1..=1).map(|day| (since + chrono::Duration::days(day)).format("sessions/%Y/%m/%d").to_string()).collect();
        [crate::agent_data::codex_account_home_of(tab), codex::home::managed_root().ok(), codex::home::native_root_if_made(), codex::home::user_root()]
            .into_iter().flatten().flat_map(|home| days.iter().map(move |day| home.join(day)).collect::<Vec<_>>()).collect()
    } else {
        [crate::agent_data::claude_projects_root_of(tab), crate::agent_data::claude_projects_root()]
            .into_iter().flatten().flat_map(|root| here.iter().map(|cwd| root.join(claude::transcript::encoded_cwd(cwd))).collect::<Vec<_>>()).collect()
    };
    // An account's folder may be a link to the person's own.
    let files: std::collections::BTreeSet<PathBuf> = folders.iter().filter_map(|folder| std::fs::read_dir(folder).ok()).flatten().flatten().map(|file| file.path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "jsonl"))
        .filter(|path| std::fs::metadata(path).and_then(|file| file.modified()).is_ok_and(|at| chrono::DateTime::<chrono::Utc>::from(at) >= since))
        .map(|path| std::fs::canonicalize(&path).unwrap_or(path)).collect();

    let none = std::collections::HashSet::new();
    let mut found = std::collections::BTreeSet::new();
    for path in files {
        let name = path.file_stem().and_then(|name| name.to_str()).unwrap_or_default();
        // `rollout-2026-12-31T10-00-00-<id>`
        let id = if codex { name.get("rollout-0000-00-00T00-00-00-".len()..).unwrap_or_default() } else { name };
        if id.is_empty() || taken.contains(id) { continue; }
        // One that is longer than what is read of it did not begin just now.
        let Some((bytes, 0)) = record_end(&path) else { continue };
        let text = String::from_utf8_lossy(&bytes);
        let lines = || text.lines().filter_map(|line| Some((line, serde_json::from_str::<Value>(line).ok()?)));
        // Codex keeps the conversations of all folders together.
        if codex && !lines().any(|(_, value)| value["type"] == "session_meta" && value["payload"]["cwd"].as_str().is_some_and(|cwd| here.iter().any(|here| here == cwd))) { continue; }
        let first = lines().find_map(|(line, value)| {
            let mut said = Vec::new();
            if codex { codex::rollout::decode_line(line, &none, &mut said); } else { claude::transcript::decode_line(line, &none, &mut said); }
            let text = said.into_iter().find_map(|payload| match payload {
                Payload::UserMessage { text, .. } | Payload::TurnStarted { initiating_prompt: Some(text), .. } => Some(words(&text)),
                _ => None,
            })?;
            Some((text, value["timestamp"].as_str().and_then(time)?))
        });
        let ours = first.is_some_and(|(text, written)| !text.is_empty()
            && sent.iter().any(|(ours, at)| *ours == text && (-1..=ARRIVES_WITHIN).contains(&(written - *at).num_seconds())));
        if ours { found.insert(id.to_string()); }
    }
    (found.len() == 1 && !twin()).then(|| found.pop_first()).flatten()
}

/// Whether `record`, the file an agent keeps of its conversation, has the message `text`, sent at `at`. Certain is a no
/// only where nothing at all was written since: an agent that had a message leaves more than the message, and a form of it
/// that is not known here must not be taken for a message that never came, which is then sent a second time. `None` where
/// the file does not settle it: also when the same words stand there from before, or its end was not written whole.
fn in_record(record: &Path, codex: bool, text: &str, at: &str) -> Option<bool> {
    let (bytes, from) = record_end(record)?;
    let time = |text: &str| chrono::DateTime::parse_from_rfc3339(text).ok();
    let words = |text: &str| format!(" {} ", text.split_whitespace().collect::<Vec<_>>().join(" "));
    let (at, none) = (time(at)?, std::collections::HashSet::new());
    let same = |said: &str| text.trim().is_empty() || words(said).contains(&words(text));
    // Whether what was read goes back to before the message, and what it has from before and since.
    let (mut reaches, mut same_before, mut since) = (from == 0, false, false);
    for line in String::from_utf8_lossy(&bytes).lines() {
        let Ok(value) = serde_json::from_str::<Value>(line) else { continue };
        let Some(written) = value["timestamp"].as_str().and_then(time) else { continue };
        let mut said = Vec::new();
        if codex { codex::rollout::decode_line(line, &none, &mut said); } else { claude::transcript::decode_line(line, &none, &mut said); }
        let has = said.iter().any(|payload| match payload {
            // In a chat over pipes Claude Code writes the person's message as one of the program that started it.
            Payload::UserMessage { text, .. } | Payload::TurnStarted { initiating_prompt: Some(text), .. } => same(text),
            _ => false,
        });
        if has && written >= at - chrono::Duration::seconds(1) { return Some(true); }
        same_before |= has;
        reaches |= written < at;
        // Codex notes its settings also when it has only come up.
        since |= written >= at && value["type"] != "session_meta" && value["payload"]["type"] != "thread_settings_applied";
    }
    let whole = bytes.is_empty() || bytes.ends_with(b"\n");
    (whole && reaches && !same_before && !since).then_some(false)
}

/// Whether `tab`'s agent had the message `seq` (or the last one) when its turn was cut off, and which message that is.
/// `events` is the end of the tab's `log`. The one rule for every agent: what only an agent that had it can have said,
/// and where there is none of that, the file it keeps of the conversation. A turn goes on by itself only on a
/// [`Took::Yes`]: into a conversation without the message, "go on" does nothing, or the work before it once more.
pub(super) fn took(tab: &TabEntry, cwd: &str, log: &Path, events: &[AgentEvent], seq: Option<u64>) -> (Took, Option<u64>) {
    let all: Vec<AgentEvent>;
    let (events, message) = match message_of(events, seq) {
        Some(message) => (events, message),
        // Much was said since: it lies before the end that was read.
        None => {
            all = store::read_lines(log).unwrap_or_default();
            let Some(message) = message_of(&all, seq) else { return (Took::Unknown, seq) };
            (&all[..], message)
        }
    };
    (took_message(tab, cwd, log, events, message), Some(message.seq))
}

fn took_message(tab: &TabEntry, cwd: &str, log: &Path, events: &[AgentEvent], message: &AgentEvent) -> Took {
    let Payload::UserMessage { text, .. } = &message.payload else { return Took::Unknown };
    let keeps_record = matches!(tab.harness.as_str(), "claude" | "codex");
    let native = codex_stdio::selected(tab);
    let record = record_of(tab, cwd);
    let said = said_in(log, tab.follow.conversation.as_deref());
    // A fork without a file of its own is made from its parent again, which still has what was answered.
    let gone = !native && keeps_record && record.is_none() && tab.provider_session_id.is_some() && tab.fork_from.is_none() && said.answered;
    if gone { return Took::Gone; }
    if shows_it_had(events, message.seq) { return Took::Yes; }
    let has = record.as_deref().map(|record| in_record(record, tab.harness == "codex", text, &message.ts));
    if has == Some(Some(true)) { return Took::Yes; }
    // What the app sent to go on asks nothing of its own: it is about the message before it, and is never offered again.
    if crate::session_recovery::cut_off::own_words(text) {
        let all: Vec<AgentEvent> = store::read_lines(log).unwrap_or_default();
        let before = all.iter().rev().find(|event| event.seq < message.seq && event.subagent.is_none()
            && matches!(&event.payload, Payload::UserMessage { text, .. } if !crate::session_recovery::cut_off::own_words(text)));
        return match before.map(|before| took_message(tab, cwd, log, &all, before)) { Some(Took::Yes) => Took::Yes, _ => Took::Unknown };
    }
    // Certain only where "Resend last prompt" sends this very message.
    let offered = if native { said.since.iter().any(|sent| sent.seq == message.seq) } else { said.since.last().is_some_and(|sent| sent.seq == message.seq) };
    match has {
        // A command leaves no message in the file.
        Some(Some(false)) if offered && !tui::is_slash_command(text) => Took::Never,
        None if keeps_record && offered && !said.answered => Took::Never,
        _ => Took::Unknown,
    }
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
    /// Whether a turn that was cut off is one the agent can go on with. If not, the person is asked, at once: nothing else
    /// would ever say that their work was not done. See [`Self::asks_instead`].
    pub(super) fn agent_can_go_on(&self, session_id: &str, tab_id: &str, events: &[AgentEvent], seq: Option<u64>, limited: bool) -> Result<bool> {
        let Some(instead) = self.asks_instead(session_id, tab_id, events, seq, limited)? else { return Ok(true) };
        let rt_arc = self.runtime(session_id, tab_id)?;
        let mut rt = rt_arc.lock().unwrap();
        self.ask_instead(&mut rt, instead, None);
        // Read before this was known, the chat may have had another warning, as of a question nobody can answer any more:
        // then nothing has noted yet whose end this is.
        if seq.is_some() && rt.recovery == Some(RecoveryKind::Disconnected) { self.note_cut_off_by_restart(&rt, true); }
        Ok(false)
    }

    /// What the person is to be asked instead of the turn of the message `seq`, or of the last one, going on. `None` where
    /// the agent can go on with it. `limited`: the turn ended at a usage limit, which is the provider's answer to it, and
    /// stands unless the message certainly never came. After a restart, which names the message, a turn that the agent
    /// completed without its runtime is not gone on with either: its work is done.
    pub(super) fn asks_instead(&self, session_id: &str, tab_id: &str, events: &[AgentEvent], seq: Option<u64>, limited: bool) -> Result<Option<Instead>> {
        let entry = index::get(session_id)?;
        let mut tab = entry.tab(tab_id).ok_or_else(|| anyhow!("tab not found"))?.clone();
        if tab.provider_session_id.is_none() && matches!(tab.harness.as_str(), "claude" | "codex") {
            if let Some(id) = unnamed(session_id, &tab, tab.effective_cwd(&entry.cwd)) {
                // From here on the chat has it, and goes on in it.
                index::save_conversation(session_id, tab_id, &id, true);
                tab.provider_session_id = Some(id);
            }
        }
        let tab = &tab;
        let native = codex_stdio::selected(tab);
        let (restarted, cwd, log) = (seq.is_some(), tab.effective_cwd(&entry.cwd), store::log_path(session_id, tab_id)?);
        let (took, seq) = took(tab, cwd, &log, events, seq);
        // Without a name no file was looked for, which is not the same as that there is none.
        let took = if took == Took::Never && tab.provider_session_id.is_none() { Took::Unknown } else { took };
        let done = || {
            let sent = message_of(events, seq).map(|message| message.ts.clone())
                .or_else(|| message_of(&store::read_lines::<AgentEvent>(&log).unwrap_or_default(), seq).map(|message| message.ts.clone()));
            sent.zip(record_of(tab, cwd)).is_some_and(|(at, record)| ends_complete(&record, tab.harness == "codex", &at))
        };
        // The brief of a tab is sent again by its next launch, whatever the person writes: not offered beside that.
        // Native Codex sends nothing again by itself.
        let briefs = !native && seq.is_some() && tab.continuation == seq;
        Ok(match took {
            Took::Yes if restarted && done() => Some(Instead { kind: RecoveryKind::Disconnected, source: crate::recovery_log::Source::History, never: None }),
            Took::Yes => None,
            Took::Unknown if limited => None,
            Took::Never if !briefs => Some(Instead { kind: RecoveryKind::Unsent, source: crate::recovery_log::Source::Unsent, never: seq.filter(|_| native) }),
            Took::Unknown => Some(Instead::UNKNOWN),
            Took::Never | Took::Gone => Some(Instead { kind: RecoveryKind::Disconnected, source: crate::recovery_log::Source::History, never: None }),
        })
    }

    /// Ask it. Somebody may have written meanwhile, and what the chat already asks for by itself stands, but for a guess,
    /// and for `over`, which is no trouble of the chat any more.
    pub(super) fn ask_instead(&self, rt: &mut TabRuntime, instead: Instead, over: Option<RecoveryKind>) {
        let asks = rt.recovery.is_some_and(|stood| stood == instead.kind
            || !(Some(stood) == over || matches!(stood, RecoveryKind::Disconnected | RecoveryKind::DeliveryUnconfirmed | RecoveryKind::PermissionExpired)));
        if rt.turn_open || rt.stopping || !rt.pending.is_empty() || asks { return; }
        // Taken back as unconfirmed when the chat was opened, before anybody had looked: that would refuse to send it again.
        if let Some(seq) = instead.never { self.publish(rt, Payload::PromptWithdrawn { prompt_seq: seq, unconfirmed: false }, None); }
        self.needs_recovery(rt, instead.kind, instead.source);
    }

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
    ///
    /// While the chat waits for its plan's limit, one the agent never took joins the queue, as a new message does:
    /// sent now it would only be refused, and end the wait for everything behind it. "Retry" on a turn that ran is a
    /// person who tries the limit again, and goes at once.
    pub fn resend_message(&self, session_id: &str, tab_id: &str, seq: u64, by_person: bool) -> Result<SendOutcome> {
        let log = store::log_path(session_id, tab_id)?;
        let sent = sent_at(&log, seq).ok_or_else(|| anyhow!("That message is no longer in this conversation's record."))?;
        let _under_way = UnderWay::begin(&log, seq)?;
        let fate = fate_of(&log, seq);
        anyhow::ensure!(!fate.went_again, "This message was already sent again.");
        // In the queue it can wait for hours, and only the queue says so until it goes out.
        let rt_arc = self.runtime(session_id, tab_id)?;
        let before = {
            let rt = rt_arc.lock().unwrap();
            anyhow::ensure!(!rt.held_queue.items.iter().any(|item| item.replaces == Some(seq)), "This message already waits to be sent again.");
            rt.seq
        };
        let images = sent.images.iter().map(image_input).collect::<Result<Vec<_>>>()?;
        let files = crate::attachments::admit_refs(session_id, &sent.files, images.len())?;
        crate::checkpoints::requeue_sent(session_id, tab_id, seq)?;
        let text = sent.text.clone();
        // Whose it is now is who sends it again, not who wrote it.
        let waits = fate.undelivered && !tui::is_slash_command(&sent.text) && self.goes_on_after_limit(session_id, tab_id).is_some();
        let outcome = if waits {
            let change = held::Change::Enqueue { text: sent.text, images, files: sent.files, send_now: false };
            self.change_held_by(session_id, tab_id, change, by_person)
        } else if by_person {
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
                // It waits in the queue, for the limit or for a turn that began in that instant: from there it goes.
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

    /// What a new bot's home chat holds: its agent started, and nobody has written to it.
    #[test]
    fn a_chat_nobody_wrote_in_lost_no_conversation() {
        let started = [
            line(1, serde_json::json!({ "type": "context_window_changed", "contextMax": 1_000_000 })),
            line(2, serde_json::json!({ "type": "settings_changed", "model": "opus", "effort": "medium" })),
        ];
        let (_dir, path) = log(&started);
        assert_eq!(restart(said_in(&path, None), None, true), None);
        // Once its agent has answered, a file that is gone took something with it.
        let answered = [prompt(3, "Hello"), line(4, serde_json::json!({ "type": "assistant_text", "text": "Hello." }))];
        let (_dir, path) = log(&[&started[..], &answered[..]].concat());
        assert_eq!(restart(said_in(&path, None), None, true), Some(Restart::Lost));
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

    /// Every shape in which an agent's file holds a message, as Claude Code 2.1.358 and Codex 0.180 write it or wrote it
    /// before, and the lines that may hold one without saying so. None of these is a message that never came.
    #[test]
    fn a_message_is_known_in_every_shape_its_agent_writes_it_in() {
        const SENT: &str = "2026-12-31T10:00:05.000Z";
        let record = |lines: &[Value]| {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("agent.jsonl");
            std::fs::write(&path, lines.iter().map(|line| format!("{line}\n")).collect::<String>()).unwrap();
            (dir, path)
        };
        let claude = |at: &str, content: Value, more: Value| {
            let mut line = serde_json::json!({ "type": "user", "timestamp": at, "uuid": format!("u-{at}"), "isSidechain": false, "message": { "role": "user", "content": content } });
            line.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            line
        };
        let codex = |at: &str, payload: Value| serde_json::json!({ "type": "event_msg", "timestamp": at, "payload": payload });
        let (before, since) = ("2026-12-31T09:00:00.000Z", "2026-12-31T10:00:05.200Z");
        let text = "Fix the check.";
        let sdk = || serde_json::json!({ "turnOrigin": "sdk", "promptId": "p" });
        let item = |text: &str| serde_json::json!({ "type": "item_completed", "item": { "type": "UserMessage", "id": "i", "content": [{ "type": "text", "text": text, "text_elements": [] }] } });
        let known: [(&str, bool, Value); 8] = [
            ("typed in a terminal", false, claude(since, text.into(), serde_json::json!({ "turnOrigin": "human" }))),
            ("the same, named by its origin alone", false, claude(since, text.into(), serde_json::json!({ "origin": { "kind": "human" } }))),
            ("before messages had an origin", false, claude(since, text.into(), serde_json::json!({}))),
            ("over pipes, as a window's chat has it", false, claude(since, text.into(), sdk())),
            ("over pipes, in parts", false, claude(since, serde_json::json!([{ "type": "text", "text": text }]), sdk())),
            ("pasted", false, claude(since, format!("<pasted_content id=\"1\">{text}</pasted_content id=\"1\">").into(), serde_json::json!({ "turnOrigin": "human" }))),
            ("taken into a running turn", false, serde_json::json!({ "type": "attachment", "timestamp": since, "attachment": { "type": "queued_command", "commandMode": "prompt", "prompt": text } })),
            ("any Codex", true, codex(since, item(text))),
        ];
        for (shape, is_codex, line) in known {
            let (_dir, path) = record(std::slice::from_ref(&line));
            assert_eq!(in_record(&path, is_codex, text, SENT), Some(true), "{shape}");
            // The same words were sent before: it is this one that counts.
            let old = if is_codex { codex(before, item(text)) } else { claude(before, text.into(), sdk()) };
            let (_dir, path) = record(&[old.clone(), line]);
            assert_eq!(in_record(&path, is_codex, text, SENT), Some(true), "{shape}, sent twice");
            let (_dir, path) = record(&[old]);
            assert_eq!(in_record(&path, is_codex, text, SENT), None, "{shape}, only the first is there");
        }
        // Something was written since, and the message may be in it or before it.
        let unknown: [(&str, bool, Value); 7] = [
            ("started by something else", false, claude(since, "<task-notification>".into(), serde_json::json!({ "turnOrigin": "task_notification" }))),
            ("marked meta", false, claude(since, text.into(), serde_json::json!({ "isMeta": true }))),
            ("queued and not taken yet", false, serde_json::json!({ "type": "queue-operation", "operation": "enqueue", "timestamp": since, "content": text })),
            ("an answer without its message", false, serde_json::json!({ "type": "assistant", "timestamp": since, "message": { "role": "assistant", "content": [] } })),
            ("an interruption", false, claude(since, "[Request interrupted by user]".into(), serde_json::json!({}))),
            ("Codex's older form", true, codex(since, serde_json::json!({ "type": "user_message", "message": text }))),
            ("a turn of Codex's that began", true, codex(since, serde_json::json!({ "type": "task_started" }))),
        ];
        for (shape, is_codex, line) in unknown {
            let (_dir, path) = record(&[line]);
            assert_eq!(in_record(&path, is_codex, text, SENT), None, "{shape}");
        }
        // Nothing since: only then it certainly never came.
        let (_dir, path) = record(&[claude(before, "Something else.".into(), sdk())]);
        assert_eq!(in_record(&path, false, text, SENT), Some(false));
        let (_dir, path) = record(&[codex(before, item("Something else.")), codex(since, serde_json::json!({ "type": "thread_settings_applied" }))]);
        assert_eq!(in_record(&path, true, text, SENT), Some(false));
        // Cut off while it was written.
        let (_dir, path) = record(&[claude(before, "Something else.".into(), sdk())]);
        std::fs::OpenOptions::new().append(true).open(&path).and_then(|mut file| std::io::Write::write_all(&mut file, b"{\"type\":\"user\",\"mess")).unwrap();
        assert_eq!(in_record(&path, false, text, SENT), None);
    }

    #[test]
    fn a_message_sent_again_as_another_arrived_only_if_that_one_did() {
        let joined = line(3, serde_json::json!({ "type": "prompt_joined", "promptSeq": 1, "intoSeq": 2 }));
        let queued = |seq: u64| line(seq, serde_json::json!({ "type": "user_message", "text": "A", "queued": true }));
        let (_dir, path) = log(&[queued(1), queued(2), joined]);
        let shows = |seq| shows_it_had(&store::read_lines::<AgentEvent>(&path).unwrap(), seq);
        assert!(!shows(1) && !shows(2));
        store::append_line(&path, line(4, serde_json::json!({ "type": "prompt_absorbed", "promptSeq": 2 })).trim()).unwrap();
        assert!(shows(1) && shows(2));
        // Typed at an agent at work, and received in one prompt with the message before it.
        let (_dir, path) = log(&[queued(1), queued(2), line(3, serde_json::json!({ "type": "prompt_joined", "promptSeq": 2, "intoSeq": 1 }))]);
        assert!(shows_it_had(&store::read_lines::<AgentEvent>(&path).unwrap(), 2));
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
