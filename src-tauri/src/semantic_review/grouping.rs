//! Cross-file semantic hunk grouping ordered by review impact.
//!
//! Replaces flat alphabetical file lists with logical review groups clustered by:
//! - Cross-file pure/edited move links (source + destination reviewed together)
//! - Implementation + paired test file linkage
//! - Shared symbol/identifier overlap and schema/API + caller pairing
//! - Shared module/directory domain
//! - Config/dependency and documentation isolation

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::bug_catcher::{FindingSeverity, ReviewFinding};
use super::move_detect::{HunkChangeKind, MoveCopyAnnotation, MoveDetectionSummary};
use super::parser::{DiffFile, DiffHunk, DiffLineKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewImpact {
    High,
    Medium,
    Low,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SemanticGroupKind {
    ApiAndCallers,
    FeatureWithTests,
    SymbolCluster,
    RefactorMove,
    ConfigAndDeps,
    ModuleDomain,
    Documentation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HunkRole {
    SchemaOrApi,
    Implementation,
    Caller,
    Test,
    Config,
    RefactorMove,
    Docs,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticHunkRef {
    pub hunk_id: String,
    pub file_path: String,
    pub role: HunkRole,
    pub old_start: u32,
    pub new_start: u32,
    pub additions: usize,
    pub deletions: usize,
    pub classification: HunkChangeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section_header: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticHunkGroup {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub kind: SemanticGroupKind,
    pub impact: ReviewImpact,
    pub impact_reasons: Vec<String>,
    pub shared_symbols: Vec<String>,
    pub file_paths: Vec<String>,
    pub hunks: Vec<SemanticHunkRef>,
    pub additions: usize,
    pub deletions: usize,
    pub pure_move_line_count: usize,
    pub logic_changed_line_count: usize,
    pub finding_count: usize,
    pub critical_finding_count: usize,
}

struct HunkNode<'a> {
    hunk: &'a DiffHunk,
    file_path: &'a str,
    role: HunkRole,
    domain: String,
    stem_key: String,
    declared_symbols: BTreeSet<String>,
    referenced_idents: BTreeSet<String>,
    classification: HunkChangeKind,
    pure_move_lines: usize,
    logic_changed_lines: usize,
}

struct UnionFind {
    parent: Vec<usize>,
}

impl UnionFind {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
        }
    }

    fn find(&mut self, mut x: usize) -> usize {
        while self.parent[x] != x {
            self.parent[x] = self.parent[self.parent[x]];
            x = self.parent[x];
        }
        x
    }

    fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            if ra < rb {
                self.parent[rb] = ra;
            } else {
                self.parent[ra] = rb;
            }
        }
    }
}

/// Group cross-file diff hunks into semantic review groups ordered by impact.
pub fn build_semantic_groups(
    files: &[DiffFile],
    moves: &MoveDetectionSummary,
    findings: &[ReviewFinding],
) -> Vec<SemanticHunkGroup> {
    let ann_by_hunk: HashMap<&str, &MoveCopyAnnotation> = moves
        .hunk_annotations
        .iter()
        .map(|ann| (ann.hunk_id.as_str(), ann))
        .collect();

    let mut nodes: Vec<HunkNode<'_>> = Vec::new();
    let mut index_by_hunk_id: HashMap<&str, usize> = HashMap::new();

    for file in files {
        for hunk in &file.hunks {
            let ann = ann_by_hunk.get(hunk.id.as_str()).copied();
            let classification = ann.map_or(HunkChangeKind::LogicEdit, |a| a.classification);
            let pure_move_lines = ann.map_or(0, |a| a.pure_move_line_count + a.copied_line_count);
            let logic_changed_lines =
                ann.map_or(hunk.additions + hunk.deletions, |a| a.logic_changed_line_count);

            let declared_symbols: BTreeSet<String> = hunk.symbols.iter().cloned().collect();
            let referenced_idents = extract_referenced_identifiers(hunk);
            let role = classify_hunk_role(&file.path, classification);
            let domain = module_domain(&file.path);
            let stem_key = normalized_pairing_stem(&file.path);

            let idx = nodes.len();
            index_by_hunk_id.insert(hunk.id.as_str(), idx);
            nodes.push(HunkNode {
                hunk,
                file_path: file.path.as_str(),
                role,
                domain,
                stem_key,
                declared_symbols,
                referenced_idents,
                classification,
                pure_move_lines,
                logic_changed_lines,
            });
        }
    }

    if nodes.is_empty() {
        return Vec::new();
    }

    let mut uf = UnionFind::new(nodes.len());

    // Signal 1: Cross-file move/copy links keep source and destination together.
    for block in &moves.blocks {
        if let (Some(&src_idx), Some(&dst_idx)) = (
            index_by_hunk_id.get(block.source_hunk_id.as_str()),
            index_by_hunk_id.get(block.target_hunk_id.as_str()),
        ) {
            uf.union(src_idx, dst_idx);
        }
    }

    // Signal 2: Config/dependency files group together; docs files group together.
    let mut first_config: Option<usize> = None;
    let mut first_docs: Option<usize> = None;
    for (idx, node) in nodes.iter().enumerate() {
        match node.role {
            HunkRole::Config => {
                if let Some(prev) = first_config {
                    uf.union(prev, idx);
                } else {
                    first_config = Some(idx);
                }
            }
            HunkRole::Docs => {
                if let Some(prev) = first_docs {
                    uf.union(prev, idx);
                } else {
                    first_docs = Some(idx);
                }
            }
            _ => {}
        }
    }

    // Signal 3: Same file non-config/non-docs hunks with shared symbols or same stem.
    // Signal 4: Implementation + paired test files (same normalized stem).
    let mut by_stem: HashMap<&str, Vec<usize>> = HashMap::new();
    for (idx, node) in nodes.iter().enumerate() {
        if matches!(node.role, HunkRole::Config | HunkRole::Docs) {
            continue;
        }
        if !node.stem_key.is_empty() {
            by_stem.entry(node.stem_key.as_str()).or_default().push(idx);
        }
    }
    for indices in by_stem.values() {
        if indices.len() > 1 {
            let first = indices[0];
            for &other in &indices[1..] {
                uf.union(first, other);
            }
        }
    }

    // Signal 5: Shared declared symbol -> caller / schema / implementation linkage across files.
    let mut symbol_definers: HashMap<&str, Vec<usize>> = HashMap::new();
    for (idx, node) in nodes.iter().enumerate() {
        if matches!(node.role, HunkRole::Config | HunkRole::Docs) {
            continue;
        }
        for sym in &node.declared_symbols {
            symbol_definers.entry(sym.as_str()).or_default().push(idx);
        }
    }
    for (idx, node) in nodes.iter().enumerate() {
        if matches!(node.role, HunkRole::Config | HunkRole::Docs) {
            continue;
        }
        for ident in &node.referenced_idents {
            if let Some(definers) = symbol_definers.get(ident.as_str()) {
                // Avoid over-merging on ubiquitous names defined in many unrelated files.
                if definers.len() <= 4 {
                    for &def_idx in definers {
                        if def_idx != idx {
                            uf.union(def_idx, idx);
                        }
                    }
                }
            }
        }
    }

    // Signal 6: Shared distinctive identifiers (>= 2 overlapping non-trivial idents across files).
    let mut ident_occurrences: HashMap<&str, Vec<usize>> = HashMap::new();
    for (idx, node) in nodes.iter().enumerate() {
        if matches!(node.role, HunkRole::Config | HunkRole::Docs) {
            continue;
        }
        for ident in &node.referenced_idents {
            if ident.len() >= 6 {
                ident_occurrences.entry(ident.as_str()).or_default().push(idx);
            }
        }
    }
    let mut pair_overlap: HashMap<(usize, usize), usize> = HashMap::new();
    for idxs in ident_occurrences.values() {
        if idxs.len() < 2 || idxs.len() > 5 {
            continue;
        }
        for i in 0..idxs.len() {
            for j in (i + 1)..idxs.len() {
                let a = idxs[i];
                let b = idxs[j];
                if nodes[a].file_path != nodes[b].file_path {
                    *pair_overlap.entry((a.min(b), a.max(b))).or_insert(0) += 1;
                }
            }
        }
    }
    for ((a, b), count) in pair_overlap {
        if count >= 2 {
            uf.union(a, b);
        }
    }

    // Signal 7: Remaining hunks in the same module directory domain cluster together
    // (excluding pure-move-only hunks that already formed their own refactor cluster).
    let mut by_domain: HashMap<&str, Vec<usize>> = HashMap::new();
    for (idx, node) in nodes.iter().enumerate() {
        if matches!(
            node.role,
            HunkRole::Config | HunkRole::Docs | HunkRole::RefactorMove
        ) {
            continue;
        }
        by_domain.entry(node.domain.as_str()).or_default().push(idx);
    }
    for indices in by_domain.values() {
        if indices.len() > 1 {
            let first = indices[0];
            for &other in &indices[1..] {
                uf.union(first, other);
            }
        }
    }

    // Materialize clusters.
    let mut clusters: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for idx in 0..nodes.len() {
        let root = uf.find(idx);
        clusters.entry(root).or_default().push(idx);
    }

    let mut groups: Vec<SemanticHunkGroup> = clusters
        .into_values()
        .map(|member_indices| build_group(member_indices, &nodes, findings))
        .collect();

    // Order by review impact (High -> Medium -> Low), then critical findings,
    // total findings, logic changed lines, and deterministic title/ID.
    groups.sort_by(|a, b| {
        a.impact
            .cmp(&b.impact)
            .then_with(|| b.critical_finding_count.cmp(&a.critical_finding_count))
            .then_with(|| b.finding_count.cmp(&a.finding_count))
            .then_with(|| b.logic_changed_line_count.cmp(&a.logic_changed_line_count))
            .then_with(|| a.title.cmp(&b.title))
            .then_with(|| a.id.cmp(&b.id))
    });

    groups
}

fn build_group(
    member_indices: Vec<usize>,
    nodes: &[HunkNode<'_>],
    findings: &[ReviewFinding],
) -> SemanticHunkGroup {
    let mut hunks: Vec<SemanticHunkRef> = Vec::with_capacity(member_indices.len());
    let mut file_paths_set: BTreeSet<String> = BTreeSet::new();
    let mut additions = 0usize;
    let mut deletions = 0usize;
    let mut pure_move_line_count = 0usize;
    let mut logic_changed_line_count = 0usize;

    let mut has_schema_or_api = false;
    let mut has_impl = false;
    let mut has_caller = false;
    let mut has_test = false;
    let mut has_config = false;
    let mut has_docs = false;
    let mut all_pure_refactor = true;

    let mut symbol_freq: BTreeMap<String, usize> = BTreeMap::new();
    let mut domain_freq: BTreeMap<String, usize> = BTreeMap::new();
    let mut declared_union: BTreeSet<String> = BTreeSet::new();

    for &idx in &member_indices {
        let node = &nodes[idx];
        for sym in &node.declared_symbols {
            declared_union.insert(sym.clone());
        }
    }

    for &idx in &member_indices {
        let node = &nodes[idx];
        let effective_role = if node.role == HunkRole::Implementation
            && node.declared_symbols.is_empty()
            && node
                .referenced_idents
                .iter()
                .any(|id| declared_union.contains(id))
        {
            HunkRole::Caller
        } else {
            node.role
        };

        match effective_role {
            HunkRole::SchemaOrApi => has_schema_or_api = true,
            HunkRole::Implementation => has_impl = true,
            HunkRole::Caller => has_caller = true,
            HunkRole::Test => has_test = true,
            HunkRole::Config => has_config = true,
            HunkRole::Docs => has_docs = true,
            HunkRole::RefactorMove => {}
        }

        if node.logic_changed_lines > 0
            || !matches!(
                node.classification,
                HunkChangeKind::PureMove | HunkChangeKind::PureCopy
            )
        {
            all_pure_refactor = false;
        }

        file_paths_set.insert(node.file_path.to_string());
        additions += node.hunk.additions;
        deletions += node.hunk.deletions;
        pure_move_line_count += node.pure_move_lines;
        logic_changed_line_count += node.logic_changed_lines;

        for sym in &node.declared_symbols {
            *symbol_freq.entry(sym.clone()).or_insert(0) += 2;
        }
        for ident in &node.referenced_idents {
            if declared_union.contains(ident) {
                *symbol_freq.entry(ident.clone()).or_insert(0) += 1;
            }
        }
        *domain_freq.entry(node.domain.clone()).or_insert(0) += 1;

        hunks.push(SemanticHunkRef {
            hunk_id: node.hunk.id.clone(),
            file_path: node.file_path.to_string(),
            role: effective_role,
            old_start: node.hunk.old_start,
            new_start: node.hunk.new_start,
            additions: node.hunk.additions,
            deletions: node.hunk.deletions,
            classification: node.classification,
            section_header: node.hunk.section_header.clone(),
        });
    }

    // Order hunks logically inside the group: schema/API -> impl -> caller -> test -> config -> move -> docs.
    hunks.sort_by(|a, b| {
        a.role
            .cmp(&b.role)
            .then_with(|| a.file_path.cmp(&b.file_path))
            .then_with(|| a.new_start.cmp(&b.new_start))
    });

    let mut ranked_symbols: Vec<(String, usize)> = symbol_freq.into_iter().collect();
    ranked_symbols.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let shared_symbols: Vec<String> = ranked_symbols.into_iter().take(6).map(|(s, _)| s).collect();

    let primary_domain = domain_freq
        .into_iter()
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
        .map(|(d, _)| d)
        .unwrap_or_else(|| "root".to_string());

    let file_paths: Vec<String> = file_paths_set.into_iter().collect();

    // Count static findings belonging to hunks in this group.
    let mut finding_count = 0usize;
    let mut critical_finding_count = 0usize;
    let mut warning_finding_count = 0usize;
    for finding in findings {
        if finding_matches_hunks(finding, &hunks) {
            finding_count += 1;
            match finding.severity {
                FindingSeverity::Critical => critical_finding_count += 1,
                FindingSeverity::Warning => warning_finding_count += 1,
                FindingSeverity::Info => {}
            }
        }
    }

    let kind = if all_pure_refactor && pure_move_line_count > 0 {
        SemanticGroupKind::RefactorMove
    } else if has_config && !has_impl && !has_schema_or_api {
        SemanticGroupKind::ConfigAndDeps
    } else if has_docs && !has_impl && !has_schema_or_api && !has_config {
        SemanticGroupKind::Documentation
    } else if has_schema_or_api && (has_impl || has_caller || file_paths.len() > 1) {
        SemanticGroupKind::ApiAndCallers
    } else if has_test && (has_impl || has_schema_or_api || has_caller) {
        SemanticGroupKind::FeatureWithTests
    } else if file_paths.len() > 1 && !shared_symbols.is_empty() {
        SemanticGroupKind::SymbolCluster
    } else {
        SemanticGroupKind::ModuleDomain
    };

    let (impact, impact_reasons) = compute_impact(
        kind,
        &file_paths,
        logic_changed_line_count,
        pure_move_line_count,
        critical_finding_count,
        warning_finding_count,
        has_schema_or_api,
    );

    let title = build_group_title(kind, &primary_domain, &shared_symbols, &file_paths);
    let summary = build_group_summary(
        kind,
        &file_paths,
        hunks.len(),
        &shared_symbols,
        pure_move_line_count,
        logic_changed_line_count,
    );

    let id = make_group_id(kind, &hunks);

    SemanticHunkGroup {
        id,
        title,
        summary,
        kind,
        impact,
        impact_reasons,
        shared_symbols,
        file_paths,
        hunks,
        additions,
        deletions,
        pure_move_line_count,
        logic_changed_line_count,
        finding_count,
        critical_finding_count,
    }
}

fn finding_matches_hunks(finding: &ReviewFinding, hunks: &[SemanticHunkRef]) -> bool {
    hunks.iter().any(|h| {
        if h.file_path != finding.file_path {
            return false;
        }
        let end = h.new_start.saturating_add((h.additions + h.deletions + 10) as u32);
        finding.start_line >= h.new_start.saturating_sub(3) && finding.start_line <= end
    })
}

fn compute_impact(
    kind: SemanticGroupKind,
    file_paths: &[String],
    logic_changed_lines: usize,
    pure_move_lines: usize,
    critical_findings: usize,
    warning_findings: usize,
    has_schema_or_api: bool,
) -> (ReviewImpact, Vec<String>) {
    let mut reasons = Vec::new();
    let touches_sensitive = file_paths.iter().any(|p| is_security_sensitive_path(p));

    if critical_findings > 0 {
        reasons.push(format!("{critical_findings} critical finding(s) detected"));
    }
    if touches_sensitive && logic_changed_lines > 0 {
        reasons.push("Touches security, auth, sandbox, or schema boundary".to_string());
    }
    if has_schema_or_api && file_paths.len() >= 2 && logic_changed_lines > 0 {
        reasons.push("Cross-file API/schema contract and caller update".to_string());
    }
    if logic_changed_lines >= 80 {
        reasons.push(format!("{logic_changed_lines} logic lines modified"));
    }
    if warning_findings > 0 {
        reasons.push(format!("{warning_findings} warning finding(s) detected"));
    }

    if critical_findings > 0
        || (touches_sensitive && logic_changed_lines > 0)
        || (has_schema_or_api && file_paths.len() >= 2 && logic_changed_lines >= 20)
        || logic_changed_lines >= 80
    {
        return (ReviewImpact::High, reasons);
    }

    if matches!(
        kind,
        SemanticGroupKind::RefactorMove | SemanticGroupKind::Documentation
    ) && warning_findings == 0
    {
        if kind == SemanticGroupKind::RefactorMove {
            reasons.push(format!(
                "Pure refactor move ({pure_move_lines} moved lines, 0 logic edits)"
            ));
        } else {
            reasons.push("Documentation-only changes".to_string());
        }
        return (ReviewImpact::Low, reasons);
    }

    if logic_changed_lines == 0 && warning_findings == 0 {
        reasons.push("No behavioral logic changes".to_string());
        return (ReviewImpact::Low, reasons);
    }

    if reasons.is_empty() {
        reasons.push(format!(
            "{logic_changed_lines} logic line(s) across {} file(s)",
            file_paths.len()
        ));
    }

    (ReviewImpact::Medium, reasons)
}

fn build_group_title(
    kind: SemanticGroupKind,
    domain: &str,
    shared_symbols: &[String],
    file_paths: &[String],
) -> String {
    let sym_suffix = if shared_symbols.is_empty() {
        String::new()
    } else {
        let preview: Vec<&str> = shared_symbols.iter().take(2).map(String::as_str).collect();
        format!(" ({})", preview.join(", "))
    };

    match kind {
        SemanticGroupKind::ApiAndCallers => {
            format!("API & Caller Changes in {domain}{sym_suffix}")
        }
        SemanticGroupKind::FeatureWithTests => {
            format!("Implementation & Tests in {domain}{sym_suffix}")
        }
        SemanticGroupKind::SymbolCluster => {
            format!("Cross-File Symbol Flow{sym_suffix}")
        }
        SemanticGroupKind::RefactorMove => {
            if file_paths.len() >= 2 {
                format!(
                    "Pure Code Move ({} <-> {})",
                    basename(&file_paths[0]),
                    basename(&file_paths[1])
                )
            } else {
                format!("Pure Code Move in {}", basename(&file_paths[0]))
            }
        }
        SemanticGroupKind::ConfigAndDeps => "Configuration & Dependencies".to_string(),
        SemanticGroupKind::Documentation => "Documentation Updates".to_string(),
        SemanticGroupKind::ModuleDomain => {
            if file_paths.len() == 1 {
                format!("{}{sym_suffix}", basename(&file_paths[0]))
            } else {
                format!("Module Changes in {domain}{sym_suffix}")
            }
        }
    }
}

fn build_group_summary(
    kind: SemanticGroupKind,
    file_paths: &[String],
    hunk_count: usize,
    shared_symbols: &[String],
    pure_move_lines: usize,
    logic_changed_lines: usize,
) -> String {
    let file_word = if file_paths.len() == 1 { "file" } else { "files" };
    let hunk_word = if hunk_count == 1 { "hunk" } else { "hunks" };
    let base = match kind {
        SemanticGroupKind::ApiAndCallers => "Groups interface/schema definitions with their callers",
        SemanticGroupKind::FeatureWithTests => "Pairs implementation changes with matching test coverage",
        SemanticGroupKind::SymbolCluster => "Links hunks sharing modified symbols across files",
        SemanticGroupKind::RefactorMove => "Relocated code with zero behavioral edits (collapsible)",
        SemanticGroupKind::ConfigAndDeps => "Dependency manifests, build scripts, or CI configuration",
        SemanticGroupKind::Documentation => "Markdown and documentation updates",
        SemanticGroupKind::ModuleDomain => "Cohesive changes within the same module directory",
    };

    let sym_note = if shared_symbols.is_empty() {
        String::new()
    } else {
        format!(
            "; symbols: {}",
            shared_symbols
                .iter()
                .take(3)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        )
    };

    format!(
        "{base} — {} {file_word}, {hunk_count} {hunk_word} ({logic_changed_lines} logic lines, {pure_move_lines} moved lines){sym_note}.",
        file_paths.len()
    )
}

fn make_group_id(kind: SemanticGroupKind, hunks: &[SemanticHunkRef]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{kind:?}").as_bytes());
    for h in hunks {
        hasher.update(b"\0");
        hasher.update(h.hunk_id.as_bytes());
    }
    let digest = hasher.finalize();
    let prefix = match kind {
        SemanticGroupKind::ApiAndCallers => "api",
        SemanticGroupKind::FeatureWithTests => "feature",
        SemanticGroupKind::SymbolCluster => "symbol",
        SemanticGroupKind::RefactorMove => "move",
        SemanticGroupKind::ConfigAndDeps => "config",
        SemanticGroupKind::Documentation => "docs",
        SemanticGroupKind::ModuleDomain => "module",
    };
    format!(
        "grp-{prefix}-{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3]
    )
}

fn classify_hunk_role(file_path: &str, classification: HunkChangeKind) -> HunkRole {
    if is_docs_path(file_path) {
        return HunkRole::Docs;
    }
    if is_config_path(file_path) {
        return HunkRole::Config;
    }
    if is_test_path(file_path) {
        return HunkRole::Test;
    }
    if matches!(
        classification,
        HunkChangeKind::PureMove | HunkChangeKind::PureCopy
    ) {
        return HunkRole::RefactorMove;
    }
    if is_schema_or_api_path(file_path) {
        return HunkRole::SchemaOrApi;
    }
    HunkRole::Implementation
}

pub(crate) fn is_test_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let name = basename(&lower);
    lower.contains("/__tests__/")
        || lower.contains("/tests/")
        || lower.starts_with("tests/")
        || lower.contains("/test/")
        || name == "tests.rs"
        || name.ends_with("_test.rs")
        || name.ends_with("_tests.rs")
        || name.ends_with("_test.go")
        || name.ends_with("_test.py")
        || name.starts_with("test_")
        || name.contains(".test.")
        || name.contains(".spec.")
}

fn is_config_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let name = basename(&lower);
    lower.starts_with(".github/")
        || matches!(
            name,
            "cargo.toml"
                | "cargo.lock"
                | "package.json"
                | "pnpm-lock.yaml"
                | "package-lock.json"
                | "yarn.lock"
                | "tsconfig.json"
                | "vite.config.ts"
                | "vitest.config.ts"
                | "eslint.config.js"
                | "dockerfile"
                | "makefile"
                | ".gitignore"
        )
        || name.ends_with(".toml")
        || name.ends_with(".yaml")
        || name.ends_with(".yml")
        || name.ends_with(".json") && !lower.contains("/fixtures/")
}

fn is_docs_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".md")
        || lower.ends_with(".mdx")
        || lower.ends_with(".rst")
        || lower.ends_with(".txt")
        || lower.starts_with("docs/")
}

fn is_schema_or_api_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let name = basename(&lower);
    lower.ends_with(".graphql")
        || lower.ends_with(".proto")
        || lower.ends_with(".sql")
        || name.contains("schema")
        || name.contains("types")
        || name.contains("protocol")
        || name.contains("contract")
        || name.contains("commands")
        || name == "api.ts"
        || name == "ipc.rs"
        || name == "lib.rs"
}

fn is_security_sensitive_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains("auth")
        || lower.contains("security")
        || lower.contains("sandbox")
        || lower.contains("crypto")
        || lower.contains("secret")
        || lower.contains("permission")
        || lower.contains("keychain")
        || lower.contains("token")
        || lower.contains("oauth")
        || lower.contains("migration")
        || lower.ends_with(".sql")
}

fn module_domain(path: &str) -> String {
    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() <= 1 {
        return "root".to_string();
    }
    let dir_parts = &parts[..parts.len() - 1];
    // Keep up to the last two directory segments for concise domain names.
    let start = dir_parts.len().saturating_sub(2);
    dir_parts[start..].join("/")
}

fn normalized_pairing_stem(path: &str) -> String {
    let name = basename(path);
    let lower = name.to_ascii_lowercase();
    // Pair `foo/tests.rs` with the parent directory name `foo`.
    if lower == "tests.rs" || lower == "mod.rs" || lower == "index.ts" || lower == "index.tsx" {
        if let Some(parent) = Path::new(path).parent().and_then(|p| p.file_name()) {
            return parent.to_string_lossy().to_ascii_lowercase();
        }
    }

    let without_ext = lower
        .rsplit_once('.')
        .map_or(lower.as_str(), |(stem, _)| stem);
    let stripped = without_ext
        .strip_suffix(".test")
        .or_else(|| without_ext.strip_suffix(".spec"))
        .or_else(|| without_ext.strip_suffix("_tests"))
        .or_else(|| without_ext.strip_suffix("_test"))
        .or_else(|| without_ext.strip_prefix("test_"))
        .unwrap_or(without_ext);

    stripped.to_string()
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn extract_referenced_identifiers(hunk: &DiffHunk) -> BTreeSet<String> {
    let mut idents = BTreeSet::new();
    for line in &hunk.lines {
        if line.kind == DiffLineKind::Context {
            continue;
        }
        for token in line
            .content
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .filter(|t| t.len() >= 4)
        {
            if token
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                && !is_common_keyword(token)
            {
                idents.insert(token.to_string());
            }
        }
    }
    idents
}

fn is_common_keyword(token: &str) -> bool {
    matches!(
        token,
        "true"
            | "false"
            | "null"
            | "none"
            | "None"
            | "Some"
            | "Result"
            | "Option"
            | "String"
            | "usize"
            | "bool"
            | "void"
            | "const"
            | "export"
            | "import"
            | "from"
            | "return"
            | "async"
            | "await"
            | "function"
            | "class"
            | "interface"
            | "type"
            | "enum"
            | "struct"
            | "impl"
            | "trait"
            | "match"
            | "else"
            | "while"
            | "break"
            | "continue"
            | "assert"
            | "assert_eq"
            | "expect"
            | "describe"
            | "serde"
            | "derive"
            | "Clone"
            | "Debug"
            | "Serialize"
            | "Deserialize"
            | "PartialEq"
            | "Default"
            | "Vec"
            | "HashMap"
            | "BTreeMap"
            | "BTreeSet"
            | "this"
            | "self"
            | "super"
            | "crate"
            | "readonly"
            | "number"
            | "string"
            | "boolean"
            | "Promise"
            | "Error"
            | "throw"
            | "catch"
            | "finally"
    )
}
