//! The one event vocabulary every harness maps onto.
//!
//! Two rules the whole design rests on:
//! - `seq` is the ordering key, not `ts`. One counter per tab; events the app
//!   synthesizes (the reader's own prompt) are numbered through it too.
//! - Deltas are a preview; the committed event wins. Consumers must render
//!   correctly with no deltas at all, since some harnesses send none.
//!
//! The TypeScript twin lives in `packages/portable/src/events.ts` (re-exported
//! from `src/types/events.ts`) and is enforced by `scripts/events-contract.test.mjs`;
//! `serde` names here are the contract.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentEvent {
    pub id: String,
    pub session_id: String,
    pub tab_id: String,
    pub harness: String,
    pub seq: u64,
    pub ts: String,
    /// Verified source/send time (first text chunk for streams). Legacy `ts`
    /// may be an import time, so consumers must not use it as a message time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_ts: Option<String>,
    /// Links a recorded prompt to its pending desktop or paired-phone preview.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_request_id: Option<uuid::Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent: Option<SubagentRef>,
    pub payload: Payload,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRef {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// What a message TerminalX put in a bot's chat is (PRO-539): a hand-off, a tell or an answer from another bot, a
/// mention from GitHub, Linear or a chat app, or the app's own note. It rides on the `user_message` beside the text
/// the agent was given, which it never changes, so the window draws a card from fields and never reads them back out
/// of that text. A field with nothing to say is left out.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BotMessage {
    /// `handoff`, `tell`, `answer`, `mention`, `stopped`, `failed`, `dropped`, `checkBack` or `checkin`. A kind a newer
    /// build wrote is kept as it is.
    pub kind: String,
    /// Who sent it: a bot's id, `owner` for the owner's own act in the window, `terminalx` for the app's own word,
    /// or `person` for someone outside TerminalX (a mention).
    #[serde(default)]
    pub from: String,
    /// The bot it went to, by id.
    #[serde(default)]
    pub to: String,
    /// The two bots' names when it was sent, for a reader without the bots' list.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub from_name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub to_name: String,
    /// A tell up the reporting line: labelled "status to", not "message to".
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub status: bool,
    /// The hand-off it is, answers or is about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<u64>,
    /// How far down its chain that hand-off is, and how deep a chain may go.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<u32>,
    /// A hand-off's title, in its sender's words.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
    /// The sender's own words: a hand-off's scope, a message, an answer, what a mention says.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub body: String,
    /// When a hand-off's answer is due, in its sender's words.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub due: String,
    /// The owner's own note, when they handed an item on.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub note: String,
    /// The bot whose words `title` and `body` are, when the owner handed its item on, and that item's number.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub words_of: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_item: Option<u64>,
    /// The receiving bot's item for a hand-off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<u64>,
    /// An answer that says the work could not be done.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub failed: bool,
    /// What the sender was to the receiver when it was sent: `lead`, `report`, `listed` (the receiver's Who can ask
    /// lets it hand work) or `pointed`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub relation: String,
    /// The two bots' access when it was sent, as the bots' records name it.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub from_access: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub to_access: String,
    /// Where a mention came from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mention: Option<MentionSource>,
    /// The scheduled check-in that fired this turn, when `kind` is `checkin`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkin_id: Option<String>,
}

/// Where a mention of a bot came from (PRO-539): the service, who wrote it and where.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MentionSource {
    /// `github`, `linear`, `slack` or `telegram`.
    pub service: String,
    /// Who wrote it, in the words the app chose for them.
    #[serde(default)]
    pub by: String,
    /// The owner's own account wrote it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub owner: bool,
    /// The pull request, issue, channel or group, as the app labels it. Empty for a direct chat.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub place: String,
    /// A chat app's direct chat with the bot.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub direct: bool,
    /// The comment's address, when the service gives one.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
    /// The title of what they wrote on.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
}

/// The hand-off a `status` line in a bot's chat is about, and what happened to it (PRO-539).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffNote {
    pub number: u64,
    /// `handed`, `answered`, `couldNot`, `stopped`, `notStarted` or `failed`.
    pub event: String,
    /// Whose chat the line is in: `from`, the bot that handed the work on, or `to`, the one it went to.
    pub side: String,
    /// The two bots, by id, and who handed it: the sending bot's id, or `owner`.
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub to: String,
    #[serde(default)]
    pub by: String,
    /// The hand-off's title, in its sender's words.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
}

/// Durable operation scope; a connection generation is not an operation id.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct CompactionScope {
    pub session_id: String,
    pub tab_id: String,
    pub conversation_id: Option<String>,
    pub provider: String,
    pub thread_id: String,
    pub subagent_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CompactionEvidence {
    pub scope: CompactionScope,
    #[serde(flatten)]
    pub observation: CompactionObservation,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum CompactionObservation {
    ConnectionOpened { generation: u64 },
    ContinuityLost { generation: u64, reason: CompactionLoss },
    ItemStarted { generation: u64, turn_id: String, item_id: String },
    ItemCompleted { generation: u64, turn_id: String, item_id: String },
    CompletionReconciled { turn_id: String, item_id: String },
    TurnError { generation: u64, turn_id: String, will_retry: bool },
    TurnEnded { generation: u64, turn_id: String, outcome: CompactionTurnEnd },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum CompactionLoss { Disconnected, Exited, Restarted }

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum CompactionTurnEnd { Completed, Failed, Interrupted }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BlockRef {
    pub message_id: String,
    pub index: u32,
}

/// The text of an answer still being written, for a window that joins in the
/// middle of it (`live_text`). Always sent, also with no blocks: missing means
/// an older runtime.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveText {
    /// Every piece up to this seq is in `blocks` or, finished, in the log.
    /// Only pieces with a higher seq are to be added.
    pub seq: u64,
    /// Unfinished text and thinking of the main agent, in the order they began.
    pub blocks: Vec<LiveBlock>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveBlock {
    pub block: BlockRef,
    pub kind: LiveKind,
    pub text: String,
    /// As on the pieces: when the block began.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_ts: Option<String>,
    /// The beginning was left out, since the text is very long.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cut: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LiveKind { Text, Thinking }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageRef {
    /// Path under the attachments directory, or a data: URL before archiving.
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// A file attached to a message besides its images (PRO-290), stored in the
/// session's attachments folder. `path` is absolute; the agent is handed it in
/// the prompt it receives.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileRef {
    pub path: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolType {
    Shell,
    FileRead,
    FileEdit,
    FileWrite,
    Search,
    Web,
    Mcp,
    SubagentSpawn,
    Plan,
    Question,
    Other,
}

impl ToolType {
    /// A rendering hint only; nothing depends on it for correctness.
    pub fn from_tool_name(name: &str) -> Self {
        match name {
            "Bash" | "shell" | "local_shell" | "command_execution" | "exec_command" | "terminal" => Self::Shell,
            "Read" | "read_file" | "NotebookRead" => Self::FileRead,
            "Edit" | "MultiEdit" | "NotebookEdit" | "apply_patch" | "file_change" => Self::FileEdit,
            "Write" | "write_file" | "create_file" => Self::FileWrite,
            "Glob" | "Grep" | "LS" | "search" | "file_search" | "grep" | "glob" => Self::Search,
            "WebFetch" | "WebSearch" | "web_search" | "web.search" => Self::Web,
            "Agent" | "Task" | "spawn_agent" | "subagent" => Self::SubagentSpawn,
            "ExitPlanMode" | "TodoWrite" | "update_plan" | "update_steps" | "update_focus" | "plan" => Self::Plan,
            "AskUserQuestion" => Self::Question,
            n if n.starts_with("mcp__") => Self::Mcp,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structured: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ImageRef>,
    /// The agent's own safety check that held this call for a person, and
    /// what became of it, as the call's row says it: "Approved past
    /// Claude's dangerous-removal check" (#775). Absent for a call its
    /// permission mode decided.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety_check: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    /// Cache reads and writes are separate from uncached input tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u64>,
    /// Recorded duration used when committing a turn; not a second wire clock.
    #[serde(skip)]
    pub duration_ms: Option<u64>,
    /// Occupancy of the context window after this reading.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_max: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    /// The full id of the model that produced this reading, when the agent
    /// says: what a family alias actually ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The reasoning effort the turn's requests ran at, when the agent's
    /// records say (Claude Code per request, Codex per turn).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Whether the turn ran in the agent's fast mode, when its records say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast: Option<bool>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TurnStatus {
    Ok,
    Error,
    Aborted,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileEdit {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_text: Option<String>,
    /// A unified diff when the harness gives one directly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unified: Option<String>,
    #[serde(default)]
    pub kind: EditKind,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum EditKind {
    #[default]
    Update,
    Create,
    Delete,
    Rename,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub id: String,
    pub label: String,
    pub kind: PermissionOptionKind,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PermissionOptionKind {
    AllowOnce,
    AllowAlways,
    AllowSession,
    Deny,
    SwitchMode,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default)]
    pub options: Vec<QuestionOption>,
    #[serde(default)]
    pub free_text: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub secret: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTask {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_file: Option<String>,
}

/// Codex's reported goal state. Budget accounting is independent of context occupancy.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Goal {
    pub objective: String,
    pub status: GoalStatus,
    pub token_budget: Option<u64>,
    pub tokens_used: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum GoalStatus {
    Active,
    Paused,
    Complete,
    Blocked,
    BudgetLimited,
    UsageLimited,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum Payload {
    /// Reader-owned messages that have not been sent to the agent.
    HeldQueue { queue: crate::session::held::Queue },
    /// A durable snapshot, including counters: reopening the chat must restore the banner.
    GoalUpdated { goal: Goal },
    GoalCleared,
    // ---- lifecycle
    TurnStarted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_session_id: Option<String>,
        /// The `seq` of a queued `user_message` this turn was started by:
        /// one the CLI held until the turn it was queued behind was over.
        /// The message is not published a second time, so this is what
        /// says it is the new turn's prompt and no longer a note in the old.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_seq: Option<u64>,
        /// Set when nobody prompted this turn: the agent started it itself
        /// (#540) — a scheduled check, a background task reporting in, a
        /// message from another agent. The CLI writes each as a prompt no one
        /// typed; this is what the chat says instead, and a message sent
        /// while it runs is queued behind it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        started_by: Option<String>,
        /// Original initiating text, disclosed under the origin status rather than a reader bubble.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initiating_prompt: Option<String>,
    },
    /// The durable checkpoint belonging to the turn that is about to complete.
    TurnCheckpoint { seq: u64, base: String, head: String },
    TurnCompleted {
        status: TurnStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        final_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        /// Tree id of the checkout when the turn closed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        head: Option<String>,
        /// The agent's provider refused its sign-in (#667).
        #[serde(default)]
        auth_failed: bool,
        /// A failed turn's last words from the agent itself, when it exited
        /// before it ever worked: bounded and redacted (`recovery::detail`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    SettingsChanged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        permission_mode: Option<String>,
    },
    /// What the provider says about its own model and effort (#404). A
    /// decoder's or an engine's word to the session manager, which turns it
    /// into the tab's settings and a `SettingsChanged`; it is never logged
    /// or sent to a window itself.
    ProviderSettings {
        signal: crate::harness::settings::Signal,
    },

    // ---- conversation
    UserMessage {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        author: Option<crate::local_sharing::Person>,
        /// What the message is, when TerminalX put it in a bot's chat for another bot, a person outside it or itself
        /// (PRO-539). `text` stays what the agent was given; the window draws its card from these fields.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot: Option<Box<BotMessage>>,
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<ImageRef>,
        /// Files attached to the message besides its images (PRO-290).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<FileRef>,
        /// Tree id of the checkout when the prompt was sent.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        baseline: Option<String>,
        #[serde(default)]
        queued: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
    },
    /// A queued `user_message`, `prompt_seq`, the CLI took while its turn
    /// was still running (#551): Claude Code with the next tool result,
    /// Codex as a steer. From here on it is a message the agent has, at this
    /// point in the turn, and no longer one waiting behind it.
    PromptAbsorbed {
        prompt_seq: u64,
    },
    /// The `user_message` at `prompt_seq` has not been typed, because the
    /// agent's input box already holds something (#722): what the reader
    /// typed in the terminal, or a prompt the agent put back there. It goes
    /// in once the box is empty; `occupied: false` says the wait is over.
    InputOccupied {
        prompt_seq: u64,
        occupied: bool,
        /// What holds it up is not text in the box but a question the agent
        /// drew in its place, a list of choices to answer in the terminal
        /// (PRO-462).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        choice: bool,
    },
    /// The agent dropped the turn of the `user_message` at `prompt_seq`
    /// before answering it, and took another prompt in its place (#722):
    /// Claude Code recorded a later prompt as following the same point in
    /// the conversation. The message was never answered.
    PromptReplaced {
        prompt_seq: u64,
    },
    /// What the agent recorded for the `user_message` at `prompt_seq` is
    /// `text`, not what was sent (#722): the message reached the agent inside
    /// a longer prompt, or changed on the way. The chat shows `text`, once,
    /// as what the agent received.
    PromptChanged {
        prompt_seq: u64,
        text: String,
    },
    /// The agent received the `user_message` at `prompt_seq` inside the
    /// prompt it recorded for the message at `into_seq`, which shows it
    /// (#722): typed into an input box that held that one, or held with it.
    /// Its own bubble goes; what was sent stays with the message it joined.
    PromptJoined {
        prompt_seq: u64,
        into_seq: u64,
    },
    /// The reader stopped the turn before the agent took the `user_message`
    /// at `prompt_seq`: while it waited on what the agent's input box held
    /// (#722), on an agent still starting, or before its Enter (#746). It was
    /// not sent, and will not be. It can be sent again.
    PromptWithdrawn {
        prompt_seq: u64,
        /// A native request may have reached Codex, but no acknowledgement
        /// arrived. Retain the text without claiming definite non-delivery.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        unconfirmed: bool,
    },
    AssistantText {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block: Option<BlockRef>,
        text: String,
    },
    Reasoning {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block: Option<BlockRef>,
        text: String,
    },
    Delta(Delta),

    // ---- tools
    ToolCallStarted {
        call_id: String,
        name: String,
        tool_type: ToolType,
        input: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
    },
    ToolCallCompleted {
        call_id: String,
        result: ToolResult,
    },
    FileEdits {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        call_id: Option<String>,
        edits: Vec<FileEdit>,
    },

    // ---- subagents and tasks
    SubagentStarted {
        agent_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        call_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
    SubagentCompleted {
        agent_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        call_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
    },
    BackgroundTasksChanged {
        tasks: Vec<BackgroundTask>,
    },
    /// A running background task or shell pane cancelled by the reader from the UI.
    /// Persisted in the tab log so future reloads show the task's command, output
    /// trace, and cancellation marker in the conversation timeline.
    BackgroundTaskCancelled {
        task_id: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_file: Option<String>,
    },

    // ---- asks
    PermissionRequested {
        request_id: String,
        tool_use_id: String,
        tool_name: String,
        input: Value,
        /// The provider's session directory. A tool may specify a different workdir in its input.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// The agent's own words about the call: what it says the command
        /// does, or why it wants it. Never why the card is up.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Why the card is up, in TerminalX's words: which gate asked. A
        /// Claude tab in bypass mode is asked by Claude Code's own safety
        /// check, which bypass does not switch off (#775); a Codex tab in
        /// Ask every time, by the app.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        /// The sub-agent id reported by the hook (`agent_id`), when a sub-agent triggered this approval.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
        /// The sub-agent type/name reported by the hook (`agent_type`), e.g. `code-reviewer`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_type: Option<String>,
        options: Vec<PermissionOption>,
    },
    QuestionsAsked {
        request_id: String,
        tool_use_id: String,
        questions: Vec<Question>,
    },
    PermissionDecided {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
        allowed: bool,
        label: String,
        #[serde(default)]
        automatic: bool,
    },
    PermissionDenied {
        tool_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
        message: String,
    },

    Recovery { kind: Option<crate::recovery::RecoveryKind> },

    /// The agent's CLI is stopped on a question it drew in its own terminal,
    /// one no hook reports (PRO-460); `None` once it is gone. A prompt with
    /// no options is one that could not be read: the chat sends the reader
    /// to the terminal for it.
    TerminalPrompt { prompt: Option<crate::harness::tui::ScreenPrompt> },

    /// The tab's terminal changed hands (#437): the events from here to the
    /// next one of these belong to another of the tab's conversations.
    /// Another agent was started in the tab's terminal, or the same agent on
    /// something else. A tab's log is one file for all it ever held, and this
    /// is what keeps one conversation from running into the next.
    Conversation {
        /// Which conversation: `Follow::conversation` at the time. Absent for
        /// the one the tab began with, whose events come before any marker.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        harness: String,
        /// Picked up again, having been one of the tab's before.
        #[serde(default)]
        resumed: bool,
    },

    // ---- indicators
    ModelRequestStarted,
    UsageUpdate(Usage),
    /// The reported capacity changed, possibly between turns. Replay needs this even without a new token reading.
    ContextWindowChanged { context_max: u64 },
    ContextCompactionStarted,
    /// Additive lifecycle channel. No current provider emits confirmed starts.
    ContextCompactionLifecycle {
        evidence: CompactionEvidence,
        #[serde(default)]
        confirmed_start: bool,
        /// False is live/read-time append uncertainty, never a saved success.
        persisted: bool,
    },
    ContextCompacted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pre_tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        post_tokens: Option<u64>,
    },
    /// What the agent kept of the conversation a compaction just folded
    /// away: its own memory of it, written for the model (#524). It belongs
    /// to the `ContextCompacted` before it and is never a prompt.
    CompactionSummary {
        text: String,
    },
    ApiRetry {
        attempt: u32,
        max_retries: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    RateLimited {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        /// Unix milliseconds.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resets_at: Option<u64>,
        /// The plan window that ran out: `five_hour` or `seven_day`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    Status {
        text: String,
        /// The hand-off this line is about, when it is one of the lines hand-offs leave in their two chats (PRO-539).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff: Option<HandoffNote>,
    },
    Error {
        message: String,
        #[serde(default)]
        fatal: bool,
        /// What a launch that was refused said: bounded and redacted
        /// (`recovery::detail`), shown under the allowlisted message.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    Unknown {
        kind: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "delta", rename_all = "snake_case", rename_all_fields = "camelCase")]
#[allow(clippy::enum_variant_names)] // the wire names are the contract
pub enum Delta {
    BlockStart { block: BlockRef, block_type: String },
    TextDelta { block: BlockRef, text: String },
    ThinkingDelta { block: BlockRef, text: String },
    InputDelta { block: BlockRef, partial_json: String },
    BlockStop { block: BlockRef },
    /// No piece of an answer: whether entries of this chat wait to be saved. On this road because it is never saved
    /// itself and reaches whoever has the chat open; a window that does not know it passes over it. Said again every
    /// few seconds while it lasts.
    Unsaved {
        waiting: bool,
        /// The disk is full, as far as is known.
        full: bool,
        /// More waited than can be kept, and some of it is gone.
        cut: bool,
    },
}

impl Payload {
    /// Previews and running counters are superseded by their committed event,
    /// so they are emitted but never written to the log.
    pub fn is_persisted(&self) -> bool {
        !matches!(self, Payload::Delta(_) | Payload::UsageUpdate(_) | Payload::ModelRequestStarted | Payload::ProviderSettings { .. }
            | Payload::ContextCompactionLifecycle { persisted: false, .. })
    }

    pub fn is_turn_boundary(&self) -> bool {
        matches!(self, Payload::TurnCompleted { .. })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_event_time_is_not_promoted_to_message_time_on_reload() {
        let legacy = serde_json::json!({
            "id": "synthetic-import", "sessionId": "s", "tabId": "t", "harness": "claude",
            "seq": 1, "ts": "2026-10-23T12:00:00Z",
            "payload": { "type": "assistant_text", "text": "Synthetic historical reply" }
        });
        let event: AgentEvent = serde_json::from_value(legacy).unwrap();
        assert!(event.message_ts.is_none());
        let saved = serde_json::to_value(&event).unwrap();
        assert_eq!(saved["ts"], "2026-10-23T12:00:00Z");
        assert!(saved.get("messageTs").is_none());
        let mut verified = event;
        verified.message_ts = Some("2026-10-21T23:59:00Z".into());
        let saved = serde_json::to_string(&verified).unwrap();
        assert_eq!(serde_json::from_str::<AgentEvent>(&saved).unwrap(), verified);
    }

    #[test]
    fn payload_is_internally_tagged_snake_case() {
        let p = Payload::ToolCallStarted {
            call_id: "c1".into(),
            name: "Read".into(),
            tool_type: ToolType::FileRead,
            input: serde_json::json!({"file_path": "/a"}),
            title: None,
        };
        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["type"], "tool_call_started");
        assert_eq!(v["toolType"], "file_read");
        assert_eq!(v["callId"], "c1");
        let back: Payload = serde_json::from_value(v).unwrap();
        assert_eq!(back, p);
    }

    #[test]
    fn delta_round_trips() {
        let d = Payload::Delta(Delta::TextDelta {
            block: BlockRef { message_id: "m".into(), index: 0 },
            text: "hi".into(),
        });
        let s = serde_json::to_string(&d).unwrap();
        assert!(s.contains("\"delta\":\"text_delta\""));
        assert_eq!(serde_json::from_str::<Payload>(&s).unwrap(), d);
        assert!(!d.is_persisted());
    }

    #[test]
    fn tool_type_maps_common_names() {
        assert_eq!(ToolType::from_tool_name("Bash"), ToolType::Shell);
        assert_eq!(ToolType::from_tool_name("mcp__linear__list"), ToolType::Mcp);
        assert_eq!(ToolType::from_tool_name("Whatever"), ToolType::Other);
    }

    #[test]
    fn background_task_cancelled_round_trips_and_is_persisted() {
        let p = Payload::BackgroundTaskCancelled {
            task_id: "b1".into(),
            label: "Start local API dev server".into(),
            kind: Some("shell".into()),
            command: Some("pnpm dev:api".into()),
            cwd: Some("/repo".into()),
            output: Some("Listening on :3000\n".into()),
            output_file: Some("/tmp/tasks/b1.output".into()),
        };
        assert!(p.is_persisted());
        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["type"], "background_task_cancelled");
        assert_eq!(v["taskId"], "b1");
        assert_eq!(v["outputFile"], "/tmp/tasks/b1.output");
        let back: Payload = serde_json::from_value(v).unwrap();
        assert_eq!(back, p);
    }
}
