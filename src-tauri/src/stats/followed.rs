//! Transcripts followed across reads (PRO-273): a tab's totals are read again
//! at every turn end, and only what its agent appended since the last read is
//! parsed. Each file keeps its parser's state (requests met so far, Codex's
//! cumulative baseline) and how far it was read. A file that shrank, or whose
//! first bytes changed (a conversation reset rewrites its transcript), is read
//! again from its start.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};

use crate::store::{self, FileStamp};

use super::{ClaudeParser, CodexParser, PricedRequest};

/// What a followed file is read for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Use {
    /// Claude's requests; `filtered` when a fork's copied records are left out.
    Claude { filtered: bool },
    Codex,
    /// The uuids a Claude transcript holds: what a fork of it copied.
    Uuids,
}

#[derive(Debug, Clone)]
enum State {
    Claude {
        parser: ClaudeParser,
        skip: HashSet<String>,
        priced: Vec<PricedRequest>,
    },
    Codex {
        parser: CodexParser,
        priced: Vec<PricedRequest>,
    },
    Uuids(HashSet<String>),
}

impl State {
    fn matches_skip(&self, skip: &HashSet<String>) -> bool {
        match self {
            State::Claude { skip: cached, .. } => cached == skip,
            State::Codex { .. } | State::Uuids(_) => true,
        }
    }
}

#[derive(Debug, Clone)]
struct Followed {
    /// Bytes of complete lines read so far. A line still being written is
    /// left for the next read.
    offset: u64,
    /// The file's first bytes when it was first read, to tell a rewrite.
    head: Vec<u8>,
    /// Metadata stamp when last read so unchanged files return without opening.
    stamp: FileStamp,
    /// True once `stamp.modified` predates the read by `STAMP_SETTLE_MS`, preventing
    /// coarse-mtime filesystems from missing same-tick in-place rewrites.
    stamp_settled: bool,
    /// Monotonic access tick for LRU eviction so exceeding `KEPT` drops only the
    /// single stalest entry instead of wiping every cached parser at once.
    last_used: u64,
    state: State,
}

const HEAD: usize = 1024;
/// Files kept; past it the single least-recently-used entry is evicted.
const KEPT: usize = 2048;
/// Minimum age of a file's mtime before trusting its `FileStamp` without opening.
const STAMP_SETTLE_MS: u64 = 20;

#[cfg(test)]
static TEST_FAST_HITS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[cfg(test)]
static TEST_FILE_OPENS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[derive(Default)]
struct FollowedCache {
    tick: u64,
    entries: HashMap<(PathBuf, Use), Followed>,
}

static FOLLOWED: Mutex<Option<FollowedCache>> = Mutex::new(None);

fn fresh(path: &Path, purpose: Use, skip: &HashSet<String>) -> State {
    match purpose {
        Use::Claude { .. } => State::Claude {
            parser: ClaudeParser::new(path),
            skip: skip.clone(),
            priced: Vec::new(),
        },
        Use::Codex => State::Codex {
            parser: CodexParser::new(path),
            priced: Vec::new(),
        },
        Use::Uuids => State::Uuids(HashSet::new()),
    }
}

fn is_stamp_settled(stamp: FileStamp, read_started: SystemTime) -> bool {
    stamp
        .modified()
        .is_some_and(|m| read_started.duration_since(m).is_ok_and(|age| age >= Duration::from_millis(STAMP_SETTLE_MS)))
}

/// Bring `path`'s state up to date and hand it to `answer`. Unchanged files
/// hit a single-stat `FileStamp` fast path with zero file opens or re-pricing.
/// On slow paths, the state is out of the shared map while the file is read,
/// so other files are not held up.
fn follow<R>(path: &Path, purpose: Use, skip: &HashSet<String>, answer: impl FnOnce(&State) -> R) -> Result<R> {
    let key = (path.to_path_buf(), purpose);

    // Fast path: a single metadata stat checks whether the cached state is still exact.
    if let Some(current_stamp) = store::file_stamp(path)
        .with_context(|| format!("stat usage transcript {}", path.display()))?
    {
        let mut guard = FOLLOWED.lock().unwrap_or_else(|e| e.into_inner());
        let cache = guard.get_or_insert_with(FollowedCache::default);
        if let Some(entry) = cache.entries.get_mut(&key) {
            if entry.stamp == current_stamp && entry.stamp_settled && entry.state.matches_skip(skip) {
                cache.tick = cache.tick.wrapping_add(1);
                entry.last_used = cache.tick;
                #[cfg(test)]
                TEST_FAST_HITS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                return Ok(answer(&entry.state));
            }
        }
    }

    let held = FOLLOWED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(FollowedCache::default)
        .entries
        .remove(&key);
    let read_started = SystemTime::now();
    #[cfg(test)]
    TEST_FILE_OPENS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut file = File::open(path).with_context(|| format!("open usage transcript {}", path.display()))?;
    let meta = file.metadata()?;
    let len = meta.len();
    let stamp = FileStamp::from_metadata(&meta);
    let stamp_settled = is_stamp_settled(stamp, read_started);
    let mut head = vec![0; HEAD.min(len as usize)];
    file.read_exact(&mut head)?;
    let mut followed = match held {
        Some(mut followed)
            if followed.offset <= len
                && head.starts_with(&followed.head[..followed.head.len().min(head.len())])
                && followed.head.len() <= head.len()
                && followed.state.matches_skip(skip) =>
        {
            followed.stamp = stamp;
            followed.stamp_settled = stamp_settled;
            followed
        }
        _ => Followed {
            offset: 0,
            head: head.clone(),
            stamp,
            stamp_settled,
            last_used: 0,
            state: fresh(path, purpose, skip),
        },
    };
    // A file first read while shorter than `HEAD` keeps the longer head now.
    if followed.head.len() < head.len() {
        followed.head = head;
    }
    if followed.offset < len {
        file.seek(SeekFrom::Start(followed.offset))?;
        let mut appended = Vec::new();
        file.take(len - followed.offset).read_to_end(&mut appended)?;
        if let Some(end) = appended.iter().rposition(|byte| *byte == b'\n') {
            for line in appended[..end].split(|byte| *byte == b'\n') {
                let Ok(line) = std::str::from_utf8(line) else { continue };
                let line = line.trim_end_matches('\r');
                match &mut followed.state {
                    State::Claude { parser, priced, .. } => parser.line_into_priced(line, skip, priced),
                    State::Codex { parser, priced } => parser.line_into_priced(line, priced),
                    State::Uuids(uuids) => {
                        if line.contains("\"uuid\"") {
                            if let Some(uuid) = serde_json::from_str::<serde_json::Value>(line)
                                .ok()
                                .and_then(|record| record["uuid"].as_str().map(String::from))
                            {
                                uuids.insert(uuid);
                            }
                        }
                    }
                }
            }
            followed.offset += end as u64 + 1;
        }
    }
    let result = answer(&followed.state);
    let mut guard = FOLLOWED.lock().unwrap_or_else(|e| e.into_inner());
    let cache = guard.get_or_insert_with(FollowedCache::default);
    cache.tick = cache.tick.wrapping_add(1);
    followed.last_used = cache.tick;
    if !cache.entries.contains_key(&key) && cache.entries.len() >= KEPT {
        if let Some(oldest) = cache
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.last_used)
            .map(|(k, _)| k.clone())
        {
            cache.entries.remove(&oldest);
        }
    }
    cache.entries.insert(key, followed);
    Ok(result)
}

/// The requests in a Claude transcript, leaving out records whose uuid is in
/// `skip` (a fork's copy of its parent).
pub(crate) fn claude_requests(path: &Path, skip: &HashSet<String>) -> Result<Vec<PricedRequest>> {
    follow(path, Use::Claude { filtered: !skip.is_empty() }, skip, |state| match state {
        State::Claude { priced, .. } => priced.clone(),
        _ => Vec::new(),
    })
}

/// The requests in a Claude transcript with `timestamp_ms >= since_ms`,
/// filtering from the cached priced slice without cloning older lifetime events.
pub(crate) fn claude_requests_since(
    path: &Path,
    skip: &HashSet<String>,
    since_ms: i64,
) -> Result<Vec<PricedRequest>> {
    follow(path, Use::Claude { filtered: !skip.is_empty() }, skip, |state| match state {
        State::Claude { priced, .. } => priced
            .iter()
            .filter(|req| req.timestamp_ms >= since_ms)
            .cloned()
            .collect(),
        _ => Vec::new(),
    })
}

pub(crate) fn codex_requests(path: &Path) -> Result<Vec<PricedRequest>> {
    follow(path, Use::Codex, &HashSet::new(), |state| match state {
        State::Codex { priced, .. } => priced.clone(),
        _ => Vec::new(),
    })
}

/// The requests in a Codex rollout with `timestamp_ms >= since_ms`,
/// filtering from the cached priced slice without cloning older lifetime events.
pub(crate) fn codex_requests_since(path: &Path, since_ms: i64) -> Result<Vec<PricedRequest>> {
    follow(path, Use::Codex, &HashSet::new(), |state| match state {
        State::Codex { priced, .. } => priced
            .iter()
            .filter(|req| req.timestamp_ms >= since_ms)
            .cloned()
            .collect(),
        _ => Vec::new(),
    })
}

/// Every record uuid in a Claude transcript.
pub(crate) fn claude_uuids(path: &Path) -> Result<HashSet<String>> {
    follow(path, Use::Uuids, &HashSet::new(), |state| match state {
        State::Uuids(uuids) => uuids.clone(),
        _ => HashSet::new(),
    })
}

/// How far each followed file has been read, for tests.
#[cfg(test)]
pub(crate) fn offset(path: &Path) -> Option<u64> {
    let map = FOLLOWED.lock().unwrap_or_else(|e| e.into_inner());
    map.as_ref()?
        .entries
        .iter()
        .find(|((held, _), _)| held == path)
        .map(|(_, followed)| followed.offset)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn followed_cache_retains_hot_entries_past_previous_512_clear_cliff() {
        let dir = tempfile::tempdir().unwrap();
        let mut paths = Vec::new();
        let mut body = String::new();
        for m in 0..20 {
            body.push_str(&format!(
                "{{\"type\":\"assistant\",\"uuid\":\"u-{m}\",\"timestamp\":\"2026-12-30T00:00:00Z\",\"message\":{{\"id\":\"m-{m}\",\"model\":\"claude-sonnet-4-6\",\"usage\":{{\"input_tokens\":100,\"output_tokens\":50}}}}}}\n"
            ));
        }
        for i in 0..520 {
            let p = dir.path().join(format!("t-{i:04}.jsonl"));
            std::fs::write(&p, &body).unwrap();
            paths.push(p);
        }
        let empty = HashSet::new();
        let t0 = std::time::Instant::now();
        for p in &paths[..500] {
            let reqs = claude_requests(p, &empty).unwrap();
            assert_eq!(reqs.len(), 20);
        }
        let cold_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let t1 = std::time::Instant::now();
        for p in &paths[..500] {
            let _ = claude_requests(p, &empty).unwrap();
        }
        let warm_ms = t1.elapsed().as_secs_f64() * 1000.0;

        for p in &paths[500..520] {
            let _ = claude_requests(p, &empty).unwrap();
        }
        let t2 = std::time::Instant::now();
        for p in &paths {
            let _ = claude_requests(p, &empty).unwrap();
        }
        let pass2_ms = t2.elapsed().as_secs_f64() * 1000.0;
        eprintln!(
            "[R9 AFTER] stats::followed: 500 cold = {:.2} ms; 500 warm = {:.2} ms; 520 pass 2 (post-512) = {:.2} ms",
            cold_ms, warm_ms, pass2_ms
        );

        // Previously, entry #512 cleared the entire cache; with KEPT=2048 + LRU, early entries stay cached.
        assert_eq!(offset(&paths[0]), Some(body.len() as u64));
        assert_eq!(offset(&paths[519]), Some(body.len() as u64));
    }

    #[test]
    fn followed_fast_path_skips_reopening_unchanged_files_and_picks_up_appends_immediately() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let claude_path = dir.path().join("incremental-claude.jsonl");
        let t_old = "2026-12-20T00:00:00Z";
        let t_new = "2026-12-30T12:00:00Z";
        let cutoff_ms = chrono::DateTime::parse_from_rfc3339("2026-12-29T00:00:00Z")
            .unwrap()
            .timestamp_millis();

        let line_old = format!(
            "{{\"type\":\"assistant\",\"uuid\":\"u-1\",\"timestamp\":\"{t_old}\",\"message\":{{\"id\":\"m-1\",\"model\":\"claude-sonnet-4-6\",\"usage\":{{\"input_tokens\":100,\"output_tokens\":50}}}}}}\n"
        );
        let line_new = format!(
            "{{\"type\":\"assistant\",\"uuid\":\"u-2\",\"timestamp\":\"{t_new}\",\"message\":{{\"id\":\"m-2\",\"model\":\"claude-sonnet-4-6\",\"usage\":{{\"input_tokens\":200,\"output_tokens\":80}}}}}}\n"
        );
        std::fs::write(&claude_path, &line_old).unwrap();
        std::thread::sleep(Duration::from_millis(STAMP_SETTLE_MS + 15));

        let empty = HashSet::new();
        // Cold read opens and parses the file once.
        let initial = claude_requests(&claude_path, &empty).unwrap();
        assert_eq!(initial.len(), 1);
        assert!(claude_requests_since(&claude_path, &empty, cutoff_ms).unwrap().is_empty());

        // Subsequent unchanged reads hit the FileStamp fast path with zero file opens.
        let opens_before = TEST_FILE_OPENS.load(std::sync::atomic::Ordering::Relaxed);
        let fast_before = TEST_FAST_HITS.load(std::sync::atomic::Ordering::Relaxed);
        for _ in 0..5 {
            let full = claude_requests(&claude_path, &empty).unwrap();
            assert_eq!(full.len(), 1);
            let recent = claude_requests_since(&claude_path, &empty, cutoff_ms).unwrap();
            assert!(recent.is_empty());
        }
        let opens_after = TEST_FILE_OPENS.load(std::sync::atomic::Ordering::Relaxed);
        let fast_after = TEST_FAST_HITS.load(std::sync::atomic::Ordering::Relaxed);
        assert_eq!(opens_after, opens_before, "unchanged file must not be reopened");
        assert!(fast_after >= fast_before + 10, "unchanged reads must hit FileStamp fast path");

        // Appending a new event invalidates FileStamp immediately and only returns matching since_ms records.
        let mut f = std::fs::OpenOptions::new().append(true).open(&claude_path).unwrap();
        f.write_all(line_new.as_bytes()).unwrap();
        drop(f);

        let recent = claude_requests_since(&claude_path, &empty, cutoff_ms).unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!((recent[0].input, recent[0].output), (200, 80));
        assert!(recent[0].cost_usd.is_some());
        let all = claude_requests(&claude_path, &empty).unwrap();
        assert_eq!(all.len(), 2);

        // Codex incremental follow + since_ms filtering.
        let codex_path = dir.path().join("incremental-codex.jsonl");
        let codex_head = format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"s1\",\"cwd\":\"/w\"}}}}\n\
             {{\"type\":\"turn_context\",\"payload\":{{\"cwd\":\"/w\",\"model\":\"gpt-5.3-codex\"}}}}\n\
             {{\"type\":\"event_msg\",\"timestamp\":\"{t_old}\",\"payload\":{{\"type\":\"token_count\",\"info\":{{\"total_token_usage\":{{\"input_tokens\":500,\"cached_input_tokens\":0,\"output_tokens\":100,\"reasoning_output_tokens\":0,\"total_tokens\":600}},\"last_token_usage\":{{\"input_tokens\":500,\"cached_input_tokens\":0,\"output_tokens\":100,\"reasoning_output_tokens\":0,\"total_tokens\":600}}}}}}}}\n"
        );
        std::fs::write(&codex_path, &codex_head).unwrap();
        std::thread::sleep(Duration::from_millis(STAMP_SETTLE_MS + 15));
        assert_eq!(codex_requests(&codex_path).unwrap().len(), 1);
        assert!(codex_requests_since(&codex_path, cutoff_ms).unwrap().is_empty());

        let codex_append = format!(
            "{{\"type\":\"event_msg\",\"timestamp\":\"{t_new}\",\"payload\":{{\"type\":\"token_count\",\"info\":{{\"total_token_usage\":{{\"input_tokens\":1200,\"cached_input_tokens\":0,\"output_tokens\":250,\"reasoning_output_tokens\":0,\"total_tokens\":1450}},\"last_token_usage\":{{\"input_tokens\":700,\"cached_input_tokens\":0,\"output_tokens\":150,\"reasoning_output_tokens\":0,\"total_tokens\":850}}}}}}}}\n"
        );
        let mut cf = std::fs::OpenOptions::new().append(true).open(&codex_path).unwrap();
        cf.write_all(codex_append.as_bytes()).unwrap();
        drop(cf);

        let codex_recent = codex_requests_since(&codex_path, cutoff_ms).unwrap();
        assert_eq!(codex_recent.len(), 1);
        assert_eq!((codex_recent[0].input, codex_recent[0].output), (700, 150));
        assert_eq!(codex_requests(&codex_path).unwrap().len(), 2);
    }
}
