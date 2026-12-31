//! Only addresses of this computer with a port, from printed text: `localhost:3000`, and `127.0.0.1` where it is written
//! as a whole web address. A bare `127.0.0.1:51234` is mostly the other end of a connection, as servers log each request.
//! Terminal control strings (including OSC hyperlink targets) are not text and never become destinations.
use std::collections::VecDeque;
use std::sync::LazyLock;

const MAX_URLS: usize = 8;
/// Interval in raw scrollback bytes between saved ANSI parser state checkpoints.
/// When front eviction occurs, a fresh prefix scan resynchronizes against these
/// checkpoints instead of rescanning the entire scrollback buffer.
const CHECKPOINT_STRIDE: i128 = 4096;
/// Prefix slice length copied from the front of scrollback on eviction.
/// Two checkpoint strides cover at least one checkpoint plus 4 KiB past it to hit a barrier.
pub(super) const FRONT_RESYNC_BYTES: usize = 8192;
/// Maximum finalized match occurrences retained for O(delta) rollover handling.
const MAX_TRACKED_MATCHES: usize = 8192;
/// Compact an unbroken segment without any candidate URL colon trigger past this size.
const MAX_PENDING_BYTES_NO_COLON: usize = 64 * 1024;
/// Fallback threshold for an unbroken segment that contains a candidate URL trigger.
const MAX_PENDING_BYTES_WITH_COLON: usize = 256 * 1024;
/// Trailing bytes kept when compacting a giant barrier-free segment (covers max
/// `https://127.0.0.1:` prefix plus a preceding multi-byte UTF-8 character).
const COMPACT_TAIL_BYTES: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Text,
    Escape,
    Csi,
    String,
    StringEscape,
}

#[inline]
fn step_state(state: &mut State, byte: u8) -> Option<u8> {
    match *state {
        State::Text => match byte {
            0x1b => {
                *state = State::Escape;
                None
            }
            0..=0x1f | 0x7f => Some(b' '),
            _ => Some(byte),
        },
        State::Escape => match byte {
            b'[' => {
                *state = State::Csi;
                None
            }
            b']' | b'P' | b'X' | b'^' | b'_' => {
                *state = State::String;
                None
            }
            _ => {
                *state = State::Text;
                Some(b' ')
            }
        },
        State::Csi => {
            if (0x40..=0x7e).contains(&byte) {
                *state = State::Text;
                if byte != b'm' {
                    return Some(b' ');
                }
            }
            None
        }
        State::String => {
            if byte == 7 {
                *state = State::Text;
            } else if byte == 0x1b {
                *state = State::StringEscape;
            }
            None
        }
        State::StringEscape => {
            *state = if byte == b'\\' { State::Text } else { State::String };
            None
        }
    }
}

/// ASCII bytes that can neither appear inside a URL match nor satisfy `attached`,
/// and cannot participate in a multi-byte UTF-8 sequence. Every barrier cleanly
/// splits the printed stream into independent segments.
#[inline]
fn is_barrier(byte: u8) -> bool {
    matches!(byte, b' ' | b'<' | b'>' | b'"' | b'\'' | b'`')
}

/// Every valid match of the URL regex contains `(t|T|1):[0-9]`, because
/// `localhost` ends in `t`/`T` and `127.0.0.1` ends in `1`.
#[inline]
fn triggers_url_candidate(seg: &[u8], next_byte: u8) -> bool {
    let len = seg.len();
    next_byte.is_ascii_digit()
        && len >= 2
        && seg[len - 1] == b':'
        && matches!(seg[len - 2], b't' | b'T' | b'1')
}

fn compact_no_url_segment(seg: &mut Vec<u8>) {
    let mut keep_from = seg.len() - COMPACT_TAIL_BYTES;
    let mut steps = 0;
    while keep_from > 0 && steps < 3 && (seg[keep_from] & 0xC0) == 0x80 {
        keep_from -= 1;
        steps += 1;
    }
    seg.drain(..keep_from);
}

fn scan_segment(seg_bytes: &[u8], mut on_url: impl FnMut(String)) {
    if seg_bytes.len() < 11 {
        return;
    }
    static URL: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r#"(?i)(?:(?:https?://)?localhost|https?://127\.0\.0\.1):[0-9]+(?:[/?#][^\s<>"'`\\]*)?"#,
        )
        .expect("valid local URL pattern")
    });
    let text = String::from_utf8_lossy(seg_bytes);
    let attached = |c: char| {
        c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '@' | ':' | '/' | '\\' | '%')
    };
    for found in URL.find_iter(&text) {
        // Reject domains containing localhost, userinfo and unsupported schemes.
        if text[..found.start()].chars().next_back().is_some_and(attached) {
            continue;
        }
        if text[found.end()..].chars().next().is_some_and(attached) {
            continue;
        }
        let candidate = found.as_str().trim_end_matches(['.', ',', ';', ')', ']', '}']);
        let candidate = if candidate.to_ascii_lowercase().starts_with("http") {
            candidate.to_owned()
        } else {
            format!("http://{candidate}")
        };
        let Ok(url) = url::Url::parse(&candidate) else {
            continue;
        };
        if !matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.port_or_known_default().is_none_or(|port| port == 0)
        {
            continue;
        }
        on_url(url.to_string());
    }
}

pub(super) fn detect(bytes: &[u8]) -> Vec<String> {
    let mut state = State::Text;
    let mut seg = Vec::new();
    let mut seg_maybe_url = false;
    let mut urls = Vec::new();

    for &byte in bytes {
        if let Some(out_byte) = step_state(&mut state, byte) {
            if is_barrier(out_byte) {
                if seg_maybe_url {
                    scan_segment(&seg, |url| {
                        if urls.len() < MAX_URLS && !urls.contains(&url) {
                            urls.push(url);
                        }
                    });
                    if urls.len() == MAX_URLS {
                        return urls;
                    }
                }
                seg.clear();
                seg_maybe_url = false;
            } else {
                if !seg_maybe_url && triggers_url_candidate(&seg, out_byte) {
                    seg_maybe_url = true;
                }
                seg.push(out_byte);
                if !seg_maybe_url && seg.len() >= MAX_PENDING_BYTES_NO_COLON {
                    compact_no_url_segment(&mut seg);
                }
            }
        }
    }
    if seg_maybe_url && urls.len() < MAX_URLS {
        scan_segment(&seg, |url| {
            if urls.len() < MAX_URLS && !urls.contains(&url) {
                urls.push(url);
            }
        });
    }
    urls
}

#[derive(Clone, Debug)]
struct MatchRecord {
    /// Exclusive raw byte position immediately after the barrier that ended this match's segment.
    seg_raw_end: i128,
    url: String,
}

#[derive(Clone, Copy, Debug)]
struct Checkpoint {
    /// Raw byte position where `state` holds before processing the byte at `raw_pos`.
    raw_pos: i128,
    state: State,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum EvictResult {
    Synced,
    NeedsFullRescan,
}

/// Streaming local-URL detector that tracks a sliding scrollback window `[window_start, stream_end)`
/// and produces the exact same output as `detect(&current_scrollback)`.
pub(super) struct IncrementalScanner {
    window_start: i128,
    stream_end: i128,
    state: State,
    pending_printed: Vec<u8>,
    pending_raw_start: i128,
    pending_maybe_url: bool,
    pending_overflowed: bool,
    matches: VecDeque<MatchRecord>,
    matches_overflowed: bool,
    finalized_urls: Vec<String>,
    checkpoints: VecDeque<Checkpoint>,
    next_checkpoint: i128,
}

impl IncrementalScanner {
    pub(super) fn new(window_start: i128) -> Self {
        Self {
            window_start,
            stream_end: window_start,
            state: State::Text,
            pending_printed: Vec::new(),
            pending_raw_start: window_start,
            pending_maybe_url: false,
            pending_overflowed: false,
            matches: VecDeque::new(),
            matches_overflowed: false,
            finalized_urls: Vec::new(),
            checkpoints: VecDeque::new(),
            next_checkpoint: window_start,
        }
    }

    pub(super) fn window_start(&self) -> i128 {
        self.window_start
    }

    pub(super) fn stream_end(&self) -> i128 {
        self.stream_end
    }

    pub(super) fn is_overflowed(&self) -> bool {
        self.pending_overflowed
    }

    pub(super) fn reset_and_feed(&mut self, window_start: i128, bytes: &[u8]) {
        self.window_start = window_start;
        self.stream_end = window_start;
        self.state = State::Text;
        self.pending_printed.clear();
        self.pending_raw_start = window_start;
        self.pending_maybe_url = false;
        self.pending_overflowed = false;
        self.matches.clear();
        self.matches_overflowed = false;
        self.finalized_urls.clear();
        self.checkpoints.clear();
        self.next_checkpoint = window_start;
        self.append(bytes);
    }

    pub(super) fn append(&mut self, bytes: &[u8]) {
        if self.pending_overflowed {
            self.stream_end += bytes.len() as i128;
            return;
        }
        let base_pos = self.stream_end;
        for (i, &byte) in bytes.iter().enumerate() {
            let pos = base_pos + i as i128;
            if pos == self.next_checkpoint {
                self.checkpoints.push_back(Checkpoint { raw_pos: pos, state: self.state });
                self.next_checkpoint = pos + CHECKPOINT_STRIDE;
            }
            if let Some(out_byte) = step_state(&mut self.state, byte) {
                if is_barrier(out_byte) {
                    self.flush_pending(pos + 1);
                } else {
                    if !self.pending_maybe_url && triggers_url_candidate(&self.pending_printed, out_byte) {
                        self.pending_maybe_url = true;
                    }
                    self.pending_printed.push(out_byte);
                    if !self.pending_maybe_url && self.pending_printed.len() >= MAX_PENDING_BYTES_NO_COLON {
                        compact_no_url_segment(&mut self.pending_printed);
                    } else if self.pending_maybe_url && self.pending_printed.len() >= MAX_PENDING_BYTES_WITH_COLON {
                        self.pending_overflowed = true;
                        break;
                    }
                }
            }
        }
        self.stream_end = base_pos + bytes.len() as i128;
    }

    fn flush_pending(&mut self, seg_raw_end: i128) {
        if self.pending_maybe_url && !self.pending_overflowed {
            scan_segment(&self.pending_printed, |url| {
                if self.finalized_urls.len() < MAX_URLS && !self.finalized_urls.contains(&url) {
                    self.finalized_urls.push(url.clone());
                }
                if !self.matches_overflowed {
                    if self.matches.len() < MAX_TRACKED_MATCHES {
                        self.matches.push_back(MatchRecord { seg_raw_end, url });
                    } else {
                        self.matches_overflowed = true;
                    }
                }
            });
        }
        self.pending_printed.clear();
        self.pending_raw_start = seg_raw_end;
        self.pending_maybe_url = false;
    }

    /// Advance `window_start` after bytes were evicted from the front of the scrollback ring.
    /// `front_prefix` must be a slice starting at `new_window_start` from the current scrollback.
    /// Returns `EvictResult::Synced` once a fresh `State::Text` parser matches a saved checkpoint
    /// and reaches a barrier byte; otherwise leaves `self` unchanged and returns `NeedsFullRescan`.
    pub(super) fn evict_and_resync(
        &mut self,
        new_window_start: i128,
        front_prefix: &[u8],
    ) -> EvictResult {
        if self.pending_overflowed
            || new_window_start < self.window_start
            || new_window_start >= self.pending_raw_start
        {
            return EvictResult::NeedsFullRescan;
        }
        if new_window_start == self.window_start {
            return EvictResult::Synced;
        }

        let first_cp = self.checkpoints.partition_point(|cp| cp.raw_pos < new_window_start);
        if first_cp >= self.checkpoints.len() {
            return EvictResult::NeedsFullRescan;
        }

        let mut cp_idx = first_cp;
        let mut resync_state = State::Text;
        let mut synced = false;
        let mut resync_seg = Vec::new();
        let mut resync_maybe_url = false;
        let mut resync_matches = Vec::new();
        let mut updated_cps: Vec<(usize, State)> = Vec::new();

        let max_len = usize::try_from(self.stream_end - new_window_start)
            .unwrap_or(0)
            .min(front_prefix.len());
        for (i, &byte) in front_prefix[..max_len].iter().enumerate() {
            let pos = new_window_start + i as i128;
            if cp_idx < self.checkpoints.len() && pos == self.checkpoints[cp_idx].raw_pos {
                if resync_state == self.checkpoints[cp_idx].state {
                    synced = true;
                } else {
                    debug_assert!(!synced, "deterministic parser diverged after synchronizing");
                    updated_cps.push((cp_idx, resync_state));
                }
                cp_idx += 1;
            }
            if let Some(out_byte) = step_state(&mut resync_state, byte) {
                if is_barrier(out_byte) {
                    let seg_raw_end = pos + 1;
                    if resync_maybe_url {
                        scan_segment(&resync_seg, |url| {
                            resync_matches.push(MatchRecord { seg_raw_end, url });
                        });
                    }
                    resync_seg.clear();
                    resync_maybe_url = false;
                    if synced {
                        debug_assert!(
                            seg_raw_end <= self.pending_raw_start,
                            "synchronized barrier must precede pending_raw_start"
                        );
                        let drop_matches =
                            self.matches.partition_point(|m| m.seg_raw_end <= seg_raw_end);
                        let mut new_finalized = Vec::with_capacity(MAX_URLS);
                        for m in resync_matches.iter().chain(self.matches.iter().skip(drop_matches)) {
                            if !new_finalized.contains(&m.url) {
                                new_finalized.push(m.url.clone());
                                if new_finalized.len() == MAX_URLS {
                                    break;
                                }
                            }
                        }
                        if self.matches_overflowed && new_finalized.len() < MAX_URLS {
                            return EvictResult::NeedsFullRescan;
                        }

                        for (idx, st) in updated_cps {
                            self.checkpoints[idx].state = st;
                        }
                        self.checkpoints.drain(..first_cp);
                        self.matches.drain(..drop_matches);
                        for m in resync_matches.into_iter().rev() {
                            self.matches.push_front(m);
                        }
                        if self.matches.len() > MAX_TRACKED_MATCHES {
                            self.matches.truncate(MAX_TRACKED_MATCHES);
                            self.matches_overflowed = true;
                        }
                        self.finalized_urls = new_finalized;
                        self.window_start = new_window_start;
                        return EvictResult::Synced;
                    }
                } else {
                    if !resync_maybe_url && triggers_url_candidate(&resync_seg, out_byte) {
                        resync_maybe_url = true;
                    }
                    resync_seg.push(out_byte);
                }
            }
        }
        EvictResult::NeedsFullRescan
    }

    pub(super) fn urls(&self) -> Vec<String> {
        let mut out = self.finalized_urls.clone();
        if out.len() < MAX_URLS && self.pending_maybe_url {
            scan_segment(&self.pending_printed, |url| {
                if out.len() < MAX_URLS && !out.contains(&url) {
                    out.push(url);
                }
            });
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_bare_http_https_and_coloured_urls_with_paths() {
        assert_eq!(detect(b"Local: \x1b[32mhttp://localhost:\x1b[1m5173/\x1b[0m\r\nlocalhost:3000\n(https://localhost:4443/app?q=1#ready)\nhttp://localhost:5173/"),
            ["http://localhost:5173/", "http://localhost:3000/", "https://localhost:4443/app?q=1#ready"]);
    }

    #[test]
    fn detects_the_loopback_address_only_where_it_is_a_whole_web_address() {
        assert_eq!(detect(b"Shop on http://127.0.0.1:4173\r\nStarting server at http://\x1b[1m127.0.0.1\x1b[0m:8000/admin/\r\n"),
            ["http://127.0.0.1:4173/", "http://127.0.0.1:8000/admin/"]);
        assert!(detect(b"127.0.0.1:53422 - \"GET / HTTP/1.1\" 200 http://127.0.0.10:3000 http://127.0.0.1.evil.test:3000 http://user@127.0.0.1:3000 http://127.0.0.1:0 http://127.0.0.1:3000.evil ftp://127.0.0.1:3000 https://evil.test/http://127.0.0.1:3000").is_empty());
    }

    #[test]
    fn rejects_invalid_ports_and_remote_or_credential_destinations() {
        assert!(detect(b"localhost:0 localhost:65536 localhost:1234567 localhost:3000evil localhost:3000.evil localhost:3000@evil.test https://evil.test/localhost:3000 https://user@localhost:3000 file://localhost:3000 evil-localhost:3000 notlocalhost:3000").is_empty());
        assert_eq!(detect(b"localhost:1 localhost:65535"), ["http://localhost:1/", "http://localhost:65535/"]);
    }

    #[test]
    fn ignores_control_string_urls_but_keeps_printed_link_labels() {
        assert_eq!(detect(b"\x1b]8;;http://localhost:1111\x1b\\localhost:2222\x1b]8;;\x1b\\ \x1b]0;localhost:3333\x07 \x1bPlocalhost:4444\x1b\\ \x1b]unterminated localhost:5555"), ["http://localhost:2222/"]);
    }

    #[test]
    fn reading_a_tail_spanning_chunks_finds_the_complete_url() {
        let chunks: &[&[u8]] = &[b"\x1b[3", b"2mhttp://local", b"host:51", b"73/path\x1b[0m\r\n"];
        assert_eq!(detect(&chunks.concat()), ["http://localhost:5173/path"]);
        let many = (3000..3030).map(|port| format!("localhost:{port}\n")).collect::<String>();
        assert_eq!(detect(many.as_bytes()).len(), 8);
    }

    /// Exact original implementation kept as a test oracle for bit-for-bit equivalence.
    fn detect_reference(bytes: &[u8]) -> Vec<String> {
        enum RefState { Text, Escape, Csi, String, StringEscape }
        let mut state = RefState::Text;
        let mut text_bytes = Vec::with_capacity(bytes.len());
        for &byte in bytes {
            match state {
                RefState::Text => match byte {
                    0x1b => state = RefState::Escape,
                    0..=0x1f | 0x7f => text_bytes.push(b' '),
                    _ => text_bytes.push(byte),
                },
                RefState::Escape => state = match byte {
                    b'[' => RefState::Csi,
                    b']' | b'P' | b'X' | b'^' | b'_' => RefState::String,
                    _ => { text_bytes.push(b' '); RefState::Text },
                },
                RefState::Csi if (0x40..=0x7e).contains(&byte) => {
                    if byte != b'm' { text_bytes.push(b' '); }
                    state = RefState::Text;
                }
                RefState::String if byte == 7 => state = RefState::Text,
                RefState::String if byte == 0x1b => state = RefState::StringEscape,
                RefState::StringEscape => state = if byte == b'\\' { RefState::Text } else { RefState::String },
                _ => {}
            }
        }
        let text = String::from_utf8_lossy(&text_bytes).into_owned();
        static URL: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(
            r#"(?i)(?:(?:https?://)?localhost|https?://127\.0\.0\.1):[0-9]+(?:[/?#][^\s<>"'`\\]*)?"#,
        ).expect("valid local URL pattern"));
        let mut urls = Vec::new();
        for found in URL.find_iter(&text) {
            let attached = |c: char| c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '@' | ':' | '/' | '\\' | '%');
            if text[..found.start()].chars().next_back().is_some_and(attached) { continue; }
            if text[found.end()..].chars().next().is_some_and(attached) { continue; }
            let candidate = found.as_str().trim_end_matches(['.', ',', ';', ')', ']', '}']);
            let candidate = if candidate.to_ascii_lowercase().starts_with("http") { candidate.to_owned() } else { format!("http://{candidate}") };
            let Ok(url) = url::Url::parse(&candidate) else { continue; };
            if !matches!(url.host_str(), Some("localhost" | "127.0.0.1")) || !url.username().is_empty() || url.password().is_some()
                || url.port_or_known_default().is_none_or(|port| port == 0) { continue; }
            let url = url.to_string();
            if !urls.contains(&url) { urls.push(url); }
            if urls.len() == 8 { break; }
        }
        urls
    }

    fn apply_window_step(
        scanner: &mut IncrementalScanner,
        window_start: i128,
        window: &[u8],
        delta: &[u8],
    ) -> Vec<String> {
        let old_start = scanner.window_start();
        let old_end = scanner.stream_end();
        let cur_end = window_start + window.len() as i128;

        if window_start == old_start && cur_end == old_end && !scanner.is_overflowed() {
            return scanner.urls();
        }
        if window_start == old_start && cur_end > old_end && !scanner.is_overflowed() {
            scanner.append(delta);
            if !scanner.is_overflowed() {
                return scanner.urls();
            }
        } else if window_start > old_start
            && window_start < old_end
            && cur_end >= old_end
            && window.len() > FRONT_RESYNC_BYTES
            && !scanner.is_overflowed()
        {
            if !delta.is_empty() {
                scanner.append(delta);
            }
            let prefix_len = window.len().min(FRONT_RESYNC_BYTES);
            if !scanner.is_overflowed()
                && scanner.evict_and_resync(window_start, &window[..prefix_len]) == EvictResult::Synced
            {
                return scanner.urls();
            }
        }
        scanner.reset_and_feed(window_start, window);
        if scanner.is_overflowed() {
            detect(window)
        } else {
            scanner.urls()
        }
    }

    #[test]
    fn streaming_detect_matches_reference_on_tricky_unicode_ansi_and_long_tokens() {
        let mut long_no_colon = vec![b'a'; 70_000];
        long_no_colon.extend_from_slice(b"localhost:3000 ");
        long_no_colon.extend_from_slice(b"http://localhost:3001/caf\xc3\xa9 ");
        long_no_colon.extend_from_slice(b"\xc3\xa9localhost:3002 ");
        long_no_colon.extend_from_slice(b"\xfflocalhost:3003 ");
        long_no_colon.extend_from_slice("localho\u{017f}t:3004 ".as_bytes());
        long_no_colon.extend_from_slice(b"<localhost:3005>\"localhost:3006\"'localhost:3007'`localhost:3008`");
        long_no_colon.extend_from_slice(b" (http://127.0.0.1:4000/a),(https://localhost:4001/b)");
        assert_eq!(detect(&long_no_colon), detect_reference(&long_no_colon));

        let mut long_with_colon = vec![b't'; 300_000];
        long_with_colon[10] = b':';
        long_with_colon[11] = b'9';
        long_with_colon.extend_from_slice(b" http://localhost:5050/end");
        assert_eq!(detect(&long_with_colon), detect_reference(&long_with_colon));
    }

    #[test]
    fn incremental_scanner_matches_reference_across_arbitrary_chunk_sizes() {
        let mut corpus = Vec::new();
        corpus.extend_from_slice(b"\x1b[32mhttp://localhost:\x1b[1m5173/a\xc3\xa9b\x1b[0m\r\n");
        corpus.extend_from_slice(b"\x1b]8;;http://localhost:1111\x1b\\localhost:2222\x1b]8;;\x1b\\ ");
        corpus.extend_from_slice(b"\x1b]0;localhost:3333\x07\x1bPlocalhost:4444\x1b\\");
        corpus.extend_from_slice(b"evil-localhost:3000 localhost:3000.evil ");
        corpus.extend_from_slice(b"\xc3\xa9localhost:3001 \xfflocalhost:3002 ");
        corpus.extend_from_slice(b"http://127.0.0.1:8080/api?k=1#f\x1b[2Jhttps://LOCALHOST:9000/UPPER\r");
        corpus.extend_from_slice(b"\x1b7localhost:7001\x1b8<localhost:7002>\"localhost:7003\"");
        for port in 6000..6012 {
            corpus.extend_from_slice(format!(" line {port} http://localhost:{port}/p\n").as_bytes());
        }

        for chunk_size in [1, 2, 3, 7, 13, 64, 512, 4096] {
            let mut scanner = IncrementalScanner::new(0);
            let mut seen = Vec::new();
            for chunk in corpus.chunks(chunk_size) {
                scanner.append(chunk);
                seen.extend_from_slice(chunk);
                assert_eq!(
                    scanner.urls(),
                    detect_reference(&seen),
                    "mismatch for chunk_size={chunk_size} at len={}",
                    seen.len()
                );
            }
        }
    }

    #[test]
    fn incremental_scanner_handles_eviction_rollover_and_front_boundary_hazards() {
        // Build a >12 KiB buffer with front boundary hazards placed around eviction cut points.
        let mut buf = Vec::new();
        buf.extend_from_slice(b"http://localhost:3000/first ");
        buf.extend_from_slice(&b"log line with :42:10 ansi \x1b[32mok\x1b[0m\n".repeat(120));
        // Hazard 1: evil-localhost:3001 (evicting `evil-` makes localhost:3001 valid).
        let hazard_evil_pos = buf.len();
        buf.extend_from_slice(b"evil-localhost:3001 ");
        // Hazard 2: https://localhost:3002 (evicting `https://` changes scheme to http://).
        let hazard_scheme_pos = buf.len();
        buf.extend_from_slice(b"https://localhost:3002 ");
        // Hazard 3: http://127.0.0.1:3003 (evicting `http://` drops bare loopback).
        let hazard_loopback_pos = buf.len();
        buf.extend_from_slice(b"http://127.0.0.1:3003 ");
        // Hazard 4: UTF-8 `é` before localhost:3004 (splitting `é` makes localhost:3004 valid).
        let hazard_utf8_pos = buf.len();
        buf.extend_from_slice(b"\xc3\xa9localhost:3004 ");
        // Hazard 5: OSC sequence containing a URL (evicting `\x1b]` exposes it as plain text).
        let hazard_osc_pos = buf.len();
        buf.extend_from_slice(b"\x1b]0;localhost:3005\x07 ");
        buf.extend_from_slice(&b"padding text line 0123456789\n".repeat(450));
        for port in 4000..4012 {
            buf.extend_from_slice(format!("srv http://localhost:{port}/v\n").as_bytes());
        }

        let cut_points = [
            0,
            10, // inside http://localhost:3000/first
            30, // after first URL
            hazard_evil_pos + 2,
            hazard_evil_pos + 5, // right at `localhost:3001`
            hazard_scheme_pos + 8, // right at `localhost:3002`
            hazard_loopback_pos + 7, // right at `127.0.0.1:3003`
            hazard_utf8_pos + 1, // split inside 2-byte UTF-8 `é`
            hazard_osc_pos + 2, // inside OSC sequence
            hazard_osc_pos + 4, // right at `localhost:3005`
        ];

        let mut scanner = IncrementalScanner::new(0);
        scanner.append(&buf);
        assert_eq!(scanner.urls(), detect_reference(&buf));

        // Walk monotonically through every hazardous cut point, verifying exact equivalence.
        for &cut in &cut_points {
            let window = &buf[cut..];
            let got = apply_window_step(&mut scanner, cut as i128, window, &[]);
            assert_eq!(got, detect_reference(window), "eviction mismatch at cut={cut}");
        }

        // Also test evicting the `\x1b]` opener of an unterminated OSC string covering >10 KiB.
        let mut unterminated = Vec::new();
        unterminated.extend_from_slice(b"\x1b]unterminated title ");
        unterminated.extend_from_slice(&b"lots of hidden text\n".repeat(600));
        unterminated.extend_from_slice(b"http://localhost:9999/revealed\n");
        let mut osc_scanner = IncrementalScanner::new(0);
        osc_scanner.append(&unterminated);
        assert_eq!(osc_scanner.urls(), detect_reference(&unterminated));
        assert!(osc_scanner.urls().is_empty());

        // Evict just the 2-byte `\x1b]` opener -> fallback rescan must reveal localhost:9999.
        let after_osc = &unterminated[2..];
        let got = apply_window_step(&mut osc_scanner, 2, after_osc, &[]);
        assert_eq!(got, detect_reference(after_osc));
        assert_eq!(got, vec!["http://localhost:9999/revealed"]);
    }

    #[test]
    fn incremental_scanner_handles_match_cap_overflow_and_eviction() {
        // Exceed MAX_TRACKED_MATCHES (8192) with repeated URLs, then evict past them.
        let mut buf = Vec::with_capacity(400_000);
        for _ in 0..(MAX_TRACKED_MATCHES + 50) {
            buf.extend_from_slice(b"localhost:3000 ");
        }
        let after_flood = buf.len();
        buf.extend_from_slice(b"http://localhost:4000/after ");
        buf.extend_from_slice(&b"filler line\n".repeat(1200));

        let mut scanner = IncrementalScanner::new(0);
        scanner.append(&buf);
        assert_eq!(scanner.urls(), detect_reference(&buf));
        assert_eq!(scanner.urls(), vec!["http://localhost:3000/", "http://localhost:4000/after"]);

        // Evict all 3000 occurrences -> must rescan and keep only 4000.
        let got = apply_window_step(&mut scanner, after_flood as i128, &buf[after_flood..], &[]);
        assert_eq!(got, detect_reference(&buf[after_flood..]));
        assert_eq!(got, vec!["http://localhost:4000/after"]);
    }

    #[test]
    fn randomized_property_equivalence_for_streaming_and_sliding_window() {
        struct Rng(u64);
        impl Rng {
            fn next(&mut self) -> u64 {
                let mut x = self.0;
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                self.0 = x;
                x
            }
            fn range(&mut self, max: usize) -> usize {
                (self.next() as usize) % max
            }
        }

        let tokens: &[&[u8]] = &[
            b" ",
            b"\n",
            b"\r\n",
            b"\x1b[32m",
            b"\x1b[0m",
            b"\x1b[2J",
            b"\x1b[1;31m",
            b"\x1b7",
            b"\x1b]0;http://localhost:1111\x07",
            b"\x1b]8;;http://localhost:1112\x1b\\",
            b"\x1b]8;;\x1b\\",
            b"\x1bPlocalhost:1113\x1b\\",
            b"http://localhost:3000/a",
            b"https://localhost:3001/b?x=1#y",
            b"localhost:3002",
            b"LOCALHOST:3003/Path",
            b"http://127.0.0.1:4000/ok",
            b"https://127.0.0.1:4001",
            b"127.0.0.1:4002",
            b"evil-localhost:5000",
            b"localhost:5001.evil",
            b"localhost:0",
            b"localhost:99999",
            b"http://user@localhost:5002",
            b"\xc3\xa9",
            b"\xe2\x9c\x93",
            b"\xff",
            b"\x80",
            b"<",
            b">",
            b"\"",
            b"'",
            b"`",
            b"src/mod.rs:42:10",
            b"plainword",
            b"t:9",
            b"1:5",
        ];

        let mut rng = Rng(0x5EED_CAFE_BABE_1234);
        for &cap in &[128usize, 1024, 9000, 14_000] {
            let mut window: VecDeque<u8> = VecDeque::with_capacity(cap);
            let mut stream_end: i128 = 0;
            let mut scanner = IncrementalScanner::new(0);

            for step in 0..80 {
                // Build a random chunk of 1..=2500 bytes (occasionally larger than cap).
                let target_len = if step % 19 == 18 {
                    cap + 500
                } else {
                    1 + rng.range(1800)
                };
                let mut chunk = Vec::with_capacity(target_len + 64);
                while chunk.len() < target_len {
                    let tok = tokens[rng.range(tokens.len())];
                    chunk.extend_from_slice(tok);
                }
                // Occasionally inject an unterminated OSC sequence to exercise fallback.
                if step == 35 {
                    chunk.extend_from_slice(b"\x1b]unterminated ");
                }
                chunk.truncate(target_len);

                // Push into sliding window (matching `push_scrollback_limited`).
                if chunk.len() >= cap {
                    window.clear();
                    window.extend(&chunk[chunk.len() - cap..]);
                } else {
                    let overflow = window.len().saturating_add(chunk.len()).saturating_sub(cap);
                    if overflow > 0 {
                        window.drain(..overflow);
                    }
                    window.extend(&chunk);
                }
                stream_end += chunk.len() as i128;

                // Occasionally simulate `enforce_live_budget` extra front trim with 0 append.
                if step % 11 == 5 && window.len() > 20 {
                    let trim = 1 + rng.range(window.len() / 3);
                    window.drain(..trim);
                }

                let cur_start = stream_end - window.len() as i128;
                let flat: Vec<u8> = window.iter().copied().collect();
                let got = apply_window_step(&mut scanner, cur_start, &flat, &chunk);
                let expected = detect_reference(&flat);
                assert_eq!(
                    got, expected,
                    "property mismatch at cap={cap} step={step} cur_start={cur_start} len={}",
                    flat.len()
                );
            }
        }
    }
}
