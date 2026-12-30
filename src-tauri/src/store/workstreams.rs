//! Structured workstream reports and bounded append-only changelog under
//! `$TERMINALX_HOME/workstreams/`.
//!
//! - `reports.json`: atomic JSON store (`WorkstreamReportsState`) holding the
//!   optional Portfolio Manager session id and per-section `WorkstreamReport`s.
//! - `changelog.jsonl`: bounded append-only JSONL feed (`ChangelogEntry`),
//!   process-locked for concurrent writers and rotated to keep the newest
//!   5,000 entries whenever the cap is exceeded.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::store;

/// Maximum number of entries retained in `changelog.jsonl`.
pub const MAX_CHANGELOG_ENTRIES: usize = 5_000;
/// Default page size returned by [`list_changelog`] when `limit` is omitted.
pub const DEFAULT_CHANGELOG_LIMIT: usize = 100;
/// Lock acquisition timeout for workstreams store transactions.
const LOCK_TIMEOUT: Duration = Duration::from_secs(10);

const MAX_GOAL_CHARS: usize = 4_000;
const MAX_FINISH_LINE_CHARS: usize = 4_000;
const MAX_NOTE_CHARS: usize = 4_000;
const MAX_MILESTONES: usize = 200;
const MAX_SUMMARY_CHARS: usize = 1_000;
const MAX_DETAIL_CHARS: usize = 8_000;

/// Process-wide mutex paired with the sidecar OS file lock so intra-process
/// threads serialize without spinning and cross-process writers serialize via
/// `transaction::run`.
static WORKSTREAMS_MUTEX: Mutex<()> = Mutex::new(());
/// Cross-process delivery gate serializing guarded Portfolio Manager prompt
/// verification & physical writes (`runtime.session.sendPortfolioManager`)
/// against manager designation changes, session archival/deletion, and
/// `experimental.portfolio` writes/resets.
///
/// Strict acyclic lock order (NEVER acquired before `admission` or `TabRuntime`):
/// `admission` -> `TabRuntime` / `sharing` -> `PORTFOLIO_DELIVERY_MUTEX / .delivery.lock`
/// -> `index.lock` -> `settings.lock` -> `workstreams/.lock` -> `WRITE_FENCE_MUTEX`
/// -> `auth_relay::state` -> nonblocking write syscall.
static PORTFOLIO_DELIVERY_MUTEX: Mutex<()> = Mutex::new(());

/// Dedicated leaf process-local write fence held ONLY around the final
/// microsecond cancellation/lent-grant check and nonblocking physical write
/// syscall (NEVER across `.delivery.lock`, `index.lock`, `settings.lock`,
/// `workstreams/.lock`, or Keychain I/O). Allows Stop and lent-grant
/// revocation to fence in-flight writes without ever stalling behind
/// cross-process file locks.
static WRITE_FENCE_MUTEX: Mutex<()> = Mutex::new(());

/// Cross-process guard for [`lock_portfolio_delivery`]. Always acquired AFTER
/// `admission` / `TabRuntime` (when held) and BEFORE `index.lock`,
/// `settings.lock`, `workstreams/.lock`, and [`lock_in_proc_delivery`].
pub(crate) struct PortfolioDeliveryGuard {
    _file: std::fs::File,
    _in_proc: std::sync::MutexGuard<'static, ()>,
}

/// Acquire the leaf process-local write cancellation fence (`WRITE_FENCE_MUTEX`).
pub(crate) fn lock_in_proc_delivery() -> std::sync::MutexGuard<'static, ()> {
    WRITE_FENCE_MUTEX.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn lock_portfolio_delivery() -> Result<PortfolioDeliveryGuard> {
    let in_proc = PORTFOLIO_DELIVERY_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let dir = workstreams_dir()?;
    let file = store::transaction::write_lock(&dir.join(".delivery.lock"), LOCK_TIMEOUT)?;
    Ok(PortfolioDeliveryGuard { _file: file, _in_proc: in_proc })
}

fn verify_live_portfolio_manager_inner(session_id: &str, tab_id: Option<&str>) -> Result<()> {
    let dir = workstreams_dir()?;
    crate::store::index::with_transaction_lock(|| {
        if !crate::store::settings::portfolio_enabled_fresh()? {
            bail!("Portfolio & workstreams is turned off in Settings → Experimental.");
        }
        let reports = {
            let _in_proc = WORKSTREAMS_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
            let _file = store::transaction::write_lock(&lock_path(&dir), LOCK_TIMEOUT)?;
            load_reports_in(&dir)?
        };
        if reports.portfolio_manager_session_id.as_deref() != Some(session_id) {
            bail!("Portfolio Manager changed before the request could be delivered.");
        }
        let (live_sessions, _) = crate::store::index::load_sessions_and_sections_uncached()?;
        let Some(entry) = live_sessions.iter().find(|s| s.id == session_id) else {
            bail!("Portfolio Manager session no longer exists.");
        };
        if entry.archived {
            bail!("Portfolio Manager session is archived and cannot receive Portfolio requests.");
        }
        if let Some(tab_id) = tab_id {
            if !entry.tabs.iter().any(|t| t.id == tab_id) {
                bail!("Portfolio Manager tab no longer exists.");
            }
        }
        Ok(())
    })
}

/// Verify under an active [`PortfolioDeliveryGuard`] that `experimental.portfolio`
/// is enabled on disk, `session_id` is still the designated Portfolio Manager,
/// and that session exists and is not archived.
#[cfg(test)]
pub(crate) fn verify_live_portfolio_manager_locked(session_id: &str) -> Result<()> {
    verify_live_portfolio_manager_inner(session_id, None)
}

/// Verify under an active [`PortfolioDeliveryGuard`] that `experimental.portfolio`
/// is enabled on disk, `session_id` is still the live non-archived Portfolio
/// Manager, and `tab_id` still exists in that session.
pub(crate) fn verify_live_portfolio_manager_tab_locked(session_id: &str, tab_id: &str) -> Result<()> {
    verify_live_portfolio_manager_inner(session_id, Some(tab_id))
}

/// Acquire [`lock_portfolio_delivery`] and verify `session_id` is still the live,
/// non-archived Portfolio Manager while `experimental.portfolio` is enabled.
#[cfg(test)]
pub(crate) fn verify_live_portfolio_manager(session_id: &str) -> Result<()> {
    let _delivery = lock_portfolio_delivery()?;
    verify_live_portfolio_manager_locked(session_id)
}

/// Acquire [`lock_portfolio_delivery`] and verify `session_id`/`tab_id` is still
/// a live tab of the non-archived Portfolio Manager while `experimental.portfolio` is enabled.
pub(crate) fn verify_live_portfolio_manager_tab(session_id: &str, tab_id: &str) -> Result<()> {
    let _delivery = lock_portfolio_delivery()?;
    verify_live_portfolio_manager_tab_locked(session_id, tab_id)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkstreamMilestoneStatus {
    NotStarted,
    InProgress,
    Done,
    Blocked,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkstreamMilestone {
    pub id: String,
    pub title: String,
    pub status: WorkstreamMilestoneStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub est_hours_left: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub basis: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkstreamMilestoneInput {
    #[serde(default)]
    pub id: Option<String>,
    pub title: String,
    pub status: WorkstreamMilestoneStatus,
    #[serde(default)]
    pub est_hours_left: Option<f64>,
    #[serde(default)]
    pub basis: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkstreamReport {
    pub section_id: String,
    pub goal: String,
    pub finish_line: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cadence_note: Option<String>,
    #[serde(default)]
    pub milestones: Vec<WorkstreamMilestone>,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_by_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_by_label: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkstreamReportsState {
    #[serde(default)]
    pub portfolio_manager_session_id: Option<String>,
    #[serde(default)]
    pub reports: BTreeMap<String, WorkstreamReport>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishReportInput {
    pub section_id: String,
    pub goal: String,
    pub finish_line: String,
    #[serde(default)]
    pub cadence_note: Option<String>,
    #[serde(default)]
    pub milestones: Vec<WorkstreamMilestoneInput>,
    #[serde(default)]
    pub updated_by_session_id: Option<String>,
    #[serde(default)]
    pub updated_by_label: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChangelogKind {
    PriorityChange,
    QuotaRebalance,
    MilestoneDone,
    ReportUpdated,
    SidebarEdit,
    Decision,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogEntry {
    pub id: String,
    pub ts: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section_id: Option<String>,
    pub kind: ChangelogKind,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revert_edit_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendChangelogInput {
    #[serde(default)]
    pub section_id: Option<String>,
    pub kind: ChangelogKind,
    pub summary: String,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub actor_session_id: Option<String>,
    #[serde(default)]
    pub actor_label: Option<String>,
    #[serde(default)]
    pub revert_edit_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogQuery {
    #[serde(default)]
    pub section_id: Option<String>,
    #[serde(default)]
    pub kind: Option<ChangelogKind>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub before: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogPage {
    pub entries: Vec<ChangelogEntry>,
    pub has_more: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_before: Option<String>,
}

pub fn workstreams_dir() -> Result<PathBuf> {
    store::ensure_dir(store::root()?.join("workstreams"))
}

fn reports_path(dir: &Path) -> PathBuf {
    dir.join("reports.json")
}

fn changelog_path(dir: &Path) -> PathBuf {
    dir.join("changelog.jsonl")
}

fn lock_path(dir: &Path) -> PathBuf {
    dir.join(".lock")
}

fn clean_optional(value: Option<String>, max_chars: usize, field: &str) -> Result<Option<String>> {
    let Some(raw) = value else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    ensure!(
        trimmed.chars().count() <= max_chars,
        "{field} must be at most {max_chars} characters."
    );
    Ok(Some(trimmed.to_owned()))
}

fn clean_required(value: String, max_chars: usize, field: &str) -> Result<String> {
    let trimmed = value.trim();
    ensure!(!trimmed.is_empty(), "{field} must not be empty.");
    ensure!(
        trimmed.chars().count() <= max_chars,
        "{field} must be at most {max_chars} characters."
    );
    Ok(trimmed.to_owned())
}

fn clean_id(value: &str, field: &str) -> Result<String> {
    let trimmed = value.trim();
    ensure!(
        !trimmed.is_empty() && trimmed.len() <= 128 && !trimmed.chars().any(char::is_control),
        "Invalid {field}."
    );
    Ok(trimmed.to_owned())
}

fn load_reports_in(dir: &Path) -> Result<WorkstreamReportsState> {
    store::read_json_or_quarantine(&reports_path(dir))
}

pub fn load_reports() -> Result<WorkstreamReportsState> {
    load_reports_in(&workstreams_dir()?)
}

fn normalize_milestones(
    inputs: Vec<WorkstreamMilestoneInput>,
    previous: Option<&WorkstreamReport>,
    now: &str,
) -> Result<(Vec<WorkstreamMilestone>, Vec<WorkstreamMilestone>)> {
    ensure!(
        inputs.len() <= MAX_MILESTONES,
        "A workstream report may include at most {MAX_MILESTONES} milestones."
    );
    let prev_by_id: HashMap<&str, &WorkstreamMilestone> = previous
        .map(|report| report.milestones.iter().map(|m| (m.id.as_str(), m)).collect())
        .unwrap_or_default();

    let mut normalized = Vec::with_capacity(inputs.len());
    let mut newly_done = Vec::new();
    let mut seen_ids = std::collections::HashSet::with_capacity(inputs.len());

    for input in inputs {
        let title = clean_required(input.title, 400, "Milestone title")?;
        let id = match input.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(existing) => clean_id(existing, "milestone id")?,
            None => Uuid::now_v7().to_string(),
        };
        if !seen_ids.insert(id.clone()) {
            bail!("Duplicate milestone id.");
        }
        if let Some(hours) = input.est_hours_left {
            ensure!(
                hours.is_finite() && hours >= 0.0,
                "Milestone estHoursLeft must be a non-negative finite number."
            );
        }
        let basis = clean_optional(input.basis, MAX_NOTE_CHARS, "Milestone basis")?;
        let prev = prev_by_id.get(id.as_str()).copied();
        let unchanged = prev.is_some_and(|p| {
            p.title == title
                && p.status == input.status
                && p.est_hours_left == input.est_hours_left
                && p.basis == basis
        });
        let updated_at = match input
            .updated_at
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(ts) => ts.to_owned(),
            None if unchanged => prev
                .map(|p| p.updated_at.clone())
                .unwrap_or_else(|| now.to_owned()),
            None => now.to_owned(),
        };
        let milestone = WorkstreamMilestone {
            id,
            title,
            status: input.status,
            est_hours_left: input.est_hours_left,
            basis,
            updated_at,
        };
        let was_done = prev.is_some_and(|p| p.status == WorkstreamMilestoneStatus::Done);
        if milestone.status == WorkstreamMilestoneStatus::Done && !was_done {
            newly_done.push(milestone.clone());
        }
        normalized.push(milestone);
    }
    Ok((normalized, newly_done))
}

fn format_progress_summary(milestones: &[WorkstreamMilestone]) -> String {
    if milestones.is_empty() {
        return "Updated workstream report".to_owned();
    }
    let done = milestones
        .iter()
        .filter(|m| m.status == WorkstreamMilestoneStatus::Done)
        .count();
    let total = milestones.len();
    let est_hours: f64 = milestones
        .iter()
        .filter(|m| m.status != WorkstreamMilestoneStatus::Done)
        .filter_map(|m| m.est_hours_left)
        .sum();
    if est_hours > 0.0 {
        let rounded = (est_hours * 10.0).round() / 10.0;
        format!("Updated workstream report ({done}/{total} done · ~{rounded} h left)")
    } else {
        format!("Updated workstream report ({done}/{total} done)")
    }
}

/// Slack above `cap` before compacting large changelogs on disk so steady-state
/// appends at the 5,000-entry retention ceiling avoid rewriting the entire file
/// on every single write. `list_changelog_in` still enforces the logical cap.
const CHANGELOG_ROTATION_HYSTERESIS: usize = 256;

/// Conservative minimum byte size of a serialized `ChangelogEntry` JSON line.
/// Any file smaller than `cap * MIN_CHANGELOG_LINE_BYTES` cannot hold more than
/// `cap` valid JSON entries, letting appends skip the full-file read entirely.
const MIN_CHANGELOG_LINE_BYTES: usize = 32;

fn append_changelog_entries_locked(
    dir: &Path,
    entries: &[ChangelogEntry],
    cap: usize,
) -> Result<()> {
    if entries.is_empty() {
        return Ok(());
    }
    let path = changelog_path(dir);
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&path)
            .with_context(|| format!("open {}", path.display()))?
    };
    #[cfg(not(unix))]
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .with_context(|| format!("open {}", path.display()))?;

    for entry in entries {
        let line = serde_json::to_string(entry)?;
        file.write_all(line.as_bytes())?;
        file.write_all(b"\n")?;
    }
    file.flush()?;
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(u64::MAX);
    drop(file);

    // Small files cannot exceed `cap` valid JSONL entries, so skip reading the
    // whole file back on every append while well below the retention ceiling.
    if file_len <= cap.saturating_mul(MIN_CHANGELOG_LINE_BYTES) as u64 {
        return Ok(());
    }

    // For large retention caps (such as the 5,000-entry default), allow a small
    // hysteresis window before rewriting the full file so sustained writes do
    // not turn into O(N) rewrite-and-fsync storms on every append.
    let rotate_threshold = if cap >= CHANGELOG_ROTATION_HYSTERESIS {
        cap.saturating_add(CHANGELOG_ROTATION_HYSTERESIS)
    } else {
        cap
    };

    let raw = fs::read(&path).with_context(|| format!("read {}", path.display()))?;
    let mut non_empty_lines: Vec<&[u8]> = raw
        .split(|&b| b == b'\n')
        .map(trim_ascii_ws)
        .filter(|line| !line.is_empty())
        .collect();
    if non_empty_lines.len() > rotate_threshold {
        let mut kept_rev: Vec<&[u8]> = Vec::with_capacity(cap);
        for line in non_empty_lines.drain(..).rev() {
            if serde_json::from_slice::<ChangelogEntry>(line).is_ok() {
                kept_rev.push(line);
                if kept_rev.len() >= cap {
                    break;
                }
            }
        }
        kept_rev.reverse();
        let total_bytes: usize = kept_rev.iter().map(|l| l.len() + 1).sum();
        let mut buf = Vec::with_capacity(total_bytes);
        for line in kept_rev {
            buf.extend_from_slice(line);
            buf.push(b'\n');
        }
        store::write_atomic(&path, &buf)?;
    }
    Ok(())
}

fn trim_ascii_ws(mut slice: &[u8]) -> &[u8] {
    while let Some((&first, rest)) = slice.split_first() {
        if first.is_ascii_whitespace() {
            slice = rest;
        } else {
            break;
        }
    }
    while let Some((&last, rest)) = slice.split_last() {
        if last.is_ascii_whitespace() {
            slice = rest;
        } else {
            break;
        }
    }
    slice
}

fn publish_report_in_authorized<E, F>(
    dir: &Path,
    input: PublishReportInput,
    cap: usize,
    authorize: F,
) -> std::result::Result<WorkstreamReport, E>
where
    E: From<anyhow::Error>,
    F: FnOnce(&WorkstreamReportsState) -> std::result::Result<(Option<String>, Option<String>), E>,
{
    let section_id = clean_id(&input.section_id, "sectionId")?;
    let goal = clean_required(input.goal, MAX_GOAL_CHARS, "goal")?;
    let finish_line = clean_required(input.finish_line, MAX_FINISH_LINE_CHARS, "finishLine")?;
    let cadence_note = clean_optional(input.cadence_note, MAX_NOTE_CHARS, "cadenceNote")?;
    let fallback_session_id = input
        .updated_by_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| clean_id(s, "updatedBySessionId"))
        .transpose()?;
    let fallback_label = clean_optional(input.updated_by_label, 200, "updatedByLabel")?;

    store::ensure_dir(dir.to_path_buf())?;
    let _in_proc = WORKSTREAMS_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let mut auth_err: Option<E> = None;
    let res = store::transaction::run(&lock_path(dir), LOCK_TIMEOUT, || {
        let mut state = load_reports_in(dir)?;
        let (auth_session_id, auth_label) = match authorize(&state) {
            Ok(pair) => pair,
            Err(err) => {
                auth_err = Some(err);
                return Ok(None);
            }
        };
        let updated_by_session_id = auth_session_id.or(fallback_session_id);
        let updated_by_label = auth_label.or(fallback_label);
        let now = Utc::now().to_rfc3339();
        let previous = state.reports.get(&section_id);
        let (milestones, newly_done) =
            normalize_milestones(input.milestones, previous, &now)?;

        let report = WorkstreamReport {
            section_id: section_id.clone(),
            goal,
            finish_line,
            cadence_note,
            milestones,
            updated_at: now.clone(),
            updated_by_session_id: updated_by_session_id.clone(),
            updated_by_label: updated_by_label.clone(),
        };

        state.reports.insert(section_id.clone(), report.clone());
        store::write_json(&reports_path(dir), &state)?;

        let mut log_entries = Vec::with_capacity(1 + newly_done.len());
        log_entries.push(ChangelogEntry {
            id: Uuid::now_v7().to_string(),
            ts: now.clone(),
            section_id: Some(section_id.clone()),
            kind: ChangelogKind::ReportUpdated,
            summary: format_progress_summary(&report.milestones),
            detail: Some(report.goal.clone()),
            actor_session_id: updated_by_session_id.clone(),
            actor_label: updated_by_label.clone(),
            revert_edit_id: None,
        });
        for done_milestone in newly_done {
            log_entries.push(ChangelogEntry {
                id: Uuid::now_v7().to_string(),
                ts: now.clone(),
                section_id: Some(section_id.clone()),
                kind: ChangelogKind::MilestoneDone,
                summary: format!("Milestone completed: {}", done_milestone.title),
                detail: done_milestone.basis,
                actor_session_id: updated_by_session_id.clone(),
                actor_label: updated_by_label.clone(),
                revert_edit_id: None,
            });
        }
        append_changelog_entries_locked(dir, &log_entries, cap)?;
        Ok(Some(report))
    });
    if let Some(err) = auth_err {
        return Err(err);
    }
    match res {
        Ok(Some(report)) => Ok(report),
        Ok(None) => Err(anyhow::anyhow!("report publication aborted").into()),
        Err(err) => Err(err.into()),
    }
}

#[cfg(test)]
fn publish_report_in(dir: &Path, input: PublishReportInput, cap: usize) -> Result<WorkstreamReport> {
    publish_report_in_authorized::<anyhow::Error, _>(dir, input, cap, |_| Ok((None, None)))
}

#[cfg(test)]
pub fn publish_report(input: PublishReportInput) -> Result<WorkstreamReport> {
    publish_report_in(&workstreams_dir()?, input, MAX_CHANGELOG_ENTRIES)
}

/// Atomically serialize authorization against `index.lock` + `workstreams/.lock`
/// before committing a workstream report, preventing a concurrent manager
/// revocation (`set_portfolio_manager` or `sections.manage`) from racing.
pub fn publish_report_authorized<E, F>(
    input: PublishReportInput,
    authorize: F,
) -> std::result::Result<WorkstreamReport, E>
where
    E: From<anyhow::Error>,
    F: FnOnce(&WorkstreamReportsState) -> std::result::Result<(Option<String>, Option<String>), E>,
{
    let dir = workstreams_dir()?;
    let mut inner_err: Option<E> = None;
    let locked = crate::store::index::with_transaction_lock(|| {
        match publish_report_in_authorized::<E, _>(&dir, input, MAX_CHANGELOG_ENTRIES, authorize) {
            Ok(report) => Ok(Some(report)),
            Err(err) => {
                inner_err = Some(err);
                Ok(None)
            }
        }
    });
    if let Some(err) = inner_err {
        return Err(err);
    }
    match locked {
        Ok(Some(report)) => Ok(report),
        Ok(None) => Err(anyhow::anyhow!("report publication aborted").into()),
        Err(err) => Err(err.into()),
    }
}

fn set_portfolio_manager_in_authorized<E, F>(
    dir: &Path,
    session_id: Option<String>,
    only_if_no_live_manager: bool,
    authorize: F,
) -> std::result::Result<WorkstreamReportsState, E>
where
    E: From<anyhow::Error>,
    F: FnOnce() -> std::result::Result<(), E>,
{
    let cleaned = session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| clean_id(s, "sessionId"))
        .transpose()?;
    store::ensure_dir(dir.to_path_buf())?;
    let _in_proc = WORKSTREAMS_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let mut auth_err: Option<E> = None;
    let res = store::transaction::run(&lock_path(dir), LOCK_TIMEOUT, || {
        if let Err(err) = authorize() {
            auth_err = Some(err);
            return Ok(None);
        }
        let mut live_sessions_cache = None;
        if let Some(ref sid) = cleaned {
            ensure!(
                !crate::store::index::local_sections::is_remote_session_key(sid),
                "Portfolio Manager must be a local session."
            );
            let (live_sessions, _) = crate::store::index::load_sessions_and_sections_uncached()?;
            ensure!(
                live_sessions.iter().any(|s| s.id == *sid && !s.archived),
                "Portfolio Manager session must be a live, non-archived local session."
            );
            live_sessions_cache = Some(live_sessions);
        }
        let mut state = load_reports_in(dir)?;
        if only_if_no_live_manager {
            if let Some(ref existing_id) = state.portfolio_manager_session_id {
                if cleaned.as_deref() != Some(existing_id.as_str()) {
                    let live_sessions = match live_sessions_cache {
                        Some(sessions) => sessions,
                        None => crate::store::index::load_sessions_and_sections_uncached()?.0,
                    };
                    if live_sessions.iter().any(|s| s.id == *existing_id && !s.archived) {
                        bail!("A live Portfolio Manager is already designated.");
                    }
                }
            }
        }
        state.portfolio_manager_session_id = cleaned;
        store::write_json(&reports_path(dir), &state)?;
        Ok(Some(state))
    });
    if let Some(err) = auth_err {
        return Err(err);
    }
    match res {
        Ok(Some(state)) => Ok(state),
        Ok(None) => Err(anyhow::anyhow!("portfolio manager update aborted").into()),
        Err(err) => Err(err.into()),
    }
}

#[cfg(test)]
pub fn set_portfolio_manager(session_id: Option<String>) -> Result<WorkstreamReportsState> {
    set_portfolio_manager_cas_authorized::<anyhow::Error, _>(session_id, false, || Ok(()))
}

/// Atomically serialize authorization and optional compare-and-set
/// (`only_if_no_live_manager`) against `index.lock` + `workstreams/.lock`
/// so two concurrent windows cannot both create and designate competing
/// Portfolio Manager threads.
pub fn set_portfolio_manager_cas_authorized<E, F>(
    session_id: Option<String>,
    only_if_no_live_manager: bool,
    authorize: F,
) -> std::result::Result<WorkstreamReportsState, E>
where
    E: From<anyhow::Error>,
    F: FnOnce() -> std::result::Result<(), E>,
{
    let _delivery = lock_portfolio_delivery()?;
    let dir = workstreams_dir()?;
    let mut inner_err: Option<E> = None;
    let locked = crate::store::index::with_transaction_lock(|| {
        match set_portfolio_manager_in_authorized::<E, _>(
            &dir,
            session_id,
            only_if_no_live_manager,
            authorize,
        ) {
            Ok(state) => Ok(Some(state)),
            Err(err) => {
                inner_err = Some(err);
                Ok(None)
            }
        }
    });
    if let Some(err) = inner_err {
        return Err(err);
    }
    match locked {
        Ok(Some(state)) => Ok(state),
        Ok(None) => Err(anyhow::anyhow!("portfolio manager update aborted").into()),
        Err(err) => Err(err.into()),
    }
}

fn append_changelog_in_authorized<E, F>(
    dir: &Path,
    input: AppendChangelogInput,
    cap: usize,
    authorize: F,
) -> std::result::Result<ChangelogEntry, E>
where
    E: From<anyhow::Error>,
    F: FnOnce(&WorkstreamReportsState) -> std::result::Result<(Option<String>, Option<String>), E>,
{
    let section_id = input
        .section_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| clean_id(s, "sectionId"))
        .transpose()?;
    let summary = clean_required(input.summary, MAX_SUMMARY_CHARS, "summary")?;
    let detail = clean_optional(input.detail, MAX_DETAIL_CHARS, "detail")?;
    let fallback_actor_session_id = input
        .actor_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| clean_id(s, "actorSessionId"))
        .transpose()?;
    let fallback_actor_label = clean_optional(input.actor_label, 200, "actorLabel")?;
    let revert_edit_id = input
        .revert_edit_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| clean_id(s, "revertEditId"))
        .transpose()?;

    store::ensure_dir(dir.to_path_buf())?;
    let _in_proc = WORKSTREAMS_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let mut auth_err: Option<E> = None;
    let res = store::transaction::run(&lock_path(dir), LOCK_TIMEOUT, || {
        let state = load_reports_in(dir)?;
        let (auth_actor_id, auth_actor_label) = match authorize(&state) {
            Ok(pair) => pair,
            Err(err) => {
                auth_err = Some(err);
                return Ok(None);
            }
        };
        let entry = ChangelogEntry {
            id: Uuid::now_v7().to_string(),
            ts: Utc::now().to_rfc3339(),
            section_id,
            kind: input.kind,
            summary,
            detail,
            actor_session_id: auth_actor_id.or(fallback_actor_session_id),
            actor_label: auth_actor_label.or(fallback_actor_label),
            revert_edit_id,
        };
        append_changelog_entries_locked(dir, std::slice::from_ref(&entry), cap)?;
        Ok(Some(entry))
    });
    if let Some(err) = auth_err {
        return Err(err);
    }
    match res {
        Ok(Some(entry)) => Ok(entry),
        Ok(None) => Err(anyhow::anyhow!("changelog append aborted").into()),
        Err(err) => Err(err.into()),
    }
}

fn append_changelog_in(
    dir: &Path,
    input: AppendChangelogInput,
    cap: usize,
) -> Result<ChangelogEntry> {
    append_changelog_in_authorized::<anyhow::Error, _>(dir, input, cap, |_| Ok((None, None)))
}

pub fn append_changelog(input: AppendChangelogInput) -> Result<ChangelogEntry> {
    append_changelog_in(&workstreams_dir()?, input, MAX_CHANGELOG_ENTRIES)
}

/// Atomically serialize authorization against `index.lock` + `workstreams/.lock`
/// before appending a changelog entry, preventing a concurrent manager
/// revocation from racing with commit.
pub fn append_changelog_authorized<E, F>(
    input: AppendChangelogInput,
    authorize: F,
) -> std::result::Result<ChangelogEntry, E>
where
    E: From<anyhow::Error>,
    F: FnOnce(&WorkstreamReportsState) -> std::result::Result<(Option<String>, Option<String>), E>,
{
    let dir = workstreams_dir()?;
    let mut inner_err: Option<E> = None;
    let locked = crate::store::index::with_transaction_lock(|| {
        match append_changelog_in_authorized::<E, _>(&dir, input, MAX_CHANGELOG_ENTRIES, authorize) {
            Ok(entry) => Ok(Some(entry)),
            Err(err) => {
                inner_err = Some(err);
                Ok(None)
            }
        }
    });
    if let Some(err) = inner_err {
        return Err(err);
    }
    match locked {
        Ok(Some(entry)) => Ok(entry),
        Ok(None) => Err(anyhow::anyhow!("changelog append aborted").into()),
        Err(err) => Err(err.into()),
    }
}

fn list_changelog_in(dir: &Path, query: ChangelogQuery) -> Result<ChangelogPage> {
    let path = changelog_path(dir);
    let raw = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ChangelogPage {
                entries: Vec::new(),
                has_more: false,
                next_before: None,
            });
        }
        Err(err) => return Err(err).with_context(|| format!("read {}", path.display())),
    };

    let section_filter = query
        .section_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let before = query
        .before
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let limit = query
        .limit
        .unwrap_or(DEFAULT_CHANGELOG_LIMIT)
        .clamp(1, MAX_CHANGELOG_ENTRIES);

    let matches_filters = |entry: &ChangelogEntry| -> bool {
        section_filter.is_none_or(|sid| entry.section_id.as_deref() == Some(sid))
            && query.kind.is_none_or(|kind| entry.kind == kind)
    };

    // Walk newest-first from the tail of the JSONL file within the logical
    // MAX_CHANGELOG_ENTRIES retention window, stopping as soon as we have
    // collected `limit + 1` matching entries so default page reads avoid
    // deserializing the entire 5,000-entry history.
    let mut seen_valid = 0usize;
    let mut found_before_id = before.is_none();
    let mut id_matched: Vec<ChangelogEntry> = Vec::with_capacity((limit + 1).min(256));
    let mut ts_fallback: Vec<ChangelogEntry> = if before.is_some() {
        Vec::with_capacity((limit + 1).min(256))
    } else {
        Vec::new()
    };

    for line in raw.split(|&b| b == b'\n').rev() {
        let trimmed = trim_ascii_ws(line);
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_slice::<ChangelogEntry>(trimmed) else {
            continue;
        };
        seen_valid += 1;
        if seen_valid > MAX_CHANGELOG_ENTRIES {
            break;
        }

        if let Some(cursor) = before {
            if !found_before_id {
                if entry.id == cursor {
                    found_before_id = true;
                    continue;
                }
                if ts_fallback.len() <= limit
                    && entry.ts.as_str() < cursor
                    && matches_filters(&entry)
                {
                    ts_fallback.push(entry);
                }
                continue;
            }
        }

        if matches_filters(&entry) {
            id_matched.push(entry);
            if id_matched.len() > limit {
                break;
            }
        }
    }

    let mut collected = if found_before_id {
        id_matched
    } else {
        ts_fallback
    };
    let has_more = collected.len() > limit;
    collected.truncate(limit);
    let next_before = if has_more {
        collected.last().map(|entry| entry.id.clone())
    } else {
        None
    };

    Ok(ChangelogPage {
        entries: collected,
        has_more,
        next_before,
    })
}

pub fn list_changelog(query: ChangelogQuery) -> Result<ChangelogPage> {
    list_changelog_in(&workstreams_dir()?, query)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn milestone(
        id: Option<&str>,
        title: &str,
        status: WorkstreamMilestoneStatus,
        est: Option<f64>,
        basis: Option<&str>,
    ) -> WorkstreamMilestoneInput {
        WorkstreamMilestoneInput {
            id: id.map(str::to_owned),
            title: title.to_owned(),
            status,
            est_hours_left: est,
            basis: basis.map(str::to_owned),
            updated_at: None,
        }
    }

    #[test]
    fn reports_crud_and_camel_case_serialization_roundtrip() {
        let _home = crate::store::temp_home();
        assert_eq!(load_reports().unwrap(), WorkstreamReportsState::default());

        // Remote or nonexistent sessions cannot be designated as Portfolio Manager.
        assert!(set_portfolio_manager(Some("missing-pm".into())).is_err());
        assert!(set_portfolio_manager(Some("machine:gpu-1:proj-1:sess-1".into())).is_err());

        let pm_entry: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "pm-1",
            "projectPath": "/repo",
            "cwd": "/repo",
            "title": "Portfolio Manager",
            "created": "2026-12-01T00:00:00Z",
            "modified": "2026-12-01T00:00:00Z",
            "archived": false,
            "tabs": []
        }))
        .unwrap();
        let pm2_entry: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "pm-2",
            "projectPath": "/repo",
            "cwd": "/repo",
            "title": "Competing Portfolio Manager",
            "created": "2026-12-01T00:00:00Z",
            "modified": "2026-12-01T00:00:00Z",
            "archived": false,
            "tabs": []
        }))
        .unwrap();
        let archived_entry: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "pm-archived",
            "projectPath": "/repo",
            "cwd": "/repo",
            "title": "Archived PM",
            "created": "2026-12-01T00:00:00Z",
            "modified": "2026-12-01T00:00:00Z",
            "archived": true,
            "tabs": []
        }))
        .unwrap();
        crate::store::index::save(&[pm_entry, pm2_entry, archived_entry]).unwrap();

        // Archived sessions cannot be designated as Portfolio Manager.
        assert!(set_portfolio_manager(Some("pm-archived".into())).is_err());

        let updated_state = set_portfolio_manager_cas_authorized::<anyhow::Error, _>(
            Some("pm-1".into()),
            true,
            || Ok(()),
        )
        .unwrap();
        assert_eq!(updated_state.portfolio_manager_session_id.as_deref(), Some("pm-1"));

        // Competing CAS designation must fail while pm-1 is live.
        assert!(set_portfolio_manager_cas_authorized::<anyhow::Error, _>(
            Some("pm-2".into()),
            true,
            || Ok(()),
        )
        .is_err());
        assert_eq!(load_reports().unwrap().portfolio_manager_session_id.as_deref(), Some("pm-1"));

        let saved = publish_report(PublishReportInput {
            section_id: "sec-schema".into(),
            goal: "Unify v3 schema".into(),
            finish_line: "Eval harness and Explorer read v3 with zero regression".into(),
            cadence_note: Some("Check daily".into()),
            milestones: vec![
                milestone(Some("m1"), "Wave 1 foundations", WorkstreamMilestoneStatus::Done, None, Some("Landed on main")),
                milestone(Some("m2"), "Wave 2 wiring", WorkstreamMilestoneStatus::InProgress, Some(1.5), Some("PR draft")),
            ],
            updated_by_session_id: Some("mgr-1".into()),
            updated_by_label: Some("Schema Program Manager".into()),
        })
        .unwrap();

        assert_eq!(saved.section_id, "sec-schema");
        assert_eq!(saved.milestones.len(), 2);
        assert_eq!(saved.milestones[0].status, WorkstreamMilestoneStatus::Done);
        assert_eq!(saved.milestones[1].est_hours_left, Some(1.5));

        let raw: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(workstreams_dir().unwrap().join("reports.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(raw["portfolioManagerSessionId"], "pm-1");
        assert_eq!(raw["reports"]["sec-schema"]["finishLine"], saved.finish_line);
        assert_eq!(raw["reports"]["sec-schema"]["milestones"][0]["status"], "done");
        assert_eq!(raw["reports"]["sec-schema"]["milestones"][1]["status"], "in_progress");
        assert_eq!(raw["reports"]["sec-schema"]["milestones"][1]["estHoursLeft"], 1.5);

        let cleared = set_portfolio_manager(None).unwrap();
        assert_eq!(cleared.portfolio_manager_session_id, None);
        assert!(cleared.reports.contains_key("sec-schema"));
    }

    #[test]
    fn publish_report_auto_logs_report_updated_and_newly_completed_milestones_only() {
        let _home = crate::store::temp_home();

        // First publish: 1 done, 1 in_progress -> 1 report_updated + 1 milestone_done.
        publish_report(PublishReportInput {
            section_id: "sec-1".into(),
            goal: "Ship Phase 6".into(),
            finish_line: "All checks green".into(),
            cadence_note: None,
            milestones: vec![
                milestone(Some("m1"), "Store", WorkstreamMilestoneStatus::Done, None, Some("Merged")),
                milestone(Some("m2"), "UI", WorkstreamMilestoneStatus::InProgress, Some(2.0), Some("Active")),
            ],
            updated_by_session_id: Some("mgr-1".into()),
            updated_by_label: Some("Manager".into()),
        })
        .unwrap();

        let first = list_changelog(ChangelogQuery::default()).unwrap();
        assert_eq!(first.entries.len(), 2);
        assert_eq!(
            first
                .entries
                .iter()
                .filter(|e| e.kind == ChangelogKind::ReportUpdated)
                .count(),
            1
        );
        assert_eq!(
            first
                .entries
                .iter()
                .filter(|e| e.kind == ChangelogKind::MilestoneDone)
                .count(),
            1
        );

        // Second publish: m1 stays done, m2 becomes done -> 1 report_updated + 1 milestone_done (only for m2!).
        publish_report(PublishReportInput {
            section_id: "sec-1".into(),
            goal: "Ship Phase 6".into(),
            finish_line: "All checks green".into(),
            cadence_note: None,
            milestones: vec![
                milestone(Some("m1"), "Store", WorkstreamMilestoneStatus::Done, None, Some("Merged")),
                milestone(Some("m2"), "UI", WorkstreamMilestoneStatus::Done, None, Some("Landed")),
            ],
            updated_by_session_id: Some("mgr-1".into()),
            updated_by_label: Some("Manager".into()),
        })
        .unwrap();

        let done_entries = list_changelog(ChangelogQuery {
            section_id: Some("sec-1".into()),
            kind: Some(ChangelogKind::MilestoneDone),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(done_entries.entries.len(), 2);
        assert_eq!(done_entries.entries[0].summary, "Milestone completed: UI");
        assert_eq!(done_entries.entries[1].summary, "Milestone completed: Store");
    }

    #[test]
    fn changelog_filtering_cursor_pagination_and_rotation_cap() {
        let dir = tempfile::tempdir().unwrap();

        // Append 12 entries with cap = 7 -> keeps newest 7 entries (5..=11).
        for idx in 0..12 {
            let section_id = if idx % 2 == 0 {
                Some("sec-a".into())
            } else {
                Some("sec-b".into())
            };
            let kind = if idx % 3 == 0 {
                ChangelogKind::Decision
            } else {
                ChangelogKind::PriorityChange
            };
            append_changelog_in(
                dir.path(),
                AppendChangelogInput {
                    section_id,
                    kind,
                    summary: format!("Entry {idx}"),
                    detail: None,
                    actor_session_id: None,
                    actor_label: Some("Portfolio Manager".into()),
                    revert_edit_id: None,
                },
                7,
            )
            .unwrap();
        }

        let all = list_changelog_in(dir.path(), ChangelogQuery::default()).unwrap();
        assert_eq!(all.entries.len(), 7);
        assert!(!all.has_more);
        assert_eq!(all.entries[0].summary, "Entry 11");
        assert_eq!(all.entries[6].summary, "Entry 5");

        // Paginate 3 at a time using `before`.
        let page1 = list_changelog_in(
            dir.path(),
            ChangelogQuery {
                limit: Some(3),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(page1.entries.len(), 3);
        assert!(page1.has_more);
        assert_eq!(page1.entries[0].summary, "Entry 11");
        assert_eq!(page1.entries[2].summary, "Entry 9");

        let page2 = list_changelog_in(
            dir.path(),
            ChangelogQuery {
                limit: Some(3),
                before: page1.next_before.clone(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(page2.entries.len(), 3);
        assert!(page2.has_more);
        assert_eq!(page2.entries[0].summary, "Entry 8");
        assert_eq!(page2.entries[2].summary, "Entry 6");

        let page3 = list_changelog_in(
            dir.path(),
            ChangelogQuery {
                limit: Some(3),
                before: page2.next_before.clone(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(page3.entries.len(), 1);
        assert!(!page3.has_more);
        assert_eq!(page3.entries[0].summary, "Entry 5");

        // Filter by section + kind.
        let sec_a_decisions = list_changelog_in(
            dir.path(),
            ChangelogQuery {
                section_id: Some("sec-a".into()),
                kind: Some(ChangelogKind::Decision),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(sec_a_decisions.entries.len(), 1);
        assert_eq!(sec_a_decisions.entries[0].summary, "Entry 6");
    }

    #[test]
    fn changelog_enforces_5000_entry_rotation_limit() {
        let dir = tempfile::tempdir().unwrap();
        let path = changelog_path(dir.path());
        // Seed 5,002 lines directly then append 1 more through the store API.
        let mut seed = Vec::with_capacity(5_002 * 120);
        for idx in 0..5_002 {
            let entry = ChangelogEntry {
                id: format!("seed-{idx:05}"),
                ts: format!("2026-12-22T00:00:{:02}Z", idx % 60),
                section_id: Some("sec-1".into()),
                kind: ChangelogKind::Decision,
                summary: format!("Seed {idx}"),
                detail: None,
                actor_session_id: None,
                actor_label: None,
                revert_edit_id: None,
            };
            serde_json::to_writer(&mut seed, &entry).unwrap();
            seed.push(b'\n');
        }
        store::write_atomic(&path, &seed).unwrap();

        append_changelog_in(
            dir.path(),
            AppendChangelogInput {
                section_id: Some("sec-1".into()),
                kind: ChangelogKind::QuotaRebalance,
                summary: "Newest entry".into(),
                detail: None,
                actor_session_id: None,
                actor_label: None,
                revert_edit_id: None,
            },
            MAX_CHANGELOG_ENTRIES,
        )
        .unwrap();

        let page = list_changelog_in(
            dir.path(),
            ChangelogQuery {
                limit: Some(MAX_CHANGELOG_ENTRIES),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(page.entries.len(), MAX_CHANGELOG_ENTRIES);
        assert!(!page.has_more);
        assert_eq!(page.entries[0].summary, "Newest entry");
        assert_eq!(page.entries.last().unwrap().summary, "Seed 3");
    }

    #[test]
    fn concurrent_changelog_appends_preserve_all_entries() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().to_path_buf();
        let handles: Vec<_> = (0..4)
            .map(|worker| {
                let d = base.clone();
                std::thread::spawn(move || {
                    for i in 0..10 {
                        append_changelog_in(
                            &d,
                            AppendChangelogInput {
                                section_id: Some("sec-conc".into()),
                                kind: ChangelogKind::Decision,
                                summary: format!("worker-{worker}-item-{i}"),
                                detail: None,
                                actor_session_id: None,
                                actor_label: None,
                                revert_edit_id: None,
                            },
                            MAX_CHANGELOG_ENTRIES,
                        )
                        .unwrap();
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        let all = list_changelog_in(&base, ChangelogQuery::default()).unwrap();
        assert_eq!(all.entries.len(), 40);
    }

    #[test]
    fn invalid_inputs_are_rejected() {
        let _home = crate::store::temp_home();
        assert!(publish_report(PublishReportInput {
            section_id: "   ".into(),
            goal: "Goal".into(),
            finish_line: "Done".into(),
            cadence_note: None,
            milestones: vec![],
            updated_by_session_id: None,
            updated_by_label: None,
        })
        .is_err());

        assert!(publish_report(PublishReportInput {
            section_id: "sec-1".into(),
            goal: "Goal".into(),
            finish_line: "Done".into(),
            cadence_note: None,
            milestones: vec![milestone(Some("m1"), "Bad est", WorkstreamMilestoneStatus::InProgress, Some(-1.0), None)],
            updated_by_session_id: None,
            updated_by_label: None,
        })
        .is_err());

        assert!(publish_report(PublishReportInput {
            section_id: "sec-1".into(),
            goal: "Goal".into(),
            finish_line: "Done".into(),
            cadence_note: None,
            milestones: vec![
                milestone(Some("dup"), "A", WorkstreamMilestoneStatus::NotStarted, None, None),
                milestone(Some("dup"), "B", WorkstreamMilestoneStatus::NotStarted, None, None),
            ],
            updated_by_session_id: None,
            updated_by_label: None,
        })
        .is_err());
    }
}
