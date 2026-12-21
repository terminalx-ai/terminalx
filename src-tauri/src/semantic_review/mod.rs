//! Semantic PR Review ("Review 2.0") backend engine.
//!
//! Provides:
//! - Structured unified git diff parsing with symbol extraction (`parser`)
//! - Within-file and cross-file pure/edited move & copy detection (`move_detect`)
//! - Cross-file semantic hunk grouping ordered by review impact (`grouping`)
//! - Deterministic static bug catcher, BYO-harness AI review prompt builder,
//!   strict JSON findings parser, and 1-click autofix payload builder (`bug_catcher`)

pub mod bug_catcher;
pub mod grouping;
pub mod move_detect;
pub mod parser;

#[cfg(test)]
mod tests;

use std::path::Path;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};

pub use bug_catcher::{
    AiReviewPrompt, AutofixPayload, FindingCategory, FindingSeverity, ParsedAiFindings,
    ReviewFinding, MAX_AI_PROMPT_CHARS,
};
pub use grouping::{HunkRole, ReviewImpact, SemanticGroupKind, SemanticHunkGroup, SemanticHunkRef};
pub use move_detect::{
    FileMoveSummary, HunkChangeKind, MoveBlockKind, MoveBlockMatch, MoveCopyAnnotation,
    MoveDetectionSummary,
};
pub use parser::{DiffFile, DiffHunk, DiffLine, DiffLineKind, FileChangeStatus};

/// Schema version for [`SemanticReviewReport`].
pub const REPORT_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticReviewSummary {
    pub total_files: usize,
    pub total_hunks: usize,
    pub total_groups: usize,
    pub total_additions: usize,
    pub total_deletions: usize,
    pub pure_move_line_count: usize,
    pub edited_move_line_count: usize,
    pub copied_line_count: usize,
    pub logic_changed_line_count: usize,
    pub refactor_ratio: f64,
    pub critical_finding_count: usize,
    pub warning_finding_count: usize,
    pub info_finding_count: usize,
    pub high_impact_group_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticReviewReport {
    pub version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_ref: Option<String>,
    pub files: Vec<DiffFile>,
    pub groups: Vec<SemanticHunkGroup>,
    pub move_detection: MoveDetectionSummary,
    pub static_findings: Vec<ReviewFinding>,
    pub summary: SemanticReviewSummary,
}

/// Run the full pure-Rust semantic review pipeline on a unified diff string.
pub fn analyze_unified_diff(
    raw_diff: &str,
    base_ref: Option<String>,
    head_ref: Option<String>,
) -> SemanticReviewReport {
    let files = parser::parse_unified_diff(raw_diff);
    let move_detection = move_detect::detect_moves_and_copies(&files);
    let static_findings = bug_catcher::run_static_analyzer(&files);
    let groups = grouping::build_semantic_groups(&files, &move_detection, &static_findings);

    let total_hunks: usize = files.iter().map(|f| f.hunks.len()).sum();
    let total_additions: usize = files.iter().map(|f| f.additions).sum();
    let total_deletions: usize = files.iter().map(|f| f.deletions).sum();

    let mut critical_finding_count = 0usize;
    let mut warning_finding_count = 0usize;
    let mut info_finding_count = 0usize;
    for finding in &static_findings {
        match finding.severity {
            FindingSeverity::Critical => critical_finding_count += 1,
            FindingSeverity::Warning => warning_finding_count += 1,
            FindingSeverity::Info => info_finding_count += 1,
        }
    }
    let high_impact_group_count = groups
        .iter()
        .filter(|g| g.impact == ReviewImpact::High)
        .count();

    let summary = SemanticReviewSummary {
        total_files: files.len(),
        total_hunks,
        total_groups: groups.len(),
        total_additions,
        total_deletions,
        pure_move_line_count: move_detection.pure_move_line_count,
        edited_move_line_count: move_detection.edited_move_line_count,
        copied_line_count: move_detection.copied_line_count,
        logic_changed_line_count: move_detection.logic_changed_line_count,
        refactor_ratio: move_detection.refactor_ratio,
        critical_finding_count,
        warning_finding_count,
        info_finding_count,
        high_impact_group_count,
    };

    SemanticReviewReport {
        version: REPORT_VERSION,
        base_ref,
        head_ref,
        files,
        groups,
        move_detection,
        static_findings,
        summary,
    }
}

/// Validate a git revision reference before passing it to `git diff`.
pub fn validate_git_ref(kind: &str, value: &str) -> Result<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains('\0')
        || trimmed.chars().any(char::is_control)
        || trimmed.contains("..") && trimmed.contains(' ')
    {
        bail!("Invalid git {kind} reference.");
    }
    Ok(trimmed.to_string())
}

/// Load a unified diff from a local git repository using TerminalX's safe git runner.
pub fn load_git_diff(
    cwd: &Path,
    base_ref: Option<&str>,
    head_ref: Option<&str>,
) -> Result<String> {
    if !cwd.is_dir() {
        bail!("Workspace directory does not exist.");
    }

    let base = match base_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(r) => Some(validate_git_ref("base", r)?),
        None => None,
    };
    let head = match head_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(r) => Some(validate_git_ref("head", r)?),
        None => None,
    };

    let mut args: Vec<String> = vec![
        "diff".to_string(),
        "--no-ext-diff".to_string(),
        "--no-textconv".to_string(),
        "--no-color".to_string(),
        "--find-renames".to_string(),
        "--unified=3".to_string(),
    ];

    match (base, head) {
        (Some(b), Some(h)) => {
            args.push(b);
            args.push(h);
        }
        (Some(b), None) => {
            args.push(b);
        }
        (None, Some(h)) => {
            args.push(h);
        }
        (None, None) => {
            args.push("HEAD".to_string());
        }
    }
    args.push("--".to_string());

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let diff = crate::git::run(cwd, &arg_refs)?;
    if diff.len() > parser::MAX_DIFF_BYTES {
        bail!(
            "Diff exceeds maximum supported size ({} bytes).",
            parser::MAX_DIFF_BYTES
        );
    }
    Ok(diff)
}

// ---------------------------------------------------------------------------
// Desktop Tauri Commands
// ---------------------------------------------------------------------------

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn semantic_review_analyze_diff(
    window: tauri::WebviewWindow,
    cwd: Option<String>,
    base_ref: Option<String>,
    head_ref: Option<String>,
    raw_diff: Option<String>,
) -> std::result::Result<SemanticReviewReport, String> {
    crate::commands::require_main_window(&window)?;

    tokio::task::spawn_blocking(move || -> Result<SemanticReviewReport> {
        let diff_text = match raw_diff {
            Some(text) => text,
            None => {
                let dir = cwd
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| anyhow::anyhow!("Either 'rawDiff' or 'cwd' must be provided."))?;
                load_git_diff(Path::new(dir), base_ref.as_deref(), head_ref.as_deref())?
            }
        };
        Ok(analyze_unified_diff(&diff_text, base_ref, head_ref))
    })
    .await
    .map_err(|e| format!("semantic review task failed: {e}"))?
    .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn semantic_review_build_ai_prompt(
    window: tauri::WebviewWindow,
    report: SemanticReviewReport,
    harness: String,
    model: Option<String>,
    focus_group_id: Option<String>,
) -> std::result::Result<AiReviewPrompt, String> {
    crate::commands::require_main_window(&window)?;

    bug_catcher::build_ai_review_prompt(
        &report,
        &harness,
        model.as_deref(),
        focus_group_id.as_deref(),
        MAX_AI_PROMPT_CHARS,
    )
    .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn semantic_review_parse_ai_findings(
    window: tauri::WebviewWindow,
    raw_output: String,
    harness: String,
    model: Option<String>,
) -> std::result::Result<ParsedAiFindings, String> {
    crate::commands::require_main_window(&window)?;

    bug_catcher::parse_ai_findings(&raw_output, &harness, model.as_deref())
        .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn semantic_review_build_autofix_prompt(
    window: tauri::WebviewWindow,
    findings: Vec<ReviewFinding>,
    workspace_dir: Option<String>,
) -> std::result::Result<AutofixPayload, String> {
    crate::commands::require_main_window(&window)?;

    bug_catcher::build_autofix_payload(&findings, workspace_dir.as_deref())
        .map_err(|e| format!("{e:#}"))
}
