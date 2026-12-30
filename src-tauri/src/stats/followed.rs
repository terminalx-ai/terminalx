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

use anyhow::{Context, Result};

use super::{priced, ClaudeParser, CodexParser, PricedRequest};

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
    Claude(ClaudeParser),
    Codex(CodexParser),
    Uuids(HashSet<String>),
}

#[derive(Debug, Clone)]
struct Followed {
    /// Bytes of complete lines read so far. A line still being written is
    /// left for the next read.
    offset: u64,
    /// The file's first bytes when it was first read, to tell a rewrite.
    head: Vec<u8>,
    /// Monotonic access tick for LRU eviction so exceeding `KEPT` drops only the
    /// single stalest entry instead of wiping every cached parser at once.
    last_used: u64,
    state: State,
}

const HEAD: usize = 1024;
/// Files kept; past it the single least-recently-used entry is evicted.
const KEPT: usize = 2048;

#[derive(Default)]
struct FollowedCache {
    tick: u64,
    entries: HashMap<(PathBuf, Use), Followed>,
}

static FOLLOWED: Mutex<Option<FollowedCache>> = Mutex::new(None);

fn fresh(path: &Path, purpose: Use) -> State {
    match purpose {
        Use::Claude { .. } => State::Claude(ClaudeParser::new(path)),
        Use::Codex => State::Codex(CodexParser::new(path)),
        Use::Uuids => State::Uuids(HashSet::new()),
    }
}

/// Bring `path`'s state up to date and hand it to `answer`. The state is out
/// of the shared map while the file is read, so other files are not held up.
fn follow<R>(path: &Path, purpose: Use, skip: &HashSet<String>, answer: impl FnOnce(&State) -> R) -> Result<R> {
    let key = (path.to_path_buf(), purpose);
    let held = FOLLOWED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(FollowedCache::default)
        .entries
        .remove(&key);
    let mut file = File::open(path).with_context(|| format!("open usage transcript {}", path.display()))?;
    let len = file.metadata()?.len();
    let mut head = vec![0; HEAD.min(len as usize)];
    file.read_exact(&mut head)?;
    let mut followed = match held {
        Some(followed) if followed.offset <= len && head.starts_with(&followed.head[..followed.head.len().min(head.len())]) && followed.head.len() <= head.len() => followed,
        _ => Followed { offset: 0, head: head.clone(), last_used: 0, state: fresh(path, purpose) },
    };
    // A file first read while shorter than `HEAD` keeps the longer head now.
    if followed.head.len() < head.len() {
        followed.head = head;
    }
    file.seek(SeekFrom::Start(followed.offset))?;
    let mut appended = Vec::new();
    file.take(len - followed.offset).read_to_end(&mut appended)?;
    if let Some(end) = appended.iter().rposition(|byte| *byte == b'\n') {
        for line in appended[..end].split(|byte| *byte == b'\n') {
            let Ok(line) = std::str::from_utf8(line) else { continue };
            let line = line.trim_end_matches('\r');
            match &mut followed.state {
                State::Claude(parser) => parser.line(line, skip),
                State::Codex(parser) => parser.line(line),
                State::Uuids(uuids) => {
                    if line.contains("\"uuid\"") {
                        if let Some(uuid) = serde_json::from_str::<serde_json::Value>(line).ok().and_then(|record| record["uuid"].as_str().map(String::from)) {
                            uuids.insert(uuid);
                        }
                    }
                }
            }
        }
        followed.offset += end as u64 + 1;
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
/// `skip` (a fork's copy of its parent). `skip` must be the same, or grow,
/// from one read of a file to the next: a fork's copied records come first.
pub(crate) fn claude_requests(path: &Path, skip: &HashSet<String>) -> Result<Vec<PricedRequest>> {
    follow(path, Use::Claude { filtered: !skip.is_empty() }, skip, |state| match state {
        State::Claude(parser) => priced(parser.events.clone()),
        _ => Vec::new(),
    })
}

pub(crate) fn codex_requests(path: &Path) -> Result<Vec<PricedRequest>> {
    follow(path, Use::Codex, &HashSet::new(), |state| match state {
        State::Codex(parser) => priced(parser.events.clone()),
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
}
