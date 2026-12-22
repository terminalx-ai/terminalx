//! Unified RPC parity handlers for `semantic-review/1`, `verify-pr/1`, and
//! `automation-reviews/1` on `WorkspaceRpc` (cloud workspaces and paired
//! machines).
//!
//! Security invariants:
//! - Every handler enforces fail-closed role/authority checks on top of
//!   `WorkspaceRpc::handle` capability negotiation.
//! - Remote callers never choose arbitrary filesystem paths: repository/project
//!   directories are resolved exclusively through `WorkspaceRpc::project` and
//!   `WorkspaceGit::repo_dir`.
//! - `automations.pendingReviews.{approve,reject}` are strictly Manager-only
//!   and enforce `expectedVersion` optimistic concurrency.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::semantic_review::{self, InlineReviewCommentRequest};
use crate::verify_pr::{self, VerifyPrCoordinator, VerifyPrRequest, VerifyTargetRuntime};

use super::collab::Role;
use super::protocol::{Authority, RpcError};
use super::server::{Peer, WorkspaceRpc};

pub(super) const SEMANTIC_REVIEW_ANALYZE: &str = "semanticReview.analyze";
pub(super) const SEMANTIC_REVIEW_POST_COMMENT: &str = "semanticReview.postComment";

pub(super) const VERIFY_PR_SUGGEST: &str = "verifyPr.suggest";
pub(super) const VERIFY_PR_RUN: &str = "verifyPr.run";
pub(super) const VERIFY_PR_STATUS: &str = "verifyPr.status";
pub(super) const VERIFY_PR_CANCEL: &str = "verifyPr.cancel";
pub(super) const VERIFY_PR_LIST: &str = "verifyPr.list";

pub(super) const AUTOMATIONS_PENDING_REVIEWS_LIST: &str = "automations.pendingReviews.list";
pub(super) const AUTOMATIONS_PENDING_REVIEWS_APPROVE: &str = "automations.pendingReviews.approve";
pub(super) const AUTOMATIONS_PENDING_REVIEWS_REJECT: &str = "automations.pendingReviews.reject";

/// Returns `true` for methods delegated from `WorkspaceRpc::execute_blocking`
/// into this module.
pub(super) fn handles_method(method: &str) -> bool {
    matches!(
        method,
        SEMANTIC_REVIEW_ANALYZE
            | SEMANTIC_REVIEW_POST_COMMENT
            | VERIFY_PR_SUGGEST
            | VERIFY_PR_RUN
            | VERIFY_PR_STATUS
            | VERIFY_PR_CANCEL
            | VERIFY_PR_LIST
            | AUTOMATIONS_PENDING_REVIEWS_LIST
            | AUTOMATIONS_PENDING_REVIEWS_APPROVE
            | AUTOMATIONS_PENDING_REVIEWS_REJECT
    )
}

/// Minimum collaboration [`Role`] required for a `Participate` connection.
/// `Manage`-authority methods are refused earlier in `WorkspaceRpc::handle`.
pub(super) fn required_participant_role(method: &str) -> Option<Role> {
    match method {
        SEMANTIC_REVIEW_POST_COMMENT | VERIFY_PR_RUN | VERIFY_PR_CANCEL => Some(Role::Manager),
        SEMANTIC_REVIEW_ANALYZE
        | VERIFY_PR_SUGGEST
        | VERIFY_PR_STATUS
        | VERIFY_PR_LIST
        | AUTOMATIONS_PENDING_REVIEWS_LIST => Some(Role::Viewer),
        _ => None,
    }
}

/// Mutating methods that require an explicit workspace share / configuration
/// policy (never permitted via an implicit `everyone` link).
pub(super) fn requires_explicit_share(method: &str) -> bool {
    matches!(
        method,
        SEMANTIC_REVIEW_POST_COMMENT
            | VERIFY_PR_RUN
            | VERIFY_PR_CANCEL
            | AUTOMATIONS_PENDING_REVIEWS_APPROVE
            | AUTOMATIONS_PENDING_REVIEWS_REJECT
    )
}

/// Methods mapped to `collab::v2::Action::Drive` in `WorkspaceRpc::run_method`.
/// Host-command execution (`verifyPr.run`) and external PR publication
/// (`semanticReview.postComment`) require `Action::Configure` (`is_configuration_method`).
pub(super) fn is_drive_action(_method: &str) -> bool {
    false
}

/// Manager-only configuration/decision/execution methods gated by the admission
/// barrier and `can_configure()` check in `WorkspaceRpc::execute_blocking`.
pub(super) fn is_configuration_method(method: &str) -> bool {
    matches!(
        method,
        SEMANTIC_REVIEW_POST_COMMENT
            | VERIFY_PR_RUN
            | VERIFY_PR_CANCEL
            | AUTOMATIONS_PENDING_REVIEWS_APPROVE
            | AUTOMATIONS_PENDING_REVIEWS_REJECT
    )
}

/// Derive `(host, owner/repo)` strictly from the served checkout's `origin`
/// remote so remote callers can never redirect PR comments or verify reports
/// to an unrelated repository accessible to the runtime's GitHub identity.
fn parse_git_remote_host_and_slug(raw_url: &str) -> Option<(String, String)> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (host, path) = if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("ssh://"))
    {
        let without_user = rest.rsplit_once('@').map(|(_, after)| after).unwrap_or(rest);
        let (host_port, path) = without_user.split_once('/')?;
        let host = host_port.split(':').next()?.trim();
        (host, path)
    } else if let Some((left, path)) = trimmed.split_once(':') {
        let host = left.rsplit_once('@').map(|(_, after)| after).unwrap_or(left).trim();
        (host, path)
    } else {
        return None;
    };

    if host.is_empty() || host.contains('/') || host.chars().any(char::is_whitespace) {
        return None;
    }
    let cleaned = path.trim_start_matches('/').trim_end_matches('/').trim_end_matches(".git");
    let parts: Vec<&str> = cleaned.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() != 2 {
        return None;
    }
    if parts.iter().any(|seg| {
        seg.contains("..")
            || seg.contains('\\')
            || seg.chars().any(|c| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
    }) {
        return None;
    }
    Some((host.to_ascii_lowercase(), format!("{}/{}", parts[0], parts[1])))
}

fn resolve_served_checkout_github_target(repo_dir: &Path) -> Result<(String, String), RpcError> {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(repo_dir)
        .args(["remote", "get-url", "origin"])
        .output()
        .map_err(|err| RpcError::new("git_failed", format!("Failed to inspect checkout origin remote: {err}")))?;
    if !output.status.success() {
        return Err(RpcError::forbidden(
            "Served checkout has no trusted origin remote for PR publication",
        ));
    }
    let url = String::from_utf8_lossy(&output.stdout);
    parse_git_remote_host_and_slug(&url).ok_or_else(|| {
        RpcError::forbidden("Served checkout origin remote is not a valid host/owner/repo target")
    })
}

fn validate_pr_target_against_checkout(
    repo_dir: &Path,
    requested_repo: Option<&str>,
    requested_host: Option<&str>,
) -> Result<(String, String), RpcError> {
    let (derived_host, derived_slug) = resolve_served_checkout_github_target(repo_dir)?;
    if let Some(req_repo) = requested_repo.map(str::trim).filter(|s| !s.is_empty()) {
        // Support both `owner/repo` and Enterprise-qualified `host/owner/repo` formats.
        let parts: Vec<&str> = req_repo.split('/').filter(|s| !s.is_empty()).collect();
        match parts.as_slice() {
            [owner, repo] => {
                let slug = format!("{owner}/{repo}");
                if !slug.eq_ignore_ascii_case(&derived_slug) {
                    return Err(RpcError::forbidden(
                        "Requested PR repository does not match the served workspace checkout",
                    ));
                }
            }
            [host, owner, repo] => {
                let slug = format!("{owner}/{repo}");
                if !host.eq_ignore_ascii_case(&derived_host)
                    || !slug.eq_ignore_ascii_case(&derived_slug)
                {
                    return Err(RpcError::forbidden(
                        "Requested PR repository or host does not match the served workspace checkout",
                    ));
                }
            }
            _ => {
                return Err(RpcError::invalid(
                    "Requested PR repository must be owner/repo or host/owner/repo",
                ));
            }
        }
    }
    if let Some(req_host) = requested_host {
        let normalized_host = req_host.trim().to_ascii_lowercase();
        if normalized_host != derived_host {
            return Err(RpcError::forbidden(
                "Requested GitHub host does not match the served workspace checkout",
            ));
        }
    }
    Ok((derived_host, derived_slug))
}

fn require_non_empty_string<'a>(params: &'a Value, field: &str) -> Result<&'a str, RpcError> {
    params
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RpcError::invalid(format!("{field} must be a non-empty string")))
}

fn optional_trimmed_string(params: &Value, field: &str) -> Result<Option<String>, RpcError> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            let trimmed = value.trim();
            Ok((!trimmed.is_empty()).then(|| trimmed.to_string()))
        }
        Some(_) => Err(RpcError::invalid(format!("{field} must be a string"))),
    }
}

fn validate_automation_id(value: &str) -> Result<&str, RpcError> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.chars().any(char::is_control)
    {
        return Err(RpcError::invalid("automationId is invalid"));
    }
    Ok(trimmed)
}

fn map_pending_review_error(error: anyhow::Error) -> RpcError {
    let msg = format!("{error:#}");
    let lower = msg.to_lowercase();
    if lower.contains("version changed since inspection") || lower.contains("expected_version") {
        RpcError::new("conflict", msg)
    } else if lower.contains("not found") || lower.contains("record missing") {
        RpcError::not_found(msg)
    } else if lower.contains("required") || lower.contains("invalid") {
        RpcError::invalid(msg)
    } else {
        RpcError::internal(error)
    }
}

impl WorkspaceRpc {
    pub(super) fn handle_parity_rpc(
        &self,
        peer: &Peer,
        method: &str,
        params: Value,
    ) -> Result<Value, RpcError> {
        match method {
            SEMANTIC_REVIEW_ANALYZE => self.parity_semantic_review_analyze(peer, params),
            SEMANTIC_REVIEW_POST_COMMENT => self.parity_semantic_review_post_comment(peer, params),
            VERIFY_PR_SUGGEST => self.parity_verify_pr_suggest(peer, params),
            VERIFY_PR_RUN => self.parity_verify_pr_run(peer, params),
            VERIFY_PR_STATUS => self.parity_verify_pr_status(peer, params),
            VERIFY_PR_CANCEL => self.parity_verify_pr_cancel(peer, params),
            VERIFY_PR_LIST => self.parity_verify_pr_list(peer, params),
            AUTOMATIONS_PENDING_REVIEWS_LIST => {
                self.parity_automations_pending_reviews_list(peer, params)
            }
            AUTOMATIONS_PENDING_REVIEWS_APPROVE => {
                self.parity_automations_pending_reviews_approve(peer, params)
            }
            AUTOMATIONS_PENDING_REVIEWS_REJECT => {
                self.parity_automations_pending_reviews_reject(peer, params)
            }
            _ => Err(RpcError::new(
                "method_not_found",
                format!("{method} is not a workspace method"),
            )),
        }
    }

    pub(super) fn verify_pr_coordinator(&self) -> Arc<VerifyPrCoordinator> {
        self.verify_pr_coordinator_override()
            .unwrap_or_else(|| Arc::clone(verify_pr::coordinator()))
    }

    /// Resolve a repository checkout directory strictly within the served
    /// workspace or machine project. Never trusts client-supplied absolute paths.
    fn resolve_parity_repo_dir(
        &self,
        peer: &Peer,
        params: &Value,
        repo_field: &str,
        allow_project_root_fallback: bool,
    ) -> Result<PathBuf, RpcError> {
        let project = self.project_for_parity(peer, params)?;
        let repo_params = match params.get(repo_field) {
            Some(Value::String(name)) if !name.trim().is_empty() => json!({ "repo": name }),
            Some(Value::Null) | None => json!({}),
            Some(_) => {
                return Err(RpcError::invalid(format!("{repo_field} must be a string")));
            }
        };
        match project.git.repo_dir(&repo_params) {
            Ok(dir) => Ok(dir),
            Err(err)
                if allow_project_root_fallback
                    && repo_params.get("repo").is_none()
                    && err.code == "not_found" =>
            {
                Ok(project.root.clone())
            }
            Err(err) => Err(err),
        }
    }

    fn owns_parity_path(&self, path: &str) -> bool {
        let candidate = Path::new(path);
        let canonical_candidate =
            crate::paths::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf());
        if self.owns_project_path(path) {
            return true;
        }
        if let Some(canon_str) = canonical_candidate.to_str() {
            if self.owns_project_path(canon_str) {
                return true;
            }
        }
        self.served_projects_for_parity().into_iter().any(|project| {
            let root = crate::paths::canonicalize(&project.root)
                .unwrap_or_else(|_| project.root.clone());
            canonical_candidate == root
                || canonical_candidate.starts_with(&root)
                || project.files.containing_worktree(&canonical_candidate).is_some()
        })
    }

    // -----------------------------------------------------------------------
    // semantic-review/1
    // -----------------------------------------------------------------------

    fn parity_semantic_review_analyze(
        &self,
        peer: &Peer,
        params: Value,
    ) -> Result<Value, RpcError> {
        if !self.access(peer).can_view() {
            return Err(RpcError::forbidden(
                "semanticReview.analyze needs view access",
            ));
        }

        let base_ref = optional_trimmed_string(&params, "baseRef")?;
        let head_ref = optional_trimmed_string(&params, "headRef")?;
        let raw_diff = match params.get("rawDiff") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) => Some(text.clone()),
            Some(_) => return Err(RpcError::invalid("rawDiff must be a string")),
        };

        let diff_text = match raw_diff {
            Some(text) => {
                if text.len() > semantic_review::parser::MAX_DIFF_BYTES {
                    return Err(RpcError::new(
                        "too_large",
                        format!(
                            "Diff exceeds maximum supported size ({} bytes).",
                            semantic_review::parser::MAX_DIFF_BYTES
                        ),
                    ));
                }
                text
            }
            None => {
                let repo_field = if params.get("checkout").is_some() {
                    "checkout"
                } else {
                    "repo"
                };
                let repo_dir = self.resolve_parity_repo_dir(peer, &params, repo_field, false)?;
                semantic_review::load_git_diff(
                    &repo_dir,
                    base_ref.as_deref(),
                    head_ref.as_deref(),
                )
                .map_err(|err| {
                    let msg = format!("{err:#}");
                    if msg.contains("Invalid git") {
                        RpcError::invalid(msg)
                    } else if msg.contains("exceeds maximum supported size") {
                        RpcError::new("too_large", msg)
                    } else {
                        RpcError::new("git_failed", msg)
                    }
                })?
            }
        };

        let report =
            semantic_review::try_analyze_unified_diff(&diff_text, base_ref, head_ref).map_err(
                |err| {
                    let msg = format!("{err:#}");
                    if msg.contains("exceeds maximum supported size") {
                        RpcError::new("too_large", msg)
                    } else {
                        RpcError::invalid(msg)
                    }
                },
            )?;

        serde_json::to_value(report).map_err(RpcError::internal)
    }

    fn parity_semantic_review_post_comment(
        &self,
        peer: &Peer,
        params: Value,
    ) -> Result<Value, RpcError> {
        if self.authority_for_parity(peer) != Authority::Manage || !self.access(peer).can_configure()
        {
            return Err(RpcError::forbidden(
                "semanticReview.postComment requires manager configuration authority",
            ));
        }

        let repo_field = if params.get("checkout").is_some() {
            "checkout"
        } else {
            "workspaceRepo"
        };
        let repo_dir = self.resolve_parity_repo_dir(peer, &params, repo_field, false)?;

        let pr_number = params
            .get("prNumber")
            .and_then(Value::as_u64)
            .filter(|n| *n > 0)
            .ok_or_else(|| RpcError::invalid("prNumber must be a positive integer"))?;
        let commit_sha = require_non_empty_string(&params, "commitSha")?.to_string();
        let file_path = require_non_empty_string(&params, "filePath")?.to_string();
        let line_u64 = params
            .get("line")
            .and_then(Value::as_u64)
            .filter(|n| *n > 0 && *n <= u64::from(u32::MAX))
            .ok_or_else(|| RpcError::invalid("line must be a positive 32-bit integer"))?;
        let line = line_u64 as u32;
        let side = require_non_empty_string(&params, "side")?.to_string();
        let body = require_non_empty_string(&params, "body")?.to_string();
        let requested_repo = optional_trimmed_string(&params, "prRepo")?
            .or(optional_trimmed_string(&params, "repo")?);
        let requested_host = optional_trimmed_string(&params, "githubHost")?;
        let (derived_host, derived_slug) = validate_pr_target_against_checkout(
            &repo_dir,
            requested_repo.as_deref(),
            requested_host.as_deref(),
        )?;

        // Pass fully qualified `host/owner/repo` so environment variables like `GH_HOST`
        // can never redirect publication to an unrelated host carrying the same slug.
        let req = InlineReviewCommentRequest {
            workspace_path: repo_dir.to_string_lossy().into_owned(),
            pr_number,
            commit_sha,
            file_path,
            line,
            side,
            body,
            repo: Some(format!("{derived_host}/{derived_slug}")),
        };

        let result = self.run_inline_comment_post(&req).map_err(|err| {
            let (safe_err, _) = semantic_review::redact_inline_comment_secrets(&format!("{err:#}"));
            let lower = safe_err.to_lowercase();
            if lower.contains("invalid")
                || lower.contains("required")
                || lower.contains("must be")
                || lower.contains("exceeds")
                || lower.contains("cannot")
            {
                RpcError::invalid(safe_err)
            } else {
                RpcError::new("git_failed", safe_err)
            }
        })?;

        serde_json::to_value(result).map_err(RpcError::internal)
    }

    // -----------------------------------------------------------------------
    // verify-pr/1
    // -----------------------------------------------------------------------

    fn parity_verify_pr_suggest(&self, peer: &Peer, params: Value) -> Result<Value, RpcError> {
        if !self.access(peer).can_view() {
            return Err(RpcError::forbidden("verifyPr.suggest needs view access"));
        }

        let repo_dir = self.resolve_parity_repo_dir(peer, &params, "repo", true)?;
        let target_runtime = match params.get("targetRuntime") {
            None | Some(Value::Null) => VerifyTargetRuntime::LocalHost,
            Some(val) => serde_json::from_value::<VerifyTargetRuntime>(val.clone())
                .map_err(|_| RpcError::invalid("targetRuntime is invalid"))?,
        };

        let mut plan = verify_pr::suggest_verification_plan(&repo_dir, target_runtime);
        plan.runtime_availability = Some(verify_pr::verify_pr_runtime_availability());
        serde_json::to_value(plan).map_err(RpcError::internal)
    }

    fn parity_verify_pr_run(&self, peer: &Peer, params: Value) -> Result<Value, RpcError> {
        if self.authority_for_parity(peer) != Authority::Manage || !self.access(peer).can_configure()
        {
            return Err(RpcError::forbidden(
                "verifyPr.run requires manager configuration authority",
            ));
        }

        let repo_dir = self.resolve_parity_repo_dir(peer, &params, "repo", true)?;
        let mut raw_req = match params.get("request") {
            Some(Value::Object(obj)) => Value::Object(obj.clone()),
            Some(_) => return Err(RpcError::invalid("request must be an object")),
            None => params.clone(),
        };

        let Some(obj) = raw_req.as_object_mut() else {
            return Err(RpcError::invalid("params must be an object"));
        };
        // Strip RPC envelope metadata and enforce server-resolved workspace directory.
        obj.remove("clientRequestId");
        obj.remove("projectId");
        obj.remove("repo");
        obj.insert(
            "workspaceDir".to_string(),
            Value::String(repo_dir.to_string_lossy().into_owned()),
        );
        if !obj.contains_key("targetRuntime") || obj["targetRuntime"].is_null() {
            obj.insert("targetRuntime".to_string(), json!("localHost"));
        }

        let mut request: VerifyPrRequest = serde_json::from_value(raw_req)
            .map_err(|err| RpcError::invalid(format!("Invalid verifyPr.run request: {err}")))?;

        // Always pin repoSlug and githubHost to the served checkout's trusted origin remote
        // so callers cannot publish verification comments to an unrelated repository or host.
        let (derived_host, derived_slug) = validate_pr_target_against_checkout(
            &repo_dir,
            Some(request.repo_slug.as_str()).filter(|s| !s.trim().is_empty()),
            request.github_host.as_deref(),
        )?;
        request.repo_slug = derived_slug;
        request.github_host = Some(derived_host);

        // Revalidate configuration authority immediately before launching asynchronous work.
        if self.authority_for_parity(peer) != Authority::Manage || !self.access(peer).can_configure()
        {
            return Err(RpcError::forbidden(
                "verifyPr.run requires manager configuration authority",
            ));
        }

        let coordinator = self.verify_pr_coordinator();
        let record = coordinator
            .start_run(request)
            .map_err(|err| RpcError::invalid(format!("{err:#}")))?;
        serde_json::to_value(record).map_err(RpcError::internal)
    }

    fn parity_verify_pr_status(&self, peer: &Peer, params: Value) -> Result<Value, RpcError> {
        if !self.access(peer).can_view() {
            return Err(RpcError::forbidden("verifyPr.status needs view access"));
        }

        let run_id = require_non_empty_string(&params, "runId")?;
        let coordinator = self.verify_pr_coordinator();
        let Some(record) = coordinator.get_run(run_id) else {
            return Err(RpcError::not_found(format!(
                "Verification run '{run_id}' not found."
            )));
        };
        if !self.owns_parity_path(&record.request.workspace_dir) {
            return Err(RpcError::not_found(format!(
                "Verification run '{run_id}' not found."
            )));
        }
        serde_json::to_value(record).map_err(RpcError::internal)
    }

    fn parity_verify_pr_cancel(&self, peer: &Peer, params: Value) -> Result<Value, RpcError> {
        if self.authority_for_parity(peer) != Authority::Manage || !self.access(peer).can_configure()
        {
            return Err(RpcError::forbidden(
                "verifyPr.cancel requires manager configuration authority",
            ));
        }

        let run_id = require_non_empty_string(&params, "runId")?;
        let coordinator = self.verify_pr_coordinator();
        let Some(existing) = coordinator.get_run(run_id) else {
            return Err(RpcError::not_found(format!(
                "Verification run '{run_id}' not found."
            )));
        };
        if !self.owns_parity_path(&existing.request.workspace_dir) {
            return Err(RpcError::not_found(format!(
                "Verification run '{run_id}' not found."
            )));
        }
        let cancelled = coordinator
            .cancel_run(run_id)
            .map_err(|err| RpcError::invalid(format!("{err:#}")))?;
        serde_json::to_value(cancelled).map_err(RpcError::internal)
    }

    fn parity_verify_pr_list(&self, peer: &Peer, params: Value) -> Result<Value, RpcError> {
        if !self.access(peer).can_view() {
            return Err(RpcError::forbidden("verifyPr.list needs view access"));
        }

        let repo_slug = optional_trimmed_string(&params, "repoSlug")?;
        let pr_number = match params.get("prNumber") {
            None | Some(Value::Null) => None,
            Some(Value::Number(n)) => Some(
                n.as_u64()
                    .filter(|v| *v > 0)
                    .ok_or_else(|| RpcError::invalid("prNumber must be a positive integer"))?,
            ),
            Some(_) => return Err(RpcError::invalid("prNumber must be a positive integer")),
        };

        let coordinator = self.verify_pr_coordinator();
        let all = coordinator.list_runs(repo_slug.as_deref(), pr_number);
        let filtered: Vec<_> = all
            .into_iter()
            .filter(|summary| {
                coordinator
                    .get_run(&summary.run_id)
                    .is_some_and(|rec| self.owns_parity_path(&rec.request.workspace_dir))
            })
            .collect();

        Ok(json!({ "runs": filtered }))
    }

    // -----------------------------------------------------------------------
    // automation-reviews/1
    // -----------------------------------------------------------------------

    fn resolve_owned_automation(
        &self,
        automation_id: &str,
    ) -> Result<crate::automations::Automation, RpcError> {
        let valid_id = validate_automation_id(automation_id)?;
        let automation = crate::store::automations::get(valid_id)
            .map_err(|_| RpcError::not_found(format!("Automation '{valid_id}' not found.")))?;
        if !self.owns_project_path(&automation.project_path) {
            return Err(RpcError::not_found(format!(
                "Automation '{valid_id}' not found."
            )));
        }
        Ok(automation)
    }

    fn parity_automations_pending_reviews_list(
        &self,
        peer: &Peer,
        params: Value,
    ) -> Result<Value, RpcError> {
        if !self.access(peer).can_view() {
            return Err(RpcError::forbidden(
                "automations.pendingReviews.list needs view access",
            ));
        }

        if let Some(automation_id) = optional_trimmed_string(&params, "automationId")? {
            let automation = self.resolve_owned_automation(&automation_id)?;
            let reviews = crate::automations::sources::list_pending_reviews(&automation.id)
                .map_err(map_pending_review_error)?;
            return Ok(json!({
                "automationId": automation.id,
                "automationName": automation.name,
                "reviews": reviews,
            }));
        }

        let automations = crate::store::automations::list().map_err(RpcError::internal)?;
        let mut items = Vec::new();
        let mut flat_reviews = Vec::new();
        for automation in automations
            .into_iter()
            .filter(|auto| self.owns_project_path(&auto.project_path))
        {
            let reviews = crate::automations::sources::list_pending_reviews(&automation.id)
                .map_err(map_pending_review_error)?;
            for review in reviews {
                items.push(json!({
                    "automationId": automation.id,
                    "automationName": automation.name,
                    "review": review,
                }));
                flat_reviews.push(review);
            }
        }
        Ok(json!({
            "items": items,
            "reviews": flat_reviews,
        }))
    }

    fn parity_automations_pending_reviews_approve(
        &self,
        peer: &Peer,
        params: Value,
    ) -> Result<Value, RpcError> {
        if self.authority_for_parity(peer) != Authority::Manage
            || self.access(peer).role != Role::Manager
            || !self.access(peer).can_configure()
        {
            return Err(RpcError::forbidden(
                "automations.pendingReviews.approve requires workspace manager authority",
            ));
        }

        let automation_id = require_non_empty_string(&params, "automationId")?;
        let review_id = require_non_empty_string(&params, "reviewId")?;
        let expected_version = require_non_empty_string(&params, "expectedVersion")?;
        let automation = self.resolve_owned_automation(automation_id)?;

        let approved = crate::automations::sources::approve_pending_review_version(
            &automation.id,
            review_id,
            expected_version,
        )
        .map_err(map_pending_review_error)?;

        Ok(json!({ "review": approved }))
    }

    fn parity_automations_pending_reviews_reject(
        &self,
        peer: &Peer,
        params: Value,
    ) -> Result<Value, RpcError> {
        if self.authority_for_parity(peer) != Authority::Manage
            || self.access(peer).role != Role::Manager
            || !self.access(peer).can_configure()
        {
            return Err(RpcError::forbidden(
                "automations.pendingReviews.reject requires workspace manager authority",
            ));
        }

        let automation_id = require_non_empty_string(&params, "automationId")?;
        let review_id = require_non_empty_string(&params, "reviewId")?;
        let expected_version = require_non_empty_string(&params, "expectedVersion")?;
        let automation = self.resolve_owned_automation(automation_id)?;

        let rejected = crate::automations::sources::reject_pending_review_version(
            &automation.id,
            review_id,
            expected_version,
        )
        .map_err(map_pending_review_error)?;

        Ok(json!({ "rejected": rejected }))
    }
}
