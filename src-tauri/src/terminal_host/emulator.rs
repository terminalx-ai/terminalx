//! Headless server-side terminal grid emulator backed by `alacritty_terminal 0.26`.
//!
//! Portions of the `alacritty_terminal` snapshot serializer, OSC 7 CWD parser,
//! and alternate-screen scrollback preservation logic are adapted from MIT-licensed
//! work (Copyright (c) 2026 Lovecast Inc., MIT License).

use alacritty_terminal::event::{Event as TermEvent, EventListener};
use alacritty_terminal::grid::{Dimensions, Grid, Scroll};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags as CellFlags};
use alacritty_terminal::term::{Config as TermConfig, Term, TermMode};
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor};
use serde::{Deserialize, Serialize};
use std::fmt::Write as _;
use std::sync::{Arc, Mutex};

use crate::terminal_host::snapshots::TerminalSnapshotPayload;

/// Default maximum scrollback history retained per terminal emulator instance.
pub const DEFAULT_SCROLLBACK_LINES: usize = 5_000;

/// Cursor position and visibility state on the active viewport.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCursor {
    pub row: u16,
    pub col: u16,
    pub visible: bool,
    pub pending_wrap: bool,
}

/// Active VT input and screen modes tracked by the headless emulator.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalModes {
    pub bracketed_paste: bool,
    pub mouse_tracking: bool,
    pub mouse_tracking_mode: Option<String>,
    pub sgr_mouse_mode: bool,
    pub application_cursor: bool,
    pub alternate_screen: bool,
    pub focus_reporting: bool,
    pub kitty_keyboard_flags: u32,
}

/// OSC 8 hyperlink span recorded during ANSI snapshot serialization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOscLinkRange {
    pub row: usize,
    pub start_col: usize,
    pub end_col: usize,
    pub uri: String,
}

/// Per-row wrap and trailing-space metadata for visible screen projections.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRowMetadata {
    pub wrapped: bool,
    pub trailing_spaces: usize,
}

/// Plain-text visible viewport projection alongside row wrap metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibleProjectionSnapshot {
    pub cols: u16,
    pub rows: u16,
    pub cursor: TerminalCursor,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub modes: TerminalModes,
    pub lines: Vec<String>,
    pub row_metadata: Vec<TerminalRowMetadata>,
    pub output_sequence: u64,
}

/// Full ANSI-serialized snapshot suitable for client rehydration or FD handover.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmulatorSnapshot {
    pub snapshot_ansi: String,
    pub scrollback_ansi: String,
    pub rehydrate_sequences: String,
    pub frame_restore_ansi: Option<String>,
    pub osc_links: Vec<TerminalOscLinkRange>,
    pub cursor: TerminalCursor,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub modes: TerminalModes,
    pub cols: u16,
    pub rows: u16,
    pub scrollback_lines: usize,
    pub output_sequence: u64,
}

/// Server-side terminal grid emulator abstraction.
///
/// Decouples PTY stream ownership, handover serialization, and encrypted
/// snapshot persistence from any concrete VT engine implementation.
pub trait TerminalGridEmulator: Send {
    /// Feed raw PTY output bytes into the VT parser and grid.
    fn feed(&mut self, bytes: &[u8]);

    /// Resize the visible viewport grid to `(cols, rows)` (clamped to >= 1).
    fn resize(&mut self, cols: u16, rows: u16);

    /// Discard scrollback history lines above the active viewport.
    fn clear_scrollback(&mut self);

    /// Reset sticky terminal input modes (mouse, bracketed paste, kitty keyboard, etc.).
    fn reset_input_modes(&mut self) -> &'static str;

    fn cols(&self) -> u16;
    fn rows(&self) -> u16;
    fn cursor(&self) -> TerminalCursor;
    fn title(&self) -> Option<String>;
    fn cwd(&self) -> Option<String>;
    fn modes(&self) -> TerminalModes;
    fn scrollback_len(&self) -> usize;

    /// Extract visible viewport lines (right-trimmed of trailing spaces, trailing empty rows pruned).
    fn visible_lines(&self) -> Vec<String>;

    /// Extract up to `limit` most recent scrollback lines in chronological order (oldest first).
    fn scrollback_lines(&self, limit: Option<usize>) -> Vec<String>;

    /// Capture an ANSI-encoded snapshot with mode rehydration and OSC 8 link metadata.
    fn snapshot(&self, output_sequence: u64, scrollback_rows: Option<usize>) -> EmulatorSnapshot;

    /// Capture a plain-text projection of the visible screen with per-row wrap metadata.
    fn visible_projection(&self, output_sequence: u64) -> VisibleProjectionSnapshot;
}

#[derive(Clone, Default)]
struct EmulatorEventSink {
    title: Arc<Mutex<Option<String>>>,
}

impl EventListener for EmulatorEventSink {
    fn send_event(&self, event: TermEvent) {
        match event {
            TermEvent::Title(new_title) => {
                if let Ok(mut title) = self.title.lock() {
                    *title = Some(new_title);
                }
            }
            TermEvent::ResetTitle => {
                if let Ok(mut title) = self.title.lock() {
                    *title = None;
                }
            }
            // Deliberately do not auto-reply to PtyWrite/ColorRequest while a frontend
            // renderer may be attached, avoiding duplicate responses in the PTY stream.
            _ => {}
        }
    }
}

struct TermSize {
    cols: usize,
    rows: usize,
}

impl Dimensions for TermSize {
    fn total_lines(&self) -> usize {
        self.rows
    }

    fn screen_lines(&self) -> usize {
        self.rows
    }

    fn columns(&self) -> usize {
        self.cols
    }
}

/// `alacritty_terminal 0.26`-backed implementation of [`TerminalGridEmulator`].
pub struct AlacrittyEmulator {
    term: Term<EmulatorEventSink>,
    processor: Processor,
    sink: EmulatorEventSink,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    osc_buf: Vec<u8>,
    in_osc: bool,
    osc_esc_pending: bool,
    saved_normal_scrollback_ansi: String,
    saved_normal_scrollback_lines: usize,
    alt_scan_tail: [u8; 24],
    alt_scan_tail_len: usize,
}

impl AlacrittyEmulator {
    /// Create a new headless `alacritty_terminal` emulator with default scrollback depth.
    pub fn new(cols: u16, rows: u16, initial_cwd: Option<String>) -> Self {
        Self::with_scrollback(cols, rows, initial_cwd, DEFAULT_SCROLLBACK_LINES)
    }

    /// Create a new headless `alacritty_terminal` emulator with an explicit scrollback capacity.
    pub fn with_scrollback(
        cols: u16,
        rows: u16,
        initial_cwd: Option<String>,
        scrolling_history: usize,
    ) -> Self {
        let cols = cols.max(1);
        let rows = rows.max(1);
        let sink = EmulatorEventSink::default();
        let config = TermConfig {
            scrolling_history,
            kitty_keyboard: true,
            ..TermConfig::default()
        };
        let size = TermSize {
            cols: cols as usize,
            rows: rows as usize,
        };
        let term = Term::new(config, &size, sink.clone());
        Self {
            term,
            processor: Processor::new(),
            sink,
            cols,
            rows,
            cwd: initial_cwd,
            osc_buf: Vec::new(),
            in_osc: false,
            osc_esc_pending: false,
            saved_normal_scrollback_ansi: String::new(),
            saved_normal_scrollback_lines: 0,
            alt_scan_tail: [0u8; 24],
            alt_scan_tail_len: 0,
        }
    }

    /// Scroll the display viewport back to the bottom of history.
    pub fn scroll_to_bottom(&mut self) {
        self.term.scroll_display(Scroll::Bottom);
    }

    /// Whether DECSET 1004 focus reporting is currently active.
    pub fn focus_reporting_enabled(&self) -> bool {
        self.term.mode().contains(TermMode::FOCUS_IN_OUT)
    }

    /// Export current emulator state into an encryptable [`TerminalSnapshotPayload`].
    ///
    /// Extracts ANSI snapshot output and plain-text scrollback/screen lines in a
    /// single grid pass to avoid scanning scrollback rows twice under the pane lock.
    pub fn to_snapshot_payload(
        &self,
        session_id: impl Into<String>,
        pane_id: impl Into<String>,
        generation: u64,
        scrollback_limit: Option<usize>,
        saved_at_ms: u64,
    ) -> TerminalSnapshotPayload {
        let cursor = self.cursor();
        let modes = self.modes();
        let term_mode = *self.term.mode();
        let grid = self.term.grid();
        let history_size = grid.history_size();
        let screen_lines = grid.screen_lines();
        let cols = grid.columns();
        let show_cursor = term_mode.contains(TermMode::SHOW_CURSOR);

        let take_history = scrollback_limit.map_or(history_size, |cap| history_size.min(cap));
        let start_line = if modes.alternate_screen {
            0
        } else {
            -(take_history as i32)
        };

        let mut plain = PlainLinesCapture {
            scrollback_lines: Vec::with_capacity(if modes.alternate_screen { 0 } else { take_history }),
            screen_lines: Vec::with_capacity(screen_lines),
        };
        let (snapshot_ansi, _) = serialize_grid_range_with_options(
            grid,
            start_line,
            screen_lines as i32,
            cols,
            show_cursor,
            true,
            false,
            Some(&mut plain),
        );
        while plain.screen_lines.last().is_some_and(String::is_empty) {
            plain.screen_lines.pop();
        }
        if modes.alternate_screen && take_history > 0 {
            plain.scrollback_lines = self.scrollback_lines(scrollback_limit);
        }
        let rehydrate_sequences = build_rehydrate_sequences(&modes, term_mode);

        TerminalSnapshotPayload {
            schema_version: 1,
            session_id: session_id.into(),
            pane_id: pane_id.into(),
            generation,
            cols: self.cols,
            rows: self.rows,
            cursor_row: cursor.row,
            cursor_col: cursor.col,
            cursor_visible: cursor.visible,
            cwd: self.cwd.clone(),
            title: self.title(),
            screen_lines: plain.screen_lines,
            scrollback_lines: plain.scrollback_lines,
            snapshot_ansi: Some(snapshot_ansi),
            rehydrate_sequences: if rehydrate_sequences.is_empty() {
                None
            } else {
                Some(rehydrate_sequences)
            },
            saved_at_ms,
        }
    }

    fn scan_osc_cwd(&mut self, bytes: &[u8]) {
        let mut i = 0;
        while i < bytes.len() {
            if !self.in_osc && !self.osc_esc_pending {
                let Some(rel) = bytes[i..].iter().position(|&b| b == 0x1b) else {
                    return;
                };
                self.osc_esc_pending = true;
                i += rel + 1;
                continue;
            }
            let b = bytes[i];
            i += 1;
            if self.in_osc {
                if self.osc_esc_pending {
                    self.osc_esc_pending = false;
                    if b == b'\\' {
                        self.finish_osc();
                        self.in_osc = false;
                        continue;
                    }
                    if b == b']' {
                        self.osc_buf.clear();
                        continue;
                    }
                    if b == 0x1b {
                        self.osc_esc_pending = true;
                        continue;
                    }
                    self.osc_buf.push(0x1b);
                }
                if b == 0x07 {
                    self.finish_osc();
                    self.in_osc = false;
                } else if b == 0x1b {
                    self.osc_esc_pending = true;
                } else if self.osc_buf.len() < 4_096 {
                    self.osc_buf.push(b);
                } else {
                    self.in_osc = false;
                    self.osc_buf.clear();
                }
            } else if self.osc_esc_pending {
                if b == b']' {
                    self.osc_esc_pending = false;
                    self.in_osc = true;
                    self.osc_buf.clear();
                } else if b != 0x1b {
                    self.osc_esc_pending = false;
                }
            }
        }
    }

    fn update_alt_scan_tail(&mut self, bytes: &[u8]) {
        let keep_max = self.alt_scan_tail.len();
        if bytes.len() >= keep_max {
            self.alt_scan_tail
                .copy_from_slice(&bytes[bytes.len() - keep_max..]);
            self.alt_scan_tail_len = keep_max;
        } else if !bytes.is_empty() {
            let total = self.alt_scan_tail_len + bytes.len();
            if total > keep_max {
                let drop_len = total - keep_max;
                self.alt_scan_tail
                    .copy_within(drop_len..self.alt_scan_tail_len, 0);
                self.alt_scan_tail_len -= drop_len;
            }
            self.alt_scan_tail[self.alt_scan_tail_len..self.alt_scan_tail_len + bytes.len()]
                .copy_from_slice(bytes);
            self.alt_scan_tail_len += bytes.len();
        }
    }

    fn finish_osc(&mut self) {
        if let Ok(text) = std::str::from_utf8(&self.osc_buf) {
            if let Some(rest) = text.strip_prefix("7;") {
                if let Some(path) = parse_osc7_file_uri(rest) {
                    self.cwd = Some(path);
                }
            }
        }
        self.osc_buf.clear();
    }
}

impl TerminalGridEmulator for AlacrittyEmulator {
    fn feed(&mut self, bytes: &[u8]) {
        self.scan_osc_cwd(bytes);
        let was_alt = self.term.mode().contains(TermMode::ALT_SCREEN);
        if !was_alt {
            // Check only a small stack seam across the previous chunk's tail and the
            // start of `bytes`, then scan `bytes` directly so chunk feeding avoids
            // allocating and copying the full payload on every read.
            let tail_len = self.alt_scan_tail_len;
            let mut split_at = None;
            if tail_len > 0 {
                let prefix_len = bytes.len().min(40);
                let mut seam = [0u8; 64];
                seam[..tail_len].copy_from_slice(&self.alt_scan_tail[..tail_len]);
                seam[tail_len..tail_len + prefix_len].copy_from_slice(&bytes[..prefix_len]);
                if let Some(pos) = find_alt_screen_enter(&seam[..tail_len + prefix_len]) {
                    split_at = Some(pos.saturating_sub(tail_len));
                }
            }
            if split_at.is_none() {
                if let Some(pos) = find_alt_screen_enter(bytes) {
                    split_at = Some(pos);
                }
            }

            if let Some(pos) = split_at {
                if pos > 0 {
                    self.processor.advance(&mut self.term, &bytes[..pos]);
                }
                if !self.term.mode().contains(TermMode::ALT_SCREEN) {
                    let grid = self.term.grid();
                    let (normal_ansi, _) = serialize_grid_range(
                        grid,
                        -(grid.history_size() as i32),
                        grid.screen_lines() as i32,
                        grid.columns(),
                        true,
                        true,
                    );
                    self.saved_normal_scrollback_ansi = normal_ansi;
                    self.saved_normal_scrollback_lines = grid.history_size();
                }
                self.processor.advance(&mut self.term, &bytes[pos..]);
            } else {
                self.processor.advance(&mut self.term, bytes);
            }

            self.update_alt_scan_tail(bytes);
        } else {
            self.alt_scan_tail_len = 0;
            self.processor.advance(&mut self.term, bytes);
        }

        if !self.term.mode().contains(TermMode::ALT_SCREEN)
            && !self.saved_normal_scrollback_ansi.is_empty()
        {
            self.saved_normal_scrollback_ansi = String::new();
            self.saved_normal_scrollback_lines = 0;
        }
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        let cols = cols.max(1);
        let rows = rows.max(1);
        self.cols = cols;
        self.rows = rows;
        let size = TermSize {
            cols: cols as usize,
            rows: rows as usize,
        };
        self.term.resize(size);
    }

    fn clear_scrollback(&mut self) {
        self.term.grid_mut().clear_history();
    }

    fn reset_input_modes(&mut self) -> &'static str {
        const RESET: &str = "\x1b[?2004l\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?1015l\x1b[?1016l\x1b[?1l\x1b[>4;0m\x1b[<u";
        self.processor.advance(&mut self.term, RESET.as_bytes());
        RESET
    }

    fn cols(&self) -> u16 {
        self.cols
    }

    fn rows(&self) -> u16 {
        self.rows
    }

    fn cursor(&self) -> TerminalCursor {
        let grid = self.term.grid();
        let point = grid.cursor.point;
        TerminalCursor {
            row: point.line.0.max(0) as u16,
            col: point.column.0 as u16,
            visible: self.term.mode().contains(TermMode::SHOW_CURSOR),
            pending_wrap: grid.cursor.input_needs_wrap,
        }
    }

    fn title(&self) -> Option<String> {
        self.sink.title.lock().ok().and_then(|t| t.clone())
    }

    fn cwd(&self) -> Option<String> {
        self.cwd.clone()
    }

    fn modes(&self) -> TerminalModes {
        let mode = *self.term.mode();
        let alternate_screen = mode.contains(TermMode::ALT_SCREEN);
        let mouse_tracking_mode = if mode.contains(TermMode::MOUSE_MOTION) {
            Some("any".to_string())
        } else if mode.contains(TermMode::MOUSE_DRAG) {
            Some("drag".to_string())
        } else if mode.contains(TermMode::MOUSE_REPORT_CLICK) {
            Some("vt200".to_string())
        } else {
            Some("none".to_string())
        };
        let mouse_tracking = mouse_tracking_mode.as_deref() != Some("none");
        let sgr_mouse_mode = mode.contains(TermMode::SGR_MOUSE);
        let kitty_keyboard_flags = kitty_keyboard_flags_from_mode(mode);

        TerminalModes {
            bracketed_paste: mode.contains(TermMode::BRACKETED_PASTE),
            mouse_tracking,
            mouse_tracking_mode,
            sgr_mouse_mode,
            application_cursor: !alternate_screen && mode.contains(TermMode::APP_CURSOR),
            alternate_screen,
            focus_reporting: mode.contains(TermMode::FOCUS_IN_OUT),
            kitty_keyboard_flags,
        }
    }

    fn scrollback_len(&self) -> usize {
        if self.term.mode().contains(TermMode::ALT_SCREEN) {
            self.saved_normal_scrollback_lines
        } else {
            self.term.grid().history_size()
        }
    }

    fn visible_lines(&self) -> Vec<String> {
        let grid = self.term.grid();
        let screen_lines = grid.screen_lines();
        let cols = grid.columns();
        let mut lines = Vec::with_capacity(screen_lines);
        for line_idx in 0..(screen_lines as i32) {
            let (trimmed, _, _) = extract_plain_row(grid, line_idx, cols);
            lines.push(trimmed);
        }
        while lines.last().is_some_and(String::is_empty) {
            lines.pop();
        }
        lines
    }

    fn scrollback_lines(&self, limit: Option<usize>) -> Vec<String> {
        let grid = self.term.grid();
        let history_size = grid.history_size();
        let take = limit.map_or(history_size, |cap| history_size.min(cap));
        let cols = grid.columns();
        let mut lines = Vec::with_capacity(take);
        for line_idx in -(take as i32)..0 {
            let (trimmed, _, _) = extract_plain_row(grid, line_idx, cols);
            lines.push(trimmed);
        }
        lines
    }

    fn snapshot(&self, output_sequence: u64, scrollback_rows: Option<usize>) -> EmulatorSnapshot {
        let modes = self.modes();
        let grid = self.term.grid();
        let history_size = grid.history_size();
        let screen_lines = grid.screen_lines();
        let cols = grid.columns();
        let show_cursor = self.term.mode().contains(TermMode::SHOW_CURSOR);

        let start_line = if modes.alternate_screen {
            0
        } else {
            let take_history = scrollback_rows.map_or(history_size, |cap| history_size.min(cap));
            -(take_history as i32)
        };

        let (snapshot_ansi, osc_links) = serialize_grid_range(
            grid,
            start_line,
            screen_lines as i32,
            cols,
            show_cursor,
            true,
        );

        let rehydrate_sequences = build_rehydrate_sequences(&modes, *self.term.mode());
        let frame_restore_ansi = if modes.alternate_screen {
            Some(build_frame_restore_ansi(
                grid,
                *self.term.mode(),
                &modes,
                show_cursor,
            ))
        } else {
            None
        };

        let (scrollback_ansi, scrollback_lines) = if modes.alternate_screen {
            (
                self.saved_normal_scrollback_ansi.clone(),
                self.saved_normal_scrollback_lines,
            )
        } else {
            (String::new(), history_size)
        };

        EmulatorSnapshot {
            snapshot_ansi,
            scrollback_ansi,
            rehydrate_sequences,
            frame_restore_ansi,
            osc_links,
            cursor: self.cursor(),
            cwd: self.cwd.clone(),
            title: self.title(),
            modes,
            cols: self.cols,
            rows: self.rows,
            scrollback_lines,
            output_sequence,
        }
    }

    fn visible_projection(&self, output_sequence: u64) -> VisibleProjectionSnapshot {
        let modes = self.modes();
        let grid = self.term.grid();
        let screen_lines = grid.screen_lines();
        let cols = grid.columns();
        let mut lines = Vec::with_capacity(screen_lines);
        let mut row_metadata = Vec::with_capacity(screen_lines);
        for line_idx in 0..(screen_lines as i32) {
            let (trimmed, wrapped, trailing_spaces) = extract_plain_row(grid, line_idx, cols);
            lines.push(trimmed);
            row_metadata.push(TerminalRowMetadata {
                wrapped,
                trailing_spaces,
            });
        }
        while lines.last().is_some_and(String::is_empty) {
            lines.pop();
            row_metadata.pop();
        }
        VisibleProjectionSnapshot {
            cols: self.cols,
            rows: self.rows,
            cursor: self.cursor(),
            cwd: self.cwd.clone(),
            title: self.title(),
            modes,
            lines,
            row_metadata,
            output_sequence,
        }
    }
}

fn extract_plain_row(grid: &Grid<Cell>, line_idx: i32, cols: usize) -> (String, bool, usize) {
    let row = &grid[Line(line_idx)];
    let wrapped = cols > 0 && row[Column(cols - 1)].flags.contains(CellFlags::WRAPLINE);
    let mut text = String::with_capacity(cols);
    for c in 0..cols {
        let cell = &row[Column(c)];
        if cell
            .flags
            .intersects(CellFlags::WIDE_CHAR_SPACER | CellFlags::LEADING_WIDE_CHAR_SPACER)
        {
            continue;
        }
        text.push(cell.c);
        if let Some(zw) = cell.zerowidth() {
            for &ch in zw {
                text.push(ch);
            }
        }
    }
    let trimmed = text.trim_end_matches(' ');
    let trailing_spaces = text.len().saturating_sub(trimmed.len());
    (trimmed.to_string(), wrapped, trailing_spaces)
}

/// Finds the byte index of a DECSET sequence (`\x1b[?...h`) enabling mode 1049, 1047, or 47,
/// including combined parameter lists like `\x1b[?1;1049;2004h`.
fn find_alt_screen_enter(bytes: &[u8]) -> Option<usize> {
    let mut i = 0;
    while i + 3 < bytes.len() {
        let rel = bytes[i..bytes.len() - 3].iter().position(|&b| b == 0x1b)?;
        i += rel;
        if bytes[i + 1] == b'[' && bytes[i + 2] == b'?' {
            let mut j = i + 3;
            while j < bytes.len() && (bytes[j].is_ascii_digit() || bytes[j] == b';') {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'h' {
                if let Ok(params) = std::str::from_utf8(&bytes[i + 3..j]) {
                    if params
                        .split(';')
                        .any(|p| matches!(p, "1049" | "1047" | "47"))
                    {
                        return Some(i);
                    }
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
    None
}

/// Parse an OSC 7 `file://host/path` URI safely without panicking on multibyte inputs or allowing NUL bytes.
pub fn parse_osc7_file_uri(uri: &str) -> Option<String> {
    if !uri
        .as_bytes()
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"file://"))
    {
        return None;
    }
    let without_scheme = &uri[7..];
    let slash_idx = without_scheme.find('/')?;
    let encoded_path = &without_scheme[slash_idx..];
    let mut out = Vec::with_capacity(encoded_path.len());
    let bytes = encoded_path.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    if val == 0 {
                        return None;
                    }
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        if bytes[i] == 0 {
            return None;
        }
        out.push(bytes[i]);
        i += 1;
    }
    let decoded = String::from_utf8(out).ok()?;
    let dbytes = decoded.as_bytes();
    if dbytes.len() >= 3 && dbytes[0] == b'/' && dbytes[1].is_ascii_alphabetic() && dbytes[2] == b':'
    {
        return Some(decoded[1..].to_string());
    }
    Some(decoded)
}

fn kitty_keyboard_flags_from_mode(mode: TermMode) -> u32 {
    let mut flags = 0u32;
    if mode.contains(TermMode::DISAMBIGUATE_ESC_CODES) {
        flags |= 1;
    }
    if mode.contains(TermMode::REPORT_EVENT_TYPES) {
        flags |= 2;
    }
    if mode.contains(TermMode::REPORT_ALTERNATE_KEYS) {
        flags |= 4;
    }
    if mode.contains(TermMode::REPORT_ALL_KEYS_AS_ESC) {
        flags |= 8;
    }
    if mode.contains(TermMode::REPORT_ASSOCIATED_TEXT) {
        flags |= 16;
    }
    flags
}

fn append_input_mode_sequences(seq: &mut String, modes: &TerminalModes, term_mode: TermMode) {
    if modes.bracketed_paste {
        seq.push_str("\x1b[?2004h");
    }
    if term_mode.contains(TermMode::APP_CURSOR) {
        seq.push_str("\x1b[?1h");
    }
    if term_mode.contains(TermMode::APP_KEYPAD) {
        seq.push_str("\x1b[?66h");
    }
    if term_mode.contains(TermMode::INSERT) {
        seq.push_str("\x1b[4h");
    }
    if term_mode.contains(TermMode::FOCUS_IN_OUT) {
        seq.push_str("\x1b[?1004h");
    }
    if !term_mode.contains(TermMode::LINE_WRAP) {
        seq.push_str("\x1b[?7l");
    }
    match modes.mouse_tracking_mode.as_deref() {
        Some("vt200") => seq.push_str("\x1b[?1000h"),
        Some("drag") => seq.push_str("\x1b[?1002h"),
        Some("any") => seq.push_str("\x1b[?1003h"),
        _ => {}
    }
    if modes.mouse_tracking {
        if modes.sgr_mouse_mode {
            seq.push_str("\x1b[?1006h");
        } else {
            seq.push_str("\x1b[?1006l");
        }
    }
}

fn build_rehydrate_sequences(modes: &TerminalModes, term_mode: TermMode) -> String {
    let mut seq = String::new();
    if modes.alternate_screen {
        seq.push_str("\x1b[0m\x1b[?1049h");
    }
    append_input_mode_sequences(&mut seq, modes, term_mode);
    seq
}

fn build_frame_restore_ansi(
    grid: &Grid<Cell>,
    term_mode: TermMode,
    modes: &TerminalModes,
    show_cursor: bool,
) -> String {
    // Emit \x1b[?1049h exactly once so restoring an alternate-screen frame never double-switches.
    let mut restore = String::from("\x1b[0m\x1b[?1049h");
    append_input_mode_sequences(&mut restore, modes, term_mode);
    let pen = CellStyle::from_cell(&grid.cursor.template);
    if pen != CellStyle::default() {
        write_sgr(&mut restore, pen);
    }
    let cursor = grid.cursor.point;
    let _ = write!(restore, "\x1b[{};{}H", cursor.line.0 + 1, cursor.column.0 + 1);
    if !show_cursor {
        restore.push_str("\x1b[?25l");
    }
    restore
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct CellStyle {
    fg: Color,
    bg: Color,
    flags: CellFlags,
}

impl Default for CellStyle {
    fn default() -> Self {
        Self {
            fg: Color::Named(NamedColor::Foreground),
            bg: Color::Named(NamedColor::Background),
            flags: CellFlags::empty(),
        }
    }
}

impl CellStyle {
    fn from_cell(cell: &Cell) -> Self {
        Self {
            fg: cell.fg,
            bg: cell.bg,
            flags: cell.flags & STYLE_FLAGS_MASK,
        }
    }
}

const STYLE_FLAGS_MASK: CellFlags = CellFlags::BOLD
    .union(CellFlags::DIM)
    .union(CellFlags::ITALIC)
    .union(CellFlags::UNDERLINE)
    .union(CellFlags::DOUBLE_UNDERLINE)
    .union(CellFlags::UNDERCURL)
    .union(CellFlags::DOTTED_UNDERLINE)
    .union(CellFlags::DASHED_UNDERLINE)
    .union(CellFlags::INVERSE)
    .union(CellFlags::HIDDEN)
    .union(CellFlags::STRIKEOUT);

struct PlainLinesCapture {
    scrollback_lines: Vec<String>,
    screen_lines: Vec<String>,
}

fn serialize_grid_range(
    grid: &Grid<Cell>,
    start_line: i32,
    end_line: i32,
    cols: usize,
    show_cursor: bool,
    restore_live_pen: bool,
) -> (String, Vec<TerminalOscLinkRange>) {
    serialize_grid_range_with_options(
        grid,
        start_line,
        end_line,
        cols,
        show_cursor,
        restore_live_pen,
        true,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn serialize_grid_range_with_options(
    grid: &Grid<Cell>,
    start_line: i32,
    end_line: i32,
    cols: usize,
    show_cursor: bool,
    restore_live_pen: bool,
    collect_links: bool,
    mut plain_out: Option<&mut PlainLinesCapture>,
) -> (String, Vec<TerminalOscLinkRange>) {
    let mut out = String::new();
    let mut links = Vec::new();
    let mut cur_style = CellStyle::default();
    let mut cur_uri: Option<String> = None;

    let cursor = grid.cursor.point;
    let mut effective_end = if start_line < 0 {
        end_line
    } else {
        (cursor.line.0 + 1).clamp(start_line, end_line)
    };
    let mut plain_tail_end = effective_end;
    if start_line >= 0 {
        for line_idx in (effective_end..end_line).rev() {
            let row = &grid[Line(line_idx)];
            let mut has_content = false;
            let mut has_zw = false;
            for c in 0..cols {
                let cell = &row[Column(c)];
                if cell.c != ' '
                    || cell.bg != Color::Named(NamedColor::Background)
                    || cell.flags.intersects(STYLE_FLAGS_MASK)
                    || cell.hyperlink().is_some()
                {
                    has_content = true;
                    break;
                }
                if plain_out.is_some() && !has_zw && cell.zerowidth().is_some() {
                    has_zw = true;
                }
            }
            if has_content {
                effective_end = line_idx + 1;
                break;
            }
            if has_zw && plain_tail_end < line_idx + 1 {
                plain_tail_end = line_idx + 1;
            }
        }
    }

    for (row_idx, line_idx) in (start_line..effective_end).enumerate() {
        let row = &grid[Line(line_idx)];
        let is_wrapped = cols > 0 && row[Column(cols - 1)].flags.contains(CellFlags::WRAPLINE);

        let mut last_col = 0usize;
        let mut plain_zw_end = 0usize;
        if is_wrapped {
            last_col = cols;
        } else {
            for c in (0..cols).rev() {
                let cell = &row[Column(c)];
                if cell.c != ' '
                    || cell.bg != Color::Named(NamedColor::Background)
                    || cell.flags.intersects(STYLE_FLAGS_MASK)
                    || cell.hyperlink().is_some()
                {
                    last_col = c + 1;
                    break;
                }
                if plain_out.is_some() && plain_zw_end == 0 && cell.zerowidth().is_some() {
                    plain_zw_end = c + 1;
                }
            }
        }

        let mut plain_row = if plain_out.is_some() {
            String::with_capacity(last_col.max(plain_zw_end))
        } else {
            String::new()
        };
        let capture_plain = plain_out.is_some();

        let mut active_link_start: Option<(usize, String)> = None;
        for c in 0..last_col {
            let cell = &row[Column(c)];
            if cell
                .flags
                .intersects(CellFlags::WIDE_CHAR_SPACER | CellFlags::LEADING_WIDE_CHAR_SPACER)
            {
                continue;
            }
            let cell_uri = cell.hyperlink().map(|h| h.uri().to_string());
            if cell_uri != cur_uri {
                if collect_links {
                    if let Some((start_c, uri)) = active_link_start.take() {
                        links.push(TerminalOscLinkRange {
                            row: row_idx,
                            start_col: start_c,
                            end_col: c,
                            uri,
                        });
                    }
                }
                if let Some(ref uri) = cell_uri {
                    let _ = write!(out, "\x1b]8;;{uri}\x1b\\");
                    if collect_links {
                        active_link_start = Some((c, uri.clone()));
                    }
                } else {
                    out.push_str("\x1b]8;;\x1b\\");
                }
                cur_uri = cell_uri;
            } else if collect_links && active_link_start.is_none() {
                if let Some(ref uri) = cell_uri {
                    active_link_start = Some((c, uri.clone()));
                }
            }

            let style = CellStyle::from_cell(cell);
            if style != cur_style {
                write_sgr(&mut out, style);
                cur_style = style;
            }
            out.push(cell.c);
            if capture_plain {
                plain_row.push(cell.c);
            }
            if let Some(zw) = cell.zerowidth() {
                for &ch in zw {
                    out.push(ch);
                    if capture_plain {
                        plain_row.push(ch);
                    }
                }
            }
        }
        if collect_links {
            if let Some((start_c, uri)) = active_link_start.take() {
                links.push(TerminalOscLinkRange {
                    row: row_idx,
                    start_col: start_c,
                    end_col: last_col,
                    uri,
                });
            }
        }
        if let Some(capture) = plain_out.as_deref_mut() {
            if plain_zw_end > last_col {
                for c in last_col..plain_zw_end {
                    let cell = &row[Column(c)];
                    if cell
                        .flags
                        .intersects(CellFlags::WIDE_CHAR_SPACER | CellFlags::LEADING_WIDE_CHAR_SPACER)
                    {
                        continue;
                    }
                    plain_row.push(cell.c);
                    if let Some(zw) = cell.zerowidth() {
                        for &ch in zw {
                            plain_row.push(ch);
                        }
                    }
                }
            }
            let trimmed_len = plain_row.trim_end_matches(' ').len();
            plain_row.truncate(trimmed_len);
            if line_idx < 0 {
                capture.scrollback_lines.push(plain_row);
            } else {
                capture.screen_lines.push(plain_row);
            }
        }

        let next_row_has_chars = line_idx + 1 < effective_end && {
            let next_row = &grid[Line(line_idx + 1)];
            let next_wrapped =
                cols > 0 && next_row[Column(cols - 1)].flags.contains(CellFlags::WRAPLINE);
            next_wrapped
                || (0..cols).any(|c| {
                    let cell = &next_row[Column(c)];
                    cell.c != ' '
                        || cell.bg != Color::Named(NamedColor::Background)
                        || cell.flags.intersects(STYLE_FLAGS_MASK)
                        || cell.hyperlink().is_some()
                })
        };
        if !(is_wrapped && next_row_has_chars) {
            if cur_uri.is_some() {
                out.push_str("\x1b]8;;\x1b\\");
                cur_uri = None;
            }
            if line_idx + 1 < effective_end {
                if cur_style != CellStyle::default() {
                    out.push_str("\x1b[0m");
                    cur_style = CellStyle::default();
                }
                out.push_str("\r\n");
            }
        }
    }

    if let Some(capture) = plain_out {
        for line_idx in effective_end..plain_tail_end {
            let (trimmed, _, _) = extract_plain_row(grid, line_idx, cols);
            capture.screen_lines.push(trimmed);
        }
    }

    if cur_uri.is_some() {
        out.push_str("\x1b]8;;\x1b\\");
    }

    if grid.cursor.input_needs_wrap && cols > 0 {
        let last_cell = &grid[cursor.line][Column(cols - 1)];
        let (reprint_col_1based, cell) =
            if last_cell.flags.contains(CellFlags::WIDE_CHAR_SPACER) && cols >= 2 {
                (cols - 1, &grid[cursor.line][Column(cols - 2)])
            } else {
                (cols, last_cell)
            };
        let last_style = CellStyle::from_cell(cell);
        let _ = write!(out, "\x1b[{};{}H", cursor.line.0 + 1, reprint_col_1based);
        if last_style != cur_style {
            write_sgr(&mut out, last_style);
            cur_style = last_style;
        }
        out.push(cell.c);
        if let Some(zw) = cell.zerowidth() {
            for &ch in zw {
                out.push(ch);
            }
        }
    } else {
        let _ = write!(out, "\x1b[{};{}H", cursor.line.0 + 1, cursor.column.0 + 1);
    }

    if restore_live_pen {
        let pen = CellStyle::from_cell(&grid.cursor.template);
        if pen != cur_style {
            write_sgr(&mut out, pen);
        }
    } else if cur_style != CellStyle::default() {
        out.push_str("\x1b[0m");
    }

    if !show_cursor {
        out.push_str("\x1b[?25l");
    }
    (out, links)
}

fn write_sgr(out: &mut String, style: CellStyle) {
    out.push_str("\x1b[0");
    if style.flags.contains(CellFlags::BOLD) {
        out.push_str(";1");
    }
    if style.flags.contains(CellFlags::DIM) {
        out.push_str(";2");
    }
    if style.flags.contains(CellFlags::ITALIC) {
        out.push_str(";3");
    }
    if style.flags.contains(CellFlags::DOUBLE_UNDERLINE) {
        out.push_str(";4:2");
    } else if style.flags.contains(CellFlags::UNDERCURL) {
        out.push_str(";4:3");
    } else if style.flags.contains(CellFlags::DOTTED_UNDERLINE) {
        out.push_str(";4:4");
    } else if style.flags.contains(CellFlags::DASHED_UNDERLINE) {
        out.push_str(";4:5");
    } else if style.flags.contains(CellFlags::UNDERLINE) {
        out.push_str(";4");
    }
    if style.flags.contains(CellFlags::INVERSE) {
        out.push_str(";7");
    }
    if style.flags.contains(CellFlags::HIDDEN) {
        out.push_str(";8");
    }
    if style.flags.contains(CellFlags::STRIKEOUT) {
        out.push_str(";9");
    }
    write_color(out, style.fg, true);
    write_color(out, style.bg, false);
    out.push('m');
}

fn write_color(out: &mut String, color: Color, is_fg: bool) {
    match color {
        Color::Named(named) => {
            if let Some(code) = named_color_sgr(named, is_fg) {
                let _ = write!(out, ";{code}");
            }
        }
        Color::Indexed(idx) => {
            let prefix = if is_fg { 38 } else { 48 };
            let _ = write!(out, ";{prefix};5;{idx}");
        }
        Color::Spec(rgb) => {
            let prefix = if is_fg { 38 } else { 48 };
            let _ = write!(out, ";{prefix};2;{};{};{}", rgb.r, rgb.g, rgb.b);
        }
    }
}

fn named_color_sgr(named: NamedColor, is_fg: bool) -> Option<u8> {
    let base: u8 = if is_fg { 30 } else { 40 };
    let bright: u8 = if is_fg { 90 } else { 100 };
    match named {
        NamedColor::Black | NamedColor::DimBlack => Some(base),
        NamedColor::Red | NamedColor::DimRed => Some(base + 1),
        NamedColor::Green | NamedColor::DimGreen => Some(base + 2),
        NamedColor::Yellow | NamedColor::DimYellow => Some(base + 3),
        NamedColor::Blue | NamedColor::DimBlue => Some(base + 4),
        NamedColor::Magenta | NamedColor::DimMagenta => Some(base + 5),
        NamedColor::Cyan | NamedColor::DimCyan => Some(base + 6),
        NamedColor::White | NamedColor::DimWhite => Some(base + 7),
        NamedColor::BrightBlack => Some(bright),
        NamedColor::BrightRed => Some(bright + 1),
        NamedColor::BrightGreen => Some(bright + 2),
        NamedColor::BrightYellow => Some(bright + 3),
        NamedColor::BrightBlue => Some(bright + 4),
        NamedColor::BrightMagenta => Some(bright + 5),
        NamedColor::BrightCyan => Some(bright + 6),
        NamedColor::BrightWhite => Some(bright + 7),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emulator_parses_sgr_osc7_osc8_alt_screen_and_kitty_modes() {
        let mut emu = AlacrittyEmulator::new(80, 24, None);
        emu.feed(b"\x1b]7;FILE://localhost/tmp/my%20repo\x07");
        emu.feed(b"\x1b]2;TerminalX Build Shell\x07");
        emu.feed(b"\x1b[32mhello\x1b[0m \x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\");
        emu.feed(b"\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[?1004h\x1b[>1u");

        let snap = emu.snapshot(42, None);
        assert_eq!(snap.cwd.as_deref(), Some("/tmp/my repo"));
        assert_eq!(snap.title.as_deref(), Some("TerminalX Build Shell"));
        assert!(snap.modes.bracketed_paste);
        assert!(snap.modes.mouse_tracking);
        assert!(snap.modes.sgr_mouse_mode);
        assert!(snap.modes.focus_reporting);
        assert_eq!(snap.modes.kitty_keyboard_flags, 1);
        assert!(snap.snapshot_ansi.contains("hello"));
        assert!(snap.snapshot_ansi.contains("https://example.com"));
        assert!(!snap.snapshot_ansi.contains("\r\n\r\n"));
        assert_eq!(snap.osc_links.len(), 1);
        assert_eq!(snap.osc_links[0].uri, "https://example.com");
        assert_eq!(snap.output_sequence, 42);

        // Chunk-split DECSET alt-screen entry preserves normal scrollback and emits single 1049h.
        emu.feed(b"\x1b[?1;10");
        emu.feed(b"49hALT SCREEN");
        let alt_snap = emu.snapshot(43, None);
        assert!(alt_snap.modes.alternate_screen);
        let frame_restore = alt_snap.frame_restore_ansi.expect("frame_restore_ansi");
        assert_eq!(frame_restore.matches("\x1b[?1049h").count(), 1);
        assert!(alt_snap.snapshot_ansi.contains("ALT SCREEN"));
        assert!(alt_snap.scrollback_ansi.contains("hello"));

        let proj = emu.visible_projection(43);
        assert_eq!(proj.lines.len(), proj.row_metadata.len());
        assert!(proj.lines.iter().any(|line| line.contains("ALT SCREEN")));

        // Reset input modes disables sticky flags.
        emu.reset_input_modes();
        assert!(!emu.modes().bracketed_paste);
        assert!(!emu.modes().mouse_tracking);
        assert!(!emu.focus_reporting_enabled());
    }

    #[test]
    fn emulator_scrollback_accumulation_resize_and_clear() {
        let mut emu = AlacrittyEmulator::with_scrollback(40, 5, Some("/workspace".into()), 100);
        for i in 0..20 {
            emu.feed(format!("line-{i:02}\r\n").as_bytes());
        }
        assert!(emu.scrollback_len() >= 15);
        let recent = emu.scrollback_lines(Some(3));
        assert_eq!(recent.len(), 3);
        assert_eq!(recent[2], "line-15");

        emu.resize(60, 8);
        assert_eq!(emu.cols(), 60);
        assert_eq!(emu.rows(), 8);

        emu.clear_scrollback();
        assert_eq!(emu.scrollback_len(), 0);
        assert!(emu.scrollback_lines(None).is_empty());
    }

    #[test]
    fn snapshot_roundtrip_preserves_screen_cursor_and_wide_pending_wrap() {
        let mut src = AlacrittyEmulator::new(40, 10, None);
        for i in 0..25 {
            src.feed(format!("history-{i}\r\n").as_bytes());
        }
        src.feed(b"\x1b[H\x1b[2JPROMPT$ ");
        let snap = src.snapshot(100, None);
        assert!(snap.scrollback_lines > 0);

        let mut dst = AlacrittyEmulator::new(40, 10, None);
        dst.feed(snap.snapshot_ansi.as_bytes());
        assert_eq!(dst.visible_lines(), vec!["PROMPT$"]);
        assert_eq!(dst.cursor().row, 0);
        assert_eq!(dst.cursor().col, 8);

        // Wide char at right margin sets pending_wrap and survives snapshot replay.
        let mut wide_src = AlacrittyEmulator::new(10, 4, None);
        wide_src.feed("12345678🐳".as_bytes());
        assert!(wide_src.cursor().pending_wrap);
        let wide_snap = wide_src.snapshot(10, None);
        let mut wide_dst = AlacrittyEmulator::new(10, 4, None);
        wide_dst.feed(wide_snap.snapshot_ansi.as_bytes());
        assert_eq!(wide_dst.visible_lines(), vec!["12345678🐳"]);
        assert!(wide_dst.cursor().pending_wrap);
    }

    #[test]
    fn osc7_parser_handles_windows_paths_rejects_nul_and_multibyte_inputs() {
        assert_eq!(
            parse_osc7_file_uri("file:///C:/Users/dev/my%20app").as_deref(),
            Some("C:/Users/dev/my app")
        );
        assert_eq!(parse_osc7_file_uri("file://localhost/tmp/bad%00path"), None);
        assert_eq!(parse_osc7_file_uri("éééé/not-a-file-uri"), None);
        assert_eq!(parse_osc7_file_uri("abc🐳def"), None);
    }

    #[test]
    fn alt_screen_entry_split_across_three_small_chunks_preserves_normal_scrollback() {
        let mut emu = AlacrittyEmulator::new(40, 6, None);
        emu.feed(b"normal-line-1\r\nnormal-line-2\r\n");
        emu.feed(b"\x1b[?1;");
        emu.feed(b"10");
        emu.feed(b"49hALT-3-CHUNK");
        let snap = emu.snapshot(7, None);
        assert!(snap.modes.alternate_screen);
        assert!(snap.snapshot_ansi.contains("ALT-3-CHUNK"));
        assert!(snap.scrollback_ansi.contains("normal-line-1"));
    }

    #[test]
    fn single_pass_snapshot_payload_matches_two_pass_extraction_byte_for_byte() {
        fn reference_two_pass(
            emu: &AlacrittyEmulator,
            session_id: &str,
            pane_id: &str,
            generation: u64,
            scrollback_limit: Option<usize>,
            saved_at_ms: u64,
        ) -> TerminalSnapshotPayload {
            let cursor = emu.cursor();
            let snap = emu.snapshot(generation, scrollback_limit);
            TerminalSnapshotPayload {
                schema_version: 1,
                session_id: session_id.to_string(),
                pane_id: pane_id.to_string(),
                generation,
                cols: emu.cols(),
                rows: emu.rows(),
                cursor_row: cursor.row,
                cursor_col: cursor.col,
                cursor_visible: cursor.visible,
                cwd: emu.cwd(),
                title: emu.title(),
                screen_lines: emu.visible_lines(),
                scrollback_lines: emu.scrollback_lines(scrollback_limit),
                snapshot_ansi: Some(snap.snapshot_ansi),
                rehydrate_sequences: if snap.rehydrate_sequences.is_empty() {
                    None
                } else {
                    Some(snap.rehydrate_sequences)
                },
                saved_at_ms,
            }
        }

        // Case 1: 0 scrollback lines, cursor mid-screen with blank rows below and styled trailing spaces.
        let mut short_emu = AlacrittyEmulator::new(40, 10, Some("/work".into()));
        short_emu.feed(b"\x1b]2;Short\x07\x1b[32mhello\x1b[41m   \x1b[0m\r\nsecond line\r\n");
        assert_eq!(
            short_emu.to_snapshot_payload("sess", "sess:1", 1, Some(500), 1234),
            reference_two_pass(&short_emu, "sess", "sess:1", 1, Some(500), 1234),
        );

        // Case 2: Heavy scrollback (>500 lines), SGR styles, OSC 8 links, wide chars, wrapped lines, combining marks.
        let mut rich_emu = AlacrittyEmulator::with_scrollback(32, 8, None, 1000);
        rich_emu.feed(b"\x1b]7;file://localhost/tmp/proj\x07\x1b]2;Rich Shell\x07");
        for i in 0..560 {
            rich_emu.feed(
                format!(
                    "\x1b[1;33mrow-{i:04}\x1b[0m \x1b]8;;https://example.com/{i}\x1b\\link\x1b]8;;\x1b\\ 🐳 e\u{0301} \x1b[44m  \x1b[0m\r\n"
                )
                .as_bytes(),
            );
        }
        // Soft-wrapped line spanning more than 32 columns plus trailing styled spaces.
        rich_emu.feed(b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\r\n");
        rich_emu.feed(b"prompt$ \x1b[?2004h");
        assert_eq!(
            rich_emu.to_snapshot_payload("sess", "sess:2", 5, Some(500), 5678),
            reference_two_pass(&rich_emu, "sess", "sess:2", 5, Some(500), 5678),
        );
        assert_eq!(
            rich_emu.to_snapshot_payload("sess", "sess:2", 5, None, 5678),
            reference_two_pass(&rich_emu, "sess", "sess:2", 5, None, 5678),
        );

        // Case 3: Alternate screen with mouse & paste modes enabled.
        rich_emu.feed(b"\x1b[?1049h\x1b[?1000h\x1b[?1006hALT-CONTENT-LINE-1\r\n\x1b[36mALT-LINE-2\x1b[0m");
        assert_eq!(
            rich_emu.to_snapshot_payload("sess", "sess:2", 6, Some(500), 9012),
            reference_two_pass(&rich_emu, "sess", "sess:2", 6, Some(500), 9012),
        );
    }
}
