//! Reader-owned follow-ups. Hold only during a running turn; idle prompts
//! send immediately. Mutations and delivery use send admission.
use super::*;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Queue {
    pub items: Vec<Item>,
    pub paused: bool,
    #[serde(default)]
    pub sending: Option<String>,
    #[serde(default)]
    pub next: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    /// Idempotent token minted when the queue pauses on error/crash; required
    /// for safe resumption without double-sends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_token: Option<String>,
    /// Item id whose send was interrupted before confirmation; never auto-replayed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uncertain: Option<String>,
    /// Paused only because the agent's terminal asks something: sent by itself
    /// once that is answered.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub awaits_answer: bool,
    /// The plan's limit is reached. With a time, the chat goes on by itself
    /// then and this queue after it; without one, the queue is also `paused`,
    /// since nothing is known to go on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waits_for_limit: Option<LimitWait>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LimitWait {
    /// When the chat goes on, in milliseconds since 1970.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub text: String,
    pub images: Vec<ImageRef>,
    /// Stored attachments the follow-up carries (PRO-290).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<FileRef>,
    /// The chat's message this follow-up was first sent as, held back when
    /// the agent moved off an organization route (PRO-310). Delivered, that
    /// message joins the new one, so the chat shows it once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<u64>,
    /// A person wrote it here, or pressed send on it: delivered, it is their
    /// message (#725).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub by_person: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Change {
    Enqueue { text: String, #[serde(default)] images: Vec<ImageInput>, #[serde(default)] files: Vec<FileRef>, #[serde(default)] send_now: bool },
    Edit { id: String, text: String },
    Delete { id: String },
    Move { id: String, before_id: Option<String> },
    Pause { paused: bool },
    SendNow { id: String },
}

/// A session whose message waits until a person answers what its agent's
/// terminal asks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HeldStart {
    pub session_id: String,
    pub tab_id: String,
    /// The question in one line; `None` when its words could not be read.
    pub question: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub(super) enum Block {
    #[error("Waiting for the agent's earlier messages to finish.")]
    WaitingForCli,
    #[error("{0}")]
    NeedsAttention(String),
}

impl Queue {
    pub fn replay(events: &[AgentEvent]) -> Self {
        let mut queue = Self::default();
        for event in events.iter().filter(|e| e.subagent.is_none()) {
            match &event.payload {
                Payload::HeldQueue { queue: saved } => queue = saved.clone(),
                // Admission excludes other senders until this delivery publishes
                // its prompt. A crash between that and the final queue snapshot
                // must not offer the already-published message a second time.
                // Matched as the chat's `heldQueueFrom` matches it: text, and
                // how many images and files (the published refs are re-read).
                Payload::UserMessage { text, images, files, .. } if queue.items.iter().any(|item|
                    Some(&item.id) == queue.sending.as_ref() && &item.text == text && item.images.len() == images.len() && item.files.len() == files.len()) => {
                    let id = queue.sending.take().unwrap();
                    queue.items.retain(|item| item.id != id);
                    queue.next = None;
                }
                _ => {}
            }
        }
        queue
    }

    pub fn restore(path: &Path) -> Result<Self> {
        let mut queue = Self::replay(&store::read_lines(path)?);
        // The terminal that asked went with the app.
        if std::mem::take(&mut queue.awaits_answer) {
            queue.error = Some("The app closed before the agent's question was answered. Use Resume to start the agent again and send this message.".into());
        }
        let interrupted_id = queue.sending.take();
        if queue.next.take().is_some() || interrupted_id.is_some() {
            queue.paused = true;
            queue.uncertain = interrupted_id;
            queue.resume_token = Some(uuid::Uuid::now_v7().to_string());
            queue.error = Some("Delivery was interrupted. Check whether the agent already received this message before resuming; delete it if it did.".into());
        }
        Ok(queue)
    }

    fn position(&self, id: &str) -> Result<usize> {
        self.items.iter().position(|item| item.id == id).context("That follow-up has already left the queue.")
    }

    fn enabled(&self) -> bool {
        !self.items.is_empty() && ((!self.paused && self.waits_for_limit.is_none()) || self.next.is_some()) && self.sending.is_none() && self.uncertain.is_none()
    }

    /// Wait for the chat to go on at `until`, and go out after that.
    fn wait_until(&mut self, until: i64) {
        self.waits_for_limit = Some(LimitWait { until: Some(until) });
        self.paused = false;
        self.error = None;
        self.resume_token = None;
    }

    /// Nothing goes on by itself any more, so no time is promised.
    pub(super) fn limit_timer_is_gone(&mut self) {
        self.paused = true;
        self.waits_for_limit = Some(LimitWait::default());
        self.error = Some("This chat did not go on by itself after its usage limit. Use Resume or Send now to send this message.".into());
    }

    pub(super) fn keeps_runtime_busy(&self) -> bool {
        self.sending.is_some() || self.enabled()
    }

    pub(super) fn blocked(&self, rt: &TabRuntime) -> Option<Block> {
        // Moving off an organization route (PRO-310): held follow-ups go to
        // the agent on the next login, once it runs.
        if rt.switching_route() { return Some(Block::WaitingForCli); }
        let reason = if rt.stopping || rt.stop_in_flight {
            "Stop has not finished. Retry Stop, then resume the queue."
        } else if rt.restart_claim.is_some() || rt.stdio_starting {
            "The agent is starting. Resume the queue once it is ready."
        } else if !rt.pending.is_empty() {
            "The agent needs a response. Answer its pending request, then resume the queue."
        } else if matches!(&rt.engine, Engine::Cli(cli) if cli.awaiting_delivery.is_some() || !cli.held.is_empty()) {
            // A Stop can arrive before the CLI echoes its next prompt. That
            // is ordinary queue ordering, not a reason to pause app delivery.
            // An explicit retry or recovery still needs an actionable error.
            if rt.recovery.is_none() && self.next.is_none() { return Some(Block::WaitingForCli); }
            if matches!(&rt.engine, Engine::Cli(cli) if cli.awaiting_delivery.is_some()) {
                "The agent has not confirmed an earlier message. Check its terminal or stop the agent, then use Send now to retry."
            } else {
                "Earlier messages are still in the agent's queue. Let them finish, or stop the agent, then resume this queue."
            }
        } else {
            let kind = rt.recovery.filter(|_| self.next.is_none())?;
            return Some(Block::NeedsAttention(format!("{} Held follow-ups are paused. When ready, use Resume or Send now to retry.", kind.message())));
        };
        Some(Block::NeedsAttention(reason.into()))
    }
}

impl SessionManager {
    /// A phone can open on a history page newer than the last queue change.
    pub(crate) fn held_queue_snapshot(&self, session: &str, tab: &str) -> Result<(u64, Queue)> {
        let runtime = self.runtime(session, tab)?;
        let rt = runtime.lock().unwrap();
        Ok((rt.seq, rt.held_queue.clone()))
    }

    /// Archive sweeps need only membership, not a transcript. Prefer a live
    /// runtime; unchanged unopened logs are parsed once across sweeps.
    pub(crate) fn has_held_queue(&self, session: &str, tab: &str) -> Result<bool> {
        let live = self.tabs.lock().unwrap().get(&key_of(session, tab)).cloned();
        if let Some(rt) = live { return Ok(!rt.lock().unwrap().held_queue.items.is_empty()); }
        type Stamp = (u64, std::time::SystemTime);
        type PendingLogs = std::collections::HashMap<PathBuf, (Stamp, bool)>;
        static CACHE: std::sync::OnceLock<Mutex<PendingLogs>> = std::sync::OnceLock::new();
        let cache = CACHE.get_or_init(Mutex::default);
        let path = store::log_path(session, tab)?;
        let metadata = match std::fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error.into()),
        };
        let stamp = (metadata.len(), metadata.modified()?);
        if let Some((cached_stamp, pending)) = cache.lock().unwrap().get(&path) {
            if *cached_stamp == stamp { return Ok(*pending); }
        }
        let pending = !Queue::restore(&path)?.items.is_empty();
        let mut cache = cache.lock().unwrap();
        if cache.len() >= 1024 { cache.clear(); }
        cache.insert(path, (stamp, pending));
        Ok(pending)
    }

    pub(super) fn held_event(rt: &TabRuntime, queue: Queue) -> AgentEvent {
        AgentEvent {
            id: uuid::Uuid::now_v7().to_string(), session_id: rt.session_id.clone(), tab_id: rt.tab_id.clone(),
            harness: rt.harness.clone(), seq: rt.seq + 1, ts: index::now(), message_ts: None, prompt_request_id: None, subagent: None,
            payload: Payload::HeldQueue { queue },
        }
    }

    /// Unlike transcript previews, a queue edit is acknowledged only after its
    /// durable record is written. A failed write leaves the old queue intact.
    pub(super) fn save_held(&self, rt: &mut TabRuntime, queue: Queue) -> Result<AgentEvent> {
        let event = Self::held_event(rt, queue.clone());
        // Queue edits are durable before they are acknowledged, including a
        // claim made before typing. Roll back a partial append on disk-full.
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().create(true).read(true).append(true).open(&rt.log_path)?;
        let before = file.metadata()?.len();
        let line = format!("{}{}\n", crate::store::line_start(&mut file)?, serde_json::to_string(&event)?);
        if let Err(error) = file.write_all(line.as_bytes()).and_then(|()| file.sync_data()) {
            let _ = file.set_len(before);
            return Err(error.into());
        }
        rt.seq = event.seq;
        rt.held_queue = queue;
        self.note_held_start(rt);
        rt.unsaved_held_event = None;
        self.sink.emit("agent_event", &event);
        Ok(event)
    }

    /// Once a prompt was accepted or delivered, a failed outcome write must
    /// not put it back in the composer or leave the tray showing a live claim.
    fn record_held_outcome(&self, rt: &mut TabRuntime, mut queue: Queue) -> AgentEvent {
        match self.save_held(rt, queue.clone()) {
            Ok(event) => event,
            Err(error) => {
                log::warn!("persist held delivery outcome: {error:#}");
                queue.paused = true;
                queue.next = None;
                queue.error = Some("Could not save the queue state. Check whether the agent received the message before resuming; delete it if it did.".into());
                self.show_held(rt, queue)
            }
        }
    }

    fn show_held(&self, rt: &mut TabRuntime, queue: Queue) -> AgentEvent {
        let event = Self::held_event(rt, queue.clone());
        rt.seq = event.seq;
        rt.held_queue = queue;
        self.note_held_start(rt);
        rt.unsaved_held_event = Some(event.clone());
        self.sink.emit("agent_event", &event);
        event
    }

    /// A person's change to the queue: what they add or send on is theirs.
    pub fn change_held(&self, session: &str, tab: &str, change: Change) -> Result<SendOutcome> {
        self.change_held_by(session, tab, change, true)
    }

    pub(crate) fn change_held_by(&self, session: &str, tab: &str, change: Change, by_person: bool) -> Result<SendOutcome> {
        self.accepting_work()?;
        // Only what sends something needs an agent; a person's own Send now or
        // Resume stops one that has something else open.
        let (sends, pressed) = match &change {
            Change::Enqueue { send_now, .. } => (true, *send_now),
            Change::SendNow { .. } | Change::Pause { paused: false } => (true, true),
            _ => (false, false),
        };
        // Asked before the tab is locked: it reads the session and its run.
        let limit_until = if matches!(change, Change::Enqueue { send_now: false, .. }) { self.goes_on_after_limit(session, tab) } else { None };
        let ready = !sends || self.start_anew_on_another_answer(session, tab, pressed && by_person)?;
        if !ready && !matches!(change, Change::Enqueue { .. }) { bail!(crate::outside_code::STILL_AT_WORK); }
        let admission = crate::issue_pipeline::admission::lock_for(session, tab);
        let rt_arc = self.runtime(session, tab)?;
        let mut rt = rt_arc.lock().unwrap();
        if rt.stopping || rt.stop_in_flight { bail!("Wait for Stop to finish before changing the queue."); }
        if let Change::Enqueue { text, images, files, send_now } = change {
            if text.trim().is_empty() && images.is_empty() && files.is_empty() { bail!("Write a message or attach a file first."); }
            let files = crate::attachments::admit_refs(session, &files, images.len())?;
            if !ready {
                let (images, _) = Self::archive_images(session, &images)?;
                let mut queue = rt.held_queue.clone();
                queue.items.push(Item { id: uuid::Uuid::now_v7().to_string(), text, images, files, replaces: None, by_person });
                queue.paused = true;
                queue.next = None;
                queue.error = Some(crate::outside_code::HELD_MESSAGE.into());
                let held = self.save_held(&mut rt, queue)?;
                return Ok(SendOutcome { queued: true, events: vec![held], in_input: false });
            }
            // Sent now, the agent would only refuse it. A command is no work. A queue the person paused stays paused.
            let held = &rt.held_queue;
            let by_hand = held.paused && held.waits_for_limit.is_none();
            let joins = held.next.is_none() && held.sending.is_none() && held.uncertain.is_none();
            if let Some(until) = limit_until.filter(|_| joins && !rt.turn_open_for_prompts() && !tui::is_slash_command(&text)) {
                let (images, _) = Self::archive_images(session, &images)?;
                let mut queue = rt.held_queue.clone();
                queue.items.push(Item { id: uuid::Uuid::now_v7().to_string(), text, images, files, replaces: None, by_person });
                if !by_hand { queue.wait_until(until); }
                let held = self.save_held(&mut rt, queue)?;
                drop(rt);
                // The timer may have ended since it was asked.
                self.limit_timer_changed(session, tab);
                return Ok(SendOutcome { queued: true, events: vec![held], in_input: false });
            }
            // What no person sent takes its place behind what waits, and waits with it: in a queue a person paused, for
            // an account switch, for the agent's program to take an earlier message, or in the moment between a turn's end
            // and the next delivery.
            let behind = !by_person && !send_now && (!rt.held_queue.items.is_empty()
                || matches!(rt.held_queue.blocked(&rt), Some(Block::WaitingForCli)) || self.account_switch_holds_queue(&rt));
            if !rt.turn_open_for_prompts() && !behind {
                // A fresh idle prompt of a person is a normal send, even when an
                // older queue is paused or the previous turn needs recovery.
                drop(rt);
                return self.send_held_admitted(&admission, session, tab, text, images, files, Some(send_now), by_person);
            }
            return self.enqueue_held(session, tab, &rt_arc, rt, text, images, files, send_now, by_person);
        }
        // Sent now it would only meet the same question, and be held again.
        if pressed {
            if let Some(asks) = self.terminal_question(&rt) { bail!("{asks}. Answer that first, then this message can be sent."); }
        }
        let mut queue = rt.held_queue.clone();
        let mut interrupt = false;
        let mut deliver = false;
        let mut withdrawn = None;
        match change {
            Change::Enqueue { .. } => unreachable!("new follow-ups are routed above"),
            Change::Edit { id, text } => {
                let pos = queue.position(&id)?;
                if text.trim().is_empty() && queue.items[pos].images.is_empty() && queue.items[pos].files.is_empty() { bail!("A follow-up needs text or an attachment."); }
                queue.items[pos].text = text;
            }
            Change::Delete { id } => {
                let pos = queue.position(&id)?;
                // A message held back from a move off an organization route
                // (PRO-310): the chat's copy of it is not sent either.
                withdrawn = queue.items.remove(pos).replaces;
                if queue.next.as_deref() == Some(&id) { queue.next = None; }
                if queue.uncertain.as_deref() == Some(&id) {
                    queue.uncertain = None;
                    queue.error = None;
                }
                if queue.items.is_empty() {
                    queue.paused = false;
                    queue.awaits_answer = false;
                    queue.waits_for_limit = None;
                    queue.error = None;
                    queue.resume_token = None;
                }
            }
            Change::Move { id, before_id } => {
                let pos = queue.position(&id)?;
                if before_id.as_deref() != Some(&id) {
                    if let Some(before) = &before_id { queue.position(before)?; }
                    let item = queue.items.remove(pos);
                    let target = before_id.as_deref().map(|id| queue.position(id)).transpose()?.unwrap_or(queue.items.len());
                    queue.items.insert(target, item);
                }
            }
            Change::Pause { paused } => {
                queue.paused = paused;
                queue.waits_for_limit = None;
                queue.awaits_answer = false;
                queue.error = None;
                if paused {
                    queue.next = None;
                    queue.resume_token = Some(uuid::Uuid::now_v7().to_string());
                } else {
                    queue.uncertain = None;
                    queue.resume_token = None;
                    for item in &mut queue.items { item.by_person |= by_person; }
                    if !rt.turn_open_for_prompts() { queue.next = queue.items.first().map(|item| item.id.clone()); }
                }
                deliver = !paused;
            }
            Change::SendNow { id } => {
                let pos = queue.position(&id)?;
                queue.items[pos].by_person |= by_person;
                if queue.uncertain.as_deref() == Some(&id) {
                    queue.uncertain = None;
                    queue.error = None;
                }
                queue.resume_token = None;
                queue.awaits_answer = false;
                queue.next = Some(id);
                interrupt = rt.turn_open;
                deliver = true;
            }
        }
        let event = self.save_held(&mut rt, queue)?;
        if let Some(prompt_seq) = withdrawn {
            self.publish(&mut rt, Payload::PromptWithdrawn { prompt_seq, unconfirmed: false }, None);
        }
        drop(rt);
        // Keep admission until Escape is sent: an automatic dispatch cannot
        // overtake the selected item while the interrupted turn settles.
        if interrupt && !self.interrupt(session, tab).unwrap_or(false) && rt_arc.lock().unwrap().turn_open_for_prompts() {
            let mut rt = rt_arc.lock().unwrap();
            let mut queue = rt.held_queue.clone();
            queue.next = None;
            queue.paused = true;
            queue.error = Some("Could not interrupt the agent. Stop it, then use Send now to retry the held follow-up.".into());
            let failed = self.record_held_outcome(&mut rt, queue);
            return Ok(SendOutcome { queued: true, events: vec![event, failed], in_input: false });
        }
        drop(admission);
        if deliver { self.schedule_held(&rt_arc.lock().unwrap()); }
        Ok(SendOutcome { queued: true, events: vec![event], in_input: false })
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn enqueue_held(&self, session: &str, tab: &str, rt_arc: &Arc<Mutex<TabRuntime>>,
        mut rt: MutexGuard<'_, TabRuntime>, text: String, images: Vec<ImageInput>, files: Vec<FileRef>, send_now: bool, by_person: bool) -> Result<SendOutcome> {
        let (images, _) = Self::archive_images(session, &images)?;
        let mut queue = rt.held_queue.clone();
        let id = uuid::Uuid::now_v7().to_string();
        queue.items.push(Item { id: id.clone(), text, images, files, replaces: None, by_person });
        if send_now { queue.next = Some(id); }
        let event = self.save_held(&mut rt, queue)?;
        drop(rt);
        // The caller keeps admission until Escape is sent and the worker
        // cannot overtake this selection.
        let interrupted = if send_now { self.interrupt(session, tab) } else { Ok(true) };
        let mut rt = rt_arc.lock().unwrap();
        if !interrupted.unwrap_or(false) && rt.turn_open_for_prompts() {
            let mut queue = rt.held_queue.clone();
            queue.next = None;
            queue.paused = true;
            queue.error = Some("Could not interrupt the agent. Stop it, then use Send now to retry the held follow-up.".into());
            let failed = self.record_held_outcome(&mut rt, queue);
            return Ok(SendOutcome { queued: true, events: vec![event, failed], in_input: false });
        }
        self.schedule_held(&rt);
        Ok(SendOutcome { queued: true, events: vec![event], in_input: false })
    }

    /// The host's normal send semantics, including takeover of a shared tab.
    #[allow(clippy::too_many_arguments)]
    fn send_held_admitted(&self, admission: &crate::issue_pipeline::admission::Admitted,
        session: &str, tab: &str, text: String, images: Vec<ImageInput>, files: Vec<FileRef>, hold_if_busy: Option<bool>, by_person: bool) -> Result<SendOutcome> {
        let mut sharing = self.sharing.lock().unwrap();
        let author = sharing.sessions.get_mut(session).map(|share| {
            share.host_takeover(tab, chrono::Utc::now().timestamp_millis());
            self.sink.emit("session_share_changed", &serde_json::json!({"sessionId": session, "state": share.snapshot(chrono::Utc::now().timestamp_millis(), true)}));
            share.host.clone()
        });
        let prompt = PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files, hold_if_busy, mobile: None, agent: text.clone(), display: text, author, shared_connection: None };
        // As send_pressed does, hold sharing through admission for a shared tab.
        if prompt.author.is_none() { drop(sharing); }
        self.send_admitted(admission, session, tab, prompt, images, None, CameFrom { by_person, ..crate::recovery_log::Origin::Composer.into() })
    }

    /// Hold `item` as it is, already archived (PRO-310), and deliver it when
    /// nothing blocks.
    pub(super) fn hold_item(&self, rt: &mut TabRuntime, item: Item) -> Result<()> {
        let mut queue = rt.held_queue.clone();
        queue.items.push(item);
        self.save_held(rt, queue)?;
        self.schedule_held(rt);
        Ok(())
    }

    /// Every session held at a terminal question now. Waits for no tab.
    pub(crate) fn held_starts_now(&self) -> Vec<HeldStart> {
        self.held_starts.lock().unwrap().values().cloned().collect()
    }

    /// Hold a session at a terminal question, as a start does whose agent asks one.
    #[cfg(test)]
    pub(crate) fn hold_start_for_tests(&self, session: &str, tab: &str, question: &str) {
        let start = HeldStart { session_id: session.into(), tab_id: tab.into(), question: Some(question.into()) };
        self.held_starts.lock().unwrap().insert(format!("{session}/{tab}"), start);
    }

    /// Keep [`Self::held_starts_now`] in step with the tab's queue.
    pub(super) fn note_held_start(&self, rt: &TabRuntime) {
        let mut starts = self.held_starts.lock().unwrap();
        if !rt.held_queue.awaits_answer { starts.remove(&rt.key()); return; }
        let question = match &rt.engine {
            Engine::Cli(p) => p.input.prompt.shown.as_ref().and_then(|prompt| prompt.asks()).map(str::to_owned),
            _ => None,
        };
        starts.insert(rt.key(), HeldStart { session_id: rt.session_id.clone(), tab_id: rt.tab_id.clone(), question });
    }

    /// The agent went without its question being answered: no answer can come,
    /// and what waits for one is a person's to send.
    pub(super) fn nobody_asks_any_more(&self, rt: &mut TabRuntime) {
        if !rt.held_queue.awaits_answer { return; }
        let mut queue = rt.held_queue.clone();
        queue.awaits_answer = false;
        queue.error = Some("The agent closed before its question was answered. Use Resume to start it again and send this message.".into());
        if let Err(error) = self.save_held(rt, queue) {
            log::warn!("note that nothing asks any more: {error:#}");
        }
    }

    /// The question that held the queue is answered and the agent's input box
    /// is back: what waited goes in now.
    pub(super) fn send_what_awaited_an_answer(&self, rt: &mut TabRuntime) {
        if !rt.held_queue.awaits_answer || rt.stopping || rt.recovery.is_some() || !rt.pending.is_empty() { return; }
        let mut queue = rt.held_queue.clone();
        queue.awaits_answer = false;
        queue.paused = false;
        queue.error = None;
        if let Err(error) = self.save_held(rt, queue) {
            log::warn!("send what waited for an answer: {error:#}");
            return;
        }
        self.schedule_held(rt);
    }

    /// When this chat goes on by itself after its limit, where its queue may
    /// go with it. `None` with no such timer. Locks no tab.
    fn goes_on_after_limit(&self, session: &str, tab: &str) -> Option<i64> {
        let timer = self.auto_resume.get(session, tab).filter(|timer| timer.cut_off.is_none() && timer.status.is_pending())?;
        match self.work_may_go_on(session, tab) {
            Ok(may) => may.then_some(timer.resume_at_ms),
            Err(error) => { log::warn!("a queue does not wait for its chat's limit: {error:#}"); None }
        }
    }

    pub(super) fn queue_waits_until(&self, rt: &mut TabRuntime, until: i64) {
        let mut queue = rt.held_queue.clone();
        queue.wait_until(until);
        if queue != rt.held_queue { self.record_held_outcome(rt, queue); }
    }

    /// The time a tab's queue waits for, before its account is changed.
    pub(super) fn queue_waits_for(&self, session: &str, tab: &str) -> Option<LimitWait> {
        let runtime = self.tabs.lock().unwrap().get(&key_of(session, tab)).cloned()?;
        let wait = runtime.lock().unwrap().held_queue.waits_for_limit;
        wait
    }

    /// What changes when a person stops the tab's agent or holds its queue, and
    /// not when the app does either on the way to something else.
    pub(super) fn persons_word_on_queue(&self, session: &str, tab: &str) -> Option<(u64, Option<String>)> {
        let runtime = self.tabs.lock().unwrap().get(&key_of(session, tab)).cloned()?;
        let rt = runtime.lock().unwrap();
        Some((rt.stops_asked, rt.held_queue.resume_token.clone()))
    }

    /// The tab's account was changed, or was to be: the limit its queue waited
    /// for (`waited`) is another account's now. Only here is the queue let go,
    /// since before this a message would have gone to the old account.
    pub(super) fn queue_after_switch(&self, session: &str, tab: &str, waited: Option<LimitWait>, switched: bool, by_hand: bool) {
        let Some(waited) = waited else { return };
        let Some(runtime) = self.tabs.lock().unwrap().get(&key_of(session, tab)).cloned() else { return };
        let mut rt = runtime.lock().unwrap();
        if rt.held_queue.items.is_empty() || rt.held_queue.sending.is_some() || rt.held_queue.uncertain.is_some() { return; }
        let mut queue = rt.held_queue.clone();
        if switched {
            queue.waits_for_limit = None;
            queue.error = None;
            if waited.until.is_some() {
                queue.paused = false;
                queue.resume_token = None;
                // The limit still stands as this chat's trouble. Switching on its own, the chat goes on first and ends that.
                if by_hand && queue.next.is_none() { queue.next = queue.items.first().map(|item| item.id.clone()); }
            }
        } else if waited.until.is_some() && !self.auto_resume.get(session, tab).is_some_and(|timer| timer.status.is_pending()) {
            queue.limit_timer_is_gone();
        } else {
            return;
        }
        self.record_held_outcome(&mut rt, queue);
        // The end of a restart that is still under way lets it go.
        if switched && rt.restart_claim.is_none() && !rt.stdio_starting { self.schedule_held(&rt); }
    }

    /// The chat's own timer was set, moved, taken away or has fired: its queue
    /// goes with it. On a thread of its own, since its callers hold locks.
    pub(super) fn limit_timer_changed(&self, session: &str, tab: &str) {
        let (manager, session, tab) = (self.clone(), session.to_string(), tab.to_string());
        std::thread::spawn(move || {
            if let Err(error) = manager.follow_limit_timer(&session, &tab) {
                log::warn!("a queue does not follow its chat's timer: {error:#}");
            }
        });
    }

    pub(super) fn follow_limit_timer(&self, session: &str, tab: &str) -> Result<()> {
        use crate::session_recovery::AutoResumeStatus;
        let rt_arc = self.runtime(session, tab)?;
        if rt_arc.lock().unwrap().held_queue.items.is_empty() { return Ok(()); }
        // A send under way decides about the timer itself.
        let _admission = crate::issue_pipeline::admission::lock_for(session, tab);
        let until = self.goes_on_after_limit(session, tab);
        let timer = self.auto_resume.get(session, tab).filter(|timer| timer.cut_off.is_none());
        let mut rt = rt_arc.lock().unwrap();
        let held = &rt.held_queue;
        if held.items.is_empty() || held.sending.is_some() || held.uncertain.is_some() { return Ok(()); }
        if let Some(until) = until {
            let limited = !rt.turn_open || matches!(rt.recovery, Some(RecoveryKind::UsageLimit | RecoveryKind::Capacity));
            if held.waits_for_limit.is_some() || (!held.paused && limited) { self.queue_waits_until(&mut rt, until); }
            return Ok(());
        }
        // Without a time it is paused already, and stays so.
        if held.waits_for_limit.is_none_or(|wait| wait.until.is_none()) { return Ok(()); }
        if timer.as_ref().is_some_and(|timer| timer.status == AutoResumeStatus::Dispatching) { return Ok(()); }
        let mut queue = held.clone();
        queue.waits_for_limit = None;
        match &timer {
            // The switch lets it go once it is through ([`Self::queue_after_switch`]).
            Some(timer) if timer.cancel_reason.as_deref() == Some("account_switched") => return Ok(()),
            // "Not now" is said of all that would go out by itself, and so is a stop.
            Some(timer) if matches!(timer.cancel_reason.as_deref(), Some("user_cancelled" | "session_stopped" | "tab_closed" | crate::session_recovery::cut_off::ALL_STOPPED)) => {
                queue.paused = true;
                queue.resume_token = Some(uuid::Uuid::now_v7().to_string());
            }
            Some(timer) if matches!(timer.status, AutoResumeStatus::Exhausted | AutoResumeStatus::Failed) || timer.cancel_reason.as_deref() == Some("restart_requires_confirmation") => {
                queue.limit_timer_is_gone();
            }
            // Fired, or somebody wrote: the queue goes out after that turn.
            _ => {}
        }
        self.record_held_outcome(&mut rt, queue);
        self.schedule_held(&rt);
        Ok(())
    }

    pub(super) fn schedule_held(&self, rt: &TabRuntime) {
        if !rt.held_queue.enabled() || (rt.turn_open_for_prompts() && rt.recovery.is_none()) { return; }
        if matches!(rt.held_queue.blocked(rt), Some(Block::WaitingForCli)) { return; }
        // The account is switched first, so the next follow-up goes on the new one (#981).
        if self.account_switch_holds_queue(rt) { return; }
        let (manager, session, tab) = (self.clone(), rt.session_id.clone(), rt.tab_id.clone());
        std::thread::spawn(move || {
            if let Err(error) = manager.deliver_held(&session, &tab) {
                log::warn!("deliver held follow-up {session}/{tab}: {error:#}");
            }
        });
    }

    pub(super) fn pause_held_for_stop(&self, rt: &mut TabRuntime) {
        if rt.held_queue.items.is_empty() { return; }
        let mut queue = rt.held_queue.clone();
        queue.paused = true;
        queue.waits_for_limit = None;
        // What asked goes with the agent.
        if std::mem::take(&mut queue.awaits_answer) { queue.error = None; }
        queue.next = None;
        if let Err(error) = self.save_held(rt, queue.clone()) {
            // A full disk must not prevent Stop. Keep the in-memory fence.
            log::warn!("persist queue pause before Stop: {error:#}");
            queue.error = Some("The queue is paused, but its pause could not be saved. Check the queue after restarting the app.".into());
            self.show_held(rt, queue);
        }
    }

    /// The held message a person said to send now.
    fn chosen_by_a_person(&self, session: &str, tab: &str) -> Result<Option<String>> {
        let rt = self.runtime(session, tab)?;
        let rt = rt.lock().unwrap();
        Ok(rt.held_queue.items.iter().find(|item| item.by_person && Some(&item.id) == rt.held_queue.next.as_ref()).map(|item| item.id.clone()))
    }

    pub(super) fn deliver_held(&self, session: &str, tab: &str) -> Result<()> {
        self.accepting_work()?;
        // Asked before the locks: they read the session, its run and the repository.
        let limit_until = self.goes_on_after_limit(session, tab);
        let mut anew = self.folder_answers_otherwise(session, tab);
        // A person chose this one while a turn was open, and it has ended.
        let chosen = if anew { self.chosen_by_a_person(session, tab)? } else { None };
        if chosen.is_some() { anew = !self.start_anew_on_another_answer(session, tab, true)?; }
        let admission = crate::issue_pipeline::admission::lock_for(session, tab);
        let rt_arc = self.runtime(session, tab)?;
        let mut rt = rt_arc.lock().unwrap();
        // The stop paused the queue.
        if !anew && chosen.as_ref().is_some_and(|id| rt.held_queue.position(id).is_ok()) { rt.held_queue.next = chosen; }
        if !rt.held_queue.enabled() { return Ok(()); }
        // Written for the folder as it was. Send now starts the agent anew.
        if anew {
            let mut queue = rt.held_queue.clone();
            queue.paused = true;
            queue.next = None;
            queue.error = Some(crate::outside_code::HELD_MESSAGE.into());
            self.record_held_outcome(&mut rt, queue);
            return Ok(());
        }
        // A limit hit pauses nothing while a switch to another account is owed (#981).
        if self.account_switch_holds_queue(&rt) { return Ok(()); }
        // The chat goes on first, and what waits here after it.
        if let Some(until) = limit_until.filter(|_| rt.held_queue.next.is_none()) {
            self.queue_waits_until(&mut rt, until);
            // It was read before the locks, and may have fired since.
            self.limit_timer_changed(session, tab);
            return Ok(());
        }
        match rt.held_queue.blocked(&rt) {
            Some(Block::WaitingForCli) => return Ok(()),
            Some(Block::NeedsAttention(reason)) => {
                let mut queue = rt.held_queue.clone();
                queue.paused = true;
                // Its timer may be on the way: it is set beside this.
                queue.waits_for_limit = (queue.next.is_none() && rt.recovery == Some(RecoveryKind::UsageLimit)).then(LimitWait::default);
                queue.next = None;
                queue.error = Some(reason);
                self.record_held_outcome(&mut rt, queue);
                return Ok(());
            }
            None => {}
        }
        if rt.turn_open_for_prompts() { return Ok(()); }
        let mut queue = rt.held_queue.clone();
        let pos = queue.next.as_deref().map(|id| queue.position(id)).transpose()?.unwrap_or(0);
        let item = queue.items[pos].clone();
        queue.sending = Some(item.id.clone());
        if let Err(error) = self.save_held(&mut rt, queue) {
            let mut queue = rt.held_queue.clone();
            queue.paused = true;
            queue.next = None;
            queue.error = Some("Could not save the delivery claim. The follow-up is still held. Free disk space, then use Resume or Send now to retry.".into());
            self.show_held(&mut rt, queue);
            return Err(error);
        }
        drop(rt);
        // A file deleted while the follow-up was held refuses it, as any send.
        let outcome = item.images.iter().map(unsent::image_input).collect::<Result<Vec<_>>>()
            .and_then(|images| crate::attachments::admit_refs(session, &item.files, images.len()).map(|files| (images, files)))
            .and_then(|(images, files)| self.send_held_admitted(&admission, session, tab, item.text, images, files, None, item.by_person));
        let mut rt = rt_arc.lock().unwrap();
        let mut queue = rt.held_queue.clone();
        queue.sending = None;
        queue.next = None;
        match outcome {
            Ok(sent) => {
                queue.items.retain(|held| held.id != item.id);
                queue.error = None;
                let delivered = sent.events.iter().find(|event| matches!(event.payload, Payload::UserMessage { .. })).map(|event| event.seq);
                if let (Some(prompt_seq), Some(into_seq)) = (item.replaces, delivered) {
                    self.publish(&mut rt, Payload::PromptJoined { prompt_seq, into_seq }, None);
                }
            }
            // The final send lock checks blocked() again. If earlier CLI
            // input appeared after the claim, release it and wait for the
            // next boundary, without dropping the item or pausing delivery.
            Err(error) if matches!(error.downcast_ref::<Block>(), Some(Block::WaitingForCli)) => {}
            Err(error) => {
                queue.paused = true;
                let reason = recovery::detail(&error.to_string()).unwrap_or_else(|| "Could not deliver the follow-up.".into());
                queue.error = Some(format!("{reason} The follow-up is still held. Use Send now to retry, or delete it."));
            }
        }
        // Keep consumption visible even when the final snapshot cannot be
        // saved. Replay also consumes the logged user_message after a crash.
        self.record_held_outcome(&mut rt, queue);
        // A very short turn can finish before its send call returns. Its
        // boundary saw the claim; continue now that the claim has settled.
        if rt.status == TabStatus::Completed { self.schedule_held(&rt); }
        Ok(())
    }
}
