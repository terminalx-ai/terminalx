use super::*;

#[test]
fn parses_multi_file_unified_diff_with_symbols_and_line_anchors() {
    let diff = r#"diff --git a/src/auth/token.rs b/src/auth/token.rs
index 1111111..2222222 100644
--- a/src/auth/token.rs
+++ b/src/auth/token.rs
@@ -10,4 +10,7 @@ pub struct TokenValidator {
     pub issuer: String,
 }
 
+pub fn validate_session_token(raw: &str) -> Result<bool, String> {
+    Ok(!raw.trim().is_empty())
+}
+
diff --git a/src/old name.ts b/src/new name.ts
similarity index 100%
rename from src/old name.ts
rename to src/new name.ts
diff --git a/assets/icon.png b/assets/icon.png
new file mode 100644
Binary files /dev/null and b/assets/icon.png differ
diff --git a/src/obsolete.rs b/src/obsolete.rs
deleted file mode 100644
--- a/src/obsolete.rs
+++ /dev/null
@@ -1,2 +0,0 @@
-pub fn legacy_helper() {}
-
\ No newline at end of file
"#;

    let files = parser::parse_unified_diff(diff);
    assert_eq!(files.len(), 4);

    assert_eq!(files[0].path, "src/auth/token.rs");
    assert_eq!(files[0].status, FileChangeStatus::Modified);
    assert_eq!(files[0].additions, 4);
    assert_eq!(files[0].deletions, 0);
    assert!(files[0].symbols.contains(&"TokenValidator".to_string()));
    assert!(files[0].symbols.contains(&"validate_session_token".to_string()));

    let hunk = &files[0].hunks[0];
    assert_eq!(hunk.old_start, 10);
    assert_eq!(hunk.new_start, 10);
    assert_eq!(hunk.section_header.as_deref(), Some("pub struct TokenValidator {"));
    let added: Vec<_> = hunk
        .lines
        .iter()
        .filter(|l| l.kind == DiffLineKind::Added)
        .collect();
    assert_eq!(added[0].new_line, Some(13));
    assert_eq!(added[0].old_line, None);

    assert_eq!(files[1].path, "src/new name.ts");
    assert_eq!(files[1].old_path.as_deref(), Some("src/old name.ts"));
    assert_eq!(files[1].status, FileChangeStatus::Renamed);

    assert_eq!(files[2].path, "assets/icon.png");
    assert_eq!(files[2].status, FileChangeStatus::Added);
    assert!(files[2].is_binary);

    assert_eq!(files[3].path, "src/obsolete.rs");
    assert_eq!(files[3].status, FileChangeStatus::Deleted);
    assert_eq!(files[3].deletions, 2);
}

#[test]
fn detects_cross_file_pure_move_ignoring_indentation() {
    let diff = r#"diff --git a/src/legacy.rs b/src/legacy.rs
--- a/src/legacy.rs
+++ b/src/legacy.rs
@@ -1,8 +1,2 @@
 // header
-pub fn compute_weighted_score(items: &[f64], weights: &[f64]) -> f64 {
-    let mut numerator = 0.0;
-    let mut denominator = 0.0;
-    for (item, weight) in items.iter().zip(weights.iter()) {
-        numerator += item * weight;
-        denominator += weight;
-    }
-    if denominator == 0.0 { 0.0 } else { numerator / denominator }
-}
 // footer
diff --git a/src/scoring.rs b/src/scoring.rs
new file mode 100644
--- /dev/null
+++ b/src/scoring.rs
@@ -0,0 +1,11 @@
+mod inner {
+    pub fn compute_weighted_score(items: &[f64], weights: &[f64]) -> f64 {
+        let mut numerator = 0.0;
+        let mut denominator = 0.0;
+        for (item, weight) in items.iter().zip(weights.iter()) {
+            numerator += item * weight;
+            denominator += weight;
+        }
+        if denominator == 0.0 { 0.0 } else { numerator / denominator }
+    }
+}
"#;

    let report = analyze_unified_diff(diff, Some("main".into()), Some("feat/refactor".into()));
    assert_eq!(report.move_detection.blocks.len(), 1);
    let block = &report.move_detection.blocks[0];
    assert_eq!(block.kind, MoveBlockKind::PureMove);
    assert!(block.is_cross_file);
    assert_eq!(block.source_file, "src/legacy.rs");
    assert_eq!(block.target_file, "src/scoring.rs");
    assert_eq!(block.changed_line_count, 0);
    assert_eq!(block.edit_ratio, 0.0);
    assert!(block.non_trivial_line_count >= 4);

    // Source hunk in legacy.rs is 100% pure move -> collapsible!
    let legacy_ann = report
        .move_detection
        .hunk_annotations
        .iter()
        .find(|a| a.file_path == "src/legacy.rs")
        .expect("legacy annotation");
    assert_eq!(legacy_ann.classification, HunkChangeKind::PureMove);
    assert!(legacy_ann.collapsible);
    assert_eq!(legacy_ann.logic_changed_line_count, 0);
    assert!(report.summary.pure_move_line_count >= 16);
    assert!(report.summary.refactor_ratio > 0.8);
}

#[test]
fn detects_within_file_pure_move_and_cross_file_edited_move() {
    let diff = r#"diff --git a/src/pipeline.rs b/src/pipeline.rs
--- a/src/pipeline.rs
+++ b/src/pipeline.rs
@@ -5,7 +5,1 @@
 // top section
-fn normalize_batch(records: &[String]) -> Vec<String> {
-    let mut cleaned = Vec::with_capacity(records.len());
-    for entry in records {
-        let trimmed = entry.trim().to_ascii_lowercase();
-        if !trimmed.is_empty() { cleaned.push(trimmed); }
-    }
-    cleaned
-}
@@ -90,1 +84,8 @@
 // bottom section
+fn normalize_batch(records: &[String]) -> Vec<String> {
+    let mut cleaned = Vec::with_capacity(records.len());
+    for entry in records {
+        let trimmed = entry.trim().to_ascii_lowercase();
+        if !trimmed.is_empty() { cleaned.push(trimmed); }
+    }
+    cleaned
+}
diff --git a/src/old_worker.rs b/src/old_worker.rs
--- a/src/old_worker.rs
+++ b/src/old_worker.rs
@@ -10,8 +10,1 @@
 // worker
-pub fn dispatch_jobs(queue: &[String], retries: u32) -> usize {
-    let mut completed = 0usize;
-    for job in queue {
-        let normalized = job.trim();
-        if normalized.is_empty() { continue; }
-        if retries > 0 { completed += 1; }
-    }
-    completed
-}
diff --git a/src/new_worker.rs b/src/new_worker.rs
--- a/src/new_worker.rs
+++ b/src/new_worker.rs
@@ -1,1 +1,9 @@
 // relocated worker
+pub fn dispatch_jobs(queue: &[String], retries: u32) -> usize {
+    let mut completed = 0usize;
+    for job in queue {
+        let normalized = job.trim();
+        if normalized.is_empty() { continue; }
+        if retries > 2 { completed += 1; }
+    }
+    completed
+}
"#;

    let report = analyze_unified_diff(diff, None, None);

    let within_file = report
        .move_detection
        .blocks
        .iter()
        .find(|b| !b.is_cross_file)
        .expect("within-file pure move");
    assert_eq!(within_file.kind, MoveBlockKind::PureMove);
    assert_eq!(within_file.source_file, "src/pipeline.rs");
    assert_eq!(within_file.target_file, "src/pipeline.rs");
    assert_eq!(within_file.edit_ratio, 0.0);

    let edited = report
        .move_detection
        .blocks
        .iter()
        .find(|b| b.kind == MoveBlockKind::EditedMove)
        .expect("cross-file edited move");
    assert!(edited.is_cross_file);
    assert_eq!(edited.source_file, "src/old_worker.rs");
    assert_eq!(edited.target_file, "src/new_worker.rs");
    assert_eq!(edited.changed_line_count, 1);
    assert!(edited.edit_ratio > 0.0 && edited.edit_ratio <= 0.35);
    assert_eq!(edited.changed_target_lines, vec![7]);
}

#[test]
fn detects_pure_copy_when_block_duplicated_from_context() {
    let diff = r#"diff --git a/src/formatters.ts b/src/formatters.ts
--- a/src/formatters.ts
+++ b/src/formatters.ts
@@ -1,8 +1,16 @@
 export function formatPrimary(input: string): string {
   const trimmed = input.trim();
   const normalized = trimmed.replace(/\s+/g, " ");
   const capped = normalized.slice(0, 120);
   const cleaned = capped.replace(/[^\x20-\x7e]/g, "");
   return cleaned.toLowerCase();
 }
+
+export function formatSecondary(input: string): string {
+  const trimmed = input.trim();
+  const normalized = trimmed.replace(/\s+/g, " ");
+  const capped = normalized.slice(0, 120);
+  const cleaned = capped.replace(/[^\x20-\x7e]/g, "");
+  return cleaned.toLowerCase();
+}
"#;

    let report = analyze_unified_diff(diff, None, None);
    let copy_block = report
        .move_detection
        .blocks
        .iter()
        .find(|b| b.kind == MoveBlockKind::PureCopy)
        .expect("copied block from context");
    assert_eq!(copy_block.changed_line_count, 0);
    assert!(copy_block.non_trivial_line_count >= 4);
    assert!(report.summary.copied_line_count >= 4);
}

#[test]
fn groups_cross_file_hunks_semantically_and_orders_by_impact() {
    let diff = r#"diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1,2 +1,4 @@
 # Project
+Added documentation notes for the updated billing flow.
+No code impact here.
diff --git a/Cargo.toml b/Cargo.toml
--- a/Cargo.toml
+++ b/Cargo.toml
@@ -10,2 +10,3 @@
 serde = "1"
+chrono = "0.4"
diff --git a/src/security/auth_policy.rs b/src/security/auth_policy.rs
--- a/src/security/auth_policy.rs
+++ b/src/security/auth_policy.rs
@@ -1,3 +1,8 @@
+pub fn enforce_workspace_capability(token: &str) -> Result<bool, String> {
+    let parsed = token.split(':').next().unwrap();
+    Ok(parsed == "allowed")
+}
diff --git a/src/routes/session_handler.rs b/src/routes/session_handler.rs
--- a/src/routes/session_handler.rs
+++ b/src/routes/session_handler.rs
@@ -20,3 +20,7 @@
 pub fn handle_request(token: &str) -> bool {
+    crate::security::auth_policy::enforce_workspace_capability(token).unwrap_or(false)
 }
diff --git a/src/billing/invoice.ts b/src/billing/invoice.ts
--- a/src/billing/invoice.ts
+++ b/src/billing/invoice.ts
@@ -1,3 +1,6 @@
+export function calculateInvoiceTotal(cents: number, taxRate: number): number {
+  return Math.round(cents * (1 + taxRate));
+}
diff --git a/src/billing/invoice.test.ts b/src/billing/invoice.test.ts
--- a/src/billing/invoice.test.ts
+++ b/src/billing/invoice.test.ts
@@ -1,2 +1,6 @@
+it("calculates invoice total", () => {
+  expect(calculateInvoiceTotal(1000, 0.1)).toBe(1100);
+});
"#;

    let report = analyze_unified_diff(diff, None, None);
    assert!(report.groups.len() >= 4);

    // High-impact security/auth group must appear BEFORE Low-impact README.md,
    // proving impact ordering instead of alphabetical order (README.md / Cargo.toml would be first alphabetically).
    assert_eq!(report.groups[0].impact, ReviewImpact::High);
    assert!(report.groups[0]
        .file_paths
        .contains(&"src/security/auth_policy.rs".to_string()));
    // Caller referencing `enforce_workspace_capability` must be grouped with its definer!
    assert!(report.groups[0]
        .file_paths
        .contains(&"src/routes/session_handler.rs".to_string()));

    // Implementation + paired test file must be grouped together.
    let billing_group = report
        .groups
        .iter()
        .find(|g| g.file_paths.contains(&"src/billing/invoice.ts".to_string()))
        .expect("billing group");
    assert!(billing_group
        .file_paths
        .contains(&"src/billing/invoice.test.ts".to_string()));
    assert_eq!(billing_group.kind, SemanticGroupKind::FeatureWithTests);

    // Docs group must be Low impact and sorted after High/Medium groups.
    let docs_group = report
        .groups
        .iter()
        .find(|g| g.kind == SemanticGroupKind::Documentation)
        .expect("docs group");
    assert_eq!(docs_group.impact, ReviewImpact::Low);
    assert_eq!(report.groups.last().map(|g| g.kind), Some(SemanticGroupKind::Documentation));
}

#[test]
fn static_bug_catcher_flags_high_signal_issues_and_skips_test_unwraps() {
    let diff = r#"diff --git a/src/service.rs b/src/service.rs
--- a/src/service.rs
+++ b/src/service.rs
@@ -1,2 +1,12 @@
+<<<<<<< HEAD
+pub fn load_config() {
+    let key = "-----BEGIN RSA PRIVATE KEY-----";
+    let val = std::env::var("PORT").unwrap();
+    // FIXME: remove fallback before shipping
+}
diff --git a/src/service_tests.rs b/src/service_tests.rs
--- a/src/service_tests.rs
+++ b/src/service_tests.rs
@@ -1,2 +1,5 @@
+fn test_load() {
+    let val = std::env::var("PORT").unwrap();
+    assert!(!val.is_empty());
+}
diff --git a/src/view.tsx b/src/view.tsx
--- a/src/view.tsx
+++ b/src/view.tsx
@@ -5,2 +5,10 @@
+export function Preview({ html, expr }: { html: string; expr: string }) {
+  try {
+    eval(expr);
+  } catch (err) {}
+  return <div dangerouslySetInnerHTML={{ __html: html }} />;
+}
"#;

    let report = analyze_unified_diff(diff, None, None);
    let findings = &report.static_findings;

    // Conflict marker -> Critical / Correctness
    assert!(findings.iter().any(|f| {
        f.file_path == "src/service.rs"
            && f.severity == FindingSeverity::Critical
            && f.category == FindingCategory::Correctness
            && f.title.contains("conflict")
    }));
    // PEM private key -> Critical / Security (and secret text not leaked)
    let key_finding = findings
        .iter()
        .find(|f| f.file_path == "src/service.rs" && f.category == FindingCategory::Security)
        .expect("private key finding");
    assert_eq!(key_finding.severity, FindingSeverity::Critical);
    assert!(!key_finding.explanation.contains("BEGIN RSA"));

    // Production unwrap -> Warning / ErrorHandling
    assert!(findings.iter().any(|f| {
        f.file_path == "src/service.rs"
            && f.severity == FindingSeverity::Warning
            && f.category == FindingCategory::ErrorHandling
    }));
    // Test file unwrap MUST NOT be flagged!
    assert!(!findings.iter().any(|f| f.file_path == "src/service_tests.rs"));

    // FIXME -> Info / Correctness
    assert!(findings.iter().any(|f| {
        f.file_path == "src/service.rs" && f.severity == FindingSeverity::Info
    }));

    // eval + dangerouslySetInnerHTML + empty catch in TSX
    assert!(findings.iter().any(|f| {
        f.file_path == "src/view.tsx"
            && f.severity == FindingSeverity::Critical
            && f.title.contains("eval")
    }));
    assert!(findings.iter().any(|f| {
        f.file_path == "src/view.tsx"
            && f.severity == FindingSeverity::Critical
            && f.title.contains("dangerouslySetInnerHTML")
    }));
    assert!(findings.iter().any(|f| {
        f.file_path == "src/view.tsx"
            && f.severity == FindingSeverity::Warning
            && f.title.contains("Empty catch")
    }));
}

#[test]
fn builds_bounded_byo_harness_prompt_and_parses_strict_ai_findings() {
    let diff = r#"diff --git a/src/cache.rs b/src/cache.rs
--- a/src/cache.rs
+++ b/src/cache.rs
@@ -1,2 +1,6 @@
+pub fn read_cache(key: &str) -> Option<String> {
+    if key.is_empty() { return None; }
+    Some(key.to_string())
+}
"#;
    let report = analyze_unified_diff(diff, Some("main".into()), Some("HEAD".into()));
    let group_id = report.groups[0].id.clone();

    let prompt = bug_catcher::build_ai_review_prompt(
        &report,
        "codex",
        Some("gpt-5"),
        Some(&group_id),
        4_000,
    )
    .expect("build prompt");
    assert_eq!(prompt.harness, "codex");
    assert_eq!(prompt.model.as_deref(), Some("gpt-5"));
    assert_eq!(prompt.focus_group_id.as_deref(), Some(group_id.as_str()));
    assert!(prompt.estimated_chars <= 4_500);
    assert!(prompt.user_prompt.contains("src/cache.rs"));
    assert!(prompt.system_instructions.contains("\"findings\""));

    // Unknown focus group returns an error.
    assert!(bug_catcher::build_ai_review_prompt(
        &report,
        "claude",
        None,
        Some("grp-does-not-exist"),
        4_000,
    )
    .is_err());

    // Strict JSON parser extracts fenced JSON with prose and filters malformed items.
    let raw_llm = r#"
Here are the findings from my review:

```json
{
  "findings": [
    {
      "severity": "critical",
      "category": "concurrency",
      "filePath": "src/cache.rs",
      "startLine": 2,
      "endLine": 4,
      "title": "Race condition on shared cache map",
      "explanation": "Concurrent reads and writes occur without synchronization.",
      "suggestedFix": "Wrap the map in a RwLock or concurrent map.",
      "confidence": 1.4
    },
    {
      "severity": "unknown-level",
      "category": "security",
      "filePath": "src/cache.rs",
      "startLine": 1,
      "title": "Should be discarded",
      "explanation": "Invalid severity."
    },
    {
      "severity": "warning",
      "category": "error_handling",
      "filePath": "src/cache.rs",
      "startLine": 3,
      "title": "Empty key silently ignored",
      "explanation": "Callers cannot distinguish missing keys from invalid input."
    }
  ]
}
```
Done!
"#;

    let parsed = bug_catcher::parse_ai_findings(raw_llm, "gemini", Some("gemini-2.5-pro"))
        .expect("parse findings");
    assert_eq!(parsed.findings.len(), 2);
    assert_eq!(parsed.discarded_count, 1);
    assert_eq!(parsed.warnings.len(), 1);

    // Critical sorted before Warning; confidence clamped to 1.0; harness/model stamped.
    assert_eq!(parsed.findings[0].severity, FindingSeverity::Critical);
    assert_eq!(parsed.findings[0].category, FindingCategory::Concurrency);
    assert_eq!(parsed.findings[0].confidence, 1.0);
    assert_eq!(parsed.findings[0].harness_used, "gemini");
    assert_eq!(parsed.findings[0].model_used.as_deref(), Some("gemini-2.5-pro"));

    assert_eq!(parsed.findings[1].severity, FindingSeverity::Warning);
    assert_eq!(parsed.findings[1].category, FindingCategory::ErrorHandling);
    assert_eq!(parsed.findings[1].end_line, 3);
}

#[test]
fn builds_surgical_autofix_payload_anchored_to_files_and_lines() {
    let findings = vec![
        ReviewFinding {
            id: "fnd-2".into(),
            severity: FindingSeverity::Warning,
            category: FindingCategory::ErrorHandling,
            file_path: "src/worker.rs".into(),
            start_line: 40,
            end_line: 40,
            title: "Avoid unwrap on env var".into(),
            explanation: "Panics when variable is absent.".into(),
            suggested_fix: Some("Use unwrap_or_default() or propagate Err.".into()),
            confidence: 0.85,
            harness_used: "static-analyzer".into(),
            model_used: Some("deterministic-v1".into()),
        },
        ReviewFinding {
            id: "fnd-1".into(),
            severity: FindingSeverity::Critical,
            category: FindingCategory::Security,
            file_path: "src/auth.rs".into(),
            start_line: 12,
            end_line: 18,
            title: "Missing signature check".into(),
            explanation: "Accepts unsigned bearer tokens.".into(),
            suggested_fix: Some("Verify HMAC signature before parsing claims.".into()),
            confidence: 0.94,
            harness_used: "claude".into(),
            model_used: Some("claude-sonnet".into()),
        },
    ];

    let payload = bug_catcher::build_autofix_payload(&findings, Some("/repo/app"))
        .expect("autofix payload");
    assert_eq!(payload.finding_count, 2);
    assert_eq!(payload.critical_count, 1);
    assert_eq!(payload.warning_count, 1);
    assert_eq!(payload.info_count, 0);
    assert_eq!(payload.finding_ids, vec!["fnd-1", "fnd-2"]);
    assert_eq!(payload.target_files, vec!["src/auth.rs", "src/worker.rs"]);
    assert!(payload.prompt.contains("Workspace: /repo/app"));
    assert!(payload.prompt.contains("`src/auth.rs:L12-L18`"));
    assert!(payload.prompt.contains("`src/worker.rs:L40`"));
    assert!(payload.prompt.contains("Verify HMAC signature"));

    assert!(bug_catcher::build_autofix_payload(&[], None).is_err());
}

#[test]
fn validates_git_refs_against_flag_injection() {
    assert!(validate_git_ref("base", "main").is_ok());
    assert!(validate_git_ref("head", "HEAD~3").is_ok());
    assert!(validate_git_ref("base", "--upload-pack=evil").is_err());
    assert!(validate_git_ref("base", "").is_err());
    assert!(validate_git_ref("base", "main\0evil").is_err());
    assert!(validate_git_ref("base", "main\nHEAD").is_err());
}

#[test]
fn loads_and_analyzes_real_git_repository_diff() {
    let temp = tempfile::TempDir::new().expect("tempdir");
    let repo = temp.path();

    let run_git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .current_dir(repo)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    run_git(&["init", "-b", "main"]);
    run_git(&["config", "user.email", "dev@terminalx.local"]);
    run_git(&["config", "user.name", "TerminalX Dev"]);

    std::fs::write(
        repo.join("math.rs"),
        "pub fn sum_values(nums: &[i32]) -> i32 {\n    nums.iter().sum()\n}\n",
    )
    .expect("write initial file");
    run_git(&["add", "math.rs"]);
    run_git(&["commit", "-m", "initial"]);

    std::fs::write(
        repo.join("math.rs"),
        "pub fn sum_values(nums: &[i32]) -> i32 {\n    let total: i32 = nums.iter().sum();\n    total\n}\n",
    )
    .expect("update file");

    let diff = load_git_diff(repo, Some("HEAD"), None).expect("load_git_diff");
    let report = analyze_unified_diff(&diff, Some("HEAD".into()), None);
    assert_eq!(report.summary.total_files, 1);
    assert_eq!(report.files[0].path, "math.rs");
    assert_eq!(report.summary.total_groups, 1);
    assert!(report.summary.logic_changed_line_count > 0);
}

#[test]
fn parser_treats_sql_comments_and_cpp_increments_inside_hunks_as_content() {
    let diff = r#"diff --git a/db/query.sql b/db/query.sql
--- a/db/query.sql
+++ b/db/query.sql
@@ -1,3 +1,2 @@
 SELECT id FROM users;
--- obsolete sql comment
 SELECT name FROM users;
diff --git a/src/counter.cpp b/src/counter.cpp
--- a/src/counter.cpp
+++ b/src/counter.cpp
@@ -1,2 +1,4 @@
 int counter = 0;
+++counter;
+++ counter;
 return counter;
"#;

    let files = parser::parse_unified_diff(diff);
    assert_eq!(files.len(), 2);

    assert_eq!(files[0].path, "db/query.sql");
    assert_eq!(files[0].deletions, 1);
    assert_eq!(files[0].additions, 0);
    let sql_removed: Vec<&str> = files[0].hunks[0]
        .lines
        .iter()
        .filter(|l| l.kind == DiffLineKind::Removed)
        .map(|l| l.content.as_str())
        .collect();
    assert_eq!(sql_removed, vec!["-- obsolete sql comment"]);

    assert_eq!(files[1].path, "src/counter.cpp");
    assert_eq!(files[1].additions, 2);
    assert_eq!(files[1].deletions, 0);
    let cpp_added: Vec<&str> = files[1].hunks[0]
        .lines
        .iter()
        .filter(|l| l.kind == DiffLineKind::Added)
        .map(|l| l.content.as_str())
        .collect();
    assert_eq!(cpp_added, vec!["++counter;", "++ counter;"]);
}

#[test]
fn rejects_oversized_raw_diff_without_silent_truncation() {
    let oversized = "a".repeat(parser::MAX_DIFF_BYTES + 1);
    let err = try_analyze_unified_diff(&oversized, None, None).expect_err("oversized diff");
    assert!(err.to_string().contains("exceeds maximum supported size"));
}

#[test]
fn move_detection_does_not_hide_internal_whitespace_or_python_indent_edits() {
    // 1. Internal string literal whitespace change in Rust must be EditedMove, not PureMove.
    let rust_diff = r#"diff --git a/src/old_fmt.rs b/src/old_fmt.rs
--- a/src/old_fmt.rs
+++ b/src/old_fmt.rs
@@ -1,7 +1,1 @@
 // header
-pub fn build_banner(name: &str) -> String {
-    let prefix = "hello  world";
-    let suffix = name.trim();
-    let combined = format!("{prefix}: {suffix}");
-    combined.to_uppercase()
-}
diff --git a/src/new_fmt.rs b/src/new_fmt.rs
new file mode 100644
--- /dev/null
+++ b/src/new_fmt.rs
@@ -0,0 +1,6 @@
+pub fn build_banner(name: &str) -> String {
+    let prefix = "hello world";
+    let suffix = name.trim();
+    let combined = format!("{prefix}: {suffix}");
+    combined.to_uppercase()
+}
"#;
    let rust_report = analyze_unified_diff(rust_diff, None, None);
    assert_eq!(rust_report.move_detection.blocks.len(), 1);
    assert_eq!(
        rust_report.move_detection.blocks[0].kind,
        MoveBlockKind::EditedMove
    );
    assert_eq!(rust_report.move_detection.blocks[0].changed_line_count, 1);
    assert_eq!(
        rust_report.move_detection.blocks[0].changed_target_lines,
        vec![2]
    );
    assert!(rust_report
        .move_detection
        .hunk_annotations
        .iter()
        .all(|a| !a.collapsible));

    // 2. Indentation change in Python must never classify as PureMove.
    let py_diff = r#"diff --git a/app/old_jobs.py b/app/old_jobs.py
--- a/app/old_jobs.py
+++ b/app/old_jobs.py
@@ -1,7 +1,1 @@
 # header
-def process_items(items, enabled):
-    total = 0
-    if enabled:
-        total += len(items)
-        log_processed(total)
-    return total
diff --git a/app/new_jobs.py b/app/new_jobs.py
new file mode 100644
--- /dev/null
+++ b/app/new_jobs.py
@@ -0,0 +1,6 @@
+def process_items(items, enabled):
+    total = 0
+    if enabled:
+        total += len(items)
+    log_processed(total)
+    return total
"#;
    let py_report = analyze_unified_diff(py_diff, None, None);
    assert_eq!(py_report.move_detection.blocks.len(), 1);
    assert_eq!(
        py_report.move_detection.blocks[0].kind,
        MoveBlockKind::EditedMove
    );
    assert_eq!(
        py_report.move_detection.blocks[0].changed_target_lines,
        vec![5]
    );
    assert!(py_report
        .move_detection
        .hunk_annotations
        .iter()
        .all(|a| !a.collapsible));
}

#[test]
fn ai_json_parser_caps_size_and_scans_unmatched_braces_in_linear_time() {
    let oversized = "{".repeat(bug_catcher::MAX_AI_RAW_OUTPUT_BYTES + 1);
    let err = bug_catcher::parse_ai_findings(&oversized, "codex", None)
        .expect_err("oversized model output");
    assert!(err.to_string().contains("exceeds maximum supported size"));

    // Pathological unmatched braces followed by a valid findings object.
    let mut pathological = "{".repeat(20_000);
    pathological.push_str(
        r#"{"findings":[{"severity":"warning","category":"correctness","filePath":"src/a.rs","startLine":10,"title":"Check edge case","explanation":"Handle empty input."}]}"#,
    );
    let parsed = bug_catcher::parse_ai_findings(&pathological, "claude", None)
        .expect("extracts valid JSON after unmatched prose braces");
    assert_eq!(parsed.findings.len(), 1);
    assert_eq!(parsed.findings[0].file_path, "src/a.rs");
}

#[test]
fn autofix_payload_reports_only_included_finding_ids_when_truncated() {
    let long_explanation = "x".repeat(1_800);
    let long_fix = "y".repeat(1_800);
    let findings: Vec<ReviewFinding> = (0..25)
        .map(|i| ReviewFinding {
            id: format!("fnd-{i:02}"),
            severity: if i < 5 {
                FindingSeverity::Critical
            } else {
                FindingSeverity::Warning
            },
            category: FindingCategory::Correctness,
            file_path: format!("src/mod_{i:02}.rs"),
            start_line: (i as u32) + 1,
            end_line: (i as u32) + 1,
            title: format!("Finding #{i}"),
            explanation: long_explanation.clone(),
            suggested_fix: Some(long_fix.clone()),
            confidence: 0.9,
            harness_used: "static-analyzer".into(),
            model_used: None,
        })
        .collect();

    let payload = bug_catcher::build_autofix_payload(&findings, Some("/repo"))
        .expect("truncated autofix payload");
    assert!(payload.finding_count < findings.len());
    assert_eq!(payload.finding_ids.len(), payload.finding_count);
    assert_eq!(
        payload.critical_count + payload.warning_count + payload.info_count,
        payload.finding_count
    );
    assert!(payload.prompt.len() <= bug_catcher::MAX_AUTOFIX_PROMPT_CHARS);
    // Every returned finding ID must correspond to a file present in the prompt.
    for id in &payload.finding_ids {
        let finding = findings.iter().find(|f| &f.id == id).expect("finding exists");
        assert!(payload.prompt.contains(&finding.file_path));
    }
}
