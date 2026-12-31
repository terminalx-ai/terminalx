//! Reset changes the native conversation and the app log with one atomic index
//! write. Prepared files are private, immutable generations until that commit.
use super::*;
use crate::checkpoints::{self, ResetBoundary, ResetPreviewFile};
use crate::harness::reset::{anchor, anchor_for_retained, duplicate, duplicate_for_reset};
use crate::issue_pipeline::admission::{self, Kind, Scope};
use std::io::Read;

const LIMIT: u64 = 128 * 1024 * 1024;
/// Starts the refusal when restoring files would overwrite other changes; a
/// JSON array of the paths follows. The dialog reads it to ask for confirmation.
pub const OVERLAP: &str = "Other changes to these files would be overwritten: ";
/// Ends an [`OVERLAP`] refusal: the token that confirms exactly that plan.
pub const CONFIRM: &str = "Confirm: ";
const FILES_FENCE: &str = "Files in this checkout are being reset to an earlier turn. Send it again once the reset finishes.";
/// Tab metadata key holding a bounded prior-turn summary attached when rewinding
/// a harness/transport without native JSONL prefix replay. Consumed once on the
/// next user prompt.
pub(crate) const REWIND_CONTEXT_KEY: &str = "rewindContext";
const MAX_REWIND_CONTEXT_CHARS: usize = 16_000;
const MAX_TURN_USER_CHARS: usize = 2_000;
const MAX_TURN_ASSISTANT_CHARS: usize = 2_500;

/// How the provider conversation itself is rewound for a chat reset.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RewindStrategy {
    NativeJsonl,
    FreshSession,
    ContextHandoff,
    None,
}

/// Read-only preview returned by `preview_reset_chat` before confirmation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResetChatPreview {
    pub can_revert_files: bool,
    pub unavailable_reason: Option<String>,
    pub files: Vec<ResetPreviewFile>,
    pub overlap: Vec<String>,
    pub overlap_token: Option<String>,
    pub is_running: bool,
    pub rewind_strategy: RewindStrategy,
}

fn read(path: &Path) -> Result<String> {
    let meta = std::fs::symlink_metadata(path).context("The saved conversation is unavailable.")?;
    anyhow::ensure!(meta.is_file() && meta.len() <= LIMIT, "The conversation must be a regular file smaller than 128 MiB to reset.");
    let mut text = String::new();
    std::fs::File::open(path)?.take(LIMIT + 1).read_to_string(&mut text)?;
    anyhow::ensure!(text.len() as u64 <= LIMIT, "The conversation is too large to reset.");
    Ok(text)
}

fn log_events(text: &str) -> Result<Vec<AgentEvent>> {
    let events: Vec<AgentEvent> = text.lines().filter(|l| !l.trim().is_empty()).map(|line| serde_json::from_str(line)
        .context("Unknown app transcript format. Nothing was reset.")).collect::<Result<_>>()?;
    anyhow::ensure!(events.windows(2).all(|pair| pair[0].seq < pair[1].seq
        && pair[0].session_id == pair[1].session_id && pair[0].tab_id == pair[1].tab_id),
        "The app transcript has inconsistent records. Nothing was reset.");
    Ok(events)
}

fn saved_path(session: &str, tab: &str, id: &str, suffix: &str) -> Result<PathBuf> {
    anyhow::ensure!(uuid::Uuid::parse_str(id).is_ok(), "Invalid reset backup id.");
    Ok(store::session_dir(session)?.join(format!("{tab}.reset-{id}.{suffix}")))
}

fn native_path(entry: &index::SessionEntry, tab: &TabEntry) -> Result<PathBuf> {
    let id = tab.provider_session_id.as_deref().context("This tab has no saved agent conversation yet.")?;
    anyhow::ensure!(uuid::Uuid::parse_str(id).is_ok(), "Invalid provider conversation id.");
    match tab.harness.as_str() {
        // Where the account the tab runs on wrote it, then the shared places (#980).
        "claude" => crate::agent_data::locate_claude(tab, &entry.cwd, id).context("Claude's transcript folder is unavailable."),
        "codex" => [crate::agent_data::codex_account_home_of(tab), Some(codex::home::managed_root()?), codex::home::native_root_if_made(), codex::home::user_root()]
            .into_iter().flatten().find_map(|home| codex::home::find_rollout(&home, id)).context("Codex's rollout is unavailable."),
        _ => bail!("Reset supports native transcript duplication for Claude Code and Codex CLI only."),
    }
}

pub(crate) fn destination(harness: &str, cwd: &str, id: &str) -> Result<PathBuf> {
    match harness {
        "claude" => Ok(claude::transcript::transcript_in(&crate::agent_data::claude_projects_root().context("No Claude home.")?, cwd, id)),
        "codex" => {
            let now = chrono::Utc::now();
            Ok(codex::home::managed_root()?.join("sessions").join(now.format("%Y/%m/%d").to_string())
                .join(format!("rollout-{}-{id}.jsonl", now.format("%Y-%m-%dT%H-%M-%S"))))
        }
        _ => bail!("Unsupported agent."),
    }
}

/// Prefer writing the duplicated native transcript in the same account /
/// `CODEX_HOME` directory that held `source_path` so resuming the tab (whether
/// over `Pty`, `StructuredStdio`, or `ExperimentalCodexStdio`) always finds it.
fn native_destination(harness: &str, cwd: &str, source_path: Option<&Path>, id: &str) -> Result<PathBuf> {
    if let Some(src) = source_path {
        if harness == "claude" {
            if let Some(parent) = src.parent() {
                return Ok(parent.join(format!("{id}.jsonl")));
            }
        } else if harness == "codex" {
            // Rollouts live at `<codex_home>/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`.
            if let Some(sessions_dir) = src.ancestors().find(|p| p.file_name().is_some_and(|n| n == "sessions")) {
                let now = chrono::Utc::now();
                return Ok(sessions_dir
                    .join(now.format("%Y/%m/%d").to_string())
                    .join(format!("rollout-{}-{id}.jsonl", now.format("%Y-%m-%dT%H-%M-%S"))));
            }
        }
    }
    destination(harness, cwd, id)
}

fn ensure_resettable_tab(tab: &TabEntry) -> Result<()> {
    anyhow::ensure!(
        !tab.by_hand() && !tab.is_terminal() && tab.follow.history.is_empty() && tab.follow.conversation.is_none(),
        "Reset is available for managed chats with a single conversation."
    );
    Ok(())
}

fn is_tab_running(rt: &TabRuntime) -> bool {
    rt.turn_open || matches!(rt.status, TabStatus::InProgress | TabStatus::Waiting) || !rt.pending.is_empty() || !rt.queued.is_empty()
}

fn has_conversation_turns(events: &[AgentEvent]) -> bool {
    events.iter().any(|e| {
        e.subagent.is_none()
            && matches!(
                e.payload,
                Payload::UserMessage { .. } | Payload::TurnStarted { .. } | Payload::AssistantText { .. }
            )
    })
}

fn truncate_chars(text: &str, limit: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= limit {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(limit.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Build a bounded deterministic summary of retained turns for providers or
/// fallback paths that restart from a fresh session after rewind.
pub(crate) fn build_rewind_context(retained: &[AgentEvent]) -> Option<String> {
    struct TurnSummary {
        number: usize,
        user: String,
        assistant: String,
        tools: Vec<String>,
    }

    let mut turns: Vec<TurnSummary> = Vec::new();
    let mut current: Option<TurnSummary> = None;

    for event in retained.iter().filter(|e| e.subagent.is_none()) {
        match &event.payload {
            Payload::UserMessage { text, .. } => {
                if let Some(prev) = current.take() {
                    if !prev.user.is_empty() || !prev.assistant.is_empty() || !prev.tools.is_empty() {
                        turns.push(prev);
                    }
                }
                let number = turns.len() + 1;
                current = Some(TurnSummary {
                    number,
                    user: truncate_chars(text, MAX_TURN_USER_CHARS),
                    assistant: String::new(),
                    tools: Vec::new(),
                });
            }
            Payload::TurnStarted { .. } => {
                if current.is_none() {
                    let number = turns.len() + 1;
                    current = Some(TurnSummary {
                        number,
                        user: String::new(),
                        assistant: String::new(),
                        tools: Vec::new(),
                    });
                }
            }
            Payload::AssistantText { text, .. } => {
                if !text.trim().is_empty() {
                    let slot = current.get_or_insert_with(|| TurnSummary {
                        number: turns.len() + 1,
                        user: String::new(),
                        assistant: String::new(),
                        tools: Vec::new(),
                    });
                    if !slot.assistant.is_empty() {
                        slot.assistant.push('\n');
                    }
                    slot.assistant.push_str(text.trim());
                }
            }
            Payload::ToolCallStarted { name, .. } => {
                let slot = current.get_or_insert_with(|| TurnSummary {
                    number: turns.len() + 1,
                    user: String::new(),
                    assistant: String::new(),
                    tools: Vec::new(),
                });
                if slot.tools.len() < 12 && !slot.tools.iter().any(|t| t == name) {
                    slot.tools.push(name.clone());
                }
            }
            Payload::TurnCompleted { .. } => {
                if let Some(prev) = current.take() {
                    if !prev.user.is_empty() || !prev.assistant.is_empty() || !prev.tools.is_empty() {
                        turns.push(prev);
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(prev) = current.take() {
        if !prev.user.is_empty() || !prev.assistant.is_empty() || !prev.tools.is_empty() {
            turns.push(prev);
        }
    }
    if turns.is_empty() {
        return None;
    }

    let total_turns = turns.len();
    let mut blocks: Vec<String> = Vec::with_capacity(total_turns);
    for t in &turns {
        let mut block = format!("Turn {}:\n", t.number);
        if !t.user.is_empty() {
            block.push_str("User: ");
            block.push_str(&t.user);
            block.push('\n');
        }
        if !t.assistant.is_empty() {
            block.push_str("Assistant: ");
            block.push_str(&truncate_chars(&t.assistant, MAX_TURN_ASSISTANT_CHARS));
            block.push('\n');
        } else if !t.tools.is_empty() {
            block.push_str("Assistant tools used: ");
            block.push_str(&t.tools.join(", "));
            block.push('\n');
        }
        blocks.push(block);
    }

    let mut kept = Vec::new();
    let mut used = 0usize;
    for block in blocks.into_iter().rev() {
        let len = block.chars().count();
        if !kept.is_empty() && used + len > MAX_REWIND_CONTEXT_CHARS {
            break;
        }
        used += len;
        kept.push(block);
    }
    kept.reverse();
    let omitted = total_turns.saturating_sub(kept.len());

    let mut out = format!(
        "[Prior conversation context before rewind (retained through turn {total_turns}). Continue from this state when answering the user's next message.]\n"
    );
    if omitted > 0 {
        out.push_str(&format!("[{omitted} earlier turn(s) omitted for brevity.]\n"));
    }
    for block in kept {
        out.push_str(&block);
    }
    out.push_str("[End of restored conversation context]");
    Some(out)
}

fn slice_events_for_reset(
    events: &[AgentEvent],
    end_seq: u64,
    boundary: ResetBoundary,
) -> Result<(Vec<AgentEvent>, Vec<AgentEvent>)> {
    match boundary {
        ResetBoundary::AfterTurn => {
            let end = events
                .iter()
                .position(|e| e.seq == end_seq && e.subagent.is_none() && matches!(e.payload, Payload::TurnCompleted { .. }))
                .context("Choose a completed turn to reset to.")?;
            anyhow::ensure!(
                events[end + 1..]
                    .iter()
                    .any(|e| matches!(e.payload, Payload::UserMessage { .. } | Payload::TurnStarted { .. })),
                "This is already the last turn."
            );
            let future_prompts: std::collections::HashSet<u64> = events[end + 1..]
                .iter()
                .filter_map(|event| match &event.payload {
                    Payload::TurnStarted { prompt_seq, .. } => *prompt_seq,
                    _ => None,
                })
                .collect();
            anyhow::ensure!(
                !events[..=end].iter().any(|event| future_prompts.contains(&event.seq)),
                "This turn has a prompt queued for a later turn. Choose a turn without queued follow-ups."
            );
            Ok((events[..=end].to_vec(), events[end + 1..].to_vec()))
        }
        ResetBoundary::BeforeTurn => {
            let cut = events
                .iter()
                .position(|e| e.seq == end_seq && e.subagent.is_none())
                .context("Turn not found in this conversation.")?;
            if matches!(events[cut].payload, Payload::UserMessage { queued: true, .. }) {
                if let Some(started_idx) = events[cut + 1..].iter().position(|e| {
                    e.subagent.is_none()
                        && matches!(e.payload, Payload::TurnStarted { prompt_seq: Some(s), .. } if s == end_seq)
                }) {
                    let started_idx = cut + 1 + started_idx;
                    let mut retained = Vec::with_capacity(started_idx);
                    let mut dropped = Vec::with_capacity(events.len() - started_idx + 1);
                    for (idx, ev) in events.iter().enumerate() {
                        if idx == cut || idx >= started_idx {
                            dropped.push(ev.clone());
                        } else {
                            retained.push(ev.clone());
                        }
                    }
                    return Ok((retained, dropped));
                }
            }
            let retained: Vec<AgentEvent> = events.iter().filter(|e| e.seq < end_seq).cloned().collect();
            let dropped: Vec<AgentEvent> = events.iter().filter(|e| e.seq >= end_seq).cloned().collect();
            Ok((retained, dropped))
        }
    }
}

fn checkpoint_seq_for_boundary(events: &[AgentEvent], end_seq: u64, boundary: ResetBoundary) -> u64 {
    if boundary == ResetBoundary::AfterTurn {
        return end_seq;
    }
    let Some(pos) = events.iter().position(|e| e.seq == end_seq && e.subagent.is_none()) else {
        return end_seq;
    };
    match &events[pos].payload {
        Payload::UserMessage { queued: true, .. } => events[pos + 1..]
            .iter()
            .find(|e| {
                e.subagent.is_none()
                    && matches!(e.payload, Payload::TurnStarted { prompt_seq: Some(s), .. } if s == end_seq)
            })
            .map_or(end_seq, |e| e.seq),
        Payload::TurnStarted { prompt_seq: None, .. } => {
            for earlier in events[..pos].iter().rev().filter(|e| e.subagent.is_none()) {
                match earlier.payload {
                    Payload::UserMessage { queued: false, .. } => return earlier.seq,
                    Payload::TurnCompleted { .. } | Payload::TurnStarted { .. } => break,
                    _ => {}
                }
            }
            end_seq
        }
        _ => end_seq,
    }
}

struct ConversationRewindPlan {
    strategy: RewindStrategy,
    native: Option<String>,
    new_provider_id: Option<String>,
    rewind_context: Option<String>,
    source_path: Option<PathBuf>,
    source_text: Option<String>,
}

fn plan_conversation_rewind(
    entry: &index::SessionEntry,
    tab: &TabEntry,
    retained: &[AgentEvent],
    dropped: &[AgentEvent],
    new_provider_id: &str,
) -> Result<ConversationRewindPlan> {
    // Capture the original native transcript if one exists so Undo reset can restore it.
    let (source_path, source_text) = if matches!(tab.harness.as_str(), "claude" | "codex") {
        match native_path(entry, tab).and_then(|path| Ok((read(&path)?, path))) {
            Ok((text, path)) => (Some(path), Some(text)),
            Err(_) => (None, None),
        }
    } else {
        (None, None)
    };

    if !has_conversation_turns(retained) {
        return Ok(ConversationRewindPlan {
            strategy: RewindStrategy::FreshSession,
            native: None,
            new_provider_id: None,
            rewind_context: None,
            source_path,
            source_text,
        });
    }

    if matches!(tab.harness.as_str(), "claude" | "codex") {
        if let (Some(old_id), Some(src_text)) = (tab.provider_session_id.as_deref(), source_text.as_deref()) {
            let ra = anchor_for_retained(retained, dropped);
            let native = duplicate_for_reset(&tab.harness, src_text, old_id, new_provider_id, Some(&ra))
                .with_context(|| "Cannot reset to this turn because it is not present in the agent's native transcript.")?;
            return Ok(ConversationRewindPlan {
                strategy: RewindStrategy::NativeJsonl,
                native: Some(native),
                new_provider_id: Some(new_provider_id.to_string()),
                rewind_context: None,
                source_path,
                source_text,
            });
        }
    }

    Ok(ConversationRewindPlan {
        strategy: RewindStrategy::ContextHandoff,
        native: None,
        new_provider_id: None,
        rewind_context: build_rewind_context(retained),
        source_path,
        source_text,
    })
}

/// A copy of a tab's conversation that ends at the turn `end_seq`, for a fork
/// (PRO-379): the agent's own transcript under the id `provider`, and the app
/// log's events up to that turn. Read-only: [`write_forked_conversation`]
/// puts the transcript where the agent looks for it once the fork's
/// directory is known. Nothing of the source tab changes.
pub(crate) fn fork_conversation(entry: &index::SessionEntry, tab: &TabEntry, end_seq: u64, provider: &str) -> Result<(String, Vec<AgentEvent>)> {
    anyhow::ensure!(matches!(tab.harness.as_str(), "claude" | "codex") && !tab.by_hand() && !tab.is_terminal()
        && tab.follow.history.is_empty() && tab.follow.conversation.is_none(),
        "Forking from a turn is available for managed Claude Code and Codex CLI chats with a single conversation.");
    anyhow::ensure!(uuid::Uuid::parse_str(provider).is_ok(), "Invalid provider conversation id.");
    let events = log_events(&read(&store::log_path(&entry.id, &tab.id)?)?)?;
    let (end, answer) = anchor(&events, end_seq)?;
    let future_prompts: std::collections::HashSet<u64> = events[end + 1..].iter().filter_map(|event| match &event.payload {
        Payload::TurnStarted { prompt_seq, .. } => *prompt_seq,
        _ => None,
    }).collect();
    anyhow::ensure!(!events[..=end].iter().any(|event| future_prompts.contains(&event.seq)),
        "This turn has a prompt queued for a later turn. Choose a turn without queued follow-ups.");
    let source = read(&native_path(entry, tab)?)?;
    let parent = tab.provider_session_id.as_deref().context("This tab has no saved agent conversation yet.")?;
    let native = if tab.transport == index::AgentTransport::Pty {
        duplicate(&tab.harness, &source, parent, provider, Some(&answer))?
    } else {
        // Such a chat's log is written as the agent streams, with the time each event arrived here and not the one in
        // the agent's transcript. The turn is found as a reset finds it: by its answer, or by the prompt after it. With
        // no turn after it, the transcript is the conversation up to here, even where two turns gave the same answer.
        let later = events[end + 1..].iter().any(|event| event.subagent.is_none()
            && matches!(event.payload, Payload::UserMessage { .. } | Payload::TurnStarted { .. }));
        let cut = later.then(|| anchor_for_retained(&events[..=end], &events[end + 1..]));
        duplicate_for_reset(&tab.harness, &source, parent, provider, cut.as_ref())
            .context("This turn could not be found in the agent's own transcript. Nothing was copied.")?
    };
    Ok((native, events[..=end].to_vec()))
}

/// Write a [`fork_conversation`] transcript where the agent finds it from `cwd`.
pub(crate) fn write_forked_conversation(harness: &str, cwd: &str, provider: &str, native: &str) -> Result<()> {
    let path = destination(harness, cwd, provider)?;
    store::ensure_dir(path.parent().context("No transcript directory.")?.to_path_buf())?;
    store::write_atomic(&path, native.as_bytes())
}

/// Puts back the files a reset restored when the conversation commit fails.
struct RevertFiles<'a> {
    session_id: &'a str,
    tab_id: &'a str,
    applied: Option<&'a checkpoints::ResetApplied>,
}

impl Drop for RevertFiles<'_> {
    fn drop(&mut self) {
        if let Some(applied) = self.applied {
            if let Err(error) = checkpoints::revert_reset(self.session_id, self.tab_id, applied) {
                log::error!("put files back after a failed chat reset (kept in the reset backup checkpoint): {error:#}");
            }
        }
    }
}

impl SessionManager {
    /// Read-only dry-run preview of resetting a chat to `end_seq` at `boundary`.
    /// Flushes any pending async checkpoints first and tolerates this tab
    /// currently streaming so confirmation dialogs can show exact file diffs
    /// before interrupting the turn.
    pub fn preview_reset_chat(
        &self,
        session_id: &str,
        tab_id: &str,
        end_seq: u64,
        boundary: ResetBoundary,
    ) -> Result<ResetChatPreview> {
        self.flush_checkpoints();
        let entry = index::get(session_id)?;
        let tab = entry.tab(tab_id).context("Tab not found.")?.clone();
        ensure_resettable_tab(&tab)?;
        anyhow::ensure!(!entry.worktree_removed, "This workspace was removed.");
        let rt_arc = self.runtime(session_id, tab_id)?;
        let (is_running, current_log) = {
            let rt = rt_arc.lock().unwrap();
            (is_tab_running(&rt), rt.log_path.clone())
        };
        store::unsaved::save_log(&current_log)?;
        let current_text = read(&current_log)?;
        let current_events = log_events(&current_text)?;
        let (retained, dropped) = slice_events_for_reset(&current_events, end_seq, boundary)?;
        let probe_provider = uuid::Uuid::new_v4().to_string();
        let conv = plan_conversation_rewind(&entry, &tab, &retained, &dropped, &probe_provider)?;
        let checkpoint_seq = checkpoint_seq_for_boundary(&current_events, end_seq, boundary);
        let (can_revert_files, unavailable_reason, files, overlap, overlap_token) =
            match checkpoints::plan_reset_for_preview(session_id, tab_id, checkpoint_seq, boundary) {
                Ok(plan) => {
                    let token = (!plan.overlap.is_empty()).then(|| plan.token().to_string());
                    (true, None, plan.files, plan.overlap, token)
                }
                Err(error) => (false, Some(format!("{error:#}")), Vec::new(), Vec::new(), None),
            };
        Ok(ResetChatPreview {
            can_revert_files,
            unavailable_reason,
            files,
            overlap,
            overlap_token,
            is_running,
            rewind_strategy: conv.strategy,
        })
    }

    /// `end_seq=None` restores the one saved reset, with the files it replaced.
    /// `reset_files` also puts the checkout back to the end of the chosen turn
    /// (its saved checkpoint); a reset that would overwrite changes other than
    /// this chat's later turns is refused with [`OVERLAP`], the paths and a
    /// [`CONFIRM`] token. Only a request that passes that token as `confirm`,
    /// with nothing changed since, goes ahead.
    pub fn reset_chat(&self, session_id: &str, tab_id: &str, end_seq: Option<u64>, reset_files: bool, confirm: Option<&str>) -> Result<Option<String>> {
        self.reset_chat_with_boundary(session_id, tab_id, end_seq, ResetBoundary::AfterTurn, reset_files, confirm)
    }

    /// Reset a chat across any transport (`Pty`, `StructuredStdio`,
    /// `ExperimentalCodexStdio`) and any managed harness, cutting either
    /// `BeforeTurn` (`seq < end_seq`, reverting files to `turn.start` + `turn.index`)
    /// or `AfterTurn` (`seq <= end_seq`, reverting files to `turn.end` + `turn.end_index`).
    pub fn reset_chat_with_boundary(
        &self,
        session_id: &str,
        tab_id: &str,
        end_seq: Option<u64>,
        boundary: ResetBoundary,
        reset_files: bool,
        confirm: Option<&str>,
    ) -> Result<Option<String>> {
        let admitted = admission::lock_for(session_id, tab_id);
        admission::open(session_id, Some(tab_id))?;
        self.accepting_work()?;
        let fence = admission::fence(Kind::Refuse("This chat is being reset. Try again when reset finishes."), [Scope::Tab(session_id.into(), tab_id.into())]);
        drop(admitted);
        self.flush_checkpoints();
        let entry = index::get(session_id)?;
        let tab = entry.tab(tab_id).context("Tab not found.")?.clone();
        let undo_backup = tab.unknown.get("resetBackupId").and_then(Value::as_str).map(String::from);
        let undo_files = end_seq.is_none() && undo_backup.as_deref().is_some_and(|backup| checkpoints::reset_has_files(session_id, tab_id, backup));
        // Nothing starts in the checkout while its files go back.
        let _checkout = (reset_files && end_seq.is_some() || undo_files).then(|| {
            let root = checkpoints::workspace_root(&entry.cwd).unwrap_or_else(|_| entry.cwd.clone());
            admission::fence(Kind::Refuse(FILES_FENCE), [Scope::checkout(root)])
        });
        ensure_resettable_tab(&tab)?;
        anyhow::ensure!(!entry.worktree_removed, "This workspace was removed.");
        anyhow::ensure!(!self.sharing.lock().unwrap().sessions.contains_key(session_id), "Stop sharing this chat before resetting it.");
        let rt_arc = self.runtime(session_id, tab_id)?;
        let (was_running, current_log) = {
            let rt = rt_arc.lock().unwrap();
            anyhow::ensure!(
                !rt.stopping
                    && !rt.stop_in_flight
                    && rt.restart_claim.is_none()
                    && !rt.stdio_starting
                    && !rt.held_queue.keeps_runtime_busy()
                    && !matches!(&rt.engine, Engine::Cli(c) if c.awaiting_delivery.is_some() || c.resend_after_abort.is_some() || !c.held.is_empty()),
                "Wait for the agent and queued messages to finish before resetting this chat."
            );
            (is_tab_running(&rt), rt.log_path.clone())
        };
        if !was_running {
            anyhow::ensure!(self.background_work(session_id, tab_id).is_none(), "Stop the agent's background work before resetting this chat.");
        }
        store::unsaved::save_log(&current_log)?;
        let mut current_text = read(&current_log)?;
        let current_events = log_events(&current_text)?;
        let generation = uuid::Uuid::new_v4().to_string();
        let provider = uuid::Uuid::new_v4().to_string();
        let mut next = tab.clone();

        let (conv_plan, log, retained, checkpoint_seq) = if let Some(seq) = end_seq {
            let (retained, dropped) = slice_events_for_reset(&current_events, seq, boundary)?;
            let conv = plan_conversation_rewind(&entry, &tab, &retained, &dropped, &provider)?;
            let mut log = String::new();
            for event in &retained {
                log.push_str(&serde_json::to_string(event)?);
                log.push('\n');
            }
            let cp_seq = checkpoint_seq_for_boundary(&current_events, seq, boundary);
            (conv, log, retained, Some(cp_seq))
        } else {
            let backup = tab.unknown.get("resetBackupId").and_then(Value::as_str).context("There is no reset to undo.")?;
            let old: TabEntry = serde_json::from_str(&read(&saved_path(session_id, tab_id, backup, "tab.json")?)?)?;
            anyhow::ensure!(old.id == tab.id && old.harness == tab.harness, "This reset backup belongs to another tab or agent.");
            let log = read(&saved_path(session_id, tab_id, backup, "log.backup")?)?;
            let retained = log_events(&log)?;
            let provider_backup_path = saved_path(session_id, tab_id, backup, "provider.backup")?;
            let (native, new_provider_id, rewind_context, strategy) = if provider_backup_path.is_file() {
                let original = read(&provider_backup_path)?;
                match old.provider_session_id.as_deref() {
                    Some(old_id) if matches!(old.harness.as_str(), "claude" | "codex") => {
                        match duplicate_for_reset(&old.harness, &original, old_id, &provider, None) {
                            Ok(native) => (Some(native), Some(provider.clone()), None, RewindStrategy::NativeJsonl),
                            Err(_) => (None, None, build_rewind_context(&retained), RewindStrategy::ContextHandoff),
                        }
                    }
                    _ => (None, None, build_rewind_context(&retained), RewindStrategy::ContextHandoff),
                }
            } else if has_conversation_turns(&retained) {
                (None, None, build_rewind_context(&retained), RewindStrategy::ContextHandoff)
            } else {
                (None, None, None, RewindStrategy::FreshSession)
            };
            next.unknown.remove("resetBackupId");
            let conv = ConversationRewindPlan {
                strategy,
                native,
                new_provider_id,
                rewind_context,
                source_path: None,
                source_text: None,
            };
            (conv, log, retained, None)
        };

        let files = match (checkpoint_seq, undo_backup.as_deref()) {
            (Some(cp_seq), _) if reset_files => Some(if was_running {
                checkpoints::plan_reset_for_preview(session_id, tab_id, cp_seq, boundary)?
            } else {
                checkpoints::plan_reset_with_boundary(session_id, tab_id, cp_seq, boundary)?
            }),
            (None, Some(backup)) => checkpoints::plan_reset_undo(session_id, tab_id, backup)?,
            _ => None,
        };
        anyhow::ensure!(files.is_some() || !undo_files, "The files saved before the reset are unavailable. Nothing was undone.");
        if let Some(plan) = &files {
            if !checkpoints::confirm_overlap(plan, confirm) {
                bail!("{OVERLAP}{}. {} {CONFIRM}{}", serde_json::to_string(&plan.overlap)?,
                    if end_seq.is_some() { "Resetting files removes those changes too." } else { "Undoing the reset removes those changes too." },
                    plan.token());
            }
        }
        let turn = end_seq.map(|_| {
            retained
                .iter()
                .filter(|e| e.subagent.is_none() && matches!(e.payload, Payload::TurnCompleted { .. }))
                .count()
        });
        // Everything above is read-only. Stop any running/open agent cleanly
        // behind the admission fence before applying file or transcript changes.
        self.stop(session_id, tab_id)?;
        self.flush_checkpoints();
        // If the turn was actively running when confirmed, refresh the backup
        // log and re-plan file reset against the settled post-stop checkout.
        let final_files = if was_running {
            store::unsaved::save_log(&current_log)?;
            if let Ok(settled_text) = read(&current_log) {
                current_text = settled_text;
            }
            match (checkpoint_seq, undo_backup.as_deref()) {
                (Some(cp_seq), _) if reset_files => {
                    let post_plan = checkpoints::plan_reset_with_boundary(session_id, tab_id, cp_seq, boundary)?;
                    let prior_overlap = files.as_ref().map(|p| p.overlap.as_slice()).unwrap_or(&[]);
                    let confirmed_same_overlap = confirm.is_some() && post_plan.overlap.as_slice() == prior_overlap;
                    if !post_plan.overlap.is_empty() && !confirmed_same_overlap && !checkpoints::confirm_overlap(&post_plan, confirm) {
                        bail!("{OVERLAP}{}. Resetting files removes those changes too. {CONFIRM}{}",
                            serde_json::to_string(&post_plan.overlap)?,
                            post_plan.token());
                    }
                    Some(post_plan)
                }
                (None, Some(backup)) => checkpoints::plan_reset_undo(session_id, tab_id, backup)?,
                _ => None,
            }
        } else {
            files
        };
        // Files go back after the agent stopped and before the conversation
        // commit, which puts them back again if it fails.
        let applied = match &final_files {
            Some(plan) => Some(checkpoints::apply_reset(session_id, tab_id, plan, &generation)?),
            None => None,
        };
        let mut revert = RevertFiles { session_id, tab_id, applied: applied.as_ref() };
        let mut rt = rt_arc.lock().unwrap();
        if !was_running {
            if let (RewindStrategy::NativeJsonl, Some(src_path), Some(src_text)) =
                (conv_plan.strategy, conv_plan.source_path.as_deref(), conv_plan.source_text.as_deref())
            {
                anyhow::ensure!(read(src_path)? == src_text, "The native conversation changed during reset. Nothing was reset; try again.");
            }
            store::unsaved::save_log(&current_log)?;
            let settled = log_events(&read(&current_log)?)?;
            anyhow::ensure!(
                settled
                    .iter()
                    .filter(|e| e.seq > current_events.last().map_or(0, |e| e.seq))
                    .all(|e| matches!(e.payload, Payload::Status { .. } | Payload::SettingsChanged { .. } | Payload::TurnCheckpoint { .. })),
                "The chat changed during reset. Nothing was reset; try again."
            );
        }
        if let (Some(native), Some(new_id)) = (&conv_plan.native, &conv_plan.new_provider_id) {
            let dest = native_destination(&tab.harness, &entry.cwd, conv_plan.source_path.as_deref(), new_id)?;
            store::ensure_dir(dest.parent().context("No transcript directory.")?.to_path_buf())?;
            store::write_atomic(&dest, native.as_bytes())?;
        }
        let next_log = saved_path(session_id, tab_id, &generation, "jsonl")?;
        store::write_atomic(&next_log, log.as_bytes())?;
        if end_seq.is_some() {
            let mut backup = tab.clone();
            // Retain exactly one undo level, without recursively retaining a
            // previous backup through the saved tab metadata.
            backup.unknown.remove("resetBackupId");
            store::write_json(&saved_path(session_id, tab_id, &generation, "tab.json")?, &backup)?;
            if let Some(src_text) = &conv_plan.source_text {
                store::write_atomic(&saved_path(session_id, tab_id, &generation, "provider.backup")?, src_text.as_bytes())?;
            }
            store::write_atomic(&saved_path(session_id, tab_id, &generation, "log.backup")?, current_text.as_bytes())?;
            next.unknown.insert("resetBackupId".into(), generation.clone().into());
        }
        next.provider_session_id = conv_plan.new_provider_id;
        next.fork_from = None;
        next.continuation = None;
        next.context_used = None;
        next.context_max = None;
        next.status = TabStatus::Idle;
        next.parked = false;
        next.unknown.insert("resetLogId".into(), generation.clone().into());
        next.unknown.insert("resetSeq".into(), rt.seq.into());
        match conv_plan.rewind_context {
            Some(ctx) => { next.unknown.insert(REWIND_CONTEXT_KEY.into(), Value::String(ctx)); }
            None => { next.unknown.remove(REWIND_CONTEXT_KEY); }
        }
        // What the transcript's notice says: "Reset to turn N · M files restored".
        match turn { Some(turn) => { next.unknown.insert("resetTurn".into(), turn.into()); } None => { next.unknown.remove("resetTurn"); } }
        match (&applied, end_seq) {
            (Some(applied), Some(_)) => { next.unknown.insert("resetFilesRestored".into(), applied.paths.len().into()); }
            _ => { next.unknown.remove("resetFilesRestored"); }
        }
        next.modified = index::now();
        // One commit point for both histories. Failure leaves the original
        // pointers in place; any prepared files are harmless orphan backups.
        let committed = index::update_session(session_id, |session| {
            anyhow::ensure!(session.cwd == entry.cwd && !session.worktree_removed, "The workspace moved during reset. Try again.");
            let current = session.tab_mut(tab_id).context("The tab was closed during reset.")?;
            anyhow::ensure!(current.harness == tab.harness && current.transport == tab.transport && current.follow == tab.follow,
                "The tab changed during reset. Try again.");
            anyhow::ensure!(
                (was_running || current.provider_session_id == tab.provider_session_id)
                    && current.unknown.get("resetLogId") == tab.unknown.get("resetLogId"),
                "The conversation changed. Try again."
            );
            // Change only reset-owned fields: titles/settings may have been
            // edited in another window while the CLI was stopping.
            current.provider_session_id.clone_from(&next.provider_session_id);
            current.fork_from = None;
            current.continuation = None;
            current.context_used = None;
            current.context_max = None;
            current.status = TabStatus::Idle;
            current.parked = false;
            current.modified.clone_from(&next.modified);
            for key in ["resetLogId", "resetBackupId", "resetSeq", "resetTurn", "resetFilesRestored", REWIND_CONTEXT_KEY] {
                if let Some(value) = next.unknown.get(key) { current.unknown.insert(key.into(), value.clone()); }
                else { current.unknown.remove(key); }
            }
            for key in ["lastMessageAt", "hasMessages"] { current.unknown.remove(key); }
            next = current.clone();
            Ok(session.clone())
        })?;
        revert.applied = None;
        // The turns cut off (or, on Undo, brought back) are no longer this
        // chat's own when a later reset plans its files.
        let live: std::collections::HashSet<u64> = retained.iter().map(|event| event.seq).collect();
        if let Err(error) = checkpoints::sync_live_turns(session_id, tab_id, &live) {
            log::warn!("[{session_id}/{tab_id}] could not mark the turns a reset cut off: {error:#}");
        }
        rt.log_path = next_log;
        rt.history_reconciled = false;
        // The new log is a copy cut at an earlier turn (or the pre-reset one
        // on undo). Its last held_queue snapshot can predate deliveries and
        // edits; restore after a restart must not bring those items back.
        if held::Queue::replay(&retained) != rt.held_queue {
            let queue = rt.held_queue.clone();
            if let Err(error) = self.save_held(&mut rt, queue) {
                log::warn!("persist held queue after chat reset: {error:#}");
            }
        }
        rt.left_at = None;
        rt.message_times.clear();
        rt.live_text.clear();
        rt.recovery = None;
        rt.prepared_baseline = None;
        rt.last_settings_report = None;
        rt.compaction = compaction::Admission::default();
        if let Err(error) = store::message_activity::replaced(session_id, tab_id, &retained) {
            log::warn!("Refresh message activity after chat reset: {error:#}");
        }
        self.announce_tab(&rt);
        self.sink.emit("tab_history_reset", &serde_json::json!({"sessionId":session_id,"tabId":tab_id,"generation":generation}));
        // Start PTY CLI while the fence still excludes sends. StructuredStdio
        // and ExperimentalCodexStdio sessions start lazily on the next prompt
        // with the updated `provider_session_id` (resumed or fresh).
        let warning = if next.transport == index::AgentTransport::Pty && pty_first(&next.harness).is_some() {
            self.start_cli(&mut rt, &rt_arc, &committed, &next, false).err().map(|error| {
                let detail = recovery::detail(&format!("{error:#}")).unwrap_or_else(|| "The CLI could not start.".into());
                format!("Chat reset, but the agent could not restart: {detail} Send a message to retry.")
            })
        } else {
            None
        };
        drop(rt);
        drop(fence);
        Ok(warning)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manager() -> SessionManager {
        SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(1024)), Arc::new(crate::sink::NoObserver),
            Arc::new(Host::new()), Arc::new(pty::Terminals::new()), Arc::new(Default::default()),
            Arc::new(Default::default()), crate::hooks::prepare_control().unwrap())
    }

    #[test]
    fn the_start_closes_open_turns_but_not_of_chats_handed_over_or_taken_up() {
        let _home = store::temp_home();
        let cwd = store::root().unwrap().join("checkout");
        std::fs::create_dir(&cwd).unwrap();
        let cwd = crate::paths::canonicalize(&cwd).unwrap();
        for args in [&["init", "-q", "-b", "main"][..], &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "Initial"]] {
            crate::git::run(&cwd, args).unwrap();
        }
        let chats = ["left", "handed-over", "taken-up"].map(|id| serde_json::from_value::<index::SessionEntry>(json!({"id":id, "projectPath":cwd,"cwd":cwd,"title":id, "created":"now", "modified":"now", "tabs":[{"id":format!("{id}-tab"),"harness":"claude","created":"now"}]})).unwrap());
        index::save(&chats).unwrap();
        for chat in &chats {
            let mut event: Payload = serde_json::from_value(json!({"type":"user_message","text":"Go","images":[],"queued":false})).unwrap();
            crate::checkpoints::observe(&chat.id, &chat.tabs[0].id, 1, &mut event).unwrap();
        }
        let said = |id: &str| crate::checkpoints::get(id, &format!("{id}-tab"), 1).unwrap().and_then(|turn| turn.unavailable_reason);
        let kept = HashSet::from([("handed-over".to_string(), "handed-over-tab".to_string())]);
        let started = crate::checkpoints::runtime_starts(kept.clone());
        let m = manager();
        let waiting = m.close_orphaned_turns_once(started, &kept, &HashSet::from(["taken-up".to_string()]), None).unwrap();
        assert_eq!(waiting.iter().map(|(session, _)| session.as_str()).collect::<Vec<_>>(), ["taken-up"]);
        assert!(said("left").is_some_and(|reason| reason.contains("couldn't be saved when it ended")));
        assert_eq!((said("handed-over"), said("taken-up")), (None, None));
        // Its automation did not take it up after all.
        assert!(m.close_orphaned_turns_once(started, &kept, &HashSet::new(), Some(waiting)).unwrap().is_empty());
        assert!(said("taken-up").is_some());
        assert_eq!(said("handed-over"), None);
    }

    #[test]
    fn reset_switches_both_histories_and_undo_survives_runtime_restart() {
        let _home = store::temp_home();
        // A harmless stand-in accepts --resume but never calls a provider.
        let program = store::root().unwrap().join("claude");
        std::fs::write(&program, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let _program = claude::pty::claude_program_for_tests(program);
        let cwd = store::root().unwrap().join("checkout");
        std::fs::create_dir(&cwd).unwrap();
        let provider = "32610000-0000-4000-8000-000000000001";
        let entry: index::SessionEntry = serde_json::from_value(json!({"id":"reset-s", "projectPath":cwd,"cwd":cwd,"title":"Reset", "created":"now", "modified":"now", "tabs":[{"id":"reset-t","harness":"claude","providerSessionId":provider,"created":"now"}]})).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        let native = native_path(&entry, &entry.tabs[0]).unwrap();
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        let fixture = include_str!("harness/fixtures/claude-reset.jsonl");
        std::fs::write(&native, fixture).unwrap();
        let log = store::log_path("reset-s", "reset-t").unwrap();
        for (seq, payload) in [
            (1, json!({"type":"turn_started"})),
            (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"})),
            (3, json!({"type":"turn_completed","status":"ok"})),
            (4, json!({"type":"user_message","text":"LATER_RESET_SECRET","images":[],"queued":false})),
            (5, json!({"type":"turn_completed","status":"ok"})),
        ] {
            store::append_line(&log, &json!({"id":format!("e{seq}"),"sessionId":"reset-s","tabId":"reset-t","harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
        }
        let m = manager();
        // File restore outside Git leaves process, index, and both log files untouched.
        let before = read(&log).unwrap();
        assert!(m.reset_chat("reset-s", "reset-t", Some(3), true, None).is_err());
        assert_eq!(store::log_path("reset-s", "reset-t").unwrap(), log);
        assert_eq!(read(&log).unwrap(), before);
        assert_eq!(index::get("reset-s").unwrap().tabs[0].provider_session_id.as_deref(), Some(provider));
        // Unknown future JSONL record types are tolerated during reset duplication.
        std::fs::write(&native, format!("{fixture}\n{{\"type\":\"future\",\"sessionId\":\"{provider}\"}}\n")).unwrap();
        m.reset_chat("reset-s", "reset-t", Some(3), false, None).unwrap();
        let new_log = store::log_path("reset-s", "reset-t").unwrap();
        assert_ne!(new_log, log);
        assert!(!read(&new_log).unwrap().contains("LATER_RESET_SECRET"));
        assert!(read(&native).unwrap().contains("\"type\":\"future\""));
        let reset_entry = index::get("reset-s").unwrap();
        assert!(!read(&native_path(&reset_entry, &reset_entry.tabs[0]).unwrap()).unwrap().contains("LATER_RESET_SECRET"));
        assert!(!read(&native_path(&reset_entry, &reset_entry.tabs[0]).unwrap()).unwrap().contains("\"type\":\"future\""));
        m.stop("reset-s", "reset-t").unwrap();
        m.closing();
        m.terminals.kill_all();
        let restarted = manager();
        restarted.reset_chat("reset-s", "reset-t", None, false, None).unwrap();
        let restored = index::get("reset-s").unwrap();
        assert!(!restored.tabs[0].unknown.contains_key("resetBackupId"));
        assert!(read(&store::log_path("reset-s", "reset-t").unwrap()).unwrap().contains("LATER_RESET_SECRET"));
        assert!(read(&native_path(&restored, &restored.tabs[0]).unwrap()).unwrap().contains("LATER_RESET_SECRET"));
        restarted.closing();
        restarted.terminals.kill_all();
    }

    /// PRO-379: a fork from a turn copies the conversation up to that turn,
    /// under a new id, and leaves the source as it was.
    #[test]
    fn a_fork_from_a_turn_copies_the_conversation_up_to_it_and_nothing_later() {
        let _home = store::temp_home();
        let cwd = store::root().unwrap().join("checkout");
        std::fs::create_dir(&cwd).unwrap();
        let provider = "32610000-0000-4000-8000-000000000001";
        let entry: index::SessionEntry = serde_json::from_value(json!({"id":"fork-s", "projectPath":cwd,"cwd":cwd,"title":"Fork", "created":"now", "modified":"now", "tabs":[{"id":"fork-t","harness":"claude","providerSessionId":provider,"created":"now"}]})).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        let native = native_path(&entry, &entry.tabs[0]).unwrap();
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        let fixture = include_str!("harness/fixtures/claude-reset.jsonl");
        std::fs::write(&native, fixture).unwrap();
        let log = store::log_path("fork-s", "fork-t").unwrap();
        for (seq, payload) in [
            (1, json!({"type":"turn_started"})),
            (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"})),
            (3, json!({"type":"turn_completed","status":"ok"})),
            (4, json!({"type":"user_message","text":"LATER_RESET_SECRET","images":[],"queued":false})),
            (5, json!({"type":"turn_completed","status":"ok"})),
        ] {
            store::append_line(&log, &json!({"id":format!("e{seq}"),"sessionId":"fork-s","tabId":"fork-t","harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
        }
        let before = read(&log).unwrap();
        let fork = "32610000-0000-4000-8000-000000000003";
        // Only a turn that finished well is a place to fork from.
        assert!(fork_conversation(&entry, &entry.tabs[0], 2, fork).is_err());
        let (copy, events) = fork_conversation(&entry, &entry.tabs[0], 3, fork).unwrap();
        assert_eq!(events.iter().map(|event| event.seq).collect::<Vec<_>>(), [1, 2, 3]);
        assert!(!copy.contains("LATER_RESET_SECRET") && !copy.contains(provider) && copy.contains(fork));
        let elsewhere = store::root().unwrap().join("fork-worktree");
        write_forked_conversation("claude", elsewhere.to_str().unwrap(), fork, &copy).unwrap();
        assert_eq!(read(&destination("claude", elsewhere.to_str().unwrap(), fork).unwrap()).unwrap(), copy);
        // The source keeps everything.
        assert_eq!(read(&log).unwrap(), before);
        assert_eq!(read(&native).unwrap(), fixture);
    }

    /// PRO-261: "Also reset files" puts the checkout back to the end of the
    /// chosen turn's checkpoint, and Undo puts the later files back.
    #[test]
    fn reset_with_files_matches_the_end_checkpoint_and_undo_restores_them() {
        let _home = store::temp_home();
        let program = store::root().unwrap().join("claude");
        std::fs::write(&program, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let _program = claude::pty::claude_program_for_tests(program);
        let cwd = store::root().unwrap().join("checkout");
        std::fs::create_dir(&cwd).unwrap();
        let cwd = crate::paths::canonicalize(&cwd).unwrap();
        for args in [&["init", "-q", "-b", "main"][..], &["config", "user.email", "test@example.com"], &["config", "user.name", "Test"]] {
            crate::git::run(&cwd, args).unwrap();
        }
        std::fs::write(cwd.join("a.txt"), "initial\n").unwrap();
        crate::git::run(&cwd, &["add", "."]).unwrap();
        crate::git::run(&cwd, &["commit", "-qm", "Initial"]).unwrap();
        let provider = "32610000-0000-4000-8000-000000000001";
        let (s, t) = ("reset-files-s", "reset-files-t");
        let entry: index::SessionEntry = serde_json::from_value(json!({"id":s, "projectPath":cwd,"cwd":cwd,"title":"Reset", "created":"now", "modified":"now", "tabs":[{"id":t,"harness":"claude","providerSessionId":provider,"created":"now"}]})).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        let native = native_path(&entry, &entry.tabs[0]).unwrap();
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::write(&native, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();
        let log = store::log_path(s, t).unwrap();
        for (seq, payload, write) in [
            (1, json!({"type":"turn_started"}), None),
            (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"}), Some("first\n")),
            (3, json!({"type":"turn_completed","status":"ok"}), None),
            (4, json!({"type":"user_message","text":"LATER","images":[],"queued":false}), Some("later\n")),
            (5, json!({"type":"turn_completed","status":"ok"}), None),
        ] {
            let mut event: Payload = serde_json::from_value(payload.clone()).unwrap();
            crate::checkpoints::observe(s, t, seq, &mut event).unwrap();
            if let Some(text) = write { std::fs::write(cwd.join("a.txt"), text).unwrap(); }
            store::append_line(&log, &json!({"id":format!("e{seq}"),"sessionId":s,"tabId":t,"harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
        }
        let end = crate::checkpoints::get(s, t, 1).unwrap().unwrap();
        assert_eq!(std::fs::read_to_string(cwd.join("a.txt")).unwrap(), "later\n");
        let m = manager();
        // A file made by hand overlaps: the refusal lists it with a token, and only that token goes ahead.
        std::fs::write(cwd.join("c.txt"), "by hand\n").unwrap();
        let refused = m.reset_chat(s, t, Some(3), true, None).unwrap_err().to_string();
        assert!(refused.starts_with(OVERLAP) && refused.contains(r#"["c.txt"]"#), "{refused}");
        let token = refused.rsplit_once(CONFIRM).expect("the refusal carries its token").1.to_string();
        let again = m.reset_chat(s, t, Some(3), true, None).unwrap_err().to_string();
        assert!(again.starts_with(OVERLAP), "asking again without the token is refused again, as after a Cancel: {again}");
        assert!(m.reset_chat(s, t, Some(3), true, Some("reset:stale")).is_err(), "another plan's token does not confirm");
        assert_eq!(std::fs::read_to_string(cwd.join("c.txt")).unwrap(), "by hand\n");
        m.reset_chat(s, t, Some(3), true, Some(&token)).unwrap();
        assert!(!cwd.join("c.txt").exists());
        assert_eq!(std::fs::read_to_string(cwd.join("a.txt")).unwrap(), "first\n");
        let first_end = crate::git::run(&cwd, &["rev-parse", &crate::git::checkpoints::reference(s, &format!("{t}-1"), "end").unwrap()]).unwrap();
        assert_eq!(crate::git::snapshot_tree(&cwd).unwrap(), first_end.trim(), "the worktree matches turn 1's end checkpoint");
        assert_eq!(end.files.len(), 1);
        let reset = index::get(s).unwrap();
        assert_eq!(reset.tabs[0].unknown.get("resetTurn"), Some(&json!(1)));
        assert_eq!(reset.tabs[0].unknown.get("resetFilesRestored"), Some(&json!(2)), "a.txt and the confirmed c.txt");
        m.stop(s, t).unwrap();
        m.closing();
        m.terminals.kill_all();
        let restarted = manager();
        restarted.reset_chat(s, t, None, false, None).unwrap();
        assert_eq!(std::fs::read_to_string(cwd.join("a.txt")).unwrap(), "later\n");
        assert_eq!(std::fs::read_to_string(cwd.join("c.txt")).unwrap(), "by hand\n", "Undo puts the confirmed hand edit back too");
        let undone = index::get(s).unwrap();
        assert!(!undone.tabs[0].unknown.contains_key("resetFilesRestored"));
        assert!(!undone.tabs[0].unknown.contains_key("resetBackupId"));
        restarted.closing();
        restarted.terminals.kill_all();
    }

    /// The cut log can end on a held_queue snapshot older than the live
    /// queue. Reset must not let a restart bring a delivered item back, and
    /// must not race a held delivery that is about to start.
    #[test]
    fn reset_keeps_the_live_held_queue_and_waits_for_its_delivery() {
        let _home = store::temp_home();
        let program = store::root().unwrap().join("claude");
        std::fs::write(&program, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let _program = claude::pty::claude_program_for_tests(program);
        let cwd = store::root().unwrap().join("checkout");
        std::fs::create_dir(&cwd).unwrap();
        // The fixture's conversation: reset refuses a transcript of another one.
        let provider = "32610000-0000-4000-8000-000000000001";
        let entry: index::SessionEntry = serde_json::from_value(json!({"id":"reset-held-s", "projectPath":cwd,"cwd":cwd,"title":"Reset", "created":"now", "modified":"now", "tabs":[{"id":"reset-held-t","harness":"claude","providerSessionId":provider,"created":"now"}]})).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        let native = native_path(&entry, &entry.tabs[0]).unwrap();
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::write(&native, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();
        let log = store::log_path("reset-held-s", "reset-held-t").unwrap();
        let held = |items: serde_json::Value, paused: bool| json!({"type":"held_queue","queue":{"items":items,"paused":paused}});
        for (seq, payload) in [
            (1, json!({"type":"turn_started"})),
            // The answer reset anchors the cut to in the agent's transcript.
            (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"})),
            (3, held(json!([{"id":"h1","text":"HELD_BEFORE_RESET","images":[]}]), true)),
            (4, json!({"type":"turn_completed","status":"ok"})),
            (5, held(json!([]), false)),
            (6, json!({"type":"user_message","text":"LATER","images":[],"queued":false})),
            (7, json!({"type":"turn_completed","status":"ok"})),
        ] {
            store::append_line(&log, &json!({"id":format!("e{seq}"),"sessionId":"reset-held-s","tabId":"reset-held-t","harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
        }
        let m = manager();
        let rt = m.runtime("reset-held-s", "reset-held-t").unwrap();
        assert!(rt.lock().unwrap().held_queue.items.is_empty());
        rt.lock().unwrap().held_queue = held::Queue { items: vec![held::Item { id: "h2".into(), text: "CLAIMED".into(), images: Vec::new(), files: Vec::new(), replaces: None, by_person: false }], sending: Some("h2".into()), ..Default::default() };
        let error = m.reset_chat("reset-held-s", "reset-held-t", Some(4), false, None).unwrap_err();
        assert!(error.to_string().contains("queued messages"), "{error:#}");
        assert_eq!(store::log_path("reset-held-s", "reset-held-t").unwrap(), log);
        rt.lock().unwrap().held_queue = held::Queue::default();
        m.reset_chat("reset-held-s", "reset-held-t", Some(4), false, None).unwrap();
        let new_log = store::log_path("reset-held-s", "reset-held-t").unwrap();
        assert_ne!(new_log, log);
        assert!(held::Queue::restore(&new_log).unwrap().items.is_empty());
        m.stop("reset-held-s", "reset-held-t").unwrap();
        m.closing();
        m.terminals.kill_all();
    }

    fn init_git_checkout(name: &str) -> PathBuf {
        let cwd = store::root().unwrap().join(name);
        std::fs::create_dir_all(&cwd).unwrap();
        let cwd = crate::paths::canonicalize(&cwd).unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["config", "core.autocrlf", "false"],
            &["config", "user.email", "test@example.com"],
            &["config", "user.name", "Test"],
        ] {
            crate::git::run(&cwd, args).unwrap();
        }
        std::fs::write(cwd.join("a.txt"), "initial\n").unwrap();
        crate::git::run(&cwd, &["add", "."]).unwrap();
        crate::git::run(&cwd, &["commit", "-qm", "Initial"]).unwrap();
        cwd
    }

    #[test]
    fn preview_reset_chat_reports_before_turn_diffs_empty_no_op_and_camel_case_contract() {
        let _home = store::temp_home();
        let cwd = init_git_checkout("preview-checkout");
        let provider = "32610000-0000-4000-8000-000000000001";
        let (s, t) = ("preview-s", "preview-t");
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": s, "projectPath": cwd, "cwd": cwd, "title": "Preview",
            "created": "now", "modified": "now",
            "tabs": [{"id": t, "harness": "claude", "transport": "structuredStdio", "providerSessionId": provider, "created": "now"}]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        let native = native_path(&entry, &entry.tabs[0]).unwrap();
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::write(&native, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();
        let log = store::log_path(s, t).unwrap();
        // Turn 1 modifies a.txt and creates new.txt. Turn 2 makes no file changes.
        for (seq, payload, action) in [
            (1, json!({"type":"user_message","text":"Turn 1","images":[],"queued":false}), None),
            (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"}), Some(("a.txt", "initial\nadded line\n"))),
            (3, json!({"type":"status","text":"ok"}), Some(("new.txt", "hello\n"))),
            (4, json!({"type":"turn_completed","status":"ok"}), None),
            (5, json!({"type":"user_message","text":"LATER_RESET_SECRET","images":[],"queued":false}), None),
            (6, json!({"type":"assistant_text","text":"No code changes"}), None),
            (7, json!({"type":"turn_completed","status":"ok"}), None),
        ] {
            let mut ev: Payload = serde_json::from_value(payload.clone()).unwrap();
            crate::checkpoints::observe(s, t, seq, &mut ev).unwrap();
            if let Some((file, text)) = action {
                std::fs::write(cwd.join(file), text).unwrap();
            }
            store::append_line(&log, &json!({"id":format!("e{seq}"),"sessionId":s,"tabId":t,"harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
        }
        let m = manager();
        // BeforeTurn on Turn 2: no code changes -> empty files list, NativeJsonl strategy.
        let p2 = m.preview_reset_chat(s, t, 5, ResetBoundary::BeforeTurn).unwrap();
        assert!(p2.can_revert_files);
        assert_eq!(p2.unavailable_reason, None);
        assert!(p2.files.is_empty());
        assert!(p2.overlap.is_empty());
        assert_eq!(p2.overlap_token, None);
        assert!(!p2.is_running);
        assert_eq!(p2.rewind_strategy, RewindStrategy::NativeJsonl);

        // BeforeTurn on Turn 1: new.txt -> deleted, a.txt -> modified, FreshSession strategy.
        let p1 = m.preview_reset_chat(s, t, 1, ResetBoundary::BeforeTurn).unwrap();
        assert!(p1.can_revert_files);
        assert_eq!(p1.rewind_strategy, RewindStrategy::FreshSession);
        let created = p1.files.iter().find(|f| f.path == "new.txt").expect("new.txt in preview");
        assert_eq!(created.status, crate::git::ChangeStatus::Deleted);
        assert_eq!(created.deletions, 1);
        let modified = p1.files.iter().find(|f| f.path == "a.txt").expect("a.txt in preview");
        assert_eq!(modified.status, crate::git::ChangeStatus::Modified);
        assert_eq!(modified.deletions, 1);

        // Verify exact camelCase wire shape.
        let wire = serde_json::to_value(&p1).unwrap();
        assert!(wire.get("canRevertFiles").is_some());
        assert!(wire.get("unavailableReason").is_some());
        assert!(wire.get("overlapToken").is_some());
        assert!(wire.get("isRunning").is_some());
        assert_eq!(wire["rewindStrategy"], "freshSession");

        // Preview succeeds while the tab is actively running and reports isRunning: true.
        let rt = m.runtime(s, t).unwrap();
        {
            let mut g = rt.lock().unwrap();
            g.turn_open = true;
            g.status = TabStatus::InProgress;
        }
        let live = m.preview_reset_chat(s, t, 1, ResetBoundary::BeforeTurn).unwrap();
        assert!(live.is_running);
        assert!(live.can_revert_files);
        m.closing();
        m.terminals.kill_all();
    }

    #[test]
    fn structured_stdio_resets_across_claude_codex_acp_and_pi_with_turn_one_and_undo() {
        let _home = store::temp_home();
        let m = manager();

        // 1. Claude StructuredStdio: BeforeTurn on Turn 1 -> empty log, FreshSession, files reverted, Undo restores all.
        let claude_cwd = init_git_checkout("structured-claude");
        let claude_provider = "32610000-0000-4000-8000-000000000001";
        let (cs, ct) = ("sc-s", "sc-t");
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": cs, "projectPath": claude_cwd, "cwd": claude_cwd, "title": "Claude Stdio",
            "created": "now", "modified": "now",
            "tabs": [{"id": ct, "harness": "claude", "transport": "structuredStdio", "providerSessionId": claude_provider, "created": "now"}]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        let native = native_path(&entry, &entry.tabs[0]).unwrap();
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::write(&native, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();
        let log = store::log_path(cs, ct).unwrap();
        for (seq, payload, write) in [
            (1, json!({"type":"user_message","text":"Create file","images":[],"queued":false}), Some(("created.txt", "from turn 1\n"))),
            (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"}), None),
            (3, json!({"type":"turn_completed","status":"ok"}), None),
        ] {
            let mut ev: Payload = serde_json::from_value(payload.clone()).unwrap();
            crate::checkpoints::observe(cs, ct, seq, &mut ev).unwrap();
            if let Some((f, body)) = write {
                std::fs::write(claude_cwd.join(f), body).unwrap();
            }
            store::append_line(&log, &json!({"id":format!("e{seq}"),"sessionId":cs,"tabId":ct,"harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
        }
        m.reset_chat_with_boundary(cs, ct, Some(1), ResetBoundary::BeforeTurn, true, None).unwrap();
        assert!(!claude_cwd.join("created.txt").exists());
        let after_t1 = index::get(cs).unwrap();
        assert_eq!(after_t1.tabs[0].provider_session_id, None, "BeforeTurn Turn 1 clears provider_session_id for a fresh session");
        assert!(read(&store::log_path(cs, ct).unwrap()).unwrap().trim().is_empty());
        assert!(!after_t1.tabs[0].unknown.contains_key(REWIND_CONTEXT_KEY));
        // Undo reset restores Turn 1 transcript, native JSONL, and created.txt.
        m.reset_chat_with_boundary(cs, ct, None, ResetBoundary::AfterTurn, false, None).unwrap();
        assert_eq!(std::fs::read_to_string(claude_cwd.join("created.txt")).unwrap(), "from turn 1\n");
        let undone = index::get(cs).unwrap();
        assert!(undone.tabs[0].provider_session_id.is_some());
        assert!(read(&store::log_path(cs, ct).unwrap()).unwrap().contains("FIRST_RESET_MARKER"));

        // 2. Codex StructuredStdio (fallback to ContextHandoff when rollout is absent), ACP (gemini, opencode), and Pi RPC.
        for (harness, sid, tid) in [
            ("codex", "sd-codex-s", "sd-codex-t"),
            ("gemini", "sd-gem-s", "sd-gem-t"),
            ("opencode", "sd-oc-s", "sd-oc-t"),
            ("pi", "sd-pi-s", "sd-pi-t"),
        ] {
            let cwd = init_git_checkout(&format!("checkout-{harness}"));
            let mut sessions = index::load().unwrap();
            let s_entry: index::SessionEntry = serde_json::from_value(json!({
                "id": sid, "projectPath": cwd, "cwd": cwd, "title": harness,
                "created": "now", "modified": "now",
                "tabs": [{"id": tid, "harness": harness, "transport": "structuredStdio", "providerSessionId": "old-provider-id", "created": "now"}]
            })).unwrap();
            sessions.push(s_entry);
            index::save(&sessions).unwrap();
            let slog = store::log_path(sid, tid).unwrap();
            for (seq, payload, write) in [
                (1, json!({"type":"user_message","text":"Keep turn one","images":[],"queued":false}), Some(("a.txt", "turn1\n"))),
                (2, json!({"type":"assistant_text","text":"Turn one done"}), None),
                (3, json!({"type":"turn_completed","status":"ok"}), None),
                (4, json!({"type":"user_message","text":"Drop turn two","images":[],"queued":false}), Some(("drop.txt", "turn2\n"))),
                (5, json!({"type":"assistant_text","text":"Turn two done"}), None),
                (6, json!({"type":"turn_completed","status":"ok"}), None),
            ] {
                let mut ev: Payload = serde_json::from_value(payload.clone()).unwrap();
                crate::checkpoints::observe(sid, tid, seq, &mut ev).unwrap();
                if let Some((f, body)) = write {
                    std::fs::write(cwd.join(f), body).unwrap();
                }
                store::append_line(&slog, &json!({"id":format!("e{seq}"),"sessionId":sid,"tabId":tid,"harness":harness,"seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
            }
            let preview = m.preview_reset_chat(sid, tid, 4, ResetBoundary::BeforeTurn).unwrap();
            assert_eq!(preview.rewind_strategy, RewindStrategy::ContextHandoff, "{harness}");
            assert!(preview.can_revert_files, "{harness}");
            assert_eq!(preview.files.len(), 1, "{harness}");
            assert_eq!(preview.files[0].path, "drop.txt");
            assert_eq!(preview.files[0].status, crate::git::ChangeStatus::Deleted);

            m.reset_chat_with_boundary(sid, tid, Some(4), ResetBoundary::BeforeTurn, true, None).unwrap();
            assert!(!cwd.join("drop.txt").exists(), "{harness} should delete drop.txt");
            assert_eq!(std::fs::read_to_string(cwd.join("a.txt")).unwrap(), "turn1\n", "{harness} should keep turn 1 edit");
            let updated = index::get(sid).unwrap();
            assert_eq!(updated.tabs[0].provider_session_id, None, "{harness} clears provider_session_id");
            let ctx = updated.tabs[0].unknown.get(REWIND_CONTEXT_KEY).and_then(Value::as_str).expect("bounded rewindContext attached");
            assert!(ctx.contains("Keep turn one") && ctx.contains("Turn one done") && !ctx.contains("Drop turn two"), "{harness}: {ctx}");
            let new_log_text = read(&store::log_path(sid, tid).unwrap()).unwrap();
            assert!(new_log_text.contains("Keep turn one") && !new_log_text.contains("Drop turn two"), "{harness}");

            // Undo reset restores Turn 2 transcript and drop.txt.
            m.reset_chat_with_boundary(sid, tid, None, ResetBoundary::AfterTurn, false, None).unwrap();
            assert_eq!(std::fs::read_to_string(cwd.join("drop.txt")).unwrap(), "turn2\n", "{harness} undo restores drop.txt");
            assert!(read(&store::log_path(sid, tid).unwrap()).unwrap().contains("Drop turn two"), "{harness}");
        }

        m.closing();
        m.terminals.kill_all();
    }

    #[test]
    fn reset_chat_auto_stops_running_turn_and_reverts_live_files() {
        let _home = store::temp_home();
        let cwd = init_git_checkout("running-reset");
        let (s, t) = ("run-s", "run-t");
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": s, "projectPath": cwd, "cwd": cwd, "title": "Running",
            "created": "now", "modified": "now",
            "tabs": [{"id": t, "harness": "opencode", "transport": "structuredStdio", "status": "in_progress", "created": "now"}]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        let log = store::log_path(s, t).unwrap();
        let mut p1: Payload = serde_json::from_value(json!({"type":"user_message","text":"Start work","images":[],"queued":false})).unwrap();
        crate::checkpoints::observe(s, t, 1, &mut p1).unwrap();
        store::append_line(&log, &json!({"id":"e1","sessionId":s,"tabId":t,"harness":"opencode","seq":1,"ts":"2026-11-07T10:56:21.941Z","payload":{"type":"user_message","text":"Start work","images":[],"queued":false}}).to_string()).unwrap();
        std::fs::write(cwd.join("partial.txt"), "half written\n").unwrap();

        let m = manager();
        let rt = m.runtime(s, t).unwrap();
        {
            let mut g = rt.lock().unwrap();
            g.turn_open = true;
            g.status = TabStatus::InProgress;
        }
        // Resetting while the turn is running cleanly stops it and reverts partial.txt.
        m.reset_chat_with_boundary(s, t, Some(1), ResetBoundary::BeforeTurn, true, None).unwrap();
        assert!(!cwd.join("partial.txt").exists());
        assert!(!rt.lock().unwrap().turn_open);
        assert_eq!(index::get(s).unwrap().tabs[0].status, TabStatus::Idle);
        assert!(read(&store::log_path(s, t).unwrap()).unwrap().trim().is_empty());
        m.closing();
        m.terminals.kill_all();
    }

    #[test]
    fn structured_stdio_reset_refuses_turn_absent_from_native_transcript() {
        let _home = store::temp_home();
        let cwd = init_git_checkout("broken-fork-reset");
        let provider = "32610000-0000-4000-8000-000000000099";
        let (s, t) = ("bf-s", "bf-t");
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": s, "projectPath": cwd, "cwd": cwd, "title": "Broken Fork",
            "created": "now", "modified": "now",
            "tabs": [{"id": t, "harness": "claude", "transport": "structuredStdio", "providerSessionId": provider, "created": "now"}]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();

        // Native transcript only has startup + turn 2 (missing copied parent turn 1).
        let native = native_path(&entry, &entry.tabs[0]).unwrap();
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        let native_body = format!(
            concat!(
                "{{\"type\":\"system\",\"subtype\":\"hook_progress\",\"sessionId\":\"{id}\",\"parentUuid\":null,\"uuid\":\"u0\"}}\n",
                "{{\"type\":\"user\",\"sessionId\":\"{id}\",\"uuid\":\"u1\",\"message\":{{\"role\":\"user\",\"content\":\"Fork prompt\"}}}}\n",
                "{{\"type\":\"assistant\",\"sessionId\":\"{id}\",\"uuid\":\"u2\",\"message\":{{\"role\":\"assistant\",\"stop_reason\":\"end_turn\",\"content\":[{{\"type\":\"text\",\"text\":\"Only one prompt.\"}}]}}}}\n",
            ),
            id = provider
        );
        std::fs::write(&native, native_body).unwrap();

        let log = store::log_path(s, t).unwrap();
        for (seq, payload) in [
            (1, json!({"type":"user_message","text":"Parent prompt","images":[],"queued":false})),
            (2, json!({"type":"assistant_text","text":"Parent answer not in native transcript"})),
            (3, json!({"type":"turn_completed","status":"ok"})),
            (4, json!({"type":"user_message","text":"Fork prompt","images":[],"queued":false})),
            (5, json!({"type":"assistant_text","text":"Only one prompt."})),
            (6, json!({"type":"turn_completed","status":"ok"})),
        ] {
            store::append_line(&log, &json!({"id":format!("e{seq}"),"sessionId":s,"tabId":t,"harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
        }

        let m = manager();
        let preview_err = m.preview_reset_chat(s, t, 3, ResetBoundary::AfterTurn).unwrap_err();
        assert!(
            preview_err.to_string().contains("native transcript"),
            "preview must refuse reset to turn absent from native transcript: {preview_err:#}"
        );
        let reset_err = m.reset_chat_with_boundary(s, t, Some(3), ResetBoundary::AfterTurn, false, None).unwrap_err();
        assert!(
            reset_err.to_string().contains("native transcript"),
            "reset must refuse turn absent from native transcript: {reset_err:#}"
        );
        m.closing();
        m.terminals.kill_all();
    }
}
