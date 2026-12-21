//! Pure code move and copy detection across and within files.
//!
//! Normalizes whitespace and indentation to distinguish:
//! - **Pure Move**: an exact normalized block (`>= 4` non-trivial lines) moved
//!   with zero logic edits (visually collapsible / de-emphasized).
//! - **Edited Move**: a moved block with small inline edits, reporting the
//!   exact edit ratio and changed line numbers.
//! - **Pure Copy**: an exact normalized block copied without a unique removal
//!   source (duplicated across targets or cloned from existing context).
//! - **Logic Edit**: genuine behavioral changes.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::parser::{DiffFile, DiffHunk, DiffLineKind, FileChangeStatus};

/// Minimum number of non-trivial normalized lines required to classify a block
/// as a move or copy.
pub const MIN_MOVE_NON_TRIVIAL_LINES: usize = 4;

/// Maximum edit ratio (`changed_lines / block_lines`) allowed for an
/// [`MoveBlockKind::EditedMove`].
pub const MAX_EDITED_MOVE_RATIO: f64 = 0.35;

/// Minimum Jaccard token similarity to treat a removed+added line pair inside
/// an edited move as a small inline edit rather than unrelated code.
const MIN_LINE_TOKEN_SIMILARITY: f64 = 0.45;

/// Maximum source anchor occurrences indexed per normalized line to bound
/// worst-case matching on repetitive diffs.
const MAX_ANCHOR_CANDIDATES: usize = 64;

/// Hard global budget for diagonal checks in exact-span detection so
/// adversarial or highly repetitive diffs stay strictly bounded in time and memory.
const MAX_DIAGONAL_CHECKS: usize = 50_000;

/// Hard budget for candidate pair comparisons in edited-move alignment.
const MAX_EDITED_MOVE_PAIR_CHECKS: usize = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MoveBlockKind {
    PureMove,
    EditedMove,
    PureCopy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HunkChangeKind {
    PureMove,
    EditedMove,
    PureCopy,
    LogicEdit,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveBlockMatch {
    pub id: String,
    pub kind: MoveBlockKind,
    pub source_file: String,
    pub source_hunk_id: String,
    pub source_start_line: u32,
    pub source_end_line: u32,
    pub target_file: String,
    pub target_hunk_id: String,
    pub target_start_line: u32,
    pub target_end_line: u32,
    pub is_cross_file: bool,
    pub matched_line_count: usize,
    pub non_trivial_line_count: usize,
    pub changed_line_count: usize,
    pub edit_ratio: f64,
    pub changed_target_lines: Vec<u32>,
    pub preview: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveCopyAnnotation {
    pub hunk_id: String,
    pub file_path: String,
    pub classification: HunkChangeKind,
    pub pure_move_line_count: usize,
    pub edited_move_line_count: usize,
    pub copied_line_count: usize,
    pub logic_changed_line_count: usize,
    pub edit_ratio: f64,
    pub collapsible: bool,
    pub matches: Vec<MoveBlockMatch>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMoveSummary {
    pub file_path: String,
    pub classification: HunkChangeKind,
    pub pure_move_line_count: usize,
    pub edited_move_line_count: usize,
    pub copied_line_count: usize,
    pub logic_changed_line_count: usize,
    pub collapsible: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveDetectionSummary {
    pub blocks: Vec<MoveBlockMatch>,
    pub hunk_annotations: Vec<MoveCopyAnnotation>,
    pub file_summaries: Vec<FileMoveSummary>,
    pub pure_move_line_count: usize,
    pub edited_move_line_count: usize,
    pub copied_line_count: usize,
    pub logic_changed_line_count: usize,
    pub refactor_ratio: f64,
}

#[derive(Debug, Clone)]
struct NormLine {
    line_no: u32,
    raw: String,
    norm: String,
    non_trivial: bool,
}

#[derive(Debug, Clone)]
struct LineSegment {
    file_path: String,
    hunk_id: String,
    non_trivial_count: usize,
    lines: Vec<NormLine>,
}

#[derive(Debug, Clone)]
struct ExactSpan {
    src_seg: usize,
    src_start: usize,
    src_len: usize,
    dst_seg: usize,
    dst_start: usize,
    dst_len: usize,
    non_trivial_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum IndentShift<'a> {
    Same,
    Added(&'a str),
    Removed(&'a str),
    Incompatible,
}

fn split_leading_ws(line: &str) -> (&str, &str) {
    let ws_bytes = line
        .bytes()
        .take_while(|&b| b == b' ' || b == b'\t')
        .count();
    (&line[..ws_bytes], &line[ws_bytes..])
}

fn compute_indent_shift<'a>(src_lead: &'a str, dst_lead: &'a str) -> IndentShift<'a> {
    if src_lead == dst_lead {
        IndentShift::Same
    } else if let Some(added) = dst_lead.strip_suffix(src_lead) {
        IndentShift::Added(added)
    } else if let Some(removed) = src_lead.strip_suffix(dst_lead) {
        IndentShift::Removed(removed)
    } else {
        IndentShift::Incompatible
    }
}

/// Return true for languages where leading indentation carries semantic meaning
/// (e.g. Python, YAML, Makefiles, Haskell) so any indentation delta must be
/// treated as a material edit rather than a pure move.
pub fn is_indentation_sensitive_file(path: &str) -> bool {
    let file_name = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_ascii_lowercase();
    if matches!(
        file_name.as_str(),
        "makefile" | "gnumakefile" | "justfile"
    ) {
        return true;
    }
    let Some((_, ext)) = file_name.rsplit_once('.') else {
        return false;
    };
    matches!(
        ext,
        "py" | "pyi"
            | "pyx"
            | "yaml"
            | "yml"
            | "hs"
            | "lhs"
            | "fs"
            | "fsi"
            | "fsx"
            | "nim"
            | "coffee"
            | "pug"
            | "jade"
            | "sass"
            | "styl"
            | "slim"
            | "haml"
            | "mk"
    )
}

/// Inspect matched raw line pairs for material whitespace or indentation edits.
///
/// Returns the indices (into `pairs`) of pairs that cannot be considered a pure
/// move/copy:
/// - In indentation-sensitive files (`.py`, `.yaml`, etc.), every line's raw
///   content (including indentation and internal whitespace) must match identically.
/// - In brace-delimited / non-indentation-sensitive files, every line's content
///   after leading whitespace must match identically (never collapsing internal
///   whitespace such as `"a  b"` -> `"a b"`), and leading whitespace may differ
///   by at most one uniform indent shift across the entire block.
fn find_whitespace_edited_indices<'a>(
    src_file_path: &str,
    dst_file_path: &str,
    pairs: &[(&'a NormLine, &'a NormLine)],
) -> Vec<usize> {
    if is_indentation_sensitive_file(src_file_path) || is_indentation_sensitive_file(dst_file_path)
    {
        return pairs
            .iter()
            .enumerate()
            .filter_map(|(idx, (s, d))| if s.raw != d.raw { Some(idx) } else { None })
            .collect();
    }

    // Determine the dominant uniform leading-indent shift among non-blank lines
    // whose non-leading content matches verbatim.
    let mut shift_votes: Vec<(IndentShift<'a>, usize)> = Vec::new();
    for &(s, d) in pairs {
        if s.raw.is_empty() && d.raw.is_empty() {
            continue;
        }
        let (s_lead, s_body) = split_leading_ws(&s.raw);
        let (d_lead, d_body) = split_leading_ws(&d.raw);
        if s_body != d_body || s_body.is_empty() {
            continue;
        }
        let shift = compute_indent_shift(s_lead, d_lead);
        if shift == IndentShift::Incompatible {
            continue;
        }
        if let Some((_, count)) = shift_votes.iter_mut().find(|(k, _)| *k == shift) {
            *count += 1;
        } else {
            shift_votes.push((shift, 1));
        }
    }

    let expected_shift = shift_votes
        .into_iter()
        .max_by_key(|&(_, count)| count)
        .map_or(IndentShift::Same, |(shift, _)| shift);

    let mut edited = Vec::new();
    for (idx, &(s, d)) in pairs.iter().enumerate() {
        if s.raw.is_empty() && d.raw.is_empty() {
            continue;
        }
        let (s_lead, s_body) = split_leading_ws(&s.raw);
        let (d_lead, d_body) = split_leading_ws(&d.raw);
        if s_body != d_body {
            edited.push(idx);
            continue;
        }
        if s_body.is_empty() {
            // Whitespace-only non-empty line: require exact raw match.
            if s.raw != d.raw {
                edited.push(idx);
            }
            continue;
        }
        if compute_indent_shift(s_lead, d_lead) != expected_shift {
            edited.push(idx);
        }
    }
    edited
}

fn find_span_whitespace_edited_lines(
    src: &LineSegment,
    src_start: usize,
    dst: &LineSegment,
    dst_start: usize,
    len: usize,
) -> Vec<u32> {
    let pairs: Vec<(&NormLine, &NormLine)> = src.lines[src_start..src_start + len]
        .iter()
        .zip(dst.lines[dst_start..dst_start + len].iter())
        .collect();
    find_whitespace_edited_indices(&src.file_path, &dst.file_path, &pairs)
        .into_iter()
        .map(|idx| dst.lines[dst_start + idx].line_no)
        .collect()
}

/// Normalize a source line by trimming leading/trailing whitespace and
/// collapsing internal horizontal whitespace runs to a single space.
pub fn normalize_code_line(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut prev_ws = false;
    for ch in line.trim().chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out
}

/// Return true if a normalized line carries meaningful code content rather than
/// bare structural punctuation or empty spacing.
pub fn is_non_trivial_line(norm: &str) -> bool {
    if norm.len() < 3 {
        return false;
    }
    if matches!(
        norm,
        "{" | "}" | ");" | "}," | "};" | "]," | "else {" | "} else {" | "break;" | "continue;" | "return;" | "pass" | "end"
    ) {
        return false;
    }
    norm.chars().any(char::is_alphanumeric)
}

/// Analyze all parsed diff files for within-file and cross-file pure moves,
/// edited moves, and pure copies.
pub fn detect_moves_and_copies(files: &[DiffFile]) -> MoveDetectionSummary {
    let mut removed_segments: Vec<LineSegment> = Vec::new();
    let mut added_segments: Vec<LineSegment> = Vec::new();
    let mut context_segments: Vec<LineSegment> = Vec::new();
    let mut copied_file_paths: BTreeSet<String> = BTreeSet::new();

    for file in files {
        if file.status == FileChangeStatus::Copied {
            copied_file_paths.insert(file.path.clone());
        }
        for hunk in &file.hunks {
            collect_segments(hunk, DiffLineKind::Removed, &mut removed_segments);
            collect_segments(hunk, DiffLineKind::Added, &mut added_segments);
            collect_segments(hunk, DiffLineKind::Context, &mut context_segments);
        }
    }

    let mut used_removed: Vec<Vec<bool>> = removed_segments
        .iter()
        .map(|s| vec![false; s.lines.len()])
        .collect();
    let mut used_added: Vec<Vec<bool>> = added_segments
        .iter()
        .map(|s| vec![false; s.lines.len()])
        .collect();

    // Pass 1: Detect exact moved spans (>= MIN_MOVE_NON_TRIVIAL_LINES).
    let mut blocks: Vec<MoveBlockMatch> = Vec::new();
    let mut raw_exact_spans = find_exact_spans(&removed_segments, &added_segments, &used_removed, &used_added, false);

    // Sort longest & highest non-trivial count first, deterministic tie-breakers.
    raw_exact_spans.sort_by(|a, b| {
        b.non_trivial_count
            .cmp(&a.non_trivial_count)
            .then_with(|| b.src_len.cmp(&a.src_len))
            .then_with(|| a.src_seg.cmp(&b.src_seg))
            .then_with(|| a.dst_seg.cmp(&b.dst_seg))
            .then_with(|| a.src_start.cmp(&b.src_start))
            .then_with(|| a.dst_start.cmp(&b.dst_start))
    });

    let mut accepted_exact: Vec<ExactSpan> = Vec::new();
    for span in raw_exact_spans {
        if any_used(&used_removed[span.src_seg], span.src_start, span.src_len)
            || any_used(&used_added[span.dst_seg], span.dst_start, span.dst_len)
        {
            continue;
        }
        // Skip trivial same-hunk adjacent no-op replacements where line numbers didn't actually move.
        if is_in_place_noop(&removed_segments[span.src_seg], &added_segments[span.dst_seg], &span) {
            continue;
        }
        mark_used(&mut used_removed[span.src_seg], span.src_start, span.src_len);
        mark_used(&mut used_added[span.dst_seg], span.dst_start, span.dst_len);
        accepted_exact.push(span);
    }

    // Merge adjacent exact spans separated by small inline edits into EditedMove
    // before finalizing pure moves.
    let merged_exact = merge_adjacent_spans_into_edited_moves(
        accepted_exact,
        &removed_segments,
        &added_segments,
        &mut used_removed,
        &mut used_added,
        &mut blocks,
        &copied_file_paths,
    );

    for span in merged_exact {
        let src = &removed_segments[span.src_seg];
        let dst = &added_segments[span.dst_seg];
        let ws_edited_lines =
            find_span_whitespace_edited_lines(src, span.src_start, dst, span.dst_start, span.src_len);
        if ws_edited_lines.is_empty() {
            let kind = if copied_file_paths.contains(&dst.file_path) {
                MoveBlockKind::PureCopy
            } else {
                MoveBlockKind::PureMove
            };
            blocks.push(build_block_match(
                kind,
                src,
                span.src_start,
                span.src_len,
                dst,
                span.dst_start,
                span.dst_len,
                span.src_len,
                span.non_trivial_count,
                0,
                Vec::new(),
            ));
        } else {
            let changed_count = ws_edited_lines.len();
            let pure_matched = span.src_len.saturating_sub(changed_count);
            let pure_non_trivial = span.non_trivial_count.min(pure_matched);
            blocks.push(build_block_match(
                MoveBlockKind::EditedMove,
                src,
                span.src_start,
                span.src_len,
                dst,
                span.dst_start,
                span.dst_len,
                pure_matched,
                pure_non_trivial,
                changed_count,
                ws_edited_lines,
            ));
        }
    }

    // Pass 2: Detect edited moves among remaining unmatched removed/added runs
    // using LCS alignment + inline edit ratio threshold.
    detect_edited_moves(
        &removed_segments,
        &added_segments,
        &mut used_removed,
        &mut used_added,
        &mut blocks,
    );

    // Pass 3: Detect pure copies — remaining added runs that match an already-used
    // removed block (duplicated across multiple destinations) OR match existing
    // unchanged context lines in the diff OR another added segment verbatim.
    detect_pure_copies(
        &removed_segments,
        &context_segments,
        &added_segments,
        &mut used_added,
        &mut blocks,
    );

    blocks.sort_by(|a, b| {
        a.target_file
            .cmp(&b.target_file)
            .then_with(|| a.target_start_line.cmp(&b.target_start_line))
            .then_with(|| a.source_file.cmp(&b.source_file))
            .then_with(|| a.source_start_line.cmp(&b.source_start_line))
    });

    summarize_annotations(files, blocks)
}

fn collect_segments(hunk: &DiffHunk, kind: DiffLineKind, out: &mut Vec<LineSegment>) {
    let mut current: Vec<NormLine> = Vec::new();
    let mut non_trivial_count = 0usize;
    for line in &hunk.lines {
        if line.kind == kind {
            let line_no = match kind {
                DiffLineKind::Removed => line.old_line.unwrap_or(0),
                DiffLineKind::Added | DiffLineKind::Context => line.new_line.unwrap_or(0),
            };
            let norm = normalize_code_line(&line.content);
            let non_trivial = is_non_trivial_line(&norm);
            if non_trivial {
                non_trivial_count += 1;
            }
            current.push(NormLine {
                line_no,
                raw: line.content.clone(),
                norm,
                non_trivial,
            });
        } else if !current.is_empty() {
            out.push(LineSegment {
                file_path: hunk.file_path.clone(),
                hunk_id: hunk.id.clone(),
                non_trivial_count,
                lines: std::mem::take(&mut current),
            });
            non_trivial_count = 0;
        }
    }
    if !current.is_empty() {
        out.push(LineSegment {
            file_path: hunk.file_path.clone(),
            hunk_id: hunk.id.clone(),
            non_trivial_count,
            lines: current,
        });
    }
}

fn find_exact_spans(
    sources: &[LineSegment],
    targets: &[LineSegment],
    used_sources: &[Vec<bool>],
    used_targets: &[Vec<bool>],
    allow_used_sources: bool,
) -> Vec<ExactSpan> {
    let mut index: HashMap<&str, Vec<(usize, usize)>> = HashMap::new();
    for (s_idx, seg) in sources.iter().enumerate() {
        if seg.lines.len() < MIN_MOVE_NON_TRIVIAL_LINES
            || seg.non_trivial_count < MIN_MOVE_NON_TRIVIAL_LINES
        {
            continue;
        }
        for (l_idx, line) in seg.lines.iter().enumerate() {
            if !line.non_trivial {
                continue;
            }
            if !allow_used_sources && used_sources[s_idx][l_idx] {
                continue;
            }
            let entry = index.entry(line.norm.as_str()).or_default();
            if entry.len() < MAX_ANCHOR_CANDIDATES {
                entry.push((s_idx, l_idx));
            }
        }
    }

    let mut spans = Vec::new();
    let mut visited_diagonals: HashSet<(usize, usize, isize)> = HashSet::new();
    let mut diagonal_checks = 0usize;

    'target_loop: for (t_idx, t_seg) in targets.iter().enumerate() {
        if t_seg.lines.len() < MIN_MOVE_NON_TRIVIAL_LINES
            || t_seg.non_trivial_count < MIN_MOVE_NON_TRIVIAL_LINES
        {
            continue;
        }
        for (tl_idx, t_line) in t_seg.lines.iter().enumerate() {
            if !t_line.non_trivial || used_targets[t_idx][tl_idx] {
                continue;
            }
            let Some(candidates) = index.get(t_line.norm.as_str()) else {
                continue;
            };
            for &(s_idx, sl_idx) in candidates {
                if diagonal_checks >= MAX_DIAGONAL_CHECKS {
                    break 'target_loop;
                }
                diagonal_checks += 1;
                let diag = sl_idx as isize - tl_idx as isize;
                if !visited_diagonals.insert((s_idx, t_idx, diag)) {
                    continue;
                }
                let s_seg = &sources[s_idx];

                // Expand backward while normalized lines match and are unused.
                let mut s_start = sl_idx;
                let mut t_start = tl_idx;
                while s_start > 0 && t_start > 0 {
                    let prev_s = s_start - 1;
                    let prev_t = t_start - 1;
                    if (!allow_used_sources && used_sources[s_idx][prev_s])
                        || used_targets[t_idx][prev_t]
                        || s_seg.lines[prev_s].norm != t_seg.lines[prev_t].norm
                    {
                        break;
                    }
                    s_start = prev_s;
                    t_start = prev_t;
                }

                // Expand forward while normalized lines match and are unused.
                let mut s_end = sl_idx + 1;
                let mut t_end = tl_idx + 1;
                while s_end < s_seg.lines.len() && t_end < t_seg.lines.len() {
                    if (!allow_used_sources && used_sources[s_idx][s_end])
                        || used_targets[t_idx][t_end]
                        || s_seg.lines[s_end].norm != t_seg.lines[t_end].norm
                    {
                        break;
                    }
                    s_end += 1;
                    t_end += 1;
                }

                // Trim leading/trailing empty lines from the matched span.
                while s_start < s_end && s_seg.lines[s_start].norm.is_empty() {
                    s_start += 1;
                    t_start += 1;
                }
                while s_end > s_start && s_seg.lines[s_end - 1].norm.is_empty() {
                    s_end -= 1;
                }

                let len = s_end.saturating_sub(s_start);
                if len < MIN_MOVE_NON_TRIVIAL_LINES {
                    continue;
                }
                let non_trivial_count = s_seg.lines[s_start..s_end]
                    .iter()
                    .filter(|l| l.non_trivial)
                    .count();
                if non_trivial_count >= MIN_MOVE_NON_TRIVIAL_LINES {
                    spans.push(ExactSpan {
                        src_seg: s_idx,
                        src_start: s_start,
                        src_len: len,
                        dst_seg: t_idx,
                        dst_start: t_start,
                        dst_len: len,
                        non_trivial_count,
                    });
                }
            }
        }
    }

    spans
}

fn is_in_place_noop(src: &LineSegment, dst: &LineSegment, span: &ExactSpan) -> bool {
    if src.hunk_id != dst.hunk_id {
        return false;
    }
    // Within the same hunk, if the removed and added lines have identical start
    // line numbers and identical normalized content (pure whitespace reindent in-place),
    // treat it as a PureMove only if it actually relocated (line numbers shifted by >= 2 lines
    // or non-adjacent segments within the hunk). Actually, re-indenting a block in place
    // is NOT a move — a move relocates code from one spot to another.
    let src_first = src.lines[span.src_start].line_no;
    let dst_first = dst.lines[span.dst_start].line_no;
    src_first.abs_diff(dst_first) <= 1 && src.lines.len() == dst.lines.len()
}

#[allow(clippy::too_many_arguments)]
fn merge_adjacent_spans_into_edited_moves(
    spans: Vec<ExactSpan>,
    removed_segments: &[LineSegment],
    added_segments: &[LineSegment],
    used_removed: &mut [Vec<bool>],
    used_added: &mut [Vec<bool>],
    blocks: &mut Vec<MoveBlockMatch>,
    copied_file_paths: &BTreeSet<String>,
) -> Vec<ExactSpan> {
    let mut by_pair: BTreeMap<(usize, usize), Vec<ExactSpan>> = BTreeMap::new();
    for span in spans {
        by_pair.entry((span.src_seg, span.dst_seg)).or_default().push(span);
    }

    let mut remaining_pure = Vec::new();
    for ((src_seg_idx, dst_seg_idx), mut group) in by_pair {
        group.sort_by_key(|s| (s.src_start, s.dst_start));
        let src = &removed_segments[src_seg_idx];
        let dst = &added_segments[dst_seg_idx];

        let mut i = 0;
        while i < group.len() {
            let mut cur_src_start = group[i].src_start;
            let mut cur_src_end = group[i].src_start + group[i].src_len;
            let mut cur_dst_start = group[i].dst_start;
            let mut cur_dst_end = group[i].dst_start + group[i].dst_len;
            let mut matched_lines = group[i].src_len;
            let mut non_trivial_matched = group[i].non_trivial_count;
            let mut changed_lines: Vec<u32> = Vec::new();
            let mut merged = false;

            while i + 1 < group.len() {
                let next = &group[i + 1];
                if next.src_start < cur_src_end || next.dst_start < cur_dst_end {
                    break;
                }
                let src_gap = next.src_start - cur_src_end;
                let dst_gap = next.dst_start - cur_dst_end;
                if src_gap > 4 || dst_gap > 4 {
                    break;
                }
                let gap_changed = src_gap.max(dst_gap);
                let combined_matched = matched_lines + next.src_len;
                let combined_total = combined_matched + changed_lines.len() + gap_changed;
                let ratio = (changed_lines.len() + gap_changed) as f64 / combined_total.max(1) as f64;
                if ratio > MAX_EDITED_MOVE_RATIO {
                    break;
                }

                // Mark gap lines as used and record changed target lines.
                mark_used(&mut used_removed[src_seg_idx], cur_src_end, src_gap);
                mark_used(&mut used_added[dst_seg_idx], cur_dst_end, dst_gap);
                for line in &dst.lines[cur_dst_end..next.dst_start] {
                    changed_lines.push(line.line_no);
                }
                if dst_gap == 0 && src_gap > 0 {
                    // Deletion inside moved block: anchor to next target line.
                    changed_lines.push(dst.lines[next.dst_start].line_no);
                }

                cur_src_end = next.src_start + next.src_len;
                cur_dst_end = next.dst_start + next.dst_len;
                matched_lines = combined_matched;
                non_trivial_matched += next.non_trivial_count;
                merged = true;
                i += 1;
            }

            // Extend forward across small inline edits (1..=3 lines) followed by
            // exact matching tail lines (e.g., an edited statement before a function's
            // closing return/brace lines).
            while let Some((gap_s, gap_d, tail_len, tail_non_trivial)) = find_forward_edited_tail(
                src,
                dst,
                &used_removed[src_seg_idx],
                &used_added[dst_seg_idx],
                cur_src_end,
                cur_dst_end,
            ) {
                let gap_changed = gap_s.max(gap_d);
                let new_matched = matched_lines + tail_len;
                let new_changed = changed_lines.len() + gap_changed;
                let ratio = new_changed as f64 / (new_matched + new_changed).max(1) as f64;
                if ratio > MAX_EDITED_MOVE_RATIO {
                    break;
                }
                mark_used(&mut used_removed[src_seg_idx], cur_src_end, gap_s + tail_len);
                mark_used(&mut used_added[dst_seg_idx], cur_dst_end, gap_d + tail_len);
                for line in &dst.lines[cur_dst_end..cur_dst_end + gap_d] {
                    changed_lines.push(line.line_no);
                }
                if gap_d == 0 && gap_s > 0 && cur_dst_end < dst.lines.len() {
                    changed_lines.push(dst.lines[cur_dst_end].line_no);
                }
                cur_src_end += gap_s + tail_len;
                cur_dst_end += gap_d + tail_len;
                matched_lines = new_matched;
                non_trivial_matched += tail_non_trivial;
                merged = true;
            }

            // Extend backward across a small inline edit (e.g., edited signature line)
            // preceded by matching lines or a high-similarity replaced header line.
            if let Some((gap_s, gap_d, head_len, head_non_trivial)) = find_backward_edited_head(
                src,
                dst,
                &used_removed[src_seg_idx],
                &used_added[dst_seg_idx],
                cur_src_start,
                cur_dst_start,
            ) {
                let gap_changed = gap_s.max(gap_d);
                let new_matched = matched_lines + head_len;
                let new_changed = changed_lines.len() + gap_changed;
                let ratio = new_changed as f64 / (new_matched + new_changed).max(1) as f64;
                if ratio <= MAX_EDITED_MOVE_RATIO {
                    let new_src_start = cur_src_start - gap_s - head_len;
                    let new_dst_start = cur_dst_start - gap_d - head_len;
                    mark_used(&mut used_removed[src_seg_idx], new_src_start, gap_s + head_len);
                    mark_used(&mut used_added[dst_seg_idx], new_dst_start, gap_d + head_len);
                    let mut prefix_changed: Vec<u32> = dst.lines[new_dst_start + head_len..cur_dst_start]
                        .iter()
                        .map(|l| l.line_no)
                        .collect();
                    prefix_changed.extend(changed_lines);
                    changed_lines = prefix_changed;
                    cur_src_start = new_src_start;
                    cur_dst_start = new_dst_start;
                    matched_lines = new_matched;
                    non_trivial_matched += head_non_trivial;
                    merged = true;
                }
            }

            if merged {
                changed_lines.sort_unstable();
                changed_lines.dedup();
                let changed_count = (cur_src_end - cur_src_start)
                    .max(cur_dst_end - cur_dst_start)
                    .saturating_sub(matched_lines)
                    .max(changed_lines.len());
                blocks.push(build_block_match(
                    MoveBlockKind::EditedMove,
                    src,
                    cur_src_start,
                    cur_src_end - cur_src_start,
                    dst,
                    cur_dst_start,
                    cur_dst_end - cur_dst_start,
                    matched_lines,
                    non_trivial_matched,
                    changed_count,
                    changed_lines,
                ));
            } else {
                let _ = copied_file_paths;
                remaining_pure.push(ExactSpan {
                    src_seg: src_seg_idx,
                    src_start: cur_src_start,
                    src_len: cur_src_end - cur_src_start,
                    dst_seg: dst_seg_idx,
                    dst_start: cur_dst_start,
                    dst_len: cur_dst_end - cur_dst_start,
                    non_trivial_count: non_trivial_matched,
                });
            }
            i += 1;
        }
    }

    remaining_pure
}

fn find_forward_edited_tail(
    src: &LineSegment,
    dst: &LineSegment,
    used_src: &[bool],
    used_dst: &[bool],
    src_pos: usize,
    dst_pos: usize,
) -> Option<(usize, usize, usize, usize)> {
    const MAX_GAP: usize = 3;
    let rem_src = src.lines.len().saturating_sub(src_pos);
    let rem_dst = dst.lines.len().saturating_sub(dst_pos);
    if rem_src == 0 || rem_dst == 0 {
        return None;
    }

    for gap_total in 1..=(MAX_GAP * 2) {
        for gap_s in 0..=gap_total.min(MAX_GAP) {
            let gap_d = gap_total - gap_s;
            if gap_d > MAX_GAP || gap_s > rem_src || gap_d > rem_dst {
                continue;
            }
            let s_resume = src_pos + gap_s;
            let d_resume = dst_pos + gap_d;
            if s_resume >= src.lines.len() || d_resume >= dst.lines.len() {
                continue;
            }
            if any_used(used_src, src_pos, gap_s) || any_used(used_dst, dst_pos, gap_d) {
                continue;
            }
            if src.lines[s_resume].norm != dst.lines[d_resume].norm {
                continue;
            }
            let mut tail_len = 0usize;
            let mut tail_non_trivial = 0usize;
            while s_resume + tail_len < src.lines.len()
                && d_resume + tail_len < dst.lines.len()
                && !used_src[s_resume + tail_len]
                && !used_dst[d_resume + tail_len]
                && src.lines[s_resume + tail_len].norm == dst.lines[d_resume + tail_len].norm
            {
                if src.lines[s_resume + tail_len].non_trivial {
                    tail_non_trivial += 1;
                }
                tail_len += 1;
            }
            if tail_len >= 2 || tail_non_trivial >= 1 {
                return Some((gap_s, gap_d, tail_len, tail_non_trivial));
            }
        }
    }
    None
}

fn find_backward_edited_head(
    src: &LineSegment,
    dst: &LineSegment,
    used_src: &[bool],
    used_dst: &[bool],
    src_start: usize,
    dst_start: usize,
) -> Option<(usize, usize, usize, usize)> {
    // Check for a single high-similarity edited header line immediately before the span
    // (e.g., renamed function signature or visibility change on line 0 of a moved function).
    if src_start == 1
        && dst_start == 1
        && !used_src[0]
        && !used_dst[0]
        && src.lines[0].non_trivial
        && dst.lines[0].non_trivial
        && token_jaccard(&src.lines[0].norm, &dst.lines[0].norm) >= MIN_LINE_TOKEN_SIMILARITY
    {
        return Some((1, 1, 0, 0));
    }
    None
}

fn detect_edited_moves(
    removed_segments: &[LineSegment],
    added_segments: &[LineSegment],
    used_removed: &mut [Vec<bool>],
    used_added: &mut [Vec<bool>],
    blocks: &mut Vec<MoveBlockMatch>,
) {
    // Collect candidate unmatched sub-runs with >= MIN_MOVE_NON_TRIVIAL_LINES non-trivial lines.
    let rem_runs = collect_unused_runs(removed_segments, used_removed);
    let add_runs = collect_unused_runs(added_segments, used_added);

    let mut candidates: Vec<(usize, usize, EditedMatchCandidate)> = Vec::new();
    let mut pair_checks = 0usize;
    'pair_loop: for (r_idx, &(r_seg, r_start, r_len)) in rem_runs.iter().enumerate() {
        let src_slice = &removed_segments[r_seg].lines[r_start..r_start + r_len];
        for (a_idx, &(a_seg, a_start, a_len)) in add_runs.iter().enumerate() {
            if pair_checks >= MAX_EDITED_MOVE_PAIR_CHECKS {
                break 'pair_loop;
            }
            pair_checks += 1;
            let dst_slice = &added_segments[a_seg].lines[a_start..a_start + a_len];
            // Skip in-place edits in the exact same hunk at the exact same location.
            if removed_segments[r_seg].hunk_id == added_segments[a_seg].hunk_id
                && src_slice[0].line_no.abs_diff(dst_slice[0].line_no) <= 2
            {
                continue;
            }
            if let Some(cand) = align_edited_move(
                &removed_segments[r_seg].file_path,
                &added_segments[a_seg].file_path,
                src_slice,
                dst_slice,
            ) {
                candidates.push((r_idx, a_idx, cand));
            }
        }
    }

    candidates.sort_by(|a, b| {
        b.2.non_trivial_matched
            .cmp(&a.2.non_trivial_matched)
            .then_with(|| a.2.edit_ratio.total_cmp(&b.2.edit_ratio))
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.1.cmp(&b.1))
    });

    let mut taken_r = BTreeSet::new();
    let mut taken_a = BTreeSet::new();

    for (r_idx, a_idx, cand) in candidates {
        if !taken_r.insert(r_idx) || !taken_a.insert(a_idx) {
            continue;
        }
        let (r_seg, r_start, r_len) = rem_runs[r_idx];
        let (a_seg, a_start, a_len) = add_runs[a_idx];
        mark_used(&mut used_removed[r_seg], r_start, r_len);
        mark_used(&mut used_added[a_seg], a_start, a_len);

        let kind = if cand.changed_count == 0 {
            MoveBlockKind::PureMove
        } else {
            MoveBlockKind::EditedMove
        };
        blocks.push(build_block_match(
            kind,
            &removed_segments[r_seg],
            r_start,
            r_len,
            &added_segments[a_seg],
            a_start,
            a_len,
            cand.matched_lines,
            cand.non_trivial_matched,
            cand.changed_count,
            cand.changed_target_lines,
        ));
    }
}

struct EditedMatchCandidate {
    matched_lines: usize,
    non_trivial_matched: usize,
    changed_count: usize,
    edit_ratio: f64,
    changed_target_lines: Vec<u32>,
}

fn align_edited_move(
    src_file_path: &str,
    dst_file_path: &str,
    src: &[NormLine],
    dst: &[NormLine],
) -> Option<EditedMatchCandidate> {
    let n = src.len();
    let m = dst.len();
    // Bound DP matrix size to keep analysis sub-millisecond on large diffs.
    if n == 0 || m == 0 || n > 160 || m > 160 {
        return None;
    }
    let max_len = n.max(m);
    let min_len = n.min(m);
    if (max_len - min_len) as f64 / max_len as f64 > MAX_EDITED_MOVE_RATIO {
        return None;
    }

    // Quick lower-bound check on shared non-trivial normalized lines before DP.
    let src_set: HashMap<&str, usize> = {
        let mut map = HashMap::new();
        for l in src {
            if l.non_trivial {
                *map.entry(l.norm.as_str()).or_insert(0) += 1;
            }
        }
        map
    };
    let mut quick_overlap = 0usize;
    let mut dst_counts: HashMap<&str, usize> = HashMap::new();
    for l in dst {
        if l.non_trivial {
            let count = dst_counts.entry(l.norm.as_str()).or_insert(0);
            if *count < *src_set.get(l.norm.as_str()).unwrap_or(&0) {
                quick_overlap += 1;
            }
            *count += 1;
        }
    }
    if quick_overlap < MIN_MOVE_NON_TRIVIAL_LINES {
        return None;
    }

    // Standard LCS on exact normalized lines.
    let mut dp = vec![vec![0usize; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i][j] = if src[i].norm == dst[j].norm {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }

    let mut matched_dst = vec![false; m];
    let mut matched_src = vec![false; n];
    let mut matched_pairs: Vec<(usize, usize)> = Vec::new();
    let mut i = 0;
    let mut j = 0;
    let mut matched_lines = 0usize;
    let mut non_trivial_matched = 0usize;

    while i < n && j < m {
        if src[i].norm == dst[j].norm {
            matched_src[i] = true;
            matched_dst[j] = true;
            matched_pairs.push((i, j));
            matched_lines += 1;
            if src[i].non_trivial {
                non_trivial_matched += 1;
            }
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }

    // Demote any normalized-matched pair whose raw content or indentation
    // violates pure-move rules into a changed line so material whitespace edits
    // are never counted as unchanged matches.
    if !matched_pairs.is_empty() {
        let pair_refs: Vec<(&NormLine, &NormLine)> = matched_pairs
            .iter()
            .map(|&(si, dj)| (&src[si], &dst[dj]))
            .collect();
        for edited_pair_idx in
            find_whitespace_edited_indices(src_file_path, dst_file_path, &pair_refs)
        {
            let (si, dj) = matched_pairs[edited_pair_idx];
            matched_src[si] = false;
            matched_dst[dj] = false;
            matched_lines = matched_lines.saturating_sub(1);
            if src[si].non_trivial {
                non_trivial_matched = non_trivial_matched.saturating_sub(1);
            }
        }
    }

    if non_trivial_matched < MIN_MOVE_NON_TRIVIAL_LINES {
        return None;
    }

    let changed_target_lines: Vec<u32> = dst
        .iter()
        .enumerate()
        .filter(|(idx, _)| !matched_dst[*idx])
        .map(|(_, line)| line.line_no)
        .collect();

    let unmatched_src = matched_src.iter().filter(|&&used| !used).count();
    let unmatched_dst = changed_target_lines.len();
    let changed_count = unmatched_src.max(unmatched_dst);
    let total = matched_lines + changed_count;
    let edit_ratio = changed_count as f64 / total.max(1) as f64;

    if edit_ratio > MAX_EDITED_MOVE_RATIO {
        return None;
    }

    // Verify any inline replacements aren't completely unrelated noise when edit_ratio is near the cap.
    if unmatched_src > 0 && unmatched_dst > 0 && edit_ratio > 0.25 {
        let mut similar_pairs = 0usize;
        let rem_unmatched: Vec<&str> = src
            .iter()
            .enumerate()
            .filter(|(idx, _)| !matched_src[*idx])
            .map(|(_, l)| l.norm.as_str())
            .collect();
        let add_unmatched: Vec<&str> = dst
            .iter()
            .enumerate()
            .filter(|(idx, _)| !matched_dst[*idx])
            .map(|(_, l)| l.norm.as_str())
            .collect();
        for (a, b) in rem_unmatched.iter().zip(add_unmatched.iter()) {
            if token_jaccard(a, b) >= MIN_LINE_TOKEN_SIMILARITY {
                similar_pairs += 1;
            }
        }
        if similar_pairs == 0 && non_trivial_matched < MIN_MOVE_NON_TRIVIAL_LINES + 2 {
            return None;
        }
    }

    Some(EditedMatchCandidate {
        matched_lines,
        non_trivial_matched,
        changed_count,
        edit_ratio,
        changed_target_lines,
    })
}

fn token_jaccard(a: &str, b: &str) -> f64 {
    let tok_a: BTreeSet<&str> = a
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|t| !t.is_empty())
        .collect();
    let tok_b: BTreeSet<&str> = b
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|t| !t.is_empty())
        .collect();
    if tok_a.is_empty() && tok_b.is_empty() {
        return 1.0;
    }
    let intersection = tok_a.intersection(&tok_b).count();
    let union = tok_a.union(&tok_b).count();
    intersection as f64 / union.max(1) as f64
}

fn collect_unused_runs(segments: &[LineSegment], used: &[Vec<bool>]) -> Vec<(usize, usize, usize)> {
    let mut runs = Vec::new();
    for (seg_idx, seg) in segments.iter().enumerate() {
        let mut start = None;
        for idx in 0..=seg.lines.len() {
            let is_free = idx < seg.lines.len() && !used[seg_idx][idx];
            match (start, is_free) {
                (None, true) => start = Some(idx),
                (Some(s), false) => {
                    let len = idx - s;
                    let non_trivial = seg.lines[s..idx].iter().filter(|l| l.non_trivial).count();
                    if non_trivial >= MIN_MOVE_NON_TRIVIAL_LINES {
                        runs.push((seg_idx, s, len));
                    }
                    start = None;
                }
                _ => {}
            }
        }
    }
    runs
}

fn detect_pure_copies(
    removed_segments: &[LineSegment],
    context_segments: &[LineSegment],
    added_segments: &[LineSegment],
    used_added: &mut [Vec<bool>],
    blocks: &mut Vec<MoveBlockMatch>,
) {
    // 1. Added runs that duplicate an already-consumed removed block (1 source -> N targets).
    let dummy_used_rem: Vec<Vec<bool>> = removed_segments
        .iter()
        .map(|s| vec![false; s.lines.len()])
        .collect();
    let dup_from_removed =
        find_exact_spans(removed_segments, added_segments, &dummy_used_rem, used_added, true);
    accept_copy_spans(removed_segments, added_segments, dup_from_removed, used_added, blocks);

    // 2. Added runs that verbatim copy existing context lines from the diff.
    let dummy_used_ctx: Vec<Vec<bool>> = context_segments
        .iter()
        .map(|s| vec![false; s.lines.len()])
        .collect();
    let dup_from_context =
        find_exact_spans(context_segments, added_segments, &dummy_used_ctx, used_added, true);
    accept_copy_spans(context_segments, added_segments, dup_from_context, used_added, blocks);
}

fn accept_copy_spans(
    sources: &[LineSegment],
    targets: &[LineSegment],
    mut spans: Vec<ExactSpan>,
    used_targets: &mut [Vec<bool>],
    blocks: &mut Vec<MoveBlockMatch>,
) {
    spans.sort_by(|a, b| {
        b.non_trivial_count
            .cmp(&a.non_trivial_count)
            .then_with(|| b.src_len.cmp(&a.src_len))
            .then_with(|| a.dst_seg.cmp(&b.dst_seg))
            .then_with(|| a.dst_start.cmp(&b.dst_start))
            .then_with(|| a.src_seg.cmp(&b.src_seg))
            .then_with(|| a.src_start.cmp(&b.src_start))
    });

    for span in spans {
        if any_used(&used_targets[span.dst_seg], span.dst_start, span.dst_len) {
            continue;
        }
        let src = &sources[span.src_seg];
        let dst = &targets[span.dst_seg];
        if !find_span_whitespace_edited_lines(src, span.src_start, dst, span.dst_start, span.src_len)
            .is_empty()
        {
            continue;
        }
        mark_used(&mut used_targets[span.dst_seg], span.dst_start, span.dst_len);
        blocks.push(build_block_match(
            MoveBlockKind::PureCopy,
            src,
            span.src_start,
            span.src_len,
            dst,
            span.dst_start,
            span.dst_len,
            span.src_len,
            span.non_trivial_count,
            0,
            Vec::new(),
        ));
    }
}

#[allow(clippy::too_many_arguments)]
fn build_block_match(
    kind: MoveBlockKind,
    src: &LineSegment,
    src_start: usize,
    src_len: usize,
    dst: &LineSegment,
    dst_start: usize,
    dst_len: usize,
    matched_line_count: usize,
    non_trivial_line_count: usize,
    changed_line_count: usize,
    changed_target_lines: Vec<u32>,
) -> MoveBlockMatch {
    let source_start_line = src.lines[src_start].line_no;
    let source_end_line = src.lines[src_start + src_len - 1].line_no;
    let target_start_line = dst.lines[dst_start].line_no;
    let target_end_line = dst.lines[dst_start + dst_len - 1].line_no;
    let total = matched_line_count + changed_line_count;
    let edit_ratio = if changed_line_count == 0 || total == 0 {
        0.0
    } else {
        ((changed_line_count as f64 / total as f64) * 10_000.0).round() / 10_000.0
    };
    let preview = dst.lines[dst_start..dst_start + dst_len]
        .iter()
        .find(|l| l.non_trivial)
        .or_else(|| dst.lines.get(dst_start))
        .map(|l| truncate_chars(&l.norm, 120))
        .unwrap_or_default();

    let mut hasher = Sha256::new();
    hasher.update(src.hunk_id.as_bytes());
    hasher.update(b"->");
    hasher.update(dst.hunk_id.as_bytes());
    hasher.update(source_start_line.to_le_bytes());
    hasher.update(target_start_line.to_le_bytes());
    let digest = hasher.finalize();
    let id = format!(
        "move-{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3]
    );

    MoveBlockMatch {
        id,
        kind,
        source_file: src.file_path.clone(),
        source_hunk_id: src.hunk_id.clone(),
        source_start_line,
        source_end_line,
        target_file: dst.file_path.clone(),
        target_hunk_id: dst.hunk_id.clone(),
        target_start_line,
        target_end_line,
        is_cross_file: src.file_path != dst.file_path,
        matched_line_count,
        non_trivial_line_count,
        changed_line_count,
        edit_ratio,
        changed_target_lines,
        preview,
    }
}

fn summarize_annotations(files: &[DiffFile], blocks: Vec<MoveBlockMatch>) -> MoveDetectionSummary {
    let mut matches_by_hunk: HashMap<String, Vec<MoveBlockMatch>> = HashMap::new();
    for block in &blocks {
        matches_by_hunk
            .entry(block.target_hunk_id.clone())
            .or_default()
            .push(block.clone());
        if block.source_hunk_id != block.target_hunk_id && block.kind != MoveBlockKind::PureCopy {
            matches_by_hunk
                .entry(block.source_hunk_id.clone())
                .or_default()
                .push(block.clone());
        }
    }

    let mut hunk_annotations = Vec::new();
    let mut file_summaries = Vec::new();

    let mut total_pure_move = 0usize;
    let mut total_edited_move = 0usize;
    let mut total_copied = 0usize;
    let mut total_logic_changed = 0usize;

    for file in files {
        let mut file_pure = 0usize;
        let mut file_edited = 0usize;
        let mut file_copied = 0usize;
        let mut file_logic = 0usize;

        for hunk in &file.hunks {
            let hunk_matches = matches_by_hunk.remove(&hunk.id).unwrap_or_default();
            let mut pure_lines = 0usize;
            let mut edited_lines = 0usize;
            let mut copied_lines = 0usize;
            let mut edited_changed_lines = 0usize;

            for m in &hunk_matches {
                let is_target = m.target_hunk_id == hunk.id;
                let is_source = m.source_hunk_id == hunk.id;
                let contribution = match (is_source, is_target) {
                    (true, true) => m.matched_line_count * 2,
                    (true, false) | (false, true) => m.matched_line_count,
                    (false, false) => 0,
                };
                match m.kind {
                    MoveBlockKind::PureMove => pure_lines += contribution,
                    MoveBlockKind::EditedMove => {
                        edited_lines += contribution;
                        if is_target || is_source {
                            edited_changed_lines += m.changed_line_count;
                        }
                    }
                    MoveBlockKind::PureCopy => {
                        if is_target {
                            copied_lines += m.matched_line_count;
                        }
                    }
                }
            }

            let raw_changed = hunk.additions + hunk.deletions;
            let clamped_pure = pure_lines.min(raw_changed);
            let remaining_after_pure = raw_changed.saturating_sub(clamped_pure);
            let clamped_copied = copied_lines.min(remaining_after_pure);
            let remaining_after_copy = remaining_after_pure.saturating_sub(clamped_copied);
            let clamped_edited = edited_lines.min(remaining_after_copy);
            let logic_changed = remaining_after_copy
                .saturating_sub(clamped_edited)
                .max(edited_changed_lines.min(raw_changed));

            let edit_ratio = if raw_changed == 0 {
                0.0
            } else {
                ((logic_changed as f64 / raw_changed as f64) * 10_000.0).round() / 10_000.0
            };

            let classification = if raw_changed > 0 && clamped_pure == raw_changed && logic_changed == 0 {
                HunkChangeKind::PureMove
            } else if raw_changed > 0 && clamped_copied == raw_changed && logic_changed == 0 {
                HunkChangeKind::PureCopy
            } else if clamped_edited > 0 || (clamped_pure > 0 && clamped_pure * 2 >= raw_changed) {
                if logic_changed == 0 && clamped_edited == 0 && clamped_pure > 0 {
                    HunkChangeKind::PureMove
                } else {
                    HunkChangeKind::EditedMove
                }
            } else if clamped_copied > 0 && clamped_copied * 2 >= raw_changed && logic_changed == 0 {
                HunkChangeKind::PureCopy
            } else {
                HunkChangeKind::LogicEdit
            };

            let collapsible = matches!(
                classification,
                HunkChangeKind::PureMove | HunkChangeKind::PureCopy
            ) && logic_changed == 0;

            file_pure += clamped_pure;
            file_edited += clamped_edited;
            file_copied += clamped_copied;
            file_logic += logic_changed;

            hunk_annotations.push(MoveCopyAnnotation {
                hunk_id: hunk.id.clone(),
                file_path: file.path.clone(),
                classification,
                pure_move_line_count: clamped_pure,
                edited_move_line_count: clamped_edited,
                copied_line_count: clamped_copied,
                logic_changed_line_count: logic_changed,
                edit_ratio,
                collapsible,
                matches: hunk_matches,
            });
        }

        let file_total = file_pure + file_edited + file_copied + file_logic;
        let file_classification =
            if file_total > 0 && file_pure == file_total && file_logic == 0 && file_edited == 0 {
                HunkChangeKind::PureMove
            } else if file_total > 0
                && file_copied == file_total
                && file_logic == 0
                && file_edited == 0
            {
                HunkChangeKind::PureCopy
            } else if file_edited > 0 || (file_pure > 0 && file_pure * 2 >= file_total) {
                if file_logic == 0 && file_edited == 0 && file_pure > 0 {
                    HunkChangeKind::PureMove
                } else {
                    HunkChangeKind::EditedMove
                }
            } else {
                HunkChangeKind::LogicEdit
            };
        let file_collapsible = matches!(
            file_classification,
            HunkChangeKind::PureMove | HunkChangeKind::PureCopy
        ) && file_logic == 0;

        total_pure_move += file_pure;
        total_edited_move += file_edited;
        total_copied += file_copied;
        total_logic_changed += file_logic;

        file_summaries.push(FileMoveSummary {
            file_path: file.path.clone(),
            classification: file_classification,
            pure_move_line_count: file_pure,
            edited_move_line_count: file_edited,
            copied_line_count: file_copied,
            logic_changed_line_count: file_logic,
            collapsible: file_collapsible,
        });
    }

    let grand_total = total_pure_move + total_edited_move + total_copied + total_logic_changed;
    let refactor_ratio = if grand_total == 0 {
        0.0
    } else {
        (((total_pure_move + total_copied) as f64 / grand_total as f64) * 10_000.0).round()
            / 10_000.0
    };

    MoveDetectionSummary {
        blocks,
        hunk_annotations,
        file_summaries,
        pure_move_line_count: total_pure_move,
        edited_move_line_count: total_edited_move,
        copied_line_count: total_copied,
        logic_changed_line_count: total_logic_changed,
        refactor_ratio,
    }
}

fn any_used(flags: &[bool], start: usize, len: usize) -> bool {
    flags[start..start + len].iter().any(|&f| f)
}

fn mark_used(flags: &mut [bool], start: usize, len: usize) {
    for flag in &mut flags[start..start + len] {
        *flag = true;
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}
