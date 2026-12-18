//! Safety policy engine, execution modes, non-bypassable confirmation gate,
//! and structured JSONL session journal for host computer use ("Live Dive").

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{ActionMethod, ComputerError};

/// Default TTL for pending destructive-action confirmations (2 minutes).
pub const DEFAULT_CONFIRM_TTL: Duration = Duration::from_secs(120);

/// Execution mode governing how host computer use interacts with the desktop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ComputerExecutionMode {
    /// Computes target coordinates/AX elements and returns overlay preview
    /// metadata without dispatching any OS input.
    DryRun,
    /// "Show Me" mode: draws visual callouts/highlights/arrows on the desktop
    /// HUD to instruct the user; never injects OS input.
    Guide,
    /// Restricts actions to non-focus-stealing accessibility operations
    /// (`AXPress`, `AXSetValue`, `AXScroll*ByPage`, `postToPid`); rejects
    /// foreground HID takeover.
    Background,
    /// Full autonomous mouse/keyboard control guarded by the killswitch and
    /// confirmation gates.
    #[default]
    Drive,
}

impl ComputerExecutionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DryRun => "dryRun",
            Self::Guide => "guide",
            Self::Background => "background",
            Self::Drive => "drive",
        }
    }

    /// Parse canonical camelCase or common CLI/snake/kebab aliases.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "dryrun" | "dry_run" | "dry-run" => Some(Self::DryRun),
            "guide" | "showme" | "show_me" | "show-me" => Some(Self::Guide),
            "background" | "bg" => Some(Self::Background),
            "drive" => Some(Self::Drive),
            _ => None,
        }
    }

    pub const ALL: [Self; 4] = [Self::DryRun, Self::Guide, Self::Background, Self::Drive];
}

/// Risk tier assigned deterministically before an action executes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActionRiskClass {
    /// Observation, annotation, or status calls with no OS input side effect.
    ReadOnly,
    /// Routine UI navigation and non-destructive input.
    Standard,
    /// High-risk operations requiring an explicit, non-bypassable human confirmation.
    Destructive,
}

/// Deterministic policy classification for a computer-use request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionClassification {
    pub risk: ActionRiskClass,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_rule: Option<String>,
}

const PASSWORD_MANAGER_APPS: &[&str] = &[
    "1password",
    "com.1password",
    "com.agilebits.onepassword",
    "bitwarden",
    "com.bitwarden",
    "keychain access",
    "com.apple.keychainaccess",
    "com.apple.passwords",
    "passwords",
    "lastpass",
    "dashlane",
    "keepass",
    "keepassxc",
    "enpass",
    "roboform",
    "proton pass",
    "nordpass",
];

const CREDENTIAL_FIELD_PATTERNS: &[&str] = &[
    "axsecuretextfield",
    "securetextfield",
    "secure text field",
    "password",
    "passphrase",
    "secret key",
    "api key",
    "apikey",
    "private key",
    "access token",
    "one-time code",
    "verification code",
    "2fa",
    "totp",
    "otp",
    "credit card",
    "card number",
    "cvv",
    "cvc",
    "security code",
    "ssn",
    "social security",
    "seed phrase",
    "recovery phrase",
    "mnemonic",
];

const EXTERNAL_TERMINAL_APPS: &[&str] = &[
    "com.apple.terminal",
    "iterm",
    "iterm2",
    "com.googlecode.iterm2",
    "dev.warp.warp",
    "warp",
    "kitty",
    "net.kovidgoyal.kitty",
    "alacritty",
    "org.alacritty",
    "wezterm",
    "com.github.wez.wezterm",
    "ghostty",
    "com.mitchellh.ghostty",
    "hyper",
    "powershell",
    "pwsh",
    "cmd.exe",
    "windows terminal",
    "windowsterminal",
    "gnome-terminal",
    "konsole",
    "xterm",
    "xfce4-terminal",
    "terminator",
    "tilix",
];

const DESTRUCTIVE_TEXT_PATTERNS: &[&str] = &[
    "rm -rf",
    "rm -fr",
    "rm -r ",
    "sudo rm",
    "mkfs.",
    "mkfs ",
    "dd if=",
    "shred ",
    "wipefs",
    "drop table",
    "drop database",
    "truncate table",
    "format c:",
    "del /f",
    "del /s",
    "rmdir /s",
    "remove-item -recurse",
    "git push --force",
    "git push -f",
    "git reset --hard",
    "chmod -r 777",
    "chmod 777 /",
    ":(){ :|:& };:",
];

const DELETE_UI_KEYWORDS: &[&str] = &[
    "delete",
    "move to trash",
    "empty trash",
    "trash",
    "erase",
    "remove permanently",
    "permanently remove",
    "destroy",
    "uninstall",
    "wipe",
    "format disk",
    "revoke",
    "deactivate account",
    "delete account",
    "close account",
    "terminate",
    "purge",
];

const SEND_SUBMIT_PAY_KEYWORDS: &[&str] = &[
    "send",
    "submit",
    "pay now",
    "checkout",
    "place order",
    "purchase",
    "buy now",
    "confirm payment",
    "complete payment",
    "complete purchase",
    "transfer",
    "wire funds",
    "authorize",
    "approve",
    "publish",
    "deploy",
    "sign and send",
    "sign & send",
];

const MESSAGING_OR_MAIL_APPS: &[&str] = &[
    "mail",
    "com.apple.mail",
    "messages",
    "com.apple.mobilesms",
    "slack",
    "com.tinyspeck.slackmacgap",
    "discord",
    "com.hnc.discord",
    "outlook",
    "com.microsoft.outlook",
    "teams",
    "com.microsoft.teams",
    "telegram",
    "whatsapp",
    "thunderbird",
    "spark",
    "superhuman",
    "gmail",
    "signal",
];

const SENSITIVE_DELETE_HOTKEY_APPS: &[&str] = &[
    "finder",
    "com.apple.finder",
    "mail",
    "com.apple.mail",
    "messages",
    "com.apple.mobilesms",
    "notes",
    "com.apple.notes",
    "photos",
    "com.apple.photos",
    "outlook",
    "com.microsoft.outlook",
    "slack",
    "discord",
    "files",
    "explorer",
    "nautilus",
    "dolphin",
    "icloud",
    "dropbox",
    "google drive",
];

fn lower_str(params: &Value, key: &str) -> String {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

fn is_terminalx_app(app_lower: &str) -> bool {
    app_lower.contains("terminalx")
        || app_lower.contains("terminal-x")
        || app_lower.contains("terminal x")
        || app_lower.contains("com.terminalx")
        || app_lower.contains("raccoon")
}

fn is_external_terminal_app(app_lower: &str) -> bool {
    if app_lower.is_empty() || is_terminalx_app(app_lower) {
        return false;
    }
    if app_lower == "terminal" || app_lower == "terminal.app" {
        return true;
    }
    EXTERNAL_TERMINAL_APPS
        .iter()
        .any(|pat| app_lower == *pat || app_lower.contains(pat))
}

fn is_password_manager_app(app_lower: &str) -> bool {
    if app_lower.is_empty() {
        return false;
    }
    PASSWORD_MANAGER_APPS
        .iter()
        .any(|pat| app_lower == *pat || app_lower.contains(pat))
}

fn contains_word_or_phrase(haystack: &str, needle: &str) -> bool {
    if haystack.is_empty() || needle.is_empty() {
        return false;
    }
    if needle.contains(' ') || needle.contains('&') {
        return haystack.contains(needle);
    }
    haystack
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|token| token == needle)
}

fn contains_pipe_to_shell(text_lower: &str) -> bool {
    let has_fetcher = text_lower.contains("curl ") || text_lower.contains("wget ");
    has_fetcher
        && (text_lower.contains("| sh")
            || text_lower.contains("|sh")
            || text_lower.contains("| bash")
            || text_lower.contains("|bash")
            || text_lower.contains("| zsh")
            || text_lower.contains("|zsh"))
}

fn normalize_hotkey_tokens(raw: &str) -> Vec<String> {
    raw.split('+')
        .map(|part| {
            let norm: String = part
                .to_ascii_lowercase()
                .chars()
                .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
                .collect();
            match norm.as_str() {
                "command" | "cmd" | "super" | "meta" | "cmdorctrl" | "commandorcontrol" => {
                    "cmd".to_string()
                }
                "control" | "ctrl" => "ctrl".to_string(),
                "option" | "alt" => "alt".to_string(),
                "return" | "enter" | "kpenter" => "enter".to_string(),
                "backspace" | "delete" | "forwarddelete" => "delete".to_string(),
                "esc" | "escape" => "escape".to_string(),
                other => other.to_string(),
            }
        })
        .filter(|s| !s.is_empty())
        .collect()
}

fn gather_target_context(params: &Value) -> String {
    let fields = [
        "elementLabel",
        "elementTitle",
        "elementRole",
        "elementDescription",
        "targetLabel",
        "target",
        "label",
        "windowTitle",
        "action",
    ];
    let mut parts = Vec::new();
    for key in fields {
        let v = lower_str(params, key);
        if !v.is_empty() {
            parts.push(v);
        }
    }
    parts.join(" ")
}

/// Deterministically classify any computer-use request into `ReadOnly`,
/// `Standard`, or `Destructive`.
pub fn classify_action(method: &str, params: &Value) -> ActionClassification {
    let Some(action_method) = ActionMethod::from_wire(method) else {
        return ActionClassification {
            risk: ActionRiskClass::ReadOnly,
            reason: format!("Observation or control method '{method}' does not inject OS input."),
            matched_rule: Some("read_only_method".into()),
        };
    };

    let app_lower = lower_str(params, "app");
    let window_lower = lower_str(params, "windowTitle");
    let context_lower = gather_target_context(params);
    let text_lower = lower_str(params, "text");
    let value_lower = lower_str(params, "value");
    let key_lower = lower_str(params, "key");

    // 1. Credential / password manager apps or secure/credential UI fields.
    if is_password_manager_app(&app_lower) {
        return ActionClassification {
            risk: ActionRiskClass::Destructive,
            reason: format!(
                "Action '{method}' targets credential/password manager app '{}'.",
                params.get("app").and_then(Value::as_str).unwrap_or("unknown")
            ),
            matched_rule: Some("credential_app".into()),
        };
    }
    for pat in CREDENTIAL_FIELD_PATTERNS {
        if context_lower.contains(pat) || window_lower.contains(pat) {
            return ActionClassification {
                risk: ActionRiskClass::Destructive,
                reason: format!(
                    "Action '{method}' targets a credential or sensitive field matching '{pat}'."
                ),
                matched_rule: Some("credential_field".into()),
            };
        }
    }

    // 2. External terminal / shell execution outside TerminalX.
    if is_external_terminal_app(&app_lower) && action_method != ActionMethod::Scroll {
        return ActionClassification {
            risk: ActionRiskClass::Destructive,
            reason: format!(
                "Action '{method}' operates an external terminal/shell app outside TerminalX ('{}').",
                params.get("app").and_then(Value::as_str).unwrap_or("terminal")
            ),
            matched_rule: Some("external_terminal_execution".into()),
        };
    }

    // 3. Destructive shell/database/file commands in text or value payloads.
    if matches!(
        action_method,
        ActionMethod::TypeText | ActionMethod::PasteText | ActionMethod::SetValue
    ) {
        for payload in [&text_lower, &value_lower] {
            if payload.is_empty() {
                continue;
            }
            for pat in DESTRUCTIVE_TEXT_PATTERNS {
                if payload.contains(pat) {
                    return ActionClassification {
                        risk: ActionRiskClass::Destructive,
                        reason: format!(
                            "Text payload in '{method}' contains destructive command pattern '{pat}'."
                        ),
                        matched_rule: Some("destructive_text_command".into()),
                    };
                }
            }
            if contains_pipe_to_shell(payload) {
                return ActionClassification {
                    risk: ActionRiskClass::Destructive,
                    reason: format!(
                        "Text payload in '{method}' pipes remote content directly into a shell."
                    ),
                    matched_rule: Some("destructive_pipe_to_shell".into()),
                };
            }
        }
    }

    // 4. Dangerous hotkey combinations.
    if action_method == ActionMethod::Hotkey && !key_lower.is_empty() {
        let tokens = normalize_hotkey_tokens(&key_lower);
        let has_cmd = tokens.iter().any(|t| t == "cmd");
        let has_ctrl = tokens.iter().any(|t| t == "ctrl");
        let has_alt = tokens.iter().any(|t| t == "alt");
        let has_shift = tokens.iter().any(|t| t == "shift");
        let last = tokens.last().map(String::as_str).unwrap_or("");

        // Cmd+Q / Alt+F4 (quit app) or Cmd+Option+Escape (force quit).
        if (has_cmd && last == "q") || (has_alt && last == "f4") {
            return ActionClassification {
                risk: ActionRiskClass::Destructive,
                reason: format!("Hotkey '{key_lower}' quits the target application."),
                matched_rule: Some("hotkey_quit_app".into()),
            };
        }
        if has_cmd && has_alt && last == "escape" {
            return ActionClassification {
                risk: ActionRiskClass::Destructive,
                reason: format!("Hotkey '{key_lower}' opens Force Quit."),
                matched_rule: Some("hotkey_force_quit".into()),
            };
        }
        // Empty trash / permanent delete hotkeys.
        if last == "delete" && ((has_cmd && has_shift) || (has_shift && !has_cmd && !has_ctrl)) {
            return ActionClassification {
                risk: ActionRiskClass::Destructive,
                reason: format!("Hotkey '{key_lower}' performs permanent deletion / empty trash."),
                matched_rule: Some("hotkey_permanent_delete".into()),
            };
        }
        // Cmd+Backspace / Cmd+Delete in sensitive apps or contexts.
        if has_cmd && last == "delete" {
            let sensitive_app = SENSITIVE_DELETE_HOTKEY_APPS
                .iter()
                .any(|a| app_lower == *a || app_lower.contains(a));
            let sensitive_ctx = context_lower.contains("file")
                || context_lower.contains("folder")
                || context_lower.contains("trash")
                || context_lower.contains("mail")
                || context_lower.contains("inbox")
                || context_lower.contains("account")
                || context_lower.contains("delete");
            if sensitive_app || sensitive_ctx {
                return ActionClassification {
                    risk: ActionRiskClass::Destructive,
                    reason: format!(
                        "Hotkey '{key_lower}' deletes items in sensitive context ('{}').",
                        params.get("app").and_then(Value::as_str).unwrap_or("target")
                    ),
                    matched_rule: Some("hotkey_delete_sensitive".into()),
                };
            }
        }
        // Cmd+Enter / Ctrl+Enter in mail or messaging apps (sends message/email).
        if (has_cmd || has_ctrl)
            && last == "enter"
            && MESSAGING_OR_MAIL_APPS
                .iter()
                .any(|a| app_lower == *a || app_lower.contains(a))
        {
            return ActionClassification {
                risk: ActionRiskClass::Destructive,
                reason: format!(
                    "Hotkey '{key_lower}' sends a message or email in '{}'.",
                    params.get("app").and_then(Value::as_str).unwrap_or("messaging app")
                ),
                matched_rule: Some("hotkey_send_message".into()),
            };
        }
    }

    // 5. Delete / trash / remove / destroy UI controls.
    if matches!(
        action_method,
        ActionMethod::Click | ActionMethod::PerformSecondaryAction | ActionMethod::PressKey
    ) {
        for kw in DELETE_UI_KEYWORDS {
            if contains_word_or_phrase(&context_lower, kw) {
                return ActionClassification {
                    risk: ActionRiskClass::Destructive,
                    reason: format!(
                        "Action '{method}' targets a destructive delete/remove control matching '{kw}'."
                    ),
                    matched_rule: Some("ui_delete_control".into()),
                };
            }
        }
        for kw in SEND_SUBMIT_PAY_KEYWORDS {
            if contains_word_or_phrase(&context_lower, kw) {
                return ActionClassification {
                    risk: ActionRiskClass::Destructive,
                    reason: format!(
                        "Action '{method}' triggers an outward send/submit/payment control matching '{kw}'."
                    ),
                    matched_rule: Some("ui_send_submit_pay_control".into()),
                };
            }
        }
        // Special check for standalone "pay" word (avoid false positives like "player" or "display").
        if contains_word_or_phrase(&context_lower, "pay") {
            return ActionClassification {
                risk: ActionRiskClass::Destructive,
                reason: format!(
                    "Action '{method}' targets a payment control matching 'pay'."
                ),
                matched_rule: Some("ui_send_submit_pay_control".into()),
            };
        }
    }

    ActionClassification {
        risk: ActionRiskClass::Standard,
        reason: format!("Standard UI action '{method}'."),
        matched_rule: None,
    }
}

/// Enforce Background mode's AX-only (non-focus-stealing) restriction.
pub fn validate_background_ax_only(
    method: ActionMethod,
    params: &Value,
) -> Result<(), String> {
    if params.get("restoreWindow").and_then(Value::as_bool) == Some(true) {
        return Err(
            "Background mode forbids restoreWindow=true because it steals foreground focus."
                .into(),
        );
    }
    let has_element = params.get("elementIndex").and_then(Value::as_i64).is_some();
    let has_coords = params.get("x").is_some() || params.get("y").is_some();

    match method {
        ActionMethod::SetValue | ActionMethod::PerformSecondaryAction => {
            if has_element {
                Ok(())
            } else {
                Err(format!(
                    "Background mode requires elementIndex for '{}'.",
                    method.wire()
                ))
            }
        }
        ActionMethod::Click => {
            if !has_element || has_coords {
                return Err(
                    "Background mode only allows AXPress clicks by elementIndex; coordinate clicks require Drive mode."
                        .into(),
                );
            }
            if params
                .get("modifiers")
                .and_then(Value::as_str)
                .is_some_and(|m| !m.trim().is_empty())
            {
                return Err(
                    "Background mode forbids modifier clicks (requires foreground HID takeover)."
                        .into(),
                );
            }
            if params.get("clickCount").and_then(Value::as_u64).unwrap_or(1) > 1 {
                return Err(
                    "Background mode forbids multi-click (requires foreground HID takeover)."
                        .into(),
                );
            }
            if params
                .get("mouseButton")
                .and_then(Value::as_str)
                .is_some_and(|b| !b.eq_ignore_ascii_case("left"))
            {
                return Err(
                    "Background mode only supports primary AXPress clicks; right/middle clicks require Drive mode."
                        .into(),
                );
            }
            Ok(())
        }
        ActionMethod::Scroll => {
            if has_element && !has_coords {
                Ok(())
            } else {
                Err(
                    "Background mode only allows AX scroll by elementIndex; coordinate scroll requires Drive mode."
                        .into(),
                )
            }
        }
        ActionMethod::PressKey | ActionMethod::TypeText => {
            if params.get("postToPid").and_then(Value::as_bool) == Some(true) {
                Ok(())
            } else {
                Err(format!(
                    "Background mode rejects foreground '{}'; pass postToPid=true for background delivery or switch to Drive mode.",
                    method.wire()
                ))
            }
        }
        ActionMethod::Drag | ActionMethod::PasteText | ActionMethod::Hotkey => Err(format!(
            "Background mode forbids '{}' because it requires foreground HID or shared clipboard takeover. Switch to Drive mode or use an AX alternative (setValue/click by elementIndex).",
            method.wire()
        )),
    }
}

/// Computes a deterministic SHA-256 fingerprint binding a one-time confirmation
/// to a specific action method and its normalized parameters (ignoring `confirmId`).
pub fn action_fingerprint(method: &str, params: &Value) -> String {
    let canonical = canonicalize_for_fingerprint(params);
    let mut hasher = Sha256::new();
    hasher.update(method.as_bytes());
    hasher.update(b":");
    hasher.update(canonical.to_string().as_bytes());
    let digest = hasher.finalize();
    hex_encode(&digest)
}

fn canonicalize_for_fingerprint(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map
                .keys()
                .filter(|k| {
                    !matches!(
                        k.as_str(),
                        "confirmId"
                            | "confirm_id"
                            | "caller"
                            | "verifiedCaller"
                            | "approved"
                            | "bypassConfirm"
                            | "confirmVerdict"
                    )
                })
                .collect();
            keys.sort();
            let mut out = serde_json::Map::new();
            for k in keys {
                out.insert(k.clone(), canonicalize_for_fingerprint(&map[k]));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_for_fingerprint).collect()),
        other => other.clone(),
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Resolution verdict of a human-in-the-loop Confirm Gate prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConfirmVerdict {
    ApprovedOnce,
    Denied,
    Expired,
    Cancelled,
}

/// Public description of a paused destructive action awaiting direct UI confirmation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingConfirmation {
    pub confirm_id: String,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    pub summary: String,
    pub risk_reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_rule: Option<String>,
    pub action_fingerprint: String,
}

#[derive(Debug, Clone)]
enum ConfirmEntryState {
    Pending,
    Resolved(ConfirmVerdict),
    Consumed,
}

#[derive(Debug, Clone)]
struct ConfirmRecord {
    pending: PendingConfirmation,
    state: ConfirmEntryState,
}

/// Non-bypassable local confirmation gate for `Destructive` actions.
///
/// A pending confirmation generates a one-time UUID `confirm_id` bound to the
/// exact `action_fingerprint`. State transitions to `ApprovedOnce` / `Denied`
/// can ONLY happen through [`ConfirmGate::resolve_from_privileged_ui`], never
/// via MCP tool arguments or control-plane model calls.
pub struct ConfirmGate {
    ttl: Duration,
    records: Mutex<HashMap<String, ConfirmRecord>>,
    resolved_cv: Condvar,
}

impl Default for ConfirmGate {
    fn default() -> Self {
        Self::new(DEFAULT_CONFIRM_TTL)
    }
}

impl ConfirmGate {
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            records: Mutex::new(HashMap::new()),
            resolved_cv: Condvar::new(),
        }
    }

    /// Create a new pending confirmation bound to `action_fingerprint`.
    pub fn create_pending(
        &self,
        action: &str,
        params: &Value,
        classification: &ActionClassification,
        fingerprint: String,
    ) -> PendingConfirmation {
        let now = now_epoch_ms();
        let ttl_ms = self.ttl.as_millis() as u64;
        let confirm_id = format!("cfm-{}", Uuid::new_v4());
        let app = params
            .get("app")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let summary = build_safe_action_summary(action, params);
        let pending = PendingConfirmation {
            confirm_id: confirm_id.clone(),
            created_at_ms: now,
            expires_at_ms: now.saturating_add(ttl_ms),
            action: action.to_string(),
            app,
            summary,
            risk_reason: classification.reason.clone(),
            matched_rule: classification.matched_rule.clone(),
            action_fingerprint: fingerprint,
        };
        let mut guard = self.records.lock().unwrap_or_else(|p| p.into_inner());
        Self::prune_expired_locked(&mut guard, now);
        guard.insert(
            confirm_id,
            ConfirmRecord {
                pending: pending.clone(),
                state: ConfirmEntryState::Pending,
            },
        );
        pending
    }

    /// Privileged local UI resolution call (wired ONLY to the native HUD Confirm
    /// Pill / physical keyboard shortcut — NEVER exposed to MCP or model inputs).
    pub fn resolve_from_privileged_ui(
        &self,
        confirm_id: &str,
        approved: bool,
    ) -> Result<ConfirmVerdict, ComputerError> {
        let now = now_epoch_ms();
        let mut guard = self.records.lock().unwrap_or_else(|p| p.into_inner());
        let Some(record) = guard.get_mut(confirm_id) else {
            return Err(ComputerError::new(
                "confirmation_not_found",
                format!("No pending confirmation matches '{confirm_id}'."),
            ));
        };
        if now > record.pending.expires_at_ms {
            record.state = ConfirmEntryState::Resolved(ConfirmVerdict::Expired);
            self.resolved_cv.notify_all();
            return Ok(ConfirmVerdict::Expired);
        }
        match record.state {
            ConfirmEntryState::Pending => {
                let verdict = if approved {
                    ConfirmVerdict::ApprovedOnce
                } else {
                    ConfirmVerdict::Denied
                };
                record.state = ConfirmEntryState::Resolved(verdict);
                self.resolved_cv.notify_all();
                Ok(verdict)
            }
            ConfirmEntryState::Resolved(existing) => Ok(existing),
            ConfirmEntryState::Consumed => Err(ComputerError::new(
                "confirmation_already_consumed",
                format!("Confirmation '{confirm_id}' was already consumed."),
            )),
        }
    }

    /// Cancel all currently pending confirmations (e.g., when the emergency
    /// killswitch fires).
    pub fn cancel_all_pending(&self) -> usize {
        let mut guard = self.records.lock().unwrap_or_else(|p| p.into_inner());
        let mut count = 0;
        for record in guard.values_mut() {
            if matches!(record.state, ConfirmEntryState::Pending) {
                record.state = ConfirmEntryState::Resolved(ConfirmVerdict::Cancelled);
                count += 1;
            }
        }
        if count > 0 {
            self.resolved_cv.notify_all();
        }
        count
    }

    /// Attempt to consume a one-time `ApprovedOnce` grant for the exact
    /// `(confirm_id, expected_fingerprint)`. Returns `Ok(true)` ONCE and
    /// immediately marks the record consumed so it can never be replayed.
    pub fn consume_approved_once(
        &self,
        confirm_id: &str,
        expected_fingerprint: &str,
    ) -> Result<bool, ComputerError> {
        let now = now_epoch_ms();
        let mut guard = self.records.lock().unwrap_or_else(|p| p.into_inner());
        let Some(record) = guard.get_mut(confirm_id) else {
            return Ok(false);
        };
        if now > record.pending.expires_at_ms {
            record.state = ConfirmEntryState::Resolved(ConfirmVerdict::Expired);
            return Ok(false);
        }
        if record.pending.action_fingerprint != expected_fingerprint {
            return Err(ComputerError::new(
                "confirmation_mismatch",
                "Confirmation ID does not match the requested action and parameters.",
            ));
        }
        match record.state {
            ConfirmEntryState::Resolved(ConfirmVerdict::ApprovedOnce) => {
                record.state = ConfirmEntryState::Consumed;
                Ok(true)
            }
            ConfirmEntryState::Pending
            | ConfirmEntryState::Resolved(
                ConfirmVerdict::Denied | ConfirmVerdict::Expired | ConfirmVerdict::Cancelled,
            )
            | ConfirmEntryState::Consumed => Ok(false),
        }
    }

    /// Block until `confirm_id` is resolved by the privileged UI or `timeout` elapses.
    pub fn wait_for_resolution(&self, confirm_id: &str, timeout: Duration) -> ConfirmVerdict {
        let deadline = std::time::Instant::now() + timeout;
        let mut guard = self.records.lock().unwrap_or_else(|p| p.into_inner());
        loop {
            let now = now_epoch_ms();
            match guard.get_mut(confirm_id) {
                None => return ConfirmVerdict::Cancelled,
                Some(record) => {
                    if now > record.pending.expires_at_ms {
                        record.state = ConfirmEntryState::Resolved(ConfirmVerdict::Expired);
                        return ConfirmVerdict::Expired;
                    }
                    match record.state {
                        ConfirmEntryState::Resolved(verdict) => return verdict,
                        ConfirmEntryState::Consumed => return ConfirmVerdict::ApprovedOnce,
                        ConfirmEntryState::Pending => {}
                    }
                }
            }
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                return ConfirmVerdict::Expired;
            }
            let (next_guard, wait_res) = self
                .resolved_cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|p| p.into_inner());
            guard = next_guard;
            if wait_res.timed_out() {
                let now = now_epoch_ms();
                if let Some(record) = guard.get_mut(confirm_id) {
                    if matches!(record.state, ConfirmEntryState::Pending) {
                        if now > record.pending.expires_at_ms {
                            record.state = ConfirmEntryState::Resolved(ConfirmVerdict::Expired);
                        }
                        return ConfirmVerdict::Expired;
                    }
                }
            }
        }
    }

    /// List all currently pending (non-expired) confirmations for the HUD Confirm Pill.
    pub fn pending_list(&self) -> Vec<PendingConfirmation> {
        let now = now_epoch_ms();
        let mut guard = self.records.lock().unwrap_or_else(|p| p.into_inner());
        Self::prune_expired_locked(&mut guard, now);
        guard
            .values()
            .filter(|r| matches!(r.state, ConfirmEntryState::Pending))
            .map(|r| r.pending.clone())
            .collect()
    }

    /// Fetch a specific pending confirmation by ID.
    pub fn get_pending(&self, confirm_id: &str) -> Option<PendingConfirmation> {
        let now = now_epoch_ms();
        let mut guard = self.records.lock().unwrap_or_else(|p| p.into_inner());
        Self::prune_expired_locked(&mut guard, now);
        guard
            .get(confirm_id)
            .filter(|r| matches!(r.state, ConfirmEntryState::Pending))
            .map(|r| r.pending.clone())
    }

    fn prune_expired_locked(records: &mut HashMap<String, ConfirmRecord>, now: u64) {
        for record in records.values_mut() {
            if matches!(record.state, ConfirmEntryState::Pending)
                && now > record.pending.expires_at_ms
            {
                record.state = ConfirmEntryState::Resolved(ConfirmVerdict::Expired);
            }
        }
        // Keep bounded memory by dropping entries older than 10 minutes past expiry.
        let retention_cutoff = now.saturating_sub(600_000);
        records.retain(|_, r| r.pending.expires_at_ms >= retention_cutoff);
    }
}

/// Builds a human-readable summary for the HUD Confirm Pill WITHOUT leaking
/// raw clipboard text, typed text, or credential values.
fn build_safe_action_summary(method: &str, params: &Value) -> String {
    let app = params
        .get("app")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("target app");
    match method {
        "click" => {
            if let Some(label) = params
                .get("elementLabel")
                .or_else(|| params.get("elementTitle"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                format!("Click '{label}' in {app}")
            } else if let Some(idx) = params.get("elementIndex").and_then(Value::as_i64) {
                format!("Click element #{idx} in {app}")
            } else {
                format!("Click in {app}")
            }
        }
        "hotkey" => {
            let key = params.get("key").and_then(Value::as_str).unwrap_or("hotkey");
            format!("Press hotkey {key} in {app}")
        }
        "pressKey" => {
            let key = params.get("key").and_then(Value::as_str).unwrap_or("key");
            format!("Press key {key} in {app}")
        }
        "typeText" => {
            let len = params.get("text").and_then(Value::as_str).map(str::len).unwrap_or(0);
            format!("Type text ([redacted, {len} bytes]) in {app}")
        }
        "pasteText" => {
            let len = params.get("text").and_then(Value::as_str).map(str::len).unwrap_or(0);
            format!("Paste clipboard text ([redacted, {len} bytes]) in {app}")
        }
        "setValue" => {
            let len = params.get("value").and_then(Value::as_str).map(str::len).unwrap_or(0);
            format!("Set element value ([redacted, {len} bytes]) in {app}")
        }
        other => format!("Run {other} in {app}"),
    }
}

/// Verdict recorded in the JSONL session journal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PolicyVerdictKind {
    Allowed,
    AllowedWithConfirmation,
    DryRunPreview,
    ConfirmationRequired,
    Denied,
    Aborted,
    Paused,
}

/// Secret-safe target metadata stored in each JSONL journal record.
///
/// Raw clipboard payloads (`pasteText`), typed strings (`typeText`), element
/// values (`setValue`), and credential values are NEVER stored here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct JournalTarget {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_index: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element_index: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coordinates: Option<(f64, f64)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    pub redacted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload_bytes: Option<usize>,
}

impl JournalTarget {
    /// Extract strictly non-sensitive target metadata from request params.
    pub fn from_params(method: &str, params: &Value, risk: ActionRiskClass) -> Self {
        let app = params
            .get("app")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let window_id = params
            .get("windowId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let window_index = params.get("windowIndex").and_then(Value::as_i64);
        let element_index = params.get("elementIndex").and_then(Value::as_i64);
        let coordinates = match (
            params.get("x").and_then(Value::as_f64),
            params.get("y").and_then(Value::as_f64),
        ) {
            (Some(x), Some(y)) => Some((x, y)),
            _ => None,
        };
        let direction = params
            .get("direction")
            .and_then(Value::as_str)
            .map(str::to_owned);

        let is_credential_target = {
            let app_lower = lower_str(params, "app");
            let ctx = gather_target_context(params);
            is_password_manager_app(&app_lower)
                || CREDENTIAL_FIELD_PATTERNS.iter().any(|p| ctx.contains(p))
        };

        // Never log raw text/value/clipboard content, and redact single keys in credential contexts.
        let text_len = params.get("text").and_then(Value::as_str).map(str::len);
        let value_len = params.get("value").and_then(Value::as_str).map(str::len);
        let payload_bytes = text_len.or(value_len);
        let has_sensitive_payload = matches!(method, "pasteText" | "typeText" | "setValue")
            || payload_bytes.is_some()
            || is_credential_target;

        let key = if is_credential_target || matches!(method, "pasteText" | "typeText" | "setValue")
        {
            None
        } else {
            params.get("key").and_then(Value::as_str).map(str::to_owned)
        };

        let _ = risk;
        Self {
            app,
            window_id,
            window_index,
            element_index,
            coordinates,
            key,
            direction,
            redacted: has_sensitive_payload,
            payload_bytes,
        }
    }
}

/// One structured JSONL audit/replay record written by [`SessionJournal`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalEntry {
    pub timestamp_ms: u64,
    pub timestamp_iso: String,
    pub session_id: String,
    pub mode: ComputerExecutionMode,
    pub action: String,
    pub target: JournalTarget,
    pub risk: ActionRiskClass,
    pub policy_verdict: PolicyVerdictKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirm_id: Option<String>,
    pub latency_ms: u64,
    pub verification_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

/// Structured JSONL writer appending to `<base_dir>/<session-id>.jsonl`
/// (default: `~/.terminalx/computer-journals/<session-id>.jsonl`).
pub struct SessionJournal {
    base_dir: PathBuf,
    session_id: String,
    write_lock: Mutex<()>,
}

impl SessionJournal {
    /// Default directory: `~/.terminalx/computer-journals`.
    pub fn default_base_dir() -> PathBuf {
        dirs::home_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join(".terminalx")
            .join("computer-journals")
    }

    pub fn new(session_id: impl Into<String>) -> Self {
        Self::with_base_dir(Self::default_base_dir(), session_id)
    }

    pub fn with_base_dir(base_dir: PathBuf, session_id: impl Into<String>) -> Self {
        Self {
            base_dir,
            session_id: sanitize_session_id(&session_id.into()),
            write_lock: Mutex::new(()),
        }
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn path(&self) -> PathBuf {
        self.base_dir.join(format!("{}.jsonl", self.session_id))
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    /// Append one JSONL record atomically under the journal's write lock.
    pub fn record(&self, mut entry: JournalEntry) -> io::Result<()> {
        if entry.session_id.is_empty() {
            entry.session_id = self.session_id.clone();
        }
        let line = serde_json::to_string(&entry)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let _guard = self.write_lock.lock().unwrap_or_else(|p| p.into_inner());
        fs::create_dir_all(&self.base_dir)?;
        let path = self.path();
        let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        writeln!(file, "{line}")?;
        file.flush()?;
        Ok(())
    }

    /// Read all journal entries written to this session's JSONL file.
    pub fn read_entries(&self) -> io::Result<Vec<JournalEntry>> {
        let path = self.path();
        if !path.exists() {
            return Ok(Vec::new());
        }
        let file = fs::File::open(path)?;
        let reader = BufReader::new(file);
        let mut entries = Vec::new();
        for line in reader.lines() {
            let line = line?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let entry: JournalEntry = serde_json::from_str(trimmed)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
            entries.push(entry);
        }
        Ok(entries)
    }
}

fn sanitize_session_id(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(96)
        .collect();
    if cleaned.is_empty() {
        "default".to_string()
    } else {
        cleaned
    }
}

/// Decision produced by [`PolicyEngine::evaluate`] before an action touches a provider.
#[derive(Debug, Clone)]
pub enum PolicyDecision {
    Allow {
        classification: ActionClassification,
        consumed_confirm_id: Option<String>,
    },
    DryRunPreview {
        classification: ActionClassification,
        preview: Value,
    },
    Deny {
        code: &'static str,
        message: String,
        classification: ActionClassification,
        details: Option<Value>,
    },
    RequireConfirmation {
        pending: PendingConfirmation,
        classification: ActionClassification,
    },
}

/// Unified safety policy engine combining execution mode, deterministic risk
/// classification, non-bypassable [`ConfirmGate`], and [`SessionJournal`].
pub struct PolicyEngine {
    mode: RwLock<ComputerExecutionMode>,
    confirm_gate: Arc<ConfirmGate>,
    journal: Arc<SessionJournal>,
}

impl Default for PolicyEngine {
    fn default() -> Self {
        Self::new(
            ComputerExecutionMode::Drive,
            Arc::new(ConfirmGate::default()),
            Arc::new(SessionJournal::new(format!("session-{}", Uuid::new_v4()))),
        )
    }
}

impl PolicyEngine {
    pub fn new(
        initial_mode: ComputerExecutionMode,
        confirm_gate: Arc<ConfirmGate>,
        journal: Arc<SessionJournal>,
    ) -> Self {
        Self {
            mode: RwLock::new(initial_mode),
            confirm_gate,
            journal,
        }
    }

    pub fn with_journal_dir(initial_mode: ComputerExecutionMode, base_dir: PathBuf, session_id: impl Into<String>) -> Self {
        Self::new(
            initial_mode,
            Arc::new(ConfirmGate::default()),
            Arc::new(SessionJournal::with_base_dir(base_dir, session_id)),
        )
    }

    pub fn mode(&self) -> ComputerExecutionMode {
        *self.mode.read().unwrap_or_else(|p| p.into_inner())
    }

    pub fn set_mode(&self, next: ComputerExecutionMode) {
        *self.mode.write().unwrap_or_else(|p| p.into_inner()) = next;
    }

    pub fn confirm_gate(&self) -> &Arc<ConfirmGate> {
        &self.confirm_gate
    }

    pub fn journal(&self) -> &Arc<SessionJournal> {
        &self.journal
    }

    /// Evaluate a computer-use request against the active mode, risk classifier,
    /// and non-bypassable confirmation gate.
    pub fn evaluate(&self, method: &str, params: &Value) -> PolicyDecision {
        let classification = classify_action(method, params);
        let Some(action_method) = ActionMethod::from_wire(method) else {
            return PolicyDecision::Allow {
                classification,
                consumed_confirm_id: None,
            };
        };

        let mode = self.mode();
        match mode {
            ComputerExecutionMode::DryRun => {
                let target = JournalTarget::from_params(method, params, classification.risk);
                let preview = json!({
                    "dryRun": true,
                    "wouldExecute": false,
                    "mode": mode.as_str(),
                    "action": method,
                    "risk": classification.risk,
                    "reason": classification.reason,
                    "matchedRule": classification.matched_rule,
                    "requiresConfirmation": classification.risk == ActionRiskClass::Destructive,
                    "summary": build_safe_action_summary(method, params),
                    "target": target,
                });
                return PolicyDecision::DryRunPreview {
                    classification,
                    preview,
                };
            }
            ComputerExecutionMode::Guide => {
                return PolicyDecision::Deny {
                    code: "guide_mode_no_input",
                    message: "Computer use is in Guide ('Show Me') mode and cannot inject OS input. Use computer_annotate to highlight elements for the user, or switch mode to background or drive.".into(),
                    classification,
                    details: Some(json!({ "mode": mode.as_str(), "action": method })),
                };
            }
            ComputerExecutionMode::Background => {
                if let Err(reason) = validate_background_ax_only(action_method, params) {
                    return PolicyDecision::Deny {
                        code: "background_mode_violation",
                        message: reason,
                        classification,
                        details: Some(json!({ "mode": mode.as_str(), "action": method })),
                    };
                }
            }
            ComputerExecutionMode::Drive => {}
        }

        if classification.risk == ActionRiskClass::Destructive {
            let fingerprint = action_fingerprint(method, params);
            // Check whether a privileged UI call has already granted a one-time
            // approval matching this exact action fingerprint.
            if let Some(confirm_id) = params
                .get("confirmId")
                .or_else(|| params.get("confirm_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                match self
                    .confirm_gate
                    .consume_approved_once(confirm_id, &fingerprint)
                {
                    Ok(true) => {
                        return PolicyDecision::Allow {
                            classification,
                            consumed_confirm_id: Some(confirm_id.to_string()),
                        };
                    }
                    Ok(false) => {
                        // Never accept unapproved, denied, expired, or fabricated IDs.
                    }
                    Err(err) => {
                        return PolicyDecision::Deny {
                            code: "confirmation_mismatch",
                            message: err.message,
                            classification,
                            details: Some(json!({ "confirmId": confirm_id })),
                        };
                    }
                }
            }

            let pending =
                self.confirm_gate
                    .create_pending(method, params, &classification, fingerprint);
            return PolicyDecision::RequireConfirmation {
                pending,
                classification,
            };
        }

        PolicyDecision::Allow {
            classification,
            consumed_confirm_id: None,
        }
    }

    /// Record a completed or rejected request into the structured JSONL journal.
    /// Best-effort: logging errors are reported via `log::warn` and never crash actions.
    #[allow(clippy::too_many_arguments)]
    pub fn record_journal(
        &self,
        method: &str,
        params: &Value,
        risk: ActionRiskClass,
        verdict: PolicyVerdictKind,
        reason: Option<String>,
        confirm_id: Option<String>,
        latency_ms: u64,
        verification_status: impl Into<String>,
        error_code: Option<String>,
    ) {
        let entry = JournalEntry {
            timestamp_ms: now_epoch_ms(),
            timestamp_iso: Utc::now().to_rfc3339(),
            session_id: self.journal.session_id().to_string(),
            mode: self.mode(),
            action: method.to_string(),
            target: JournalTarget::from_params(method, params, risk),
            risk,
            policy_verdict: verdict,
            reason,
            confirm_id,
            latency_ms,
            verification_status: verification_status.into(),
            error_code,
        };
        if let Err(err) = self.journal.record(entry) {
            log::warn!("computer session journal write failed: {err}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn execution_mode_serializes_as_camel_case_and_parses_aliases() {
        assert_eq!(serde_json::to_string(&ComputerExecutionMode::DryRun).unwrap(), "\"dryRun\"");
        assert_eq!(serde_json::to_string(&ComputerExecutionMode::Guide).unwrap(), "\"guide\"");
        assert_eq!(serde_json::to_string(&ComputerExecutionMode::Background).unwrap(), "\"background\"");
        assert_eq!(serde_json::to_string(&ComputerExecutionMode::Drive).unwrap(), "\"drive\"");

        assert_eq!(ComputerExecutionMode::parse("dry-run"), Some(ComputerExecutionMode::DryRun));
        assert_eq!(ComputerExecutionMode::parse("dryRun"), Some(ComputerExecutionMode::DryRun));
        assert_eq!(ComputerExecutionMode::parse("show_me"), Some(ComputerExecutionMode::Guide));
        assert_eq!(ComputerExecutionMode::parse("background"), Some(ComputerExecutionMode::Background));
        assert_eq!(ComputerExecutionMode::parse("drive"), Some(ComputerExecutionMode::Drive));
        assert_eq!(ComputerExecutionMode::parse("turbo"), None);
    }

    #[test]
    fn classifier_identifies_read_only_standard_and_destructive_actions() {
        // ReadOnly
        for method in ["capabilities", "listApps", "listWindows", "getAppState", "annotate", "mode"] {
            let c = classify_action(method, &json!({ "app": "Finder" }));
            assert_eq!(c.risk, ActionRiskClass::ReadOnly, "method={method}");
        }

        // Standard
        let benign_click = classify_action(
            "click",
            &json!({ "app": "Safari", "elementIndex": 4, "elementLabel": "Reload" }),
        );
        assert_eq!(benign_click.risk, ActionRiskClass::Standard);

        let benign_type = classify_action(
            "typeText",
            &json!({ "app": "Notes", "text": "Meeting agenda for Tuesday" }),
        );
        assert_eq!(benign_type.risk, ActionRiskClass::Standard);

        // Destructive: delete/trash UI control
        let delete_btn = classify_action(
            "click",
            &json!({ "app": "Finder", "elementIndex": 9, "elementLabel": "Move to Trash" }),
        );
        assert_eq!(delete_btn.risk, ActionRiskClass::Destructive);
        assert_eq!(delete_btn.matched_rule.as_deref(), Some("ui_delete_control"));

        // Destructive: send/submit/pay/checkout UI control
        for label in ["Send", "Submit Form", "Pay Now", "Checkout", "Place Order"] {
            let c = classify_action(
                "click",
                &json!({ "app": "Safari", "elementIndex": 3, "elementLabel": label }),
            );
            assert_eq!(c.risk, ActionRiskClass::Destructive, "label={label}");
        }

        // Destructive: rm -rf / destructive shell text
        let rm_text = classify_action(
            "typeText",
            &json!({ "app": "Notes", "text": "rm -rf /tmp/prod" }),
        );
        assert_eq!(rm_text.risk, ActionRiskClass::Destructive);
        assert_eq!(rm_text.matched_rule.as_deref(), Some("destructive_text_command"));

        // Destructive: Cmd+Q and Cmd+Backspace in Finder
        let cmd_q = classify_action("hotkey", &json!({ "app": "Safari", "key": "Cmd+Q" }));
        assert_eq!(cmd_q.risk, ActionRiskClass::Destructive);
        assert_eq!(cmd_q.matched_rule.as_deref(), Some("hotkey_quit_app"));

        let cmd_bs_finder = classify_action(
            "hotkey",
            &json!({ "app": "Finder", "key": "Cmd+Backspace" }),
        );
        assert_eq!(cmd_bs_finder.risk, ActionRiskClass::Destructive);
        assert_eq!(cmd_bs_finder.matched_rule.as_deref(), Some("hotkey_delete_sensitive"));

        // Destructive: Cmd+Return in Mail
        let cmd_send = classify_action(
            "hotkey",
            &json!({ "app": "Mail", "key": "Cmd+Return" }),
        );
        assert_eq!(cmd_send.risk, ActionRiskClass::Destructive);
        assert_eq!(cmd_send.matched_rule.as_deref(), Some("hotkey_send_message"));

        // Destructive: external terminal outside TerminalX
        for term in ["Terminal", "com.apple.Terminal", "iTerm2", "Warp", "Ghostty"] {
            let c = classify_action("typeText", &json!({ "app": term, "text": "ls -la" }));
            assert_eq!(c.risk, ActionRiskClass::Destructive, "term={term}");
            assert_eq!(c.matched_rule.as_deref(), Some("external_terminal_execution"));
        }
        // Scrolling in external terminal does not execute commands
        let scroll_term = classify_action(
            "scroll",
            &json!({ "app": "Terminal", "elementIndex": 1, "direction": "down" }),
        );
        assert_eq!(scroll_term.risk, ActionRiskClass::Standard);

        // Destructive: credential fields & password managers
        let pw_field = classify_action(
            "typeText",
            &json!({ "app": "Safari", "elementRole": "AXSecureTextField", "text": "s3cr3t" }),
        );
        assert_eq!(pw_field.risk, ActionRiskClass::Destructive);
        assert_eq!(pw_field.matched_rule.as_deref(), Some("credential_field"));

        let onepass = classify_action(
            "click",
            &json!({ "app": "1Password", "elementIndex": 2 }),
        );
        assert_eq!(onepass.risk, ActionRiskClass::Destructive);
        assert_eq!(onepass.matched_rule.as_deref(), Some("credential_app"));
    }

    #[test]
    fn background_mode_enforces_ax_only_operations() {
        let dir = tempfile::tempdir().unwrap();
        let engine = PolicyEngine::with_journal_dir(
            ComputerExecutionMode::Background,
            dir.path().to_path_buf(),
            "bg-test",
        );

        // Allowed AX-only operations
        assert!(matches!(
            engine.evaluate("click", &json!({ "app": "Safari", "elementIndex": 2 })),
            PolicyDecision::Allow { .. }
        ));
        assert!(matches!(
            engine.evaluate("setValue", &json!({ "app": "Safari", "elementIndex": 2, "value": "hello" })),
            PolicyDecision::Allow { .. }
        ));
        assert!(matches!(
            engine.evaluate("scroll", &json!({ "app": "Safari", "elementIndex": 2, "direction": "down" })),
            PolicyDecision::Allow { .. }
        ));
        assert!(matches!(
            engine.evaluate("pressKey", &json!({ "app": "Safari", "key": "Tab", "postToPid": true })),
            PolicyDecision::Allow { .. }
        ));

        // Rejected foreground HID operations
        for (method, params) in [
            ("click", json!({ "app": "Safari", "x": 100, "y": 200 })),
            ("click", json!({ "app": "Safari", "elementIndex": 2, "restoreWindow": true })),
            ("click", json!({ "app": "Safari", "elementIndex": 2, "modifiers": "Cmd" })),
            ("click", json!({ "app": "Safari", "elementIndex": 2, "mouseButton": "right" })),
            ("scroll", json!({ "app": "Safari", "x": 100, "y": 200, "direction": "down" })),
            ("drag", json!({ "app": "Safari", "fromX": 1, "fromY": 1, "toX": 50, "toY": 50 })),
            ("pasteText", json!({ "app": "Safari", "text": "hello" })),
            ("hotkey", json!({ "app": "Safari", "key": "Cmd+C" })),
            ("typeText", json!({ "app": "Safari", "text": "hello" })),
        ] {
            match engine.evaluate(method, &params) {
                PolicyDecision::Deny { code, .. } => {
                    assert_eq!(code, "background_mode_violation", "method={method} params={params}");
                }
                other => panic!("expected background_mode_violation for {method}, got {other:?}"),
            }
        }
    }

    #[test]
    fn dry_run_and_guide_modes_never_execute_input() {
        let dir = tempfile::tempdir().unwrap();
        let engine = PolicyEngine::with_journal_dir(
            ComputerExecutionMode::DryRun,
            dir.path().to_path_buf(),
            "mode-test",
        );

        match engine.evaluate("click", &json!({ "app": "Finder", "elementIndex": 5, "elementLabel": "Delete" })) {
            PolicyDecision::DryRunPreview { preview, classification } => {
                assert_eq!(preview["dryRun"], true);
                assert_eq!(preview["wouldExecute"], false);
                assert_eq!(preview["requiresConfirmation"], true);
                assert_eq!(classification.risk, ActionRiskClass::Destructive);
            }
            other => panic!("expected DryRunPreview, got {other:?}"),
        }

        engine.set_mode(ComputerExecutionMode::Guide);
        match engine.evaluate("click", &json!({ "app": "Finder", "elementIndex": 5 })) {
            PolicyDecision::Deny { code, .. } => assert_eq!(code, "guide_mode_no_input"),
            other => panic!("expected guide_mode_no_input, got {other:?}"),
        }
        // Read-only & annotate still allowed in Guide mode.
        assert!(matches!(
            engine.evaluate("annotate", &json!({ "annotations": [] })),
            PolicyDecision::Allow { .. }
        ));
    }

    #[test]
    fn confirm_gate_is_non_bypassable_single_use_and_fingerprint_bound() {
        let dir = tempfile::tempdir().unwrap();
        let engine = PolicyEngine::with_journal_dir(
            ComputerExecutionMode::Drive,
            dir.path().to_path_buf(),
            "confirm-test",
        );

        let destructive_params = json!({
            "app": "Finder",
            "elementIndex": 7,
            "elementLabel": "Empty Trash",
            "approved": true,
            "bypassConfirm": true,
            "confirmVerdict": "approvedOnce"
        });

        // 1. Model-supplied bypass flags are ignored -> confirmation required.
        let confirm_id = match engine.evaluate("click", &destructive_params) {
            PolicyDecision::RequireConfirmation { pending, .. } => {
                assert!(pending.confirm_id.starts_with("cfm-"));
                pending.confirm_id
            }
            other => panic!("expected RequireConfirmation, got {other:?}"),
        };

        // 2. Retrying with an unapproved or fabricated confirm_id fails closed.
        let mut with_unapproved = destructive_params.clone();
        with_unapproved["confirmId"] = json!(confirm_id);
        assert!(matches!(
            engine.evaluate("click", &with_unapproved),
            PolicyDecision::RequireConfirmation { .. }
        ));

        let mut with_fake = destructive_params.clone();
        with_fake["confirmId"] = json!("cfm-fabricated");
        assert!(matches!(
            engine.evaluate("click", &with_fake),
            PolicyDecision::RequireConfirmation { .. }
        ));

        // 3. Privileged UI resolves ApprovedOnce.
        let verdict = engine
            .confirm_gate()
            .resolve_from_privileged_ui(&confirm_id, true)
            .unwrap();
        assert_eq!(verdict, ConfirmVerdict::ApprovedOnce);

        // 4. Attempting to reuse the approved confirm_id on a DIFFERENT action is denied.
        let different_action = json!({
            "app": "Finder",
            "elementIndex": 99,
            "elementLabel": "Delete Everything",
            "confirmId": confirm_id,
        });
        match engine.evaluate("click", &different_action) {
            PolicyDecision::Deny { code, .. } => assert_eq!(code, "confirmation_mismatch"),
            other => panic!("expected confirmation_mismatch, got {other:?}"),
        }

        // 5. Matching action succeeds ONCE.
        match engine.evaluate("click", &with_unapproved) {
            PolicyDecision::Allow { consumed_confirm_id, .. } => {
                assert_eq!(consumed_confirm_id.as_deref(), Some(confirm_id.as_str()));
            }
            other => panic!("expected Allow after privileged approval, got {other:?}"),
        }

        // 6. Replaying the same confirm_id a second time fails closed!
        assert!(matches!(
            engine.evaluate("click", &with_unapproved),
            PolicyDecision::RequireConfirmation { .. }
        ));
    }

    #[test]
    fn confirm_gate_wait_for_resolution_wakes_on_privileged_ui_decision() {
        let gate = Arc::new(ConfirmGate::new(Duration::from_secs(30)));
        let params = json!({ "app": "Safari", "key": "Cmd+Q" });
        let class = classify_action("hotkey", &params);
        let fp = action_fingerprint("hotkey", &params);
        let pending = gate.create_pending("hotkey", &params, &class, fp);
        let cid = pending.confirm_id.clone();

        let gate_bg = gate.clone();
        let cid_bg = cid.clone();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(15));
            gate_bg.resolve_from_privileged_ui(&cid_bg, false).unwrap()
        });

        let verdict = gate.wait_for_resolution(&cid, Duration::from_secs(2));
        assert_eq!(verdict, ConfirmVerdict::Denied);
        assert_eq!(handle.join().unwrap(), ConfirmVerdict::Denied);
    }

    #[test]
    fn session_journal_writes_jsonl_and_never_logs_clipboard_or_passwords() {
        let dir = tempfile::tempdir().unwrap();
        let engine = PolicyEngine::with_journal_dir(
            ComputerExecutionMode::Drive,
            dir.path().to_path_buf(),
            "../evil/session_42",
        );

        // Session ID is sanitized against path traversal.
        assert_eq!(engine.journal().session_id(), "evilsession_42");
        assert!(engine.journal().path().starts_with(dir.path()));

        let secret_clipboard = "SUPER_SECRET_CLIPBOARD_TOKEN_987654";
        let secret_password = "MyUltraSecretPassword!@#2026";

        engine.record_journal(
            "pasteText",
            &json!({ "app": "Notes", "text": secret_clipboard }),
            ActionRiskClass::Standard,
            PolicyVerdictKind::Allowed,
            None,
            None,
            12,
            "unverified:clipboard_paste",
            None,
        );
        engine.record_journal(
            "setValue",
            &json!({
                "app": "1Password",
                "elementIndex": 1,
                "elementRole": "AXSecureTextField",
                "value": secret_password
            }),
            ActionRiskClass::Destructive,
            PolicyVerdictKind::ConfirmationRequired,
            Some("Credential field requires confirmation".into()),
            Some("cfm-test-1".into()),
            3,
            "paused_for_confirmation",
            Some("confirmation_required".into()),
        );

        let raw_jsonl = fs::read_to_string(engine.journal().path()).unwrap();
        assert!(!raw_jsonl.contains(secret_clipboard), "clipboard secret leaked into journal!");
        assert!(!raw_jsonl.contains(secret_password), "password secret leaked into journal!");

        let entries = engine.journal().read_entries().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].action, "pasteText");
        assert!(entries[0].target.redacted);
        assert_eq!(entries[0].target.payload_bytes, Some(secret_clipboard.len()));
        assert_eq!(entries[0].latency_ms, 12);
        assert_eq!(entries[1].action, "setValue");
        assert!(entries[1].target.redacted);
        assert_eq!(entries[1].confirm_id.as_deref(), Some("cfm-test-1"));
    }
}
