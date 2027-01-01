//! The project file index behind `@` mentions and quick-open.
//!
//! One walk per directory (honouring .gitignore), held in memory and rebuilt
//! when asked; searches are fuzzy over the relative path with a bias toward
//! filename matches. Capped so a monorepo can't pin a core.

use crate::paths::Canonical;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::Result;
use nucleo_matcher::pattern::{CaseMatching, Normalization, Pattern};
use nucleo_matcher::{Config, Matcher, Utf32Str};
use serde::{Deserialize, Serialize};

const MAX_FILES: usize = 60_000;
/// The index with ignored files: every file of the plain index, then ignored
/// ones up to this many in all. A `node_modules` alone often passes 60,000.
const MAX_FILES_WITH_IGNORED: usize = 250_000;
const FRESH_FOR: Duration = Duration::from_secs(20);
const MAX_CACHED_ROOTS: usize = 16;

struct Index {
    built: Instant,
    files: Vec<String>,
    truncated: bool,
}

struct CacheEntry {
    index: Arc<Index>,
    last_used: u64,
}

#[derive(Default)]
struct IndexCache {
    tick: u64,
    entries: HashMap<(PathBuf, bool), CacheEntry>,
}

/// One index per checkout and per mode: with `include_ignored` it also holds
/// what `.gitignore` (and the folders skipped by name) would leave out.
fn cache() -> &'static Mutex<IndexCache> {
    static C: OnceLock<Mutex<IndexCache>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(IndexCache::default()))
}

/// The files of a checkout, hidden ones included, as the file tree shows
/// them, walked in name order and cut at `cap`. Without `include_ignored`,
/// what Git ignores is skipped, and so are `node_modules` and `target` in a
/// folder that has no `.gitignore` for them. `keep` drops files as they are
/// found, before they count against the cap.
fn walk(root: &Path, include_ignored: bool, cap: usize, keep: impl Fn(&str) -> bool) -> (Vec<String>, bool) {
    let mut out = Vec::new();
    let walker = ignore::WalkBuilder::new(root)
        .hidden(false)
        .ignore(!include_ignored)
        .git_ignore(!include_ignored)
        .git_global(!include_ignored)
        .git_exclude(!include_ignored)
        .require_git(false)
        .follow_links(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(move |e| {
            let name = e.file_name().to_string_lossy();
            if name == ".git" || name == ".raccoon" || name == ".DS_Store" {
                return false;
            }
            include_ignored || !(name == "node_modules" || name == "target")
        })
        .build();
    for entry in walker.flatten() {
        if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            let Ok(rel) = entry.path().strip_prefix(root) else { continue };
            let rel = rel.to_string_lossy().replace('\\', "/");
            if !keep(&rel) {
                continue;
            }
            if out.len() >= cap {
                return (out, true);
            }
            out.push(rel);
        }
    }
    (out, false)
}

/// Build a checkout's index. With ignored files it is the plain index whole,
/// then the ignored files after it, so no file Git tracks is ever crowded
/// out by a dependency folder; `truncated` says either part was cut.
fn build(root: &Path, include_ignored: bool, caps: (usize, usize)) -> Index {
    let (plain_cap, total_cap) = caps;
    if !include_ignored {
        let (files, truncated) = walk(root, false, plain_cap, |_| true);
        return Index { built: Instant::now(), files, truncated };
    }
    let plain = cached(root, false).unwrap_or_else(|| store(root, false, build(root, false, caps)));
    let seen: std::collections::HashSet<&str> = plain.files.iter().map(String::as_str).collect();
    let room = total_cap.saturating_sub(plain.files.len());
    let (ignored, cut) = walk(root, true, room, |rel| !seen.contains(rel));
    let mut files = plain.files.clone();
    files.extend(ignored);
    Index { built: Instant::now(), files, truncated: plain.truncated || cut }
}

fn cached(root: &Path, include_ignored: bool) -> Option<Arc<Index>> {
    let mut c = cache().lock().unwrap_or_else(|e| e.into_inner());
    let key = (root.to_path_buf(), include_ignored);
    let fresh = c.entries.get(&key).is_some_and(|e| e.index.built.elapsed() < FRESH_FOR);
    if !fresh {
        c.entries.remove(&key);
        return None;
    }
    c.tick = c.tick.wrapping_add(1);
    let tick = c.tick;
    let entry = c.entries.get_mut(&key)?;
    entry.last_used = tick;
    Some(Arc::clone(&entry.index))
}

fn store(root: &Path, include_ignored: bool, ix: Index) -> Arc<Index> {
    let arc = Arc::new(ix);
    let mut c = cache().lock().unwrap_or_else(|e| e.into_inner());
    c.entries.retain(|_, entry| entry.index.built.elapsed() < FRESH_FOR);
    let key = (root.to_path_buf(), include_ignored);
    if !c.entries.contains_key(&key) {
        while c.entries.len() >= MAX_CACHED_ROOTS {
            let Some(lru_key) = c.entries.iter().min_by_key(|(_, e)| e.last_used).map(|(k, _)| k.clone()) else {
                break;
            };
            c.entries.remove(&lru_key);
        }
    }
    c.tick = c.tick.wrapping_add(1);
    let tick = c.tick;
    c.entries.insert(key, CacheEntry { index: Arc::clone(&arc), last_used: tick });
    arc
}

/// The cached index, or a fresh walk. The cache lock is never held while
/// walking: a slow walk of one checkout (or of ignored files) holds up no
/// other search. Two searches that both miss may both walk; the last one wins.
fn index_for(root: &Path, include_ignored: bool) -> Arc<Index> {
    cached(root, include_ignored).unwrap_or_else(|| store(root, include_ignored, build(root, include_ignored, (MAX_FILES, MAX_FILES_WITH_IGNORED))))
}

pub fn invalidate(root: &Path) {
    cache().lock().unwrap_or_else(|e| e.into_inner()).entries.retain(|(path, _), _| path != root);
}

/// How many files a search looks through (quick open's footer).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCount {
    pub files: usize,
    /// The walk stopped at its cap: there are at least `files`.
    pub truncated: bool,
}

pub fn count(root: &Path, include_ignored: bool) -> FileCount {
    let ix = index_for(root, include_ignored);
    FileCount { files: ix.files.len(), truncated: ix.truncated }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHit {
    pub path: String,
    pub name: String,
    pub score: u32,
}

fn cmp_case_insensitive(a: &str, b: &str) -> std::cmp::Ordering {
    if a.is_ascii() && b.is_ascii() {
        a.bytes()
            .map(|b| b.to_ascii_lowercase())
            .cmp(b.bytes().map(|b| b.to_ascii_lowercase()))
    } else {
        a.to_lowercase().cmp(&b.to_lowercase())
    }
}

/// Fuzzy-search the index. An empty query lists the shallowest files first,
/// which is what a bare `@` should open on. `include_ignored` searches the
/// files Git ignores as well.
pub fn search(root: &Path, query: &str, limit: usize, include_ignored: bool) -> Result<Vec<FileHit>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let ix = index_for(root, include_ignored);
    fn name_str(p: &str) -> &str {
        p.rsplit('/').next().unwrap_or(p)
    }
    if query.trim().is_empty() {
        let mut v: Vec<(usize, &str)> = ix.files.iter().map(|p| (p.matches('/').count(), p.as_str())).collect();
        let cmp = |a: &(usize, &str), b: &(usize, &str)| {
            a.0.cmp(&b.0).then_with(|| cmp_case_insensitive(a.1, b.1)).then_with(|| a.1.cmp(b.1))
        };
        if v.len() > limit {
            v.select_nth_unstable_by(limit, cmp);
            v.truncate(limit);
        }
        v.sort_unstable_by(cmp);
        return Ok(v.into_iter().map(|(_, p)| FileHit { path: p.to_owned(), name: name_str(p).to_owned(), score: 0 }).collect());
    }
    let mut matcher = Matcher::new(Config::DEFAULT.match_paths());
    let pattern = Pattern::parse(query, CaseMatching::Smart, Normalization::Smart);
    let mut buf = Vec::new();
    let mut nb = Vec::new();
    let mut hits: Vec<(u32, &str)> = ix
        .files
        .iter()
        .filter_map(|p| {
            let p_str = p.as_str();
            let hay = Utf32Str::new(p_str, &mut buf);
            let mut score = pattern.score(hay, &mut matcher)?;
            // A match in the file name is worth more than one in a directory.
            let name = name_str(p_str);
            if let Some(ns) = pattern.score(Utf32Str::new(name, &mut nb), &mut matcher) {
                score = score.max(ns + 100);
            }
            Some((score, p_str))
        })
        .collect();
    let cmp = |a: &(u32, &str), b: &(u32, &str)| {
        b.0.cmp(&a.0).then_with(|| a.1.len().cmp(&b.1.len())).then_with(|| a.1.cmp(b.1))
    };
    if hits.len() > limit {
        hits.select_nth_unstable_by(limit, cmp);
        hits.truncate(limit);
    }
    hits.sort_unstable_by(cmp);
    Ok(hits.into_iter().map(|(score, p)| FileHit { path: p.to_owned(), name: name_str(p).to_owned(), score }).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_text_refuses_an_existing_file_and_keeps_its_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes/new.md");
        create_text(&path, "").unwrap();
        std::fs::write(&path, "written by someone else").unwrap();
        let error = create_text(&path, "").unwrap_err();
        assert!(error.to_string().contains("already exists"), "{error}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "written by someone else");
    }

    #[test]
    fn indexes_and_matches_names_first() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        std::fs::create_dir_all(p.join("src/components")).unwrap();
        std::fs::create_dir_all(p.join("node_modules/x")).unwrap();
        std::fs::write(p.join("src/components/Button.tsx"), "").unwrap();
        std::fs::write(p.join("src/button.css"), "").unwrap();
        std::fs::write(p.join("README.md"), "").unwrap();
        std::fs::write(p.join("node_modules/x/button.js"), "").unwrap();
        let all = search(p, "", 10, false).unwrap();
        assert_eq!(all[0].path, "README.md");
        assert!(all.iter().all(|h| !h.path.starts_with("node_modules")));
        let hits = search(p, "button", 10, false).unwrap();
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().any(|h| h.path == "src/components/Button.tsx"));
        let hits = search(p, "readme", 10, false).unwrap();
        assert_eq!(hits[0].path, "README.md");
    }

    #[test]
    fn includes_ignored_files_only_when_asked() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        std::fs::create_dir_all(p.join(".github/workflows")).unwrap();
        std::fs::create_dir_all(p.join("node_modules/left-pad")).unwrap();
        std::fs::create_dir_all(p.join("dist")).unwrap();
        std::fs::create_dir_all(p.join(".git")).unwrap();
        std::fs::write(p.join(".gitignore"), ".env.local\ndist/\n").unwrap();
        std::fs::write(p.join(".github/workflows/ci.yml"), "").unwrap();
        std::fs::write(p.join(".env.local"), "").unwrap();
        std::fs::write(p.join("dist/bundle.js"), "").unwrap();
        std::fs::write(p.join("node_modules/left-pad/index.js"), "").unwrap();
        std::fs::write(p.join(".git/config"), "").unwrap();
        std::fs::write(p.join("main.rs"), "").unwrap();

        // Hidden files are searched, as the tree shows them; ignored ones are not.
        assert_eq!(search(p, "ci.yml", 10, false).unwrap()[0].path, ".github/workflows/ci.yml");
        assert!(search(p, "env.local", 10, false).unwrap().is_empty());
        assert!(search(p, "bundle", 10, false).unwrap().is_empty());
        assert!(search(p, "left-pad", 10, false).unwrap().is_empty());
        assert_eq!(count(p, false).files, 3, "{:?}", search(p, "", 10, false).unwrap());

        // Asked to, the same search finds them, and the two modes keep their own index.
        assert_eq!(search(p, "env.local", 10, true).unwrap()[0].path, ".env.local");
        assert_eq!(search(p, "bundle", 10, true).unwrap()[0].path, "dist/bundle.js");
        assert_eq!(search(p, "left-pad", 10, true).unwrap()[0].path, "node_modules/left-pad/index.js");
        assert!(search(p, "", 20, true).unwrap().iter().all(|h| !h.path.starts_with(".git/")));
        assert_eq!(count(p, true), FileCount { files: 6, truncated: false });
        assert!(search(p, "env.local", 10, false).unwrap().is_empty());

        invalidate(p);
        std::fs::write(p.join("lib.rs"), "").unwrap();
        assert_eq!(count(p, false).files, 4);
        assert_eq!(count(p, true).files, 7);
    }

    #[test]
    fn ignored_files_never_crowd_out_the_plain_index() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        // `aaa` sorts, and so walks, before `src`: a capped walk of everything would fill up on it.
        std::fs::create_dir_all(p.join("aaa_deps/pkg")).unwrap();
        std::fs::create_dir_all(p.join("src")).unwrap();
        std::fs::write(p.join(".gitignore"), "aaa_deps/\n").unwrap();
        for i in 0..6 {
            std::fs::write(p.join(format!("aaa_deps/pkg/f{i}.js")), "").unwrap();
        }
        std::fs::write(p.join("src/main.rs"), "").unwrap();
        std::fs::write(p.join("src/lib.rs"), "").unwrap();

        let ix = build(p, true, (100, 6));
        assert_eq!(&ix.files[..3], [".gitignore", "src/lib.rs", "src/main.rs"]);
        assert_eq!(ix.files[3..], ["aaa_deps/pkg/f0.js", "aaa_deps/pkg/f1.js", "aaa_deps/pkg/f2.js"]);
        assert!(ix.truncated, "the cut is reported");

        let whole = build(p, true, (100, 100));
        assert_eq!(whole.files.len(), 9);
        assert!(!whole.truncated);
        assert_eq!(whole.files.iter().filter(|f| f.as_str() == "src/main.rs").count(), 1, "no file listed twice");
    }

    #[test]
    fn mention_and_phone_searches_see_hidden_files_as_the_tree_does() {
        // Chat @ mentions (`search_files`) and the phone's workspace search (remote/server.rs)
        // both go through `search`: tracked dotfiles are found, ignored ones and .git are not.
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        std::fs::create_dir_all(p.join(".vscode")).unwrap();
        std::fs::create_dir_all(p.join(".git")).unwrap();
        std::fs::write(p.join(".gitignore"), ".env\n").unwrap();
        std::fs::write(p.join(".vscode/settings.json"), "").unwrap();
        std::fs::write(p.join(".env"), "").unwrap();
        std::fs::write(p.join(".git/HEAD"), "").unwrap();
        let all: Vec<String> = search(p, "", 50, false).unwrap().into_iter().map(|h| h.path).collect();
        assert!(all.contains(&".vscode/settings.json".to_string()));
        assert!(!all.iter().any(|f| f == ".env" || f.starts_with(".git/")));
        assert_eq!(list_all(p, 50).unwrap().paths.len(), all.len(), "the same files the tree lists");
    }

    #[test]
    fn index_cache_shares_arc_enforces_lru_cap_and_top_k_search() {
        let dirs: Vec<_> = (0..(MAX_CACHED_ROOTS + 4)).map(|i| {
            let dir = tempfile::tempdir().unwrap();
            for j in 0..15 {
                std::fs::write(dir.path().join(format!("file_{i}_{j:02}.rs")), "hello").unwrap();
            }
            dir
        }).collect();

        // Repeated cached() calls share the exact same Arc without deep-cloning.
        let first = index_for(dirs[0].path(), false);
        let second = cached(dirs[0].path(), false).unwrap();
        assert!(Arc::ptr_eq(&first, &second), "cached() must return an O(1) Arc clone");
        assert_eq!(count(dirs[0].path(), false), FileCount { files: 15, truncated: false });

        // Top-K search returns exact top-5 results in order.
        let top5 = search(dirs[0].path(), "", 5, false).unwrap();
        let all = search(dirs[0].path(), "", 20, false).unwrap();
        assert_eq!(top5.iter().map(|h| &h.path).collect::<Vec<_>>(), all.iter().take(5).map(|h| &h.path).collect::<Vec<_>>());
        let fuzzy5 = search(dirs[0].path(), "file_0", 5, false).unwrap();
        let fuzzy_all = search(dirs[0].path(), "file_0", 20, false).unwrap();
        assert_eq!(fuzzy5.iter().map(|h| &h.path).collect::<Vec<_>>(), fuzzy_all.iter().take(5).map(|h| &h.path).collect::<Vec<_>>());

        // Populate more than MAX_CACHED_ROOTS roots and verify LRU eviction bounds cache size.
        for dir in &dirs {
            let _ = index_for(dir.path(), false);
        }
        let len = cache().lock().unwrap().entries.len();
        assert!(len <= MAX_CACHED_ROOTS, "cache len {len} exceeded cap {MAX_CACHED_ROOTS}");
    }

    #[test]
    fn searchable_bytes_rejects_oversized_files_before_reading() {
        let dir = tempfile::tempdir().unwrap();
        let big = dir.path().join("huge.txt");
        let file = std::fs::File::create(&big).unwrap();
        file.set_len(MAX_TEXT + 1024).unwrap();
        assert!(searchable_bytes(&big).is_none());

        let small = dir.path().join("small.txt");
        std::fs::write(&small, "needle").unwrap();
        assert_eq!(searchable_bytes(&small).as_deref(), Some(b"needle".as_slice()));
    }
}

// ------------------------------------------------------------------ tree, text, search

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    /// Relative to the root, `/`-separated.
    pub path: String,
    pub is_dir: bool,
}

/// One level of the tree: what git would track, dot-files included, `.git`
/// and the app's own worktree folder left out. Directories first.
pub fn list_dir(root: &Path, rel: &str) -> Result<Vec<DirEntry>> {
    let canonical_root = root.canonical()?;
    let rel_path = Path::new(rel);
    if !rel.is_empty() {
        anyhow::ensure!(
            rel_path.components().all(|c| matches!(c, std::path::Component::Normal(_))),
            "Directory path must stay inside the workspace"
        );
    }
    let dir = if rel.is_empty() { canonical_root.clone() } else { canonical_root.join(rel_path).canonical()? };
    anyhow::ensure!(dir.starts_with(&canonical_root), "Directory path is outside the workspace");
    let mut out = Vec::new();
    let walker = ignore::WalkBuilder::new(&dir)
        .max_depth(Some(1))
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !(name == ".git" || name == ".raccoon" || name == ".DS_Store")
        })
        .build();
    for entry in walker.flatten() {
        if entry.depth() == 0 {
            continue;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let path = entry.path().strip_prefix(&canonical_root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
        out.push(DirEntry { name: entry.file_name().to_string_lossy().into_owned(), path, is_dir });
    }
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

/// Every file the All files tree can show, for its name filter: the same
/// rules as [`list_dir`] (hidden files included, `.gitignore`d ones left
/// out), walked to the bottom. `truncated` when `limit` cut it short.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileList {
    pub paths: Vec<String>,
    pub truncated: bool,
}

pub fn list_all(root: &Path, limit: usize) -> Result<FileList> {
    let mut paths = Vec::new();
    let walker = ignore::WalkBuilder::new(root)
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !(name == ".git" || name == ".raccoon" || name == ".DS_Store")
        })
        .build();
    for entry in walker.flatten() {
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        if paths.len() >= limit {
            return Ok(FileList { paths, truncated: true });
        }
        if let Ok(rel) = entry.path().strip_prefix(root) {
            paths.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
    Ok(FileList { paths, truncated: false })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFile {
    pub content: String,
    pub mtime_ms: u64,
    pub size: u64,
    pub binary: bool,
    pub truncated: bool,
    /// The file is not UTF-8: `content` holds replacement characters where its bytes could not be read,
    /// so writing `content` back would damage it.
    pub lossy: bool,
    /// What `content` was decoded from, when that is not UTF-8. A save hands it back, so the file keeps it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalPathInfo {
    pub path: String,
    pub root: String,
    pub rel: String,
    pub kind: LocalPathKind,
    pub text: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub outside_workspace: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LocalPathKind {
    File,
    Directory,
}

const MAX_TEXT: u64 = 4 * 1024 * 1024;

/// The largest file the editor reads whole, and so may write.
const MAX_EDIT: u64 = 50 * 1024 * 1024;

/// Whether reading `bytes` as text loses something. A character cut in half at the end of a truncated
/// read is the cut's doing, not the file's.
fn is_lossy(bytes: &[u8], truncated: bool) -> bool {
    std::str::from_utf8(bytes).is_err_and(|error| !(truncated && error.error_len().is_none()))
}

fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[cfg(test)]
pub fn read_text(path: &Path) -> Result<TextFile> {
    let meta = std::fs::metadata(path)?;
    let size = meta.len();
    let bytes = if size > MAX_TEXT {
        use std::io::Read;
        let mut f = std::fs::File::open(path)?;
        let mut buf = vec![0u8; MAX_TEXT as usize];
        let n = f.read(&mut buf)?;
        buf.truncate(n);
        buf
    } else {
        std::fs::read(path)?
    };
    let binary = bytes.iter().take(8192).any(|&b| b == 0);
    let content = if binary { String::new() } else { String::from_utf8_lossy(&bytes).into_owned() };
    let truncated = size > MAX_TEXT;
    Ok(TextFile { content, mtime_ms: mtime_ms(&meta), size, binary, truncated, lossy: !binary && is_lossy(&bytes, truncated), encoding: None })
}

/// The most a file tab copies to the clipboard (PRO-297): far past what the
/// editor shows (`MAX_TEXT`), short of what would stall the webview.
const MAX_WHOLE_TEXT: u64 = 256 * 1024 * 1024;

/// A file's whole text, for copying a file the editor shows truncated.
#[cfg(test)]
pub fn read_whole_text(path: &Path) -> Result<String> {
    let size = std::fs::metadata(path)?.len();
    anyhow::ensure!(size <= MAX_WHOLE_TEXT, "This file is too large to copy ({} MB); the limit is {} MB.", size / (1024 * 1024), MAX_WHOLE_TEXT / (1024 * 1024));
    let bytes = std::fs::read(path)?;
    anyhow::ensure!(!bytes.iter().take(8192).any(|&b| b == 0), "This file is binary; it cannot be copied as text.");
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Save a copy of a file somewhere the person chose (the file tab's
/// Download): the file's exact bytes from `from`, or `content` (an unsaved
/// buffer, or a cloud workspace's file). Returns the bytes written.
#[cfg(test)]
pub fn export_file(to: &Path, from: Option<&Path>, content: Option<&str>) -> Result<u64> {
    anyhow::ensure!(to.is_absolute(), "The download location must be an absolute path");
    anyhow::ensure!(!to.is_dir(), "{} is a folder", to.display());
    match (from, content) {
        (Some(from), None) => {
            anyhow::ensure!(std::fs::metadata(from)?.is_file(), "{} is not a file", from.display());
            if let (Ok(a), Ok(b)) = (from.canonical(), to.canonical()) {
                // Copying a file onto itself would truncate it first.
                if a == b {
                    return Ok(std::fs::metadata(from)?.len());
                }
            }
            Ok(std::fs::copy(from, to)?)
        }
        (None, Some(content)) => {
            std::fs::write(to, content)?;
            Ok(content.len() as u64)
        }
        _ => anyhow::bail!("Download needs either a file or its contents"),
    }
}

#[cfg(test)]
pub fn write_text(path: &Path, content: &str) -> Result<u64> {
    anyhow::ensure!(crate::media_types::media_type(path).is_none(), "Media files are read-only in the file pane");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, content)?;
    Ok(mtime_ms(&std::fs::metadata(path)?))
}

/// Write a file that must not exist yet. The create is exclusive, so a file
/// another writer made in the meantime is refused, never emptied or replaced.
#[cfg(test)]
pub fn create_text(path: &Path, content: &str) -> Result<u64> {
    use std::io::Write;
    anyhow::ensure!(crate::media_types::media_type(path).is_none(), "Media files are read-only in the file pane");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut file = match std::fs::OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => anyhow::bail!("A file with that name already exists."),
        Err(error) => return Err(error.into()),
    };
    file.write_all(content.as_bytes())?;
    Ok(mtime_ms(&file.metadata()?))
}

#[cfg(test)]
pub fn stat_mtime(path: &Path) -> Option<u64> {
    std::fs::metadata(path).ok().map(|m| mtime_ms(&m))
}

/// Resolve a link only after a local webview activation. This deliberately is
/// not part of ACP or paired RPC: it returns metadata, never file contents.
///
/// The target must resolve strictly inside `base` (no arbitrary out-of-workspace
/// parent root synthesis).
#[cfg(test)]
pub fn inspect_local_path(base: &Path, requested: &Path) -> Result<LocalPathInfo> {
    inspect_local_path_in_roots(base, requested, &[])
}

fn sniff_text_file(root: &Path, path: &Path, metadata: &std::fs::Metadata) -> bool {
    use std::io::Read;
    let mut sample = [0_u8; 8192];
    crate::workspace_file::open(root, path)
        .and_then(|mut file| file.read(&mut sample))
        .map(|read| {
            let bytes = &sample[..read];
            !bytes.contains(&0)
                && std::str::from_utf8(bytes)
                    .map(|_| true)
                    // A multibyte source character may cross the sample boundary.
                    .unwrap_or_else(|error| {
                        error.error_len().is_none() && read == sample.len() && metadata.len() > read as u64
                    })
        })
        .unwrap_or(false)
}

/// Bounded breadth-first search under `search_roots` for a unique non-secret regular file
/// whose root-relative path equals `rel_lower` or ends with `suffix` (`/<rel_lower>`).
/// Never follows symlinks and returns `None` when zero, multiple, or truncated results occur.
pub(crate) fn bounded_workspace_unique_search(
    search_roots: &[&Path],
    rel_lower: &str,
    suffix: &str,
) -> Option<(PathBuf, PathBuf)> {
    const MAX_VISITED: usize = 10_000;
    let deadline = Instant::now() + Duration::from_millis(150);
    bounded_workspace_unique_search_with_limits(search_roots, rel_lower, suffix, MAX_VISITED, deadline)
}

fn bounded_workspace_unique_search_with_limits(
    search_roots: &[&Path],
    rel_lower: &str,
    suffix: &str,
    max_visited: usize,
    deadline: Instant,
) -> Option<(PathBuf, PathBuf)> {
    const MAX_DEPTH: usize = 6;
    const SKIP_DIRS: &[&str] = &[
        ".git",
        "node_modules",
        "target",
        ".build",
        "DerivedData",
        "Pods",
        ".venv",
        "venv",
        "__pycache__",
        ".next",
        ".turbo",
        ".cache",
        "dist",
        "build",
        ".raccoon",
        ".terminalx",
        ".gradle",
        "Carthage",
        "vendor",
        ".cargo",
    ];

    let mut visited = 0usize;
    let mut matched: Option<(PathBuf, PathBuf)> = None;
    let mut truncated = false;

    for &root in search_roots {
        if truncated {
            break;
        }
        let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
        queue.push_back((root.to_path_buf(), 0));
        while let Some((dir, depth)) = queue.pop_front() {
            if visited >= max_visited || Instant::now() >= deadline {
                truncated = true;
                break;
            }
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                visited += 1;
                if visited >= max_visited || Instant::now() >= deadline {
                    truncated = true;
                    break;
                }
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                // Never follow symlinks during bounded search.
                if ft.is_symlink() {
                    continue;
                }
                let path = entry.path();
                if ft.is_dir() {
                    if depth < MAX_DEPTH {
                        let name = entry.file_name();
                        let name_s = name.to_string_lossy();
                        if !SKIP_DIRS.iter().any(|s| name_s.eq_ignore_ascii_case(s)) {
                            queue.push_back((path, depth + 1));
                        }
                    }
                    continue;
                }
                if !ft.is_file() {
                    continue;
                }
                let Ok(rel_path) = path.strip_prefix(root) else {
                    continue;
                };
                let rel_norm = rel_path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
                if rel_norm != rel_lower && !rel_norm.ends_with(suffix) {
                    continue;
                }
                if path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(crate::artifacts::is_secret_filename)
                {
                    continue;
                }
                let Ok(canon) = crate::paths::canonicalize(&path) else {
                    continue;
                };
                if !canon.starts_with(root) || !canon.is_file() {
                    continue;
                }
                let canon_buf = canon.to_path_buf();
                if let Some((_, existing)) = &matched {
                    if *existing != canon_buf {
                        // Ambiguous filename across multiple subdirectories; do not guess.
                        return None;
                    }
                } else {
                    matched = Some((root.to_path_buf(), canon_buf));
                }
            }
            if truncated {
                break;
            }
        }
    }

    if truncated {
        None
    } else {
        matched
    }
}

fn inspect_local_path_impl(
    base: &Path,
    requested: &Path,
    extra_roots: &[PathBuf],
    allow_outside: bool,
) -> Result<LocalPathInfo> {
    let canonical_base = if allow_outside {
        if base.as_os_str().is_empty() {
            None
        } else {
            base.canonical().ok()
        }
    } else {
        Some(
            base.canonical()
                .map_err(|error| anyhow::anyhow!("Workspace {} is unavailable: {error}", base.display()))?,
        )
    };
    let candidate = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        let resolved_base = canonical_base
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Workspace {} is unavailable", base.display()))?;
        let direct = resolved_base.join(requested);
        if std::fs::symlink_metadata(&direct).is_ok() {
            direct
        } else {
            // Fall back to a bounded unique subdirectory match for bare filenames / partial
            // relative paths (e.g. `demo.mp4` living in `e2e-runs/videos/demo.mp4`) without
            // leaving `resolved_base` or following symlinks.
            let raw_rel = requested.to_string_lossy().replace('\\', "/");
            let clean_rel = raw_rel.trim_start_matches("./");
            let safe_rel = !clean_rel.is_empty()
                && !clean_rel.contains('*')
                && !clean_rel.contains('?')
                && !clean_rel.contains('\0')
                && !clean_rel.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..");
            if safe_rel {
                let rel_lower = clean_rel.to_ascii_lowercase();
                let suffix = format!("/{rel_lower}");
                bounded_workspace_unique_search(&[resolved_base.as_path()], &rel_lower, &suffix)
                    .map(|(_, found)| found)
                    .unwrap_or(direct)
            } else {
                direct
            }
        }
    };
    let path = existing_local_path(&candidate)?;
    let metadata = path.metadata()?;
    let kind = if metadata.is_dir() {
        LocalPathKind::Directory
    } else if metadata.is_file() {
        LocalPathKind::File
    } else {
        anyhow::bail!("Destination {} is not a regular file or folder", path.display());
    };

    let base_confined = canonical_base.as_ref().filter(|resolved| {
        !allow_outside || find_containing_root(resolved, extra_roots).is_some()
    });
    let (root, rel, outside_workspace) = if let Some((base_root, relative)) =
        base_confined.and_then(|resolved| path.strip_prefix(resolved).ok().map(|rel| (resolved, rel)))
    {
        (base_root.clone(), relative.to_path_buf(), false)
    } else if let Some(allowed) = find_containing_root(&path, extra_roots) {
        let relative = path.strip_prefix(allowed).unwrap_or_else(|_| Path::new(""));
        (allowed.clone(), relative.to_path_buf(), false)
    } else if allow_outside {
        if let Some(parent) = path.parent() {
            (parent.to_path_buf(), path.file_name().map(PathBuf::from).unwrap_or_default(), true)
        } else {
            (path.clone(), PathBuf::new(), true)
        }
    } else {
        anyhow::bail!("Destination {} is outside the active workspace", path.display());
    };

    let text = matches!(&kind, LocalPathKind::File) && sniff_text_file(&root, &path, &metadata);
    Ok(LocalPathInfo {
        path: path.to_string_lossy().into_owned(),
        root: root.to_string_lossy().into_owned(),
        rel: rel.to_string_lossy().replace('\\', "/"),
        kind,
        text,
        outside_workspace,
    })
}

/// Resolve `requested` relative to `base`, confining the canonical result to
/// `base` or one of `extra_roots` (e.g. registered workspaces or attachments).
/// Never synthesizes an arbitrary `(parent, filename)` root for out-of-workspace files.
pub fn inspect_local_path_in_roots(base: &Path, requested: &Path, extra_roots: &[PathBuf]) -> Result<LocalPathInfo> {
    inspect_local_path_impl(base, requested, extra_roots, false)
}

/// Resolve a user-clicked link from the main window. Targets inside registered
/// workspaces or attachments resolve under their workspace root; targets outside
/// resolve read-only with `outside_workspace: true` so they can open in
/// TerminalX (after explicit user confirmation and per-file read authorization)
/// or in a native app.
pub fn inspect_local_path_for_main_in(base: &Path, requested: &Path, allowed_roots: &[PathBuf]) -> Result<LocalPathInfo> {
    inspect_local_path_impl(base, requested, allowed_roots, true)
}

pub fn inspect_local_path_for_main(base: &Path, requested: &Path) -> Result<LocalPathInfo> {
    inspect_local_path_for_main_in(base, requested, &allowed_read_roots())
}

/// The native system opener accepts only a canonical target that currently
/// exists and is a regular file or folder. It never accepts a program name.
pub fn existing_local_path(candidate: &Path) -> Result<PathBuf> {
    let path = candidate
        .canonical()
        .map_err(|error| anyhow::anyhow!("Destination {} is unavailable: {error}", candidate.display()))?;
    let metadata = path.metadata()?;
    anyhow::ensure!(metadata.is_file() || metadata.is_dir(), "Destination {} is not a regular file or folder", path.display());
    Ok(path)
}

// ------------------------------------------------------------------ IPC confinement & safe open

const MAX_EXPLICIT_ALLOWED_FILES: usize = 256;

/// Files explicitly handed to the app by native OS events (such as window
/// drag-and-drop), never populated from untrusted JS IPC.
fn explicit_allowed_files() -> &'static Mutex<Vec<PathBuf>> {
    static FILES: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();
    FILES.get_or_init(|| Mutex::new(Vec::new()))
}

fn staged_dropped_files() -> &'static Mutex<HashMap<PathBuf, PathBuf>> {
    static STAGED: OnceLock<Mutex<HashMap<PathBuf, PathBuf>>> = OnceLock::new();
    STAGED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_ephemeral_drop_path(path: &Path) -> bool {
    let text = path.to_string_lossy().replace('\\', "/");
    text.contains("/TemporaryItems/")
        || text.contains("/NSIRD_")
        || text.contains("/CoreDrag")
        || text.contains("com.apple.screencapture")
}

/// Synchronously snapshot an ephemeral macOS drag-promise file (e.g. a dragged
/// floating screenshot under `TemporaryItems/NSIRD_screencaptureui_*`) into
/// `$TERMINALX_HOME/attachments/_dropped/<id>/<name>` before AppKit finishes
/// `performDragOperation:` and removes the temporary file.
fn stage_ephemeral_drop_file(canonical: &Path) -> Option<PathBuf> {
    let meta = std::fs::metadata(canonical).ok()?;
    if !meta.is_file() || meta.len() > crate::attachments::MAX_ATTACHMENT_BYTES {
        return None;
    }
    let dropped_root = crate::store::root().ok()?.join("attachments").join("_dropped");
    let _ = std::fs::create_dir_all(&dropped_root);
    sweep_old_staged_drops(&dropped_root);
    let slot = dropped_root.join(uuid::Uuid::now_v7().to_string());
    std::fs::create_dir_all(&slot).ok()?;
    let raw_name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("dropped-file");
    let clean_name: String = raw_name
        .chars()
        .filter(|c| !c.is_control() && *c != '/' && *c != '\\')
        .collect();
    let name = if clean_name.trim().is_empty() || clean_name == "." || clean_name == ".." {
        "dropped-file".to_string()
    } else {
        clean_name
    };
    let dest = slot.join(name);
    std::fs::copy(canonical, &dest).ok()?;
    dest.canonical().ok()
}

fn sweep_old_staged_drops(dropped_root: &Path) {
    let Ok(entries) = std::fs::read_dir(dropped_root) else {
        return;
    };
    let max_age = Duration::from_secs(24 * 60 * 60);
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        let Ok(modified) = meta.modified() else { continue };
        if modified.elapsed().is_ok_and(|age| age > max_age) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Resolve an ephemeral OS-dropped path (such as a macOS `screencaptureui`
/// temporary file) to its durable staged copy if one was captured on drop.
pub fn resolve_staged_drop_path(path: &Path) -> Option<PathBuf> {
    let map = staged_dropped_files().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(staged) = map.get(path) {
        if staged.is_file() {
            return Some(staged.clone());
        }
    }
    if let Ok(canonical) = path.canonical() {
        if let Some(staged) = map.get(&canonical) {
            if staged.is_file() {
                return Some(staged.clone());
            }
        }
    }
    None
}

fn push_explicit_allowed(allowed: &mut Vec<PathBuf>, canonical: PathBuf) {
    if let Some(pos) = allowed.iter().position(|existing| existing == &canonical) {
        allowed.remove(pos);
    }
    allowed.push(canonical);
    if allowed.len() > MAX_EXPLICIT_ALLOWED_FILES {
        let overflow = allowed.len() - MAX_EXPLICIT_ALLOWED_FILES;
        allowed.drain(..overflow);
    }
}

/// Record native OS-dropped regular files so attachment preview and storage
/// commands can read only what the user explicitly dropped onto the window.
/// Ephemeral macOS drag-promise files (e.g. `NSIRD_screencaptureui_*`) are
/// staged synchronously before the OS removes them after drop.
pub fn allow_explicit_paths(paths: &[PathBuf]) {
    let mut allowed = explicit_allowed_files().lock().unwrap_or_else(|e| e.into_inner());
    let mut staged = staged_dropped_files().lock().unwrap_or_else(|e| e.into_inner());
    for raw in paths {
        let Ok(canonical) = raw.canonical() else { continue };
        if !canonical.is_file() {
            continue;
        }
        if is_ephemeral_drop_path(raw) || is_ephemeral_drop_path(&canonical) {
            if let Some(staged_path) = stage_ephemeral_drop_file(&canonical) {
                staged.insert(raw.clone(), staged_path.clone());
                staged.insert(canonical.clone(), staged_path.clone());
                if staged.len() > MAX_EXPLICIT_ALLOWED_FILES * 2 {
                    staged.clear();
                    staged.insert(raw.clone(), staged_path.clone());
                    staged.insert(canonical.clone(), staged_path.clone());
                }
                push_explicit_allowed(&mut allowed, staged_path);
            }
        }
        push_explicit_allowed(&mut allowed, canonical);
    }
}

pub fn is_explicitly_allowed_file(canonical: &Path) -> bool {
    explicit_allowed_files()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|allowed| allowed == canonical)
}

/// Files outside registered workspaces explicitly confirmed by the user in the
/// main window for read-only viewing in TerminalX. Kept separate from native
/// OS drag-and-drop `explicit_allowed_files` and never accepted from floating
/// windows or export commands.
fn authorized_link_files() -> &'static Mutex<Vec<PathBuf>> {
    static FILES: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();
    FILES.get_or_init(|| Mutex::new(Vec::new()))
}

pub fn is_authorized_link_file(canonical: &Path) -> bool {
    authorized_link_files()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|allowed| allowed == canonical)
}

/// Credential/secret paths outside registered workspaces that must never be
/// granted read-only internal access via `authorize_local_file_read`.
fn is_sensitive_outside_path(canonical: &Path) -> bool {
    if let Ok(home) = crate::store::root().and_then(|r| Ok(r.canonical()?)) {
        if canonical.starts_with(&home) {
            let in_attachments = canonical.starts_with(home.join("attachments"));
            let in_chats = canonical.starts_with(home.join("Chats"));
            if !in_attachments && !in_chats {
                return true;
            }
        }
    }
    for component in canonical.components() {
        let std::path::Component::Normal(name) = component else { continue };
        let lower = name.to_string_lossy().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            ".ssh" | ".aws" | ".gnupg" | ".azure" | ".kube" | ".codex"
        ) {
            return true;
        }
    }
    if let Some(name) = canonical.file_name().and_then(|n| n.to_str()) {
        let lower = name.to_ascii_lowercase();
        if lower == ".env"
            || lower.starts_with(".env.")
            || lower == "auth.json"
            || lower == "credentials"
            || lower.starts_with("credentials.")
            || lower.starts_with("id_rsa")
            || lower.starts_with("id_ed25519")
        {
            return true;
        }
    }
    if let Some(ext) = canonical.extension().and_then(|e| e.to_str()) {
        let lower = ext.to_ascii_lowercase();
        if matches!(lower.as_str(), "pem" | "key" | "p12" | "pfx") {
            return true;
        }
    }
    false
}

/// Grant main-window read-only viewing access to one exact canonical regular
/// file explicitly confirmed by the user, refusing directories and sensitive
/// credential/secret paths outside registered workspaces.
pub fn authorize_local_link_file(candidate: &Path) -> Result<PathBuf> {
    let canonical = existing_local_path(candidate)?;
    anyhow::ensure!(canonical.is_file(), "Destination {} is not a regular file", canonical.display());
    anyhow::ensure!(
        !is_sensitive_outside_path(&canonical),
        "Sensitive credential or internal configuration file {} cannot be authorized for in-app reading.",
        canonical.display()
    );
    let mut allowed = authorized_link_files().lock().unwrap_or_else(|e| e.into_inner());
    push_explicit_allowed(&mut allowed, canonical.clone());
    Ok(canonical)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WorkspaceRootsKey {
    store_root: PathBuf,
    projects_stamp: Option<crate::store::FileStamp>,
    index_stamp: Option<crate::store::FileStamp>,
    index_revision: u64,
    quick_stamp: Option<crate::store::FileStamp>,
    chats_stamp: Option<crate::store::FileStamp>,
    attachments_stamp: Option<crate::store::FileStamp>,
}

struct CachedWorkspaceRoots {
    key: WorkspaceRootsKey,
    registered: Arc<Vec<PathBuf>>,
    allowed_read: Arc<Vec<PathBuf>>,
}

fn workspace_roots_cache() -> &'static Mutex<Option<CachedWorkspaceRoots>> {
    static CACHE: OnceLock<Mutex<Option<CachedWorkspaceRoots>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

#[cfg(test)]
thread_local! {
    static TEST_WORKSPACE_ROOTS_REBUILDS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

fn workspace_roots_key(store_root: &Path) -> Option<WorkspaceRootsKey> {
    Some(WorkspaceRootsKey {
        store_root: store_root.to_path_buf(),
        projects_stamp: crate::store::file_stamp(&store_root.join("projects.json")).ok()?,
        index_stamp: crate::store::file_stamp(&store_root.join("sessions/index.json")).ok()?,
        index_revision: crate::store::index::revision(),
        quick_stamp: crate::store::file_stamp(&store_root.join("quick")).ok()?,
        chats_stamp: crate::store::file_stamp(&store_root.join("Chats")).ok()?,
        attachments_stamp: crate::store::file_stamp(&store_root.join("attachments")).ok()?,
    })
}

/// Only store a freshly built snapshot if none of its backing store files or
/// implicit directories changed while we were reading and canonicalizing them.
/// Creating `$TERMINALX_HOME/quick` on first use is expected because the
/// freshly built root list already includes it.
fn same_roots_key_allowing_quick_init(before: &WorkspaceRootsKey, after: &WorkspaceRootsKey) -> bool {
    before.store_root == after.store_root
        && before.projects_stamp == after.projects_stamp
        && before.index_stamp == after.index_stamp
        && before.index_revision == after.index_revision
        && before.chats_stamp == after.chats_stamp
        && before.attachments_stamp == after.attachments_stamp
        && (before.quick_stamp == after.quick_stamp
            || (before.quick_stamp.is_none() && after.quick_stamp.is_some()))
}

fn compute_workspace_roots(store_root: Option<&Path>) -> (Arc<Vec<PathBuf>>, Arc<Vec<PathBuf>>, bool) {
    #[cfg(test)]
    TEST_WORKSPACE_ROOTS_REBUILDS.with(|count| count.set(count.get() + 1));

    let mut cacheable = true;
    let mut seen_raw: HashSet<PathBuf> = HashSet::new();
    let mut seen_canonical: HashSet<PathBuf> = HashSet::new();
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut push_unique = |path: PathBuf| {
        if path.as_os_str().is_empty() || seen_raw.contains(&path) {
            return;
        }
        let canonical = path.canonical().ok();
        seen_raw.insert(path);
        if let Some(canonical) = canonical {
            if !seen_canonical.contains(&canonical) {
                seen_canonical.insert(canonical.clone());
                roots.push(canonical);
            }
        }
    };
    match crate::store::projects::list() {
        Ok((projects, _)) => {
            for project in projects {
                push_unique(PathBuf::from(project.path));
            }
        }
        Err(_) => cacheable = false,
    }
    match crate::store::index::session_cwds() {
        Ok(cwds) => {
            for cwd in cwds {
                push_unique(PathBuf::from(cwd));
            }
        }
        Err(_) => cacheable = false,
    }
    if let Ok(quick_root) = crate::store::quick::root() {
        push_unique(quick_root);
    }
    if let Some(root) = store_root {
        push_unique(root.join("Chats"));
    }
    let registered = Arc::new(roots);
    let allowed_read = if let Some(att) = store_root.and_then(|r| r.join("attachments").canonical().ok()) {
        if seen_canonical.contains(&att) {
            Arc::clone(&registered)
        } else {
            let mut with_att = (*registered).clone();
            with_att.push(att);
            Arc::new(with_att)
        }
    } else {
        Arc::clone(&registered)
    };
    (registered, allowed_read, cacheable)
}

fn resolved_workspace_roots() -> (Arc<Vec<PathBuf>>, Arc<Vec<PathBuf>>) {
    let Ok(store_root) = crate::store::root() else {
        let (registered, allowed_read, _) = compute_workspace_roots(None);
        return (registered, allowed_read);
    };
    let Some(key_before) = workspace_roots_key(&store_root) else {
        let (registered, allowed_read, _) = compute_workspace_roots(Some(&store_root));
        return (registered, allowed_read);
    };
    {
        let cache = workspace_roots_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.as_ref() {
            if entry.key == key_before {
                return (Arc::clone(&entry.registered), Arc::clone(&entry.allowed_read));
            }
        }
    }
    let (registered, allowed_read, cacheable) = compute_workspace_roots(Some(&store_root));
    if cacheable && crate::store::root().ok().as_deref() == Some(store_root.as_path()) {
        if let Some(key_after) = workspace_roots_key(&store_root) {
            if same_roots_key_allowing_quick_init(&key_before, &key_after) {
                let mut cache = workspace_roots_cache().lock().unwrap_or_else(|e| e.into_inner());
                if let Some(existing) = cache.as_ref() {
                    if existing.key == key_after {
                        return (Arc::clone(&existing.registered), Arc::clone(&existing.allowed_read));
                    }
                }
                *cache = Some(CachedWorkspaceRoots {
                    key: key_after,
                    registered: Arc::clone(&registered),
                    allowed_read: Arc::clone(&allowed_read),
                });
            }
        }
    }
    (registered, allowed_read)
}

/// Canonical roots of registered projects, active session workspaces, and quick-chat folders.
pub fn registered_workspace_roots() -> Arc<Vec<PathBuf>> {
    resolved_workspace_roots().0
}

/// Canonical roots allowed for read/inspect/media operations: registered workspaces + attachments.
pub fn allowed_read_roots() -> Arc<Vec<PathBuf>> {
    resolved_workspace_roots().1
}

/// Most specific containing root for `canonical`.
pub fn find_containing_root<'a>(canonical: &Path, roots: &'a [PathBuf]) -> Option<&'a PathBuf> {
    roots
        .iter()
        .filter(|root| canonical.starts_with(root))
        .max_by_key(|root| root.components().count())
}

/// Settings files that SettingsFiles.tsx is allowed to view read-only via `read_text_file`.
fn is_allowed_settings_file(canonical: &Path) -> bool {
    if crate::store::settings::file::status()
        .ok()
        .and_then(|status| Path::new(status.path()).canonical().ok())
        .is_some_and(|user| user == canonical)
    {
        return true;
    }
    crate::store::managed_configuration::path()
        .and_then(|p| p.canonical().ok())
        .is_some_and(|managed| managed == canonical)
}

/// Bot markdown notes (`ROLE.md`, `MEMORY.md`, `memory/*.md`) under `$TERMINALX_HOME/bots/`.
fn is_allowed_bot_markdown(canonical: &Path) -> bool {
    let Some(bots_root) = crate::store::root().ok().and_then(|r| r.join("bots").canonical().ok()) else {
        return false;
    };
    if !canonical.starts_with(&bots_root) || !canonical.is_file() {
        return false;
    }
    let ext_is_md = canonical
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md"));
    if !ext_is_md {
        return false;
    }
    let file_name = canonical.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if matches!(file_name, "ROLE.md" | "MEMORY.md") {
        return true;
    }
    canonical
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .is_some_and(|dir| dir == "memory")
}

/// Extensions that must NEVER be launched via `open_local_path` (executables,
/// scripts, macOS/Linux/Windows bundles, shortcuts, disk images, HTML/SVG).
const BLOCKED_OPEN_EXTENSIONS: &[&str] = &[
    // macOS bundles, scripts, profiles, disk images, internet locations
    "app", "command", "tool", "action", "workflow", "applescript", "scpt", "scptd", "osax",
    "pkg", "mpkg", "dmg", "iso", "img", "webloc", "inetloc", "term", "terminal",
    "mobileconfig", "prefpane", "kext", "plugin", "bundle", "framework", "xpc", "service",
    "qlgenerator", "mdimporter", "saver",
    // Unix / cross-platform shells, scripts, binaries, packages
    "sh", "bash", "zsh", "fish", "csh", "tcsh", "ksh", "dash",
    "py", "pyw", "rb", "pl", "pm", "php", "js", "mjs", "cjs", "ts", "mts", "cts", "lua", "awk",
    "jar", "jnlp", "desktop", "appimage", "run", "bin", "elf", "so", "dylib", "out",
    "deb", "rpm", "flatpak", "snap",
    // Windows executables, installers, scripts, shortcuts, libraries
    "exe", "bat", "cmd", "com", "msi", "msp", "mst", "msu",
    "ps1", "psm1", "psd1", "vbs", "vbe", "vba", "wsf", "wsh", "hta", "scr", "pif",
    "cpl", "msc", "inf", "reg", "lnk", "url", "dll", "sys", "ocx", "drv", "scf",
    "settingcontent-ms", "appref-ms", "library-ms", "searchconnector-ms",
    // Active web / markup documents that can execute scripts in browsers
    "html", "htm", "xhtml", "xht", "mhtml", "mht", "shtml", "svg", "svgz", "swf", "xml", "xsl", "xslt",
];

/// Whether `path` (or any ancestor bundle component such as `Foo.app/Contents/...`)
/// has a dangerous executable/script/bundle/HTML/SVG extension or Unix execute bit.
pub fn is_blocked_open_path(path: &Path) -> bool {
    for component in path.components() {
        if let std::path::Component::Normal(name) = component {
            if let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) {
                let lower = ext.to_ascii_lowercase();
                if BLOCKED_OPEN_EXTENSIONS.contains(&lower.as_str()) {
                    return true;
                }
            }
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.extension().is_none() {
            if let Ok(meta) = std::fs::metadata(path) {
                if meta.is_file() && (meta.permissions().mode() & 0o111 != 0) {
                    return true;
                }
            }
        }
    }
    false
}

/// Validate a target for `open_local_path` from the main window: must be a
/// canonical existing regular file or directory, must NEVER be an executable,
/// script, bundle, disk image, shortcut, HTML, or SVG file, and regular files
/// are verified against symlink swaps via `workspace_file::open`.
pub fn validate_open_local_path(candidate: &Path) -> Result<PathBuf> {
    let path = existing_local_path(candidate)?;
    anyhow::ensure!(
        !is_blocked_open_path(candidate) && !is_blocked_open_path(&path),
        "Executable, script, bundle, HTML, and SVG files cannot be opened directly with a system application. Reveal {} in your file manager instead.",
        path.display()
    );
    if path.is_file() {
        let roots = allowed_read_roots();
        let root = find_containing_root(&path, &roots)
            .cloned()
            .or_else(|| path.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| path.clone());
        let file = crate::workspace_file::open(&root, &path)?;
        anyhow::ensure!(file.metadata()?.is_file(), "Destination {} is not a regular file", path.display());
    }
    Ok(path)
}

/// Ensure `root` is inside one of `allowed_roots` and return its canonical path.
pub fn require_root_in(root: &Path, allowed_roots: &[PathBuf]) -> Result<PathBuf> {
    let canonical = root
        .canonical()
        .map_err(|error| anyhow::anyhow!("Workspace {} is unavailable: {error}", root.display()))?;
    anyhow::ensure!(
        find_containing_root(&canonical, allowed_roots).is_some(),
        "Path {} is outside registered workspaces",
        canonical.display()
    );
    Ok(canonical)
}

/// Resolve an existing readable file inside `allowed_roots` (or explicitly OS-dropped
/// / main-window link-authorized / allowlisted settings / bot markdown files when enabled)
/// and open it with `O_NOFOLLOW`.
pub fn open_confined_read_in(
    path: &Path,
    allowed_roots: &[PathBuf],
    allow_explicit: bool,
    allow_settings: bool,
) -> Result<(PathBuf, std::fs::File)> {
    open_confined_read_with_links(path, allowed_roots, allow_explicit, false, allow_settings)
}

pub fn open_confined_read_with_links(
    path: &Path,
    allowed_roots: &[PathBuf],
    allow_explicit: bool,
    allow_link_grants: bool,
    allow_settings: bool,
) -> Result<(PathBuf, std::fs::File)> {
    let staged = if allow_explicit {
        resolve_staged_drop_path(path)
    } else {
        None
    };
    let effective = staged.as_deref().unwrap_or(path);
    let canonical = effective
        .canonical()
        .map_err(|error| anyhow::anyhow!("File {} is unavailable: {error}", effective.display()))?;
    let root = if let Some(root) = find_containing_root(&canonical, allowed_roots) {
        root.clone()
    } else if (allow_explicit && is_explicitly_allowed_file(&canonical))
        || (allow_link_grants && is_authorized_link_file(&canonical))
        || (allow_settings && (is_allowed_settings_file(&canonical) || is_allowed_bot_markdown(&canonical)))
    {
        canonical
            .parent()
            .ok_or_else(|| anyhow::anyhow!("File {} has no parent directory", canonical.display()))?
            .to_path_buf()
    } else {
        anyhow::bail!("Path {} is outside registered workspaces and attachments", canonical.display());
    };
    let file = crate::workspace_file::open(&root, &canonical)?;
    anyhow::ensure!(file.metadata()?.is_file(), "{} is not a regular file", canonical.display());
    Ok((canonical, file))
}

/// Resolve a file read strictly for media streaming (`open_media_file`):
/// `root` must be inside registered workspaces/attachments, OR `(root, rel)` must
/// resolve to an explicitly OS-dropped file (or main-window link-authorized file).
#[cfg(test)]
pub fn resolve_confined_media_root_in(
    root: &Path,
    rel: &str,
    allowed_roots: &[PathBuf],
    allow_explicit: bool,
) -> Result<(PathBuf, String)> {
    resolve_confined_media_root_with_links(root, rel, allowed_roots, allow_explicit, false)
}

pub fn resolve_confined_media_root_with_links(
    root: &Path,
    rel: &str,
    allowed_roots: &[PathBuf],
    allow_explicit: bool,
    allow_link_grants: bool,
) -> Result<(PathBuf, String)> {
    let rel_path = Path::new(rel);
    anyhow::ensure!(
        !rel.is_empty() && rel_path.components().all(|c| matches!(c, std::path::Component::Normal(_))),
        "Media path must be relative to the selected workspace"
    );
    let canonical_root = root
        .canonical()
        .map_err(|error| anyhow::anyhow!("Media root {} is unavailable: {error}", root.display()))?;
    let canonical_target = canonical_root
        .join(rel_path)
        .canonical()
        .map_err(|error| anyhow::anyhow!("Media file {} is unavailable: {error}", rel))?;
    anyhow::ensure!(
        canonical_target.starts_with(&canonical_root),
        "Media path is outside the selected workspace"
    );
    if find_containing_root(&canonical_target, allowed_roots).is_some()
        || (allow_explicit && is_explicitly_allowed_file(&canonical_target))
        || (allow_link_grants && is_authorized_link_file(&canonical_target))
    {
        return Ok((canonical_root, rel.to_string()));
    }
    anyhow::bail!("Media path {} is outside registered workspaces and attachments", canonical_target.display())
}

pub fn resolve_confined_media_root(root: &Path, rel: &str, allow_link_grants: bool) -> Result<(PathBuf, String)> {
    resolve_confined_media_root_with_links(root, rel, &allowed_read_roots(), true, allow_link_grants)
}

/// Resolve a writable path inside `allowed_roots` (existing or not-yet-created).
/// Rejects `..`, non-normal trailing components, and live or dangling symlinks.
fn resolve_write_target_in(path: &Path, allowed_roots: &[PathBuf]) -> Result<(PathBuf, PathBuf)> {
    anyhow::ensure!(path.is_absolute(), "Write target must be an absolute path");
    anyhow::ensure!(
        !path.components().any(|c| matches!(c, std::path::Component::ParentDir)),
        "Write target cannot contain parent traversal"
    );
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = path.to_path_buf();
    loop {
        match std::fs::symlink_metadata(&cursor) {
            Ok(meta) => {
                anyhow::ensure!(
                    !meta.file_type().is_symlink(),
                    "Refusing to write through symbolic link {}",
                    cursor.display()
                );
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let name = cursor
            .file_name()
            .ok_or_else(|| anyhow::anyhow!("Write target {} has no existing parent", path.display()))?
            .to_os_string();
        missing.push(name);
        cursor = cursor
            .parent()
            .ok_or_else(|| anyhow::anyhow!("Write target {} has no existing parent", path.display()))?
            .to_path_buf();
    }
    let canonical_existing = cursor.canonical()?;
    let root = find_containing_root(&canonical_existing, allowed_roots)
        .ok_or_else(|| anyhow::anyhow!("Path {} is outside registered workspaces", canonical_existing.display()))?
        .clone();
    let mut target = canonical_existing;
    for segment in missing.into_iter().rev() {
        let seg_path = Path::new(&segment);
        anyhow::ensure!(
            seg_path.components().count() == 1
                && matches!(seg_path.components().next(), Some(std::path::Component::Normal(_))),
            "Invalid path segment in write target"
        );
        target.push(segment);
    }
    anyhow::ensure!(target.starts_with(&root), "Write target escapes workspace root");
    Ok((root, target))
}

/// Write `bytes` to `target` inside `root` without following symlinks in any
/// ancestor or the leaf file (`O_NOFOLLOW` on Unix; final-path handle check on Windows).
pub fn write_bytes_in_root(root: &Path, target: &Path, bytes: &[u8], create_new: bool) -> Result<u64> {
    write_version_in_root(root, target, bytes, create_new, None)
}

/// Write a file whole. With `base_mtime_ms`, only over the version of that time: nothing is emptied, or made,
/// before the open file itself has been compared with it.
fn write_version_in_root(root: &Path, target: &Path, bytes: &[u8], create_new: bool, base_mtime_ms: Option<u64>) -> Result<u64> {
    use std::io::Write;
    let relative = target
        .strip_prefix(root)
        .map_err(|_| anyhow::anyhow!("Write target escapes workspace root"))?;
    let mut components: Vec<&std::ffi::OsStr> = Vec::new();
    for component in relative.components() {
        let std::path::Component::Normal(name) = component else {
            anyhow::bail!("Invalid write target path");
        };
        components.push(name);
    }
    let (&leaf, parents) = components
        .split_last()
        .ok_or_else(|| anyhow::anyhow!("Write target cannot be the workspace root itself"))?;

    #[cfg(unix)]
    {
        use std::os::fd::{AsRawFd, FromRawFd};
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::MetadataExt;
        let before = root.metadata()?;
        let mut dir = crate::workspace_file::open_relative(
            std::fs::File::open("/")?,
            root.strip_prefix("/")?,
        )?;
        let opened = dir.metadata()?;
        anyhow::ensure!(before.dev() == opened.dev() && before.ino() == opened.ino(), "Workspace directory changed.");
        for parent in parents {
            let c_name = std::ffi::CString::new(parent.as_bytes())?;
            let rc = unsafe { libc::mkdirat(dir.as_raw_fd(), c_name.as_ptr(), 0o755) };
            if rc < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(err.into());
                }
            }
            let fd = unsafe {
                libc::openat(
                    dir.as_raw_fd(),
                    c_name.as_ptr(),
                    libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_DIRECTORY,
                )
            };
            if fd < 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            dir = unsafe { std::fs::File::from_raw_fd(fd) };
        }
        let c_leaf = std::ffi::CString::new(leaf.as_bytes())?;
        let mut flags = libc::O_WRONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        if create_new {
            flags |= libc::O_CREAT | libc::O_EXCL;
        } else if base_mtime_ms.is_none() {
            flags |= libc::O_CREAT;
        }
        let fd = unsafe { libc::openat(dir.as_raw_fd(), c_leaf.as_ptr(), flags, 0o644 as libc::c_uint) };
        if fd < 0 {
            let error = std::io::Error::last_os_error();
            if create_new && error.kind() == std::io::ErrorKind::AlreadyExists {
                anyhow::bail!("A file with that name already exists.");
            }
            anyhow::ensure!(base_mtime_ms.is_none() || error.kind() != std::io::ErrorKind::NotFound, CHANGED_SINCE_READ);
            return Err(error.into());
        }
        let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
        let meta = file.metadata()?;
        anyhow::ensure!(meta.is_file(), "Write target is not a regular file");
        anyhow::ensure!(base_mtime_ms.is_none_or(|base| base == mtime_ms(&meta)), CHANGED_SINCE_READ);
        if !create_new {
            file.set_len(0)?;
        }
        file.write_all(bytes)?;
        Ok(mtime_ms(&file.metadata()?))
    }

    #[cfg(windows)]
    {
        let _ = leaf;
        let mut dir = root.to_path_buf();
        for parent in parents {
            dir.push(parent);
            match std::fs::symlink_metadata(&dir) {
                Ok(meta) => {
                    anyhow::ensure!(!meta.file_type().is_symlink(), "Refusing to traverse symbolic link {}", dir.display());
                    anyhow::ensure!(meta.is_dir(), "{} is not a directory", dir.display());
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::create_dir(&dir)?;
                }
                Err(error) => return Err(error.into()),
            }
        }
        if let Ok(meta) = std::fs::symlink_metadata(target) {
            anyhow::ensure!(!meta.file_type().is_symlink(), "Refusing to write through symbolic link {}", target.display());
        }
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true);
        if create_new {
            opts.create_new(true);
        } else {
            // Do not truncate before `final_path` confirms confinement inside `root`.
            opts.create(base_mtime_ms.is_none());
        }
        let mut file = match opts.open(target) {
            Ok(file) => file,
            Err(error) if create_new && error.kind() == std::io::ErrorKind::AlreadyExists => {
                anyhow::bail!("A file with that name already exists.");
            }
            Err(error) if base_mtime_ms.is_some() && error.kind() == std::io::ErrorKind::NotFound => {
                anyhow::bail!(CHANGED_SINCE_READ);
            }
            Err(error) => return Err(error.into()),
        };
        let actual = crate::win::fs::final_path(&file)?;
        let actual = crate::paths::simplified(&actual);
        anyhow::ensure!(
            actual.starts_with(crate::paths::simplified(root)),
            "Write target escaped workspace root"
        );
        let meta = file.metadata()?;
        anyhow::ensure!(base_mtime_ms.is_none_or(|base| base == mtime_ms(&meta)), CHANGED_SINCE_READ);
        if !create_new {
            file.set_len(0)?;
        }
        file.write_all(bytes)?;
        Ok(mtime_ms(&file.metadata()?))
    }
}

/// Ensure a user-chosen export/save destination is not inside `$TERMINALX_HOME`
/// and is opened without following a symlink at the leaf (`O_NOFOLLOW`).
pub fn open_export_destination(to: &Path) -> Result<std::fs::File> {
    anyhow::ensure!(to.is_absolute(), "The download location must be an absolute path");
    anyhow::ensure!(!to.is_dir(), "{} is a folder", to.display());
    if let Ok(home) = crate::store::root() {
        if let Ok(canonical_home) = home.canonical() {
            let parent_canon = to.parent().and_then(|p| p.canonical().ok());
            if to.starts_with(&canonical_home) || parent_canon.as_ref().is_some_and(|p| p.starts_with(&canonical_home)) {
                anyhow::bail!("Cannot export files into TerminalX's internal data directory");
            }
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(to)?;
        anyhow::ensure!(file.metadata()?.is_file(), "{} is not a regular file", to.display());
        Ok(file)
    }
    #[cfg(not(unix))]
    {
        if let Ok(meta) = std::fs::symlink_metadata(to) {
            anyhow::ensure!(!meta.file_type().is_symlink(), "Refusing to export through symbolic link {}", to.display());
        }
        let file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).open(to)?;
        anyhow::ensure!(file.metadata()?.is_file(), "{} is not a regular file", to.display());
        Ok(file)
    }
}

fn read_prefix(file: &mut std::fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    use std::io::Read;
    let mut read = 0;
    while read < buf.len() {
        match file.read(&mut buf[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(read)
}

fn read_text_from_file(mut file: std::fs::File) -> Result<TextFile> {
    use std::io::Read;
    let meta = file.metadata()?;
    anyhow::ensure!(meta.is_file(), "Not a regular file");
    let size = meta.len();
    let truncated = size > MAX_TEXT;
    let mut head = [0u8; 8192];
    let head_len = read_prefix(&mut file, &mut head)?;
    if head[..head_len].contains(&0) {
        return Ok(TextFile { content: String::new(), mtime_ms: mtime_ms(&meta), size, binary: true, truncated, lossy: false, encoding: None });
    }
    let cap = (size.min(MAX_TEXT) as usize).max(head_len);
    let mut bytes = Vec::with_capacity(cap);
    bytes.extend_from_slice(&head[..head_len]);
    if (bytes.len() as u64) < MAX_TEXT {
        file.by_ref().take(MAX_TEXT - bytes.len() as u64).read_to_end(&mut bytes)?;
    }
    let (content, lossy) = match String::from_utf8(bytes) {
        Ok(text) => (text, false),
        Err(error) => {
            let lossy = !(truncated && error.utf8_error().error_len().is_none());
            (String::from_utf8_lossy(error.as_bytes()).into_owned(), lossy)
        }
    };
    Ok(TextFile { content, mtime_ms: mtime_ms(&meta), size, binary: false, truncated, lossy, encoding: None })
}

/// A file for the editor: whole up to `MAX_EDIT`, and with its own letters when it is not UTF-8. Of a larger one,
/// only the start, as [`read_text_from_file`] reads it.
fn read_to_edit_from_file(mut file: std::fs::File) -> Result<TextFile> {
    use std::io::Read;
    let meta = file.metadata()?;
    anyhow::ensure!(meta.is_file(), "Not a regular file");
    if meta.len() > MAX_EDIT {
        return read_text_from_file(file);
    }
    // Check the first 8 KB before allocating up to 50 MB so large binaries return immediately.
    let mut head = [0u8; 8192];
    let head_len = read_prefix(&mut file, &mut head)?;
    let mut read = TextFile { content: String::new(), mtime_ms: mtime_ms(&meta), size: meta.len(), binary: false, truncated: false, lossy: false, encoding: None };
    if head[..head_len].contains(&0) && !crate::text_encoding::is_utf16(&head[..head_len]) {
        read.binary = true;
        return Ok(read);
    }
    let cap = (meta.len() as usize).max(head_len);
    let mut bytes = Vec::with_capacity(cap);
    bytes.extend_from_slice(&head[..head_len]);
    let remaining = (MAX_EDIT + 1).saturating_sub(bytes.len() as u64);
    if remaining > 0 {
        file.by_ref().take(remaining).read_to_end(&mut bytes)?;
    }
    // It grew while it was read. What follows is unknown, so cap to MAX_TEXT like the >MAX_EDIT path.
    if bytes.len() as u64 > MAX_EDIT {
        read.truncated = true;
        bytes.truncate(MAX_TEXT as usize);
    }
    match String::from_utf8(bytes) {
        Ok(text) => read.content = text,
        Err(error) => match (!read.truncated).then(|| crate::text_encoding::decode(error.as_bytes())).flatten() {
            Some(decoded) => (read.content, read.encoding) = (decoded.text, Some(decoded.encoding)),
            // Zeros and a mark, but no whole UTF-16 text.
            None if crate::text_encoding::is_utf16(error.as_bytes()) => read.binary = true,
            None => {
                let lossy = !(read.truncated && error.utf8_error().error_len().is_none());
                (read.content, read.lossy) = (String::from_utf8_lossy(error.as_bytes()).into_owned(), lossy);
            }
        },
    }
    Ok(read)
}

fn read_whole_text_from_file(mut file: std::fs::File) -> Result<String> {
    use std::io::Read;
    let meta = file.metadata()?;
    anyhow::ensure!(meta.is_file(), "Not a regular file");
    let size = meta.len();
    anyhow::ensure!(
        size <= MAX_WHOLE_TEXT,
        "This file is too large to copy ({} MB); the limit is {} MB.",
        size / (1024 * 1024),
        MAX_WHOLE_TEXT / (1024 * 1024)
    );
    let mut bytes = Vec::new();
    file.by_ref().take(MAX_WHOLE_TEXT + 1).read_to_end(&mut bytes)?;
    anyhow::ensure!(
        bytes.len() as u64 <= MAX_WHOLE_TEXT,
        "This file is too large to copy; the limit is {} MB.",
        MAX_WHOLE_TEXT / (1024 * 1024)
    );
    anyhow::ensure!(!bytes.iter().take(8192).any(|&b| b == 0), "This file is binary; it cannot be copied as text.");
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub fn list_dir_confined(root: &Path, rel: &str) -> Result<Vec<DirEntry>> {
    let canonical = require_root_in(root, &allowed_read_roots())?;
    list_dir(&canonical, rel)
}

pub fn list_all_confined(root: &Path, limit: usize) -> Result<FileList> {
    let canonical = require_root_in(root, &allowed_read_roots())?;
    list_all(&canonical, limit)
}

pub fn search_confined(root: &Path, query: &str, limit: usize, include_ignored: bool) -> Result<Vec<FileHit>> {
    let canonical = require_root_in(root, &allowed_read_roots())?;
    search(&canonical, query, limit, include_ignored)
}

pub fn count_confined(root: &Path, include_ignored: bool) -> Result<FileCount> {
    let canonical = require_root_in(root, &allowed_read_roots())?;
    Ok(count(&canonical, include_ignored))
}

#[cfg(test)]
pub fn read_text_confined_in(path: &Path, allowed_roots: &[PathBuf]) -> Result<TextFile> {
    let (_, file) = open_confined_read_in(path, allowed_roots, true, true)?;
    read_text_from_file(file)
}

pub fn read_text_confined(path: &Path, allow_link_grants: bool) -> Result<TextFile> {
    let (_, file) = open_confined_read_with_links(path, &allowed_read_roots(), true, allow_link_grants, true)?;
    read_text_from_file(file)
}

pub fn read_to_edit_confined(path: &Path, allow_link_grants: bool) -> Result<TextFile> {
    let (_, file) = open_confined_read_with_links(path, &allowed_read_roots(), true, allow_link_grants, true)?;
    read_to_edit_from_file(file)
}

pub fn read_whole_text_confined(path: &Path, allow_link_grants: bool) -> Result<String> {
    let (_, file) = open_confined_read_with_links(path, &allowed_read_roots(), true, allow_link_grants, true)?;
    read_whole_text_from_file(file)
}

/// What a save answers when the file is not the one the editor read. `localFileSource` in
/// `src/lib/workspaceFiles.ts` recognises this text and shows the conflict: change both together.
const CHANGED_SINCE_READ: &str = "The file changed on disk since it was read, so it was not saved.";

/// One save, or one file of a replacement, at a time per canonical file path in this process:
/// two views of the same file, or two windows, must not race while unrelated files save in parallel.
fn save_lock_for(path: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, std::sync::Weak<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = guard.get(path).and_then(std::sync::Weak::upgrade) {
        return existing;
    }
    if guard.len() >= 64 {
        guard.retain(|_, weak| weak.strong_count() > 0);
    }
    let lock = Arc::new(Mutex::new(()));
    guard.insert(path.to_path_buf(), Arc::downgrade(&lock));
    lock
}

/// Validate that a file stream is valid UTF-8 and no larger than `limit` without allocating a full-file buffer.
/// Returns `(valid_utf8, exceeded_limit)`.
fn stream_valid_utf8(file: &mut std::fs::File, limit: u64) -> std::io::Result<(bool, bool)> {
    use std::io::Read;
    let mut buf = [0u8; 64 * 1024];
    let mut carry = 0usize;
    let mut total = 0u64;
    loop {
        let n = match file.read(&mut buf[carry..]) {
            Ok(0) => return Ok((carry == 0, false)),
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        total += n as u64;
        if total > limit {
            return Ok((false, true));
        }
        let len = carry + n;
        match std::str::from_utf8(&buf[..len]) {
            Ok(_) => carry = 0,
            Err(err) => match err.error_len() {
                Some(_) => return Ok((false, false)),
                None => {
                    let valid_up_to = err.valid_up_to();
                    carry = len - valid_up_to;
                    buf.copy_within(valid_up_to..len, 0);
                }
            },
        }
    }
}

/// Refuse to replace a file an editor cannot have read whole: one that changed (or went away) since
/// `base_mtime_ms`, one larger than `MAX_EDIT`, or one that is neither UTF-8 nor in the `encoding`
/// it was read in, whose text in the editor already lost characters. Returns the observed mtime when
/// the file existed so the subsequent write can verify nothing replaced it in between.
fn ensure_replaceable(root: &Path, target: &Path, base_mtime_ms: Option<u64>, encoding: Option<&str>) -> Result<Option<u64>> {
    use std::io::Read;
    let mut file = match crate::workspace_file::open(root, target) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            anyhow::ensure!(base_mtime_ms.is_none(), CHANGED_SINCE_READ);
            return Ok(None);
        }
        Err(error) => return Err(error.into()),
    };
    let meta = file.metadata()?;
    anyhow::ensure!(meta.is_file(), "Write target is not a regular file");
    let observed = mtime_ms(&meta);
    anyhow::ensure!(base_mtime_ms.is_none_or(|base| base == observed), CHANGED_SINCE_READ);
    anyhow::ensure!(
        meta.len() <= MAX_EDIT,
        "This file is too large to save here (limit is {} MB), so it was not saved.",
        MAX_EDIT / (1024 * 1024)
    );
    if encoding.is_none() {
        let (valid_utf8, exceeded) = stream_valid_utf8(&mut file, MAX_EDIT)?;
        anyhow::ensure!(
            !exceeded,
            "This file is too large to save here (limit is {} MB), so it was not saved.",
            MAX_EDIT / (1024 * 1024)
        );
        anyhow::ensure!(
            valid_utf8,
            "This file is not UTF-8 text. Saving it here would damage its special characters, so it was not saved."
        );
        return Ok(Some(observed));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.by_ref().take(MAX_EDIT + 1).read_to_end(&mut bytes)?;
    anyhow::ensure!(
        bytes.len() as u64 <= MAX_EDIT,
        "This file is too large to save here (limit is {} MB), so it was not saved.",
        MAX_EDIT / (1024 * 1024)
    );
    // UTF-8 may replace another encoding, but only one that could be read.
    let known = |name: &str| if name == crate::text_encoding::UTF_8 { crate::text_encoding::decode(&bytes).is_some() } else { crate::text_encoding::holds(&bytes, name) };
    anyhow::ensure!(
        !is_lossy(&bytes, false) || encoding.is_some_and(known),
        "This file is not UTF-8 text. Saving it here would damage its special characters, so it was not saved."
    );
    Ok(Some(observed))
}

/// Save an editor's text. `base_mtime_ms` is the version it was read at; without one, the current version is replaced.
/// `encoding` is the one it was read in, and none for UTF-8.
fn save_text_confined_in(path: &Path, content: &str, base_mtime_ms: Option<u64>, encoding: Option<&str>, allowed_roots: &[PathBuf]) -> Result<u64> {
    anyhow::ensure!(crate::media_types::media_type(path).is_none(), "Media files are read-only in the file pane");
    let (root, target) = resolve_write_target_in(path, allowed_roots)?;
    let encoded = encoding.map(|name| crate::text_encoding::encode(content, name)).transpose()?;
    let lock = save_lock_for(&target);
    let _turn = lock.lock().unwrap_or_else(|e| e.into_inner());
    let observed = ensure_replaceable(&root, &target, base_mtime_ms, encoding)?;
    write_version_in_root(&root, &target, encoded.as_deref().unwrap_or(content.as_bytes()), false, base_mtime_ms.or(observed))
}

#[cfg(test)]
pub fn write_text_confined_in(path: &Path, content: &str, allowed_roots: &[PathBuf]) -> Result<u64> {
    save_text_confined_in(path, content, None, None, allowed_roots)
}

pub fn write_text_confined(path: &Path, content: &str, base_mtime_ms: Option<u64>, encoding: Option<&str>) -> Result<u64> {
    save_text_confined_in(path, content, base_mtime_ms, encoding, &registered_workspace_roots())
}

pub fn create_text_confined_in(path: &Path, content: &str, allowed_roots: &[PathBuf]) -> Result<u64> {
    anyhow::ensure!(crate::media_types::media_type(path).is_none(), "Media files are read-only in the file pane");
    let (root, target) = resolve_write_target_in(path, allowed_roots)?;
    write_bytes_in_root(&root, &target, content.as_bytes(), true)
}

/// `encoding` as for a save: a file that is brought back keeps the one it had.
pub fn create_text_confined(path: &Path, content: &str, encoding: Option<&str>) -> Result<u64> {
    let Some(name) = encoding else { return create_text_confined_in(path, content, &registered_workspace_roots()) };
    anyhow::ensure!(crate::media_types::media_type(path).is_none(), "Media files are read-only in the file pane");
    let bytes = crate::text_encoding::encode(content, name)?;
    let (root, target) = resolve_write_target_in(path, &registered_workspace_roots())?;
    write_bytes_in_root(&root, &target, &bytes, true)
}

pub fn stat_mtime_confined(path: &Path, allow_link_grants: bool) -> Option<u64> {
    let (_, file) = open_confined_read_with_links(path, &allowed_read_roots(), true, allow_link_grants, true).ok()?;
    file.metadata().ok().map(|m| mtime_ms(&m))
}

pub fn inspect_local_path_confined(base: &Path, requested: &Path) -> Result<LocalPathInfo> {
    let roots = allowed_read_roots();
    let canonical_base = require_root_in(base, &roots)?;
    inspect_local_path_in_roots(&canonical_base, requested, &roots)
}

pub fn export_file_confined_in(to: &Path, from: Option<&Path>, content: Option<&str>, allowed_roots: &[PathBuf]) -> Result<u64> {
    use std::io::Write;
    match (from, content) {
        (Some(from), None) => {
            let (canonical_from, mut src) = open_confined_read_in(from, allowed_roots, true, false)?;
            if let Ok(canonical_to) = to.canonical() {
                if canonical_from == canonical_to {
                    return Ok(src.metadata()?.len());
                }
            }
            let mut dst = open_export_destination(to)?;
            Ok(std::io::copy(&mut src, &mut dst)?)
        }
        (None, Some(content)) => {
            let mut dst = open_export_destination(to)?;
            dst.write_all(content.as_bytes())?;
            Ok(content.len() as u64)
        }
        _ => anyhow::bail!("Download needs either a file or its contents"),
    }
}

pub fn export_file_confined(to: &Path, from: Option<&Path>, content: Option<&str>) -> Result<u64> {
    export_file_confined_in(to, from, content, &allowed_read_roots())
}

#[allow(clippy::too_many_arguments)]
pub fn search_text_confined(
    root: &Path,
    query: &str,
    regex: bool,
    case_sensitive: bool,
    whole_word: bool,
    limit: usize,
    replacement: Option<&str>,
) -> Result<TextSearch> {
    let canonical = require_root_in(root, &allowed_read_roots())?;
    search_text(&canonical, query, regex, case_sensitive, whole_word, limit, replacement)
}

#[allow(clippy::too_many_arguments)]
pub fn replace_text_confined(
    root: &Path,
    query: &str,
    replacement: &str,
    regex: bool,
    case_sensitive: bool,
    whole_word: bool,
    targets: Option<Vec<ReplaceTarget>>,
    skip: &[String],
) -> Result<ReplaceReport> {
    let canonical = require_root_in(root, &registered_workspace_roots())?;
    replace_text(&canonical, query, replacement, regex, case_sensitive, whole_word, targets, skip)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextHit {
    pub path: String,
    pub line: u32,
    /// Character column of the first match on the line.
    pub col: u32,
    pub text: String,
    /// Every match on the line as `[start, end)` character offsets into `text`.
    pub matches: Vec<(u32, u32)>,
    /// What each match becomes when a replacement was asked for, in the same order.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replacements: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSearch {
    pub hits: Vec<TextHit>,
    pub files: usize,
    pub capped: bool,
}

/// Files a replacement should touch: a path, and the 1-based lines to change
/// in it, or every line when `lines` is absent.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceTarget {
    pub path: String,
    pub lines: Option<Vec<u32>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceReport {
    pub files: usize,
    pub replacements: usize,
}

/// How much of a line to ship back with a hit.
const SHOWN_CHARS: usize = 400;

fn text_pattern(query: &str, regex: bool, case_sensitive: bool, whole_word: bool) -> Result<regex::Regex> {
    let pattern = if regex {
        query.to_string()
    } else if whole_word {
        // A literal needs a boundary only on a side that ends in a word
        // character, so `foo(` still matches the start of `foo(x)`.
        let edge = |c: Option<char>| if c.is_some_and(is_word_char) { r"\b" } else { "" };
        format!("{}{}{}", edge(query.chars().next()), regex::escape(query), edge(query.chars().last()))
    } else {
        regex::escape(query)
    };
    Ok(regex::RegexBuilder::new(&pattern).case_insensitive(!case_sensitive).build()?)
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Whether `line[start..end]` stands as a whole word: neither edge cuts
/// through a run of word characters, the rule the editor's find uses.
fn whole_word_at(line: &str, start: usize, end: usize) -> bool {
    let cuts = |before: Option<char>, after: Option<char>| before.is_some_and(is_word_char) && after.is_some_and(is_word_char);
    !cuts(line[..start].chars().next_back(), line[start..].chars().next()) && !cuts(line[..end].chars().next_back(), line[end..].chars().next())
}

/// Every regular file under `root` that a text search should read: the
/// `.gitignore`d, the hidden, and the build trees are left out.
fn text_files(root: &Path) -> impl Iterator<Item = ignore::DirEntry> {
    ignore::WalkBuilder::new(root)
        .hidden(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !(name == ".git" || name == "node_modules" || name == "target" || name == ".raccoon")
        })
        .build()
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
}

fn rel_of(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default()
}

/// The bytes of a file worth searching: small enough, and not binary.
fn searchable_bytes_from_file(file: std::fs::File) -> Option<Vec<u8>> {
    use std::io::Read;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_TEXT {
        return None;
    }
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_TEXT as usize));
    file.take(MAX_TEXT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() > MAX_TEXT as usize || bytes.iter().take(8192).any(|&b| b == 0) {
        return None;
    }
    Some(bytes)
}

fn searchable_bytes(path: &Path) -> Option<Vec<u8>> {
    searchable_bytes_from_file(std::fs::File::open(path).ok()?)
}

/// Replacement templates are written the way editors expect them: `$1`, `$&`
/// for the whole match, `$<name>`, and `$$` for a dollar sign. The regex
/// crate reads `$1abc` as a group called `1abc` and knows no `$&`, so those
/// forms are rewritten into its braced syntax before expansion.
fn normalize_replacement(template: &str) -> String {
    let mut out = String::with_capacity(template.len() + 8);
    let mut chars = template.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        match chars.peek().copied() {
            Some('$') => {
                chars.next();
                out.push_str("$$");
            }
            Some('&') => {
                chars.next();
                out.push_str("${0}");
            }
            Some('<') => {
                chars.next();
                let mut name = String::new();
                let mut closed = false;
                for n in chars.by_ref() {
                    if n == '>' {
                        closed = true;
                        break;
                    }
                    name.push(n);
                }
                if closed && !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                    out.push_str(&format!("${{{name}}}"));
                } else {
                    out.push_str("$$<");
                    out.push_str(&name);
                    if closed {
                        out.push('>');
                    }
                }
            }
            Some(d) if d.is_ascii_digit() => {
                let mut digits = String::new();
                while let Some(&n) = chars.peek() {
                    if n.is_ascii_digit() {
                        digits.push(n);
                        chars.next();
                    } else {
                        break;
                    }
                }
                out.push_str(&format!("${{{digits}}}"));
            }
            _ => out.push_str("$$"),
        }
    }
    out
}

/// A compiled query plus how each match is rewritten, shared by the search
/// preview and the replacement itself so what is shown is what is written.
struct Rewriter {
    re: regex::Regex,
    template: Option<String>,
    regex: bool,
    /// A regex's matches are checked for word edges one by one; a literal
    /// carries its boundaries in the pattern.
    word_filter: bool,
}

impl Rewriter {
    fn new(query: &str, replacement: Option<&str>, regex: bool, case_sensitive: bool, whole_word: bool) -> Result<Self> {
        let re = text_pattern(query, regex, case_sensitive, whole_word)?;
        let template = replacement.map(|r| if regex { normalize_replacement(r) } else { r.to_string() });
        Ok(Self { re, template, regex, word_filter: regex && whole_word })
    }

    /// The matches in a line that count, in order.
    fn captures<'a>(&'a self, line: &'a str) -> impl Iterator<Item = regex::Captures<'a>> + 'a {
        self.re.captures_iter(line).filter(move |caps| {
            let m = caps.get(0).expect("group 0");
            !self.word_filter || (!m.is_empty() && whole_word_at(line, m.start(), m.end()))
        })
    }

    /// What one match turns into.
    fn expand(&self, caps: &regex::Captures) -> String {
        let template = self.template.as_deref().unwrap_or_default();
        if !self.regex {
            return template.to_string();
        }
        let mut out = String::new();
        caps.expand(template, &mut out);
        out
    }

    /// A line with every match rewritten, and how many there were.
    fn rewrite_line(&self, line: &str) -> (String, usize) {
        let mut out = String::with_capacity(line.len());
        let mut last = 0;
        let mut n = 0;
        for caps in self.captures(line) {
            let m = caps.get(0).expect("group 0");
            out.push_str(&line[last..m.start()]);
            out.push_str(&self.expand(&caps));
            last = m.end();
            n += 1;
        }
        out.push_str(&line[last..]);
        (out, n)
    }
}

/// Grep the tree: literal or regex, case-sensitive or not, whole words or
/// not, binary files skipped, capped by hit count so a broad query returns
/// promptly. With a replacement, each hit also carries what its matches
/// would become.
#[allow(clippy::too_many_arguments)]
pub fn search_text(root: &Path, query: &str, regex: bool, case_sensitive: bool, whole_word: bool, limit: usize, replacement: Option<&str>) -> Result<TextSearch> {
    let never = std::sync::atomic::AtomicBool::new(false);
    Ok(search_text_under(root, root, query, regex, case_sensitive, whole_word, limit, replacement, &never)?.0)
}

/// [`search_text`] over the tree at `base` (inside `root`, which hit paths
/// are relative to), stopping between files once `cancel` is set. The flag
/// says whether it stopped early.
#[allow(clippy::too_many_arguments)]
pub fn search_text_under(
    root: &Path,
    base: &Path,
    query: &str,
    regex: bool,
    case_sensitive: bool,
    whole_word: bool,
    limit: usize,
    replacement: Option<&str>,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<(TextSearch, bool)> {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;

    if query.is_empty() {
        return Ok((TextSearch { hits: vec![], files: 0, capped: false }, false));
    }
    let rw = Rewriter::new(query, replacement, regex, case_sensitive, whole_word)?;
    let preview = replacement.is_some();
    let hit_count = AtomicUsize::new(0);
    let capped = AtomicBool::new(false);
    let cancelled = AtomicBool::new(false);
    let results: Mutex<Vec<(String, Vec<TextHit>)>> = Mutex::new(Vec::new());

    let mut builder = ignore::WalkBuilder::new(base);
    builder
        .hidden(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !(name == ".git" || name == "node_modules" || name == "target" || name == ".raccoon")
        });
    let threads = std::thread::available_parallelism().map(|n| n.get().clamp(2, 8)).unwrap_or(4);
    builder.threads(threads);

    builder.build_parallel().run(|| {
        let rw = &rw;
        let results = &results;
        let hit_count = &hit_count;
        let capped = &capped;
        let cancelled = &cancelled;
        Box::new(move |entry| {
            if cancel.load(Ordering::Relaxed) {
                cancelled.store(true, Ordering::Relaxed);
                return ignore::WalkState::Quit;
            }
            if capped.load(Ordering::Relaxed) {
                return ignore::WalkState::Quit;
            }
            let Ok(entry) = entry else {
                return ignore::WalkState::Continue;
            };
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                return ignore::WalkState::Continue;
            }
            let Some(bytes) = searchable_bytes(entry.path()) else {
                return ignore::WalkState::Continue;
            };
            let text = String::from_utf8_lossy(&bytes);
            // Whole-file SIMD/literal prefilter skips non-matching files without
            // splitting lines or running per-line capture allocations.
            if !rw.re.is_match(&text) {
                return ignore::WalkState::Continue;
            }
            let rel = rel_of(root, entry.path());
            let mut file_hits = Vec::new();
            for (i, line) in text.lines().enumerate() {
                if cancel.load(Ordering::Relaxed) {
                    cancelled.store(true, Ordering::Relaxed);
                    return ignore::WalkState::Quit;
                }
                let Some(hit) = line_hit(rw, &rel, i as u32 + 1, line, preview) else {
                    continue;
                };
                let prev = hit_count.fetch_add(1, Ordering::Relaxed);
                if prev >= limit {
                    capped.store(true, Ordering::Relaxed);
                    break;
                }
                file_hits.push(hit);
                if prev + 1 >= limit {
                    capped.store(true, Ordering::Relaxed);
                    break;
                }
            }
            if !file_hits.is_empty() {
                results.lock().unwrap_or_else(|e| e.into_inner()).push((rel, file_hits));
            }
            if capped.load(Ordering::Relaxed) {
                ignore::WalkState::Quit
            } else {
                ignore::WalkState::Continue
            }
        })
    });

    let mut per_file = results.into_inner().unwrap_or_else(|e| e.into_inner());
    per_file.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hits = Vec::with_capacity(limit.min(per_file.iter().map(|(_, v)| v.len()).sum()));
    let mut files = 0usize;
    for (_, file_hits) in per_file {
        if hits.len() >= limit {
            break;
        }
        let take = (limit - hits.len()).min(file_hits.len());
        if take > 0 {
            files += 1;
            hits.extend(file_hits.into_iter().take(take));
        }
    }
    Ok((
        TextSearch {
            hits,
            files,
            capped: capped.load(Ordering::Relaxed),
        },
        cancelled.load(Ordering::Relaxed),
    ))
}

/// One line's matches as character offsets (the editor addresses columns in
/// characters, the regex crate in bytes), with previews when replacing.
fn line_hit(rw: &Rewriter, rel: &str, number: u32, line: &str, preview: bool) -> Option<TextHit> {
    let mut matches = Vec::new();
    let mut replacements = Vec::new();
    // Byte → char offsets, walked forward once since matches come in order.
    let mut byte_at = 0usize;
    let mut chars_at = 0u32;
    let mut advance = |to: usize| {
        chars_at += line[byte_at..to].chars().count() as u32;
        byte_at = to;
        chars_at
    };
    if preview && rw.regex {
        for caps in rw.captures(line) {
            let m = caps.get(0).expect("group 0");
            let start = advance(m.start());
            let end = advance(m.end());
            matches.push((start, end));
            replacements.push(rw.expand(&caps));
        }
    } else {
        let literal_replacement = preview.then(|| rw.template.as_deref().unwrap_or_default());
        for m in rw.re.find_iter(line) {
            if rw.word_filter && (m.is_empty() || !whole_word_at(line, m.start(), m.end())) {
                continue;
            }
            let start = advance(m.start());
            let end = advance(m.end());
            matches.push((start, end));
            if let Some(rep) = literal_replacement {
                replacements.push(rep.to_string());
            }
        }
    }
    if matches.is_empty() {
        return None;
    }
    let shown: String = line.trim_end().chars().take(SHOWN_CHARS).collect();
    Some(TextHit {
        path: rel.to_string(),
        line: number,
        col: matches[0].0,
        text: shown,
        matches,
        replacements: preview.then_some(replacements),
    })
}

/// Rewrite matches on disk. `targets` names the files and lines to touch;
/// when absent every searchable file under `root` is a target, except the
/// paths in `skip` (open buffers the caller updates itself). Files are only
/// written when something changed, and a file that is not valid UTF-8 is
/// left alone rather than written back lossily.
#[allow(clippy::too_many_arguments)]
pub fn replace_text(
    root: &Path,
    query: &str,
    replacement: &str,
    regex: bool,
    case_sensitive: bool,
    whole_word: bool,
    targets: Option<Vec<ReplaceTarget>>,
    skip: &[String],
) -> Result<ReplaceReport> {
    if query.is_empty() {
        return Ok(ReplaceReport { files: 0, replacements: 0 });
    }
    let rw = Rewriter::new(query, Some(replacement), regex, case_sensitive, whole_word)?;
    let root = root.canonical()?;
    let jobs: Vec<(PathBuf, Option<Vec<u32>>)> = match targets {
        Some(targets) => targets
            .into_iter()
            .map(|t| {
                let abs = root.join(&t.path);
                let real = abs.canonical().map_err(|e| anyhow::anyhow!("{}: {e}", t.path))?;
                if !real.starts_with(&root) {
                    anyhow::bail!("{} is outside the project", t.path);
                }
                Ok((real, t.lines))
            })
            .collect::<Result<_>>()?,
        None => text_files(&root).filter(|e| !skip.iter().any(|s| s == &rel_of(&root, e.path()))).map(|e| (e.into_path(), None)).collect(),
    };
    let mut report = ReplaceReport { files: 0, replacements: 0 };
    for (path, lines) in jobs {
        let lock = save_lock_for(&path);
        let _turn = lock.lock().unwrap_or_else(|e| e.into_inner());
        let Ok(file) = crate::workspace_file::open(&root, &path) else { continue };
        let Some(bytes) = searchable_bytes_from_file(file) else { continue };
        let Ok(text) = String::from_utf8(bytes) else { continue };
        let (next, n) = rewrite_text(&rw, &text, lines.as_deref());
        if n == 0 {
            continue;
        }
        write_bytes_in_root(&root, &path, next.as_bytes(), false)?;
        report.files += 1;
        report.replacements += n;
    }
    Ok(report)
}

/// A whole file rewritten line by line so every line ending survives as it
/// was; only the numbered lines change when a filter is given.
fn rewrite_text(rw: &Rewriter, text: &str, lines: Option<&[u32]>) -> (String, usize) {
    let mut out = String::with_capacity(text.len());
    let mut total = 0;
    for (i, raw) in text.split_inclusive('\n').enumerate() {
        let number = i as u32 + 1;
        if lines.is_some_and(|l| !l.contains(&number)) {
            out.push_str(raw);
            continue;
        }
        let body = raw.strip_suffix('\n').unwrap_or(raw);
        let (body, ending) = match body.strip_suffix('\r') {
            Some(b) => (b, &raw[b.len()..]),
            None => (body, &raw[body.len()..]),
        };
        let (rewritten, n) = rw.rewrite_line(body);
        out.push_str(&rewritten);
        out.push_str(ending);
        total += n;
    }
    (out, total)
}

#[cfg(test)]
mod tree_tests {
    use crate::paths::Canonical;
    use super::*;

    /// The All files filter sees what the tree shows: hidden files and
    /// folders such as node_modules unless .gitignore leaves them out.
    #[test]
    fn the_filter_list_follows_the_trees_rules_and_says_when_it_was_cut() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        for path in [".github/workflows/ci.yml", ".env.example", "node_modules/pkg/index.js", "src/main.rs", "build/out.bin", ".git/HEAD", ".raccoon/x", ".DS_Store"] {
            std::fs::create_dir_all(p.join(path).parent().unwrap()).unwrap();
            std::fs::write(p.join(path), "x").unwrap();
        }
        std::fs::write(p.join(".gitignore"), "build/\n").unwrap();
        let mut all = list_all(p, 100).unwrap();
        all.paths.sort();
        assert_eq!(all.paths, [".env.example", ".github/workflows/ci.yml", ".gitignore", "node_modules/pkg/index.js", "src/main.rs"]);
        assert!(!all.truncated);
        let cut = list_all(p, 2).unwrap();
        assert_eq!(cut.paths.len(), 2);
        assert!(cut.truncated, "a capped list says so");
        assert!(!list_all(p, 5).unwrap().truncated, "exactly the limit is complete");
    }

    #[test]
    fn lists_reads_writes_and_greps() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        std::fs::create_dir_all(p.join("src")).unwrap();
        std::fs::create_dir_all(p.join(".git")).unwrap();
        std::fs::write(p.join("src/a.ts"), "const x = 1;\nfindMe();\n").unwrap();
        std::fs::write(p.join("b.md"), "# find me\n").unwrap();
        std::fs::write(p.join(".gitignore"), "ignored.txt\n").unwrap();
        std::fs::write(p.join("ignored.txt"), "findme\n").unwrap();
        let top = list_dir(p, "").unwrap();
        let names: Vec<_> = top.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["src", ".gitignore", "b.md"]);
        let sub = list_dir(p, "src").unwrap();
        assert_eq!(sub[0].path, "src/a.ts");
        let t = read_text(&p.join("src/a.ts")).unwrap();
        assert!(!t.binary && t.content.contains("findMe"));
        let m = write_text(&p.join("src/new.ts"), "hi").unwrap();
        assert!(m > 0);
        assert_eq!(stat_mtime(&p.join("src/new.ts")), Some(m));
        let s = search_text(p, "find", false, false, false, 100, None).unwrap();
        assert_eq!(s.hits.len(), 2);
        assert!(s.hits.iter().all(|h| h.path != "ignored.txt"));
        let s = search_text(p, "find", false, true, false, 1, None).unwrap();
        assert!(s.capped && s.hits.len() == 1);
        let s = search_text(p, "f.nd.?me", true, false, false, 100, None).unwrap();
        assert_eq!(s.files, 2);
    }

    #[test]
    fn whole_word_skips_partial_hits_in_search_and_replace() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        std::fs::write(p.join("a.rs"), "let id = ids + id_x + Id;\nfoo(id)\n").unwrap();
        let s = search_text(p, "id", false, false, true, 100, None).unwrap();
        let spans: Vec<_> = s.hits.iter().map(|h| (h.line, h.matches.clone())).collect();
        assert_eq!(spans, vec![(1, vec![(4, 6), (22, 24)]), (2, vec![(4, 6)])]);
        let s = search_text(p, "id", false, true, true, 100, None).unwrap();
        assert_eq!(s.hits.iter().map(|h| h.matches.len()).sum::<usize>(), 2);
        // Without the toggle every partial hit is back.
        let s = search_text(p, "id", false, false, false, 100, None).unwrap();
        assert_eq!(s.hits.iter().map(|h| h.matches.len()).sum::<usize>(), 5);
        // A literal edge that is not a word character needs no boundary.
        let s = search_text(p, "foo(", false, false, true, 100, None).unwrap();
        assert_eq!(s.hits.len(), 1);
        // A regex is checked match by match.
        let s = search_text(p, "i.", true, true, true, 100, None).unwrap();
        assert_eq!(s.hits.iter().map(|h| h.matches.len()).sum::<usize>(), 2);
        let r = replace_text(p, "id", "key", false, true, true, None, &[]).unwrap();
        assert_eq!((r.files, r.replacements), (1, 2));
        assert_eq!(std::fs::read_to_string(p.join("a.rs")).unwrap(), "let key = ids + id_x + Id;\nfoo(key)\n");
        let r = replace_text(p, "k.y", "id", true, true, true, None, &[]).unwrap();
        assert_eq!(r.replacements, 2);
    }

    #[test]
    fn link_paths_resolve_inside_workspace_and_reject_outside_targets() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("src")).unwrap();
        std::fs::write(workspace.path().join("src/main.rs"), "fn main() {}\n").unwrap();
        std::fs::write(outside.path().join("report.pdf"), b"%PDF\0binary").unwrap();

        let inside = inspect_local_path(workspace.path(), Path::new("src/main.rs")).unwrap();
        assert_eq!(inside.kind, LocalPathKind::File);
        assert_eq!(inside.root, workspace.path().canonical().unwrap().to_string_lossy());
        assert_eq!(inside.rel, "src/main.rs");
        assert!(inside.text);

        // S-25: out-of-workspace files and directories must never synthesize arbitrary roots.
        let err = inspect_local_path(workspace.path(), &outside.path().join("report.pdf")).unwrap_err();
        assert!(err.to_string().contains("outside"), "{err}");
        assert!(inspect_local_path(workspace.path(), outside.path()).is_err());
        assert!(inspect_local_path(workspace.path(), Path::new("../outside")).is_err());

        // An explicitly registered extra root (e.g. attachments) resolves under that root.
        let allowed_extra = vec![outside.path().canonical().unwrap()];
        let external = inspect_local_path_in_roots(workspace.path(), &outside.path().join("report.pdf"), &allowed_extra).unwrap();
        assert_eq!(external.root, outside.path().canonical().unwrap().to_string_lossy());
        assert_eq!(external.rel, "report.pdf");
        assert!(!external.text);

        assert!(inspect_local_path(workspace.path(), Path::new("missing.txt")).unwrap_err().to_string().contains("unavailable"));

        let mut boundary = vec![b'a'; 8191];
        boundary.extend_from_slice("é".as_bytes());
        std::fs::write(workspace.path().join("boundary.txt"), boundary).unwrap();
        assert!(inspect_local_path(workspace.path(), Path::new("boundary.txt")).unwrap().text);

        std::fs::write(workspace.path().join("invalid.txt"), [b'a', 0xc3, b'(']).unwrap();
        assert!(!inspect_local_path(workspace.path(), Path::new("invalid.txt")).unwrap().text);
        std::fs::write(workspace.path().join("incomplete.txt"), [b'a', 0xc3]).unwrap();
        assert!(!inspect_local_path(workspace.path(), Path::new("incomplete.txt")).unwrap().text);
        assert_eq!(existing_local_path(&workspace.path().join("src/main.rs")).unwrap(), workspace.path().canonical().unwrap().join("src/main.rs"));
        assert!(existing_local_path(&workspace.path().join("not-there")).is_err());
    }

    #[test]
    fn open_local_path_blocks_executables_scripts_bundles_html_svg_inside_and_outside_workspace() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();

        // Safe documents & directories inside and outside workspace are allowed.
        let safe_pdf = workspace.path().join("docs/report.pdf");
        std::fs::create_dir_all(safe_pdf.parent().unwrap()).unwrap();
        std::fs::write(&safe_pdf, b"%PDF-1.7").unwrap();
        assert_eq!(validate_open_local_path(&safe_pdf).unwrap(), safe_pdf.canonical().unwrap());
        assert_eq!(validate_open_local_path(safe_pdf.parent().unwrap()).unwrap(), safe_pdf.parent().unwrap().canonical().unwrap());

        let outside_pdf = outside.path().join("report.pdf");
        std::fs::write(&outside_pdf, b"%PDF-1.7").unwrap();
        assert_eq!(validate_open_local_path(&outside_pdf).unwrap(), outside_pdf.canonical().unwrap());

        // Dangerous executable, script, bundle, shortcut, HTML, and SVG extensions are blocked both inside and outside workspace.
        for dir in [workspace.path(), outside.path()] {
            for name in [
                "payload.command", "run.sh", "script.zsh", "evil.bash", "app.exe",
                "install.bat", "go.cmd", "macro.ps1", "drop.vbs", "setup.msi",
                "disk.dmg", "pkg.pkg", "link.url", "mac.webloc", "launcher.desktop",
                "vector.svg", "page.html", "index.htm", "Payload.APP",
            ] {
                let file = dir.join(name);
                std::fs::write(&file, "content").unwrap();
                let err = validate_open_local_path(&file).unwrap_err();
                assert!(err.to_string().contains("cannot be opened directly"), "{name}: {err}");
            }
        }

        // Nested files inside a `.app` bundle directory are also blocked.
        let bundle_inner = workspace.path().join("Evil.app/Contents/Info.plist");
        std::fs::create_dir_all(bundle_inner.parent().unwrap()).unwrap();
        std::fs::write(&bundle_inner, "plist").unwrap();
        assert!(validate_open_local_path(&bundle_inner).is_err());
        assert!(validate_open_local_path(&workspace.path().join("Evil.app")).is_err());

        // Extensionless Unix executable binary is blocked.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let bin = outside.path().join("runme");
            std::fs::write(&bin, "#!/bin/sh\nid\n").unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(validate_open_local_path(&bin).is_err());
        }
    }

    #[test]
    fn main_window_links_resolve_and_open_outside_workspace_while_keeping_writes_secrets_and_executables_blocked() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let ws_root = workspace.path().canonical().unwrap();
        let outside_root = outside.path().canonical().unwrap();
        let roots = vec![ws_root.clone()];

        let inside_note = workspace.path().join("README.md");
        let outside_video = outside.path().join("TerminalX-Multiplayer.mp4");
        let outside_zip = outside.path().join("TerminalX-Website-Review.zip");
        let outside_note = outside.path().join("notes.md");
        let outside_sibling = outside.path().join("sibling.txt");
        let outside_secret = outside.path().join(".ssh/id_rsa");
        let outside_env = outside.path().join(".env");
        let outside_exec = outside.path().join("payload.command");
        std::fs::create_dir_all(outside_secret.parent().unwrap()).unwrap();
        std::fs::write(&inside_note, "# inside\n").unwrap();
        std::fs::write(&outside_video, [0x00, 0x00, 0x00, 0x18, b'f', b't', b'y', b'p']).unwrap();
        std::fs::write(&outside_zip, [0x50, 0x4b, 0x03, 0x04, 0x00]).unwrap();
        std::fs::write(&outside_note, "# outside\n").unwrap();
        std::fs::write(&outside_sibling, "do not read").unwrap();
        std::fs::write(&outside_secret, "PRIVATE KEY").unwrap();
        std::fs::write(&outside_env, "SECRET=1").unwrap();
        std::fs::write(&outside_exec, "#!/bin/sh\nid\n").unwrap();

        // Inside workspace resolves with outside_workspace = false.
        let inside = inspect_local_path_for_main_in(&ws_root, Path::new("README.md"), &roots).unwrap();
        assert!(!inside.outside_workspace);
        assert_eq!(inside.root, ws_root.to_string_lossy());
        assert_eq!(inside.rel, "README.md");
        assert!(inside.text);

        // Outside files resolve with outside_workspace = true and parent/filename root+rel.
        let video = inspect_local_path_for_main_in(&ws_root, &outside_video, &roots).unwrap();
        assert!(video.outside_workspace);
        assert_eq!(video.kind, LocalPathKind::File);
        assert_eq!(video.root, outside_root.to_string_lossy());
        assert_eq!(video.rel, "TerminalX-Multiplayer.mp4");
        assert!(!video.text);

        let zip = inspect_local_path_for_main_in(&ws_root, &outside_zip, &roots).unwrap();
        assert!(zip.outside_workspace);
        assert_eq!(zip.kind, LocalPathKind::File);
        assert!(!zip.text);

        let note = inspect_local_path_for_main_in(&ws_root, &outside_note, &roots).unwrap();
        assert!(note.outside_workspace);
        assert!(note.text);

        // Relative links from an outside preview base resolve too.
        let rel_from_outside = inspect_local_path_for_main_in(&outside_root, Path::new("notes.md"), &roots).unwrap();
        assert!(rel_from_outside.outside_workspace);
        assert_eq!(rel_from_outside.path, outside_note.canonical().unwrap().to_string_lossy());

        // Absolute links also resolve even with an empty workspace base.
        let empty_base = inspect_local_path_for_main_in(Path::new(""), &outside_zip, &roots).unwrap();
        assert!(empty_base.outside_workspace);
        assert_eq!(empty_base.path, outside_zip.canonical().unwrap().to_string_lossy());

        // Inspecting alone does NOT grant read or media access outside registered roots.
        assert!(open_confined_read_with_links(&outside_note, &roots, true, true, false).is_err());
        assert!(resolve_confined_media_root_with_links(&outside_root, "TerminalX-Multiplayer.mp4", &roots, true, true).is_err());

        // Sensitive credential/secret paths are refused by authorize_local_link_file.
        assert!(authorize_local_link_file(&outside_secret).is_err());
        assert!(authorize_local_link_file(&outside_env).is_err());
        assert!(authorize_local_link_file(&outside_root).is_err());

        // Explicit per-file read authorization grants main-window read/media ONLY for that exact file.
        authorize_local_link_file(&outside_video).unwrap();
        authorize_local_link_file(&outside_note).unwrap();
        assert!(resolve_confined_media_root_with_links(&outside_root, "TerminalX-Multiplayer.mp4", &roots, true, true).is_ok());
        // Non-main-window callers (`allow_link_grants = false`) and export_file stay refused!
        assert!(resolve_confined_media_root_with_links(&outside_root, "TerminalX-Multiplayer.mp4", &roots, true, false).is_err());
        assert!(open_confined_read_with_links(&outside_note, &roots, true, false, false).is_err());
        assert!(open_confined_read_with_links(&outside_note, &roots, true, true, false).is_ok());
        // Sibling file in the same folder stays unreadable, and writes outside workspace stay blocked.
        assert!(open_confined_read_with_links(&outside_sibling, &roots, true, true, false).is_err());
        assert!(write_text_confined_in(&outside_note, "modified", &roots).is_err());

        // Native opener accepts safe outside files and folders, while still blocking executables/scripts/bundles/HTML/SVG.
        assert_eq!(validate_open_local_path(&outside_zip).unwrap(), outside_zip.canonical().unwrap());
        assert_eq!(validate_open_local_path(&outside_video).unwrap(), outside_video.canonical().unwrap());
        assert_eq!(validate_open_local_path(&outside_root).unwrap(), outside_root);
        let exec_err = validate_open_local_path(&outside_exec).unwrap_err();
        assert!(exec_err.to_string().contains("cannot be opened directly"), "{exec_err}");
    }

    #[test]
    fn confined_fs_operations_enforce_roots_and_block_traversal_and_symlinks() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let ws_root = workspace.path().canonical().unwrap();
        let roots = vec![ws_root.clone()];

        let inside_file = workspace.path().join("notes.txt");
        let outside_file = outside.path().join("secret.txt");
        std::fs::write(&inside_file, "inside").unwrap();
        std::fs::write(&outside_file, "secret").unwrap();

        // list_dir rejects parent traversal.
        assert!(list_dir(workspace.path(), "../").is_err());
        assert!(list_dir(workspace.path(), "/etc").is_err());

        // Confined read/write/create allow inside workspace and reject outside.
        assert_eq!(read_text_confined_in(&inside_file, &roots).unwrap().content, "inside");
        assert!(read_text_confined_in(&outside_file, &roots).is_err());
        assert!(write_text_confined_in(&outside_file, "pwn", &roots).is_err());
        assert!(create_text_confined_in(&outside.path().join("new.txt"), "pwn", &roots).is_err());
        write_text_confined_in(&workspace.path().join("sub/created.txt"), "ok", &roots).unwrap();
        assert_eq!(std::fs::read_to_string(workspace.path().join("sub/created.txt")).unwrap(), "ok");
        assert!(create_text_confined_in(&workspace.path().join("sub/created.txt"), "dup", &roots).is_err());

        // Export refuses outside source and refuses writing into TERMINALX_HOME.
        let _home = crate::store::temp_home();
        let dest = outside.path().join("exported.txt");
        assert!(export_file_confined_in(&dest, Some(&outside_file), None, &roots).is_err());
        assert_eq!(export_file_confined_in(&dest, Some(&inside_file), None, &roots).unwrap(), 6);
        let internal_dest = crate::store::root().unwrap().join("settings.json");
        assert!(export_file_confined_in(&internal_dest, None, Some("{}"), &roots).is_err());
        let approvals = crate::store::root().unwrap().join("custom-agent-trust.json");
        assert!(export_file_confined_in(&approvals, None, Some("{}"), &roots).is_err());

        // Media root confinement rejects out-of-workspace roots and `..` escapes.
        let outside_img = outside.path().join("pic.png");
        std::fs::write(&outside_img, "png").unwrap();
        assert!(resolve_confined_media_root_in(outside.path(), "pic.png", &roots, false).is_err());
        assert!(resolve_confined_media_root_in(workspace.path(), "../pic.png", &roots, false).is_err());
        let inside_img = workspace.path().join("pic.png");
        std::fs::write(&inside_img, "png").unwrap();
        assert!(resolve_confined_media_root_in(workspace.path(), "pic.png", &roots, false).is_ok());

        #[cfg(unix)]
        {
            let link = workspace.path().join("escape.txt");
            std::os::unix::fs::symlink(&outside_file, &link).unwrap();
            assert!(read_text_confined_in(&link, &roots).is_err());
            assert!(write_text_confined_in(&link, "pwn", &roots).is_err());
            let dir_link = workspace.path().join("dir_escape");
            std::os::unix::fs::symlink(outside.path(), &dir_link).unwrap();
            assert!(write_text_confined_in(&dir_link.join("evil.txt"), "pwn", &roots).is_err());
            let symlink_dest = outside.path().join("sym_dest.txt");
            std::os::unix::fs::symlink(&outside_file, &symlink_dest).unwrap();
            assert!(export_file_confined_in(&symlink_dest, None, Some("overwrite"), &roots).is_err());
            assert_eq!(std::fs::read_to_string(&outside_file).unwrap(), "secret");

            // Dangling symlink pointing outside the workspace must be refused by both
            // write_text_confined_in and create_text_confined_in without creating the outside target.
            let outside_missing = outside.path().join("dangling_created.txt");
            let dangling_link = workspace.path().join("dangling.txt");
            std::os::unix::fs::symlink(&outside_missing, &dangling_link).unwrap();
            assert!(write_text_confined_in(&dangling_link, "pwn", &roots).is_err());
            assert!(create_text_confined_in(&dangling_link, "pwn", &roots).is_err());
            assert!(!outside_missing.exists(), "dangling symlink write must not create outside target");

            // Dangling directory symlink must also be refused for nested writes.
            let outside_missing_dir = outside.path().join("missing_dir");
            let dangling_dir = workspace.path().join("dangling_dir");
            std::os::unix::fs::symlink(&outside_missing_dir, &dangling_dir).unwrap();
            assert!(write_text_confined_in(&dangling_dir.join("child.txt"), "pwn", &roots).is_err());
            assert!(create_text_confined_in(&dangling_dir.join("child.txt"), "pwn", &roots).is_err());
            assert!(!outside_missing_dir.exists(), "dangling dir symlink must not create outside dir");
        }
    }

    #[test]
    fn a_save_refuses_a_version_the_editor_never_read() {
        let workspace = tempfile::tempdir().unwrap();
        let roots = vec![workspace.path().canonical().unwrap()];
        let path = workspace.path().join("notes.txt");
        std::fs::write(&path, "read").unwrap();
        let base = read_text_confined_in(&path, &roots).unwrap().mtime_ms;

        // Someone else writes it, a second later.
        std::fs::write(&path, "theirs").unwrap();
        let later = std::time::UNIX_EPOCH + std::time::Duration::from_millis(base + 1000);
        std::fs::OpenOptions::new().write(true).open(&path).unwrap().set_modified(later).unwrap();
        let error = save_text_confined_in(&path, "mine", Some(base), None, &roots).unwrap_err();
        // The window knows the refusal by these words.
        assert!(error.to_string().contains("changed on disk since it was read"), "{error}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "theirs");

        // Changed after the first look: the write itself still finds out, before it empties the file.
        let (root, target) = resolve_write_target_in(&path, &roots).unwrap();
        assert_eq!(write_version_in_root(&root, &target, b"mine", false, Some(base)).unwrap_err().to_string(), CHANGED_SINCE_READ);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "theirs");

        // On the version that is there, the save goes through, and the next one follows from its answer.
        let saved = save_text_confined_in(&path, "mine", Some(base + 1000), None, &roots).unwrap();
        assert_eq!(stat_mtime(&path), Some(saved));
        save_text_confined_in(&path, "mine again", Some(saved), None, &roots).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "mine again");

        // Deleted meanwhile: not brought back without asking.
        std::fs::remove_file(&path).unwrap();
        assert_eq!(save_text_confined_in(&path, "mine", Some(saved), None, &roots).unwrap_err().to_string(), CHANGED_SINCE_READ);
        assert_eq!(write_version_in_root(&root, &target, b"mine", false, Some(saved)).unwrap_err().to_string(), CHANGED_SINCE_READ);
        assert!(!path.exists());
    }

    #[test]
    fn a_file_that_is_not_utf8_is_reported_and_never_replaced() {
        let workspace = tempfile::tempdir().unwrap();
        let roots = vec![workspace.path().canonical().unwrap()];
        let latin = workspace.path().join("latin.txt");
        std::fs::write(&latin, [0x63, 0x61, 0x66, 0xe9]).unwrap();
        let read = read_text_confined_in(&latin, &roots).unwrap();
        assert!(read.lossy && !read.binary && !read.truncated);
        for base in [Some(read.mtime_ms), None] {
            assert!(save_text_confined_in(&latin, &read.content, base, None, &roots).unwrap_err().to_string().contains("not UTF-8"));
        }
        assert_eq!(std::fs::read(&latin).unwrap(), [0x63, 0x61, 0x66, 0xe9]);

        // UTF-8 with a replacement character of its own is ordinary text.
        let utf8 = workspace.path().join("utf8.txt");
        std::fs::write(&utf8, "caf\u{e9} \u{fffd}").unwrap();
        assert!(!read_text_confined_in(&utf8, &roots).unwrap().lossy);

        // A character that only the 4 MB cut splits does not make the file unreadable text.
        let big = workspace.path().join("big.txt");
        std::fs::write(&big, format!("{}\u{e9} and more", "a".repeat(MAX_TEXT as usize - 1))).unwrap();
        let read = read_text_confined_in(&big, &roots).unwrap();
        assert!(read.truncated && !read.lossy);
    }

    /// As the editor reads a file, by its path.
    fn to_edit(path: &Path) -> TextFile {
        read_to_edit_from_file(std::fs::File::open(path).unwrap()).unwrap()
    }

    #[test]
    fn a_file_in_another_encoding_is_edited_and_keeps_it() {
        let workspace = tempfile::tempdir().unwrap();
        let roots = vec![workspace.path().canonical().unwrap()];
        let path = workspace.path().join("customers.csv");
        let before = b"name;note\r\nJos\xE9;prefers caf\xE9\r\nAnna;tea\r\n";
        std::fs::write(&path, before).unwrap();
        let read = to_edit(&path);
        assert_eq!((read.lossy, read.binary, read.encoding), (false, false, Some("windows-1252")));
        assert!(read.content.contains("José;prefers café"));

        // Saved with nothing typed, it is the same file; with a line changed, only that line is.
        let saved = save_text_confined_in(&path, &read.content, Some(read.mtime_ms), read.encoding, &roots).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let edited = read.content.replace("tea", "crème");
        save_text_confined_in(&path, &edited, Some(saved), read.encoding, &roots).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"name;note\r\nJos\xE9;prefers caf\xE9\r\nAnna;cr\xE8me\r\n");

        // A character without a place in it changes nothing on the disk; asked for UTF-8, the file is.
        let now = std::fs::read(&path).unwrap();
        let wide = edited.replace("crème", "日本");
        let error = save_text_confined_in(&path, &wide, None, read.encoding, &roots).unwrap_err().to_string();
        assert!(error.contains("“日” cannot be written in this file's encoding"), "{error}");
        // Nor is it written in an encoding the file is not in, or in none.
        for wrong in [Some("UTF-16LE"), None] {
            assert!(save_text_confined_in(&path, &wide, None, wrong, &roots).is_err());
        }
        assert_eq!(std::fs::read(&path).unwrap(), now);
        save_text_confined_in(&path, &wide, None, Some(crate::text_encoding::UTF_8), &roots).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), wide);
        assert_eq!(to_edit(&path).encoding, None);

        // UTF-8 with a broken byte is nobody's other encoding: it is shown, and not written over, in UTF-8 either.
        let damaged = b"Jos\xC3\xA9;caf\xC3\xA9\nBj\xF6rn\n";
        std::fs::write(&path, damaged).unwrap();
        let read = to_edit(&path);
        assert_eq!((read.lossy, read.encoding), (true, None));
        for encoding in [None, Some(crate::text_encoding::UTF_8)] {
            assert!(save_text_confined_in(&path, &read.content, None, encoding, &roots).is_err());
        }
        assert_eq!(std::fs::read(&path).unwrap(), damaged);
    }

    #[test]
    fn the_editor_reads_a_large_file_whole_and_a_larger_one_not_at_all_to_write() {
        let workspace = tempfile::tempdir().unwrap();
        let roots = vec![workspace.path().canonical().unwrap()];
        let path = workspace.path().join("orders.sql");
        let row = "INSERT INTO orders VALUES (1, 'paid');\n";
        std::fs::write(&path, row.repeat(5 * 1024 * 1024 / row.len())).unwrap();
        let read = to_edit(&path);
        assert!(!read.truncated && read.content.len() as u64 == read.size && read.size > MAX_TEXT);
        // Everybody else still gets the start only.
        assert!(read_text_confined_in(&path, &roots).unwrap().truncated);
        save_text_confined_in(&path, &format!("{}-- end\n", read.content), Some(read.mtime_ms), None, &roots).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), read.size + 7);

        let huge = workspace.path().join("huge.log");
        std::fs::write(&huge, "a".repeat(9000)).unwrap();
        std::fs::OpenOptions::new().write(true).open(&huge).unwrap().set_len(MAX_EDIT + 1).unwrap();
        let read = to_edit(&huge);
        assert!(read.truncated && read.content.len() as u64 == MAX_TEXT);
        let err = save_text_confined_in(&huge, "small", None, None, &roots).unwrap_err().to_string();
        assert!(err.contains("too large"), "{err}");
        assert_eq!(std::fs::metadata(&huge).unwrap().len(), MAX_EDIT + 1);
    }

    #[test]
    fn hits_carry_every_match_and_its_preview() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        std::fs::write(p.join("a.txt"), "héllo foo, foo again\nnothing\nfoo\n").unwrap();
        let s = search_text(p, "foo", false, false, false, 100, Some("bar")).unwrap();
        assert_eq!(s.hits.len(), 2);
        // Columns count characters, so the accent before the first match is one column wide.
        assert_eq!(s.hits[0].col, 6);
        assert_eq!(s.hits[0].matches, vec![(6, 9), (11, 14)]);
        assert_eq!(s.hits[0].replacements.as_deref(), Some(&["bar".to_string(), "bar".to_string()][..]));
        assert_eq!(s.hits[1].line, 3);
        let s = search_text(p, "f(o+)", true, false, false, 100, Some("<$1>")).unwrap();
        assert_eq!(s.hits[0].replacements.as_deref(), Some(&["<oo>".to_string(), "<oo>".to_string()][..]));
        let s = search_text(p, "foo", false, false, false, 100, None).unwrap();
        assert!(s.hits[0].replacements.is_none());
    }

    #[test]
    fn replacement_templates_read_like_an_editor() {
        assert_eq!(normalize_replacement("$1abc"), "${1}abc");
        assert_eq!(normalize_replacement("[$&]"), "[${0}]");
        assert_eq!(normalize_replacement("$<name>!"), "${name}!");
        assert_eq!(normalize_replacement("cost: $$5"), "cost: $$5");
        assert_eq!(normalize_replacement("$ alone"), "$$ alone");
        assert_eq!(normalize_replacement("$<bad name>"), "$$<bad name>");
    }

    #[test]
    fn replaces_across_files_and_within_lines() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        std::fs::create_dir_all(p.join("src")).unwrap();
        std::fs::write(p.join("src/a.ts"), "foo();\nfoo(); foo();\nkeep();\n").unwrap();
        std::fs::write(p.join("b.txt"), "foo\r\nfoo\r\n").unwrap();
        std::fs::write(p.join("c.txt"), "no match here\n").unwrap();
        std::fs::write(p.join(".gitignore"), "ignored.txt\n").unwrap();
        std::fs::write(p.join("ignored.txt"), "foo\n").unwrap();

        // Only the second line of a.ts, leaving the first alone.
        let r = replace_text(p, "foo", "bar", false, false, false, Some(vec![ReplaceTarget { path: "src/a.ts".into(), lines: Some(vec![2]) }]), &[]).unwrap();
        assert_eq!(r, ReplaceReport { files: 1, replacements: 2 });
        assert_eq!(std::fs::read_to_string(p.join("src/a.ts")).unwrap(), "foo();\nbar(); bar();\nkeep();\n");

        // The whole tree, minus a path the caller handles itself; CRLF endings survive.
        let r = replace_text(p, "foo", "baz", false, false, false, None, &["src/a.ts".to_string()]).unwrap();
        assert_eq!(r, ReplaceReport { files: 1, replacements: 2 });
        assert_eq!(std::fs::read_to_string(p.join("b.txt")).unwrap(), "baz\r\nbaz\r\n");
        assert_eq!(std::fs::read_to_string(p.join("src/a.ts")).unwrap(), "foo();\nbar(); bar();\nkeep();\n");
        assert_eq!(std::fs::read_to_string(p.join("ignored.txt")).unwrap(), "foo\n");
        // Untouched files keep their mtime: nothing was written to c.txt.
        let r = replace_text(p, "foo", "qux", false, false, false, Some(vec![ReplaceTarget { path: "c.txt".into(), lines: None }]), &[]).unwrap();
        assert_eq!(r, ReplaceReport { files: 0, replacements: 0 });

        // Regex with a capture group and a literal replacement that looks like one.
        let r = replace_text(p, "(ba)([rz])", "$2$1", true, false, false, None, &[]).unwrap();
        assert_eq!(r, ReplaceReport { files: 2, replacements: 4 });
        assert_eq!(std::fs::read_to_string(p.join("b.txt")).unwrap(), "zba\r\nzba\r\n");
        let r = replace_text(p, "zba", "$1", false, false, false, None, &[]).unwrap();
        assert_eq!(r.replacements, 2);
        assert_eq!(std::fs::read_to_string(p.join("b.txt")).unwrap(), "$1\r\n$1\r\n");

        // Paths cannot escape the root.
        let err = replace_text(p, "x", "y", false, false, false, Some(vec![ReplaceTarget { path: "../outside".into(), lines: None }]), &[]);
        assert!(err.is_err());
    }

    #[test]
    fn whole_text_reads_past_the_editor_cap() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.txt");
        let text = "a".repeat(MAX_TEXT as usize + 10);
        std::fs::write(&path, &text).unwrap();
        assert!(read_text(&path).unwrap().truncated, "the editor shows only the start");
        assert_eq!(read_whole_text(&path).unwrap().len(), text.len());
        let bin = dir.path().join("bin");
        std::fs::write(&bin, [0u8, 1, 2]).unwrap();
        assert!(read_whole_text(&bin).is_err());
    }

    #[test]
    fn export_copies_bytes_or_writes_content() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("in.bin");
        std::fs::write(&from, [0u8, 0xff, 10, 13]).unwrap();
        let to = dir.path().join("out.bin");
        assert_eq!(export_file(&to, Some(&from), None).unwrap(), 4);
        assert_eq!(std::fs::read(&to).unwrap(), vec![0u8, 0xff, 10, 13]);
        // Onto itself: left alone, not truncated.
        assert_eq!(export_file(&from, Some(&from), None).unwrap(), 4);
        assert_eq!(std::fs::read(&from).unwrap().len(), 4);
        let text = dir.path().join("note.md");
        assert_eq!(export_file(&text, None, Some("hello")).unwrap(), 5);
        assert_eq!(std::fs::read_to_string(&text).unwrap(), "hello");
        assert!(export_file(Path::new("relative.txt"), None, Some("x")).is_err());
        assert!(export_file(dir.path(), None, Some("x")).is_err());
        assert!(export_file(&to, None, None).is_err());
    }

    #[test]
    fn inspect_local_path_resolves_unique_nested_bare_filename() {
        let dir = tempfile::tempdir().unwrap();
        let videos = dir.path().join("e2e-runs/run-1/videos");
        let other = dir.path().join("e2e-runs/run-2/videos");
        std::fs::create_dir_all(&videos).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let clip = videos.join("unique-demo.mp4");
        std::fs::write(&clip, b"mp4").unwrap();
        std::fs::write(videos.join("dup.mp4"), b"1").unwrap();
        std::fs::write(other.join("dup.mp4"), b"2").unwrap();
        std::fs::write(videos.join("credentials.json"), b"{}").unwrap();

        let found = inspect_local_path(dir.path(), Path::new("unique-demo.mp4")).unwrap();
        assert_eq!(found.rel, "e2e-runs/run-1/videos/unique-demo.mp4");
        assert!(!found.outside_workspace);

        // Ambiguous filename across two folders, secret filename, and glob must fail cleanly.
        assert!(inspect_local_path(dir.path(), Path::new("dup.mp4")).is_err());
        assert!(inspect_local_path(dir.path(), Path::new("credentials.json")).is_err());
        assert!(inspect_local_path(dir.path(), Path::new("unique-*.mp4")).is_err());

        // Truncated search (cap hit before finishing the walk) must return None rather than an unverified match.
        let canonical_root = crate::paths::canonicalize(dir.path()).unwrap();
        assert!(
            bounded_workspace_unique_search_with_limits(
                &[canonical_root.as_path()],
                "unique-demo.mp4",
                "/unique-demo.mp4",
                1,
                Instant::now() + Duration::from_secs(5),
            )
            .is_none()
        );
    }

    #[test]
    fn workspace_roots_cache_reuses_arc_and_invalidates_immediately_on_store_changes() {
        use crate::store::index::{SessionEntry, SessionKind};
        use std::collections::BTreeMap;

        let _home = crate::store::temp_home();
        let rebuilds = || TEST_WORKSPACE_ROOTS_REBUILDS.with(std::cell::Cell::get);

        let container = tempfile::tempdir().unwrap();
        // Same-length directory names verify atomic same-size replacement invalidates too.
        let proj_a = container.path().join("proj-aaa");
        let proj_b = container.path().join("proj-bbb");
        let wt_dir = container.path().join("wt-001");
        let outside = container.path().join("outside");
        for d in [&proj_a, &proj_b, &wt_dir, &outside] {
            std::fs::create_dir_all(d).unwrap();
        }
        let file_a = proj_a.join("a.txt");
        let file_b = proj_b.join("b.txt");
        let file_wt = wt_dir.join("wt.txt");
        let file_out = outside.join("secret.txt");
        std::fs::write(&file_a, "alpha").unwrap();
        std::fs::write(&file_b, "beta").unwrap();
        std::fs::write(&file_wt, "worktree").unwrap();
        std::fs::write(&file_out, "outside").unwrap();

        // Warm cache on an empty store; subsequent reads reuse the exact same Arc with 0 rebuilds.
        let r0 = rebuilds();
        let first = allowed_read_roots();
        assert_eq!(rebuilds(), r0 + 1);
        let second = allowed_read_roots();
        assert_eq!(rebuilds(), r0 + 1, "cache hit must not rebuild roots");
        assert!(Arc::ptr_eq(&first, &second), "cache hit must share Arc without cloning");

        // Outside and unregistered directories are strictly rejected.
        assert!(read_text_confined(&file_out, false).is_err());
        assert!(read_text_confined(&file_a, false).is_err());
        assert!(write_text_confined(&proj_a.join("new.txt"), "x", None, None).is_err());
        assert!(search_confined(&proj_a, "a", 10, false).is_err());
        assert!(stat_mtime_confined(&file_a, false).is_none());

        // Adding a project immediately invalidates the cache and grants confined access.
        let added_a = crate::store::projects::add(proj_a.to_str().unwrap()).unwrap();
        let r_after_add = rebuilds();
        assert_eq!(read_text_confined(&file_a, false).unwrap().content, "alpha");
        assert_eq!(rebuilds(), r_after_add + 1);
        assert!(write_text_confined(&proj_a.join("written.txt"), "ok", None, None).is_ok());
        assert!(search_confined(&proj_a, "a.txt", 10, false).is_ok());
        assert!(stat_mtime_confined(&file_a, false).is_some());
        assert!(list_dir_confined(&proj_a, "").is_ok());
        assert_eq!(rebuilds(), r_after_add + 1, "repeated confined calls must hit the cache");
        assert!(read_text_confined(&file_out, false).is_err());

        // Removing the project immediately revokes all confined access.
        crate::store::projects::remove(&added_a.path).unwrap();
        assert!(read_text_confined(&file_a, false).is_err());
        assert!(write_text_confined(&proj_a.join("after_remove.txt"), "no", None, None).is_err());
        assert!(create_text_confined(&proj_a.join("after_remove_create.txt"), "no", None).is_err());
        assert!(search_confined(&proj_a, "a.txt", 10, false).is_err());
        assert!(stat_mtime_confined(&file_a, false).is_none());
        assert!(list_dir_confined(&proj_a, "").is_err());

        // Rapid same-length atomic replacement of projects.json immediately swaps roots.
        let projects_path = crate::store::root().unwrap().join("projects.json");
        let canon_a = proj_a.canonical().unwrap();
        let canon_b = proj_b.canonical().unwrap();
        crate::store::write_json(
            &projects_path,
            &serde_json::json!({ "projects": [{ "path": canon_a.to_string_lossy(), "name": "proj-aaa", "kind": "folder" }] }),
        )
        .unwrap();
        assert_eq!(read_text_confined(&file_a, false).unwrap().content, "alpha");
        assert!(read_text_confined(&file_b, false).is_err());

        crate::store::write_json(
            &projects_path,
            &serde_json::json!({ "projects": [{ "path": canon_b.to_string_lossy(), "name": "proj-bbb", "kind": "folder" }] }),
        )
        .unwrap();
        assert!(read_text_confined(&file_a, false).is_err());
        assert_eq!(read_text_confined(&file_b, false).unwrap().content, "beta");

        // Deleting projects.json externally immediately revokes access.
        std::fs::remove_file(&projects_path).unwrap();
        assert!(read_text_confined(&file_b, false).is_err());

        // Adding and removing a session worktree immediately updates confined roots.
        let session = SessionEntry {
            auto_pr: Default::default(),
            id: "sess-1".into(),
            kind: SessionKind::Project,
            project_path: canon_a.to_string_lossy().into_owned(),
            cwd: wt_dir.canonical().unwrap().to_string_lossy().into_owned(),
            worktree_name: Some("wt-001".into()),
            branch: None,
            base_ref: None,
            worktree_base: None,
            worktree_removed: false,
            removed_workspace: None,
            issue: None,
            issue_work: Default::default(),
            automation: None,
            title: "t".into(),
            created: "2026-06-01T00:00:00.000Z".into(),
            modified: "2026-06-01T00:00:00.000Z".into(),
            archived: false,
            archive: Default::default(),
            pinned: false,
            manual_status: None,
            set_aside: None,
            tabs: vec![],
            active_tab: None,
            link: None,
            parent: None,
            unknown: BTreeMap::new(),
        };
        crate::store::index::save(&[session]).unwrap();
        assert_eq!(read_text_confined(&file_wt, false).unwrap().content, "worktree");
        assert!(write_text_confined(&wt_dir.join("wt_new.txt"), "ok", None, None).is_ok());

        crate::store::index::update(|sessions| {
            sessions.clear();
            Ok(())
        })
        .unwrap();
        assert!(read_text_confined(&file_wt, false).is_err());
        assert!(write_text_confined(&wt_dir.join("wt_after.txt"), "no", None, None).is_err());

        // Creating Chats and attachments after warmup invalidates cache immediately;
        // attachments is read-only (in allowed_read_roots, not registered_workspace_roots).
        let store_root = crate::store::root().unwrap();
        let chats_dir = store_root.join("Chats");
        std::fs::create_dir_all(&chats_dir).unwrap();
        let chat_file = chats_dir.join("note.md");
        std::fs::write(&chat_file, "chat").unwrap();
        assert_eq!(read_text_confined(&chat_file, false).unwrap().content, "chat");
        assert!(write_text_confined(&chats_dir.join("chat_w.md"), "ok", None, None).is_ok());

        let att_dir = store_root.join("attachments/s1");
        std::fs::create_dir_all(&att_dir).unwrap();
        let att_file = att_dir.join("clip.txt");
        std::fs::write(&att_file, "attached").unwrap();
        assert_eq!(read_text_confined(&att_file, false).unwrap().content, "attached");
        assert!(
            write_text_confined(&att_dir.join("evil.txt"), "no", None, None).is_err(),
            "attachments must remain read-only"
        );
        std::fs::remove_dir_all(store_root.join("attachments")).unwrap();
        assert!(read_text_confined(&att_file, false).is_err());
    }

    #[test]
    fn workspace_roots_deduplicates_aliases_handles_missing_dangling_and_isolates_store_homes() {
        use crate::store::index::{SessionEntry, SessionKind};
        use std::collections::BTreeMap;

        let _home = crate::store::temp_home();
        let container = tempfile::tempdir().unwrap();
        let real_proj = container.path().join("real-proj");
        std::fs::create_dir_all(&real_proj).unwrap();
        let canon_proj = real_proj.canonical().unwrap();
        let missing_dir = container.path().join("does-not-exist");

        let added = crate::store::projects::add(real_proj.to_str().unwrap()).unwrap();
        assert_eq!(added.path, canon_proj.to_string_lossy());

        #[cfg(unix)]
        let (alias_cwd, dangling_cwd) = {
            let link_to_proj = container.path().join("proj-symlink");
            std::os::unix::fs::symlink(&real_proj, &link_to_proj).unwrap();

            let dangling = container.path().join("dangling-symlink");
            std::os::unix::fs::symlink(container.path().join("gone-target"), &dangling).unwrap();
            (
                link_to_proj.to_string_lossy().into_owned(),
                dangling.to_string_lossy().into_owned(),
            )
        };
        #[cfg(not(unix))]
        let (alias_cwd, dangling_cwd) = (
            canon_proj.to_string_lossy().into_owned(),
            missing_dir.to_string_lossy().into_owned(),
        );

        let make_s = |id: &str, cwd: &str| SessionEntry {
            auto_pr: Default::default(),
            id: id.into(),
            kind: SessionKind::Project,
            project_path: canon_proj.to_string_lossy().into_owned(),
            cwd: cwd.into(),
            worktree_name: None,
            branch: None,
            base_ref: None,
            worktree_base: None,
            worktree_removed: false,
            removed_workspace: None,
            issue: None,
            issue_work: Default::default(),
            automation: None,
            title: "t".into(),
            created: "2026-06-01T00:00:00.000Z".into(),
            modified: "2026-06-01T00:00:00.000Z".into(),
            archived: false,
            archive: Default::default(),
            pinned: false,
            manual_status: None,
            set_aside: None,
            tabs: vec![],
            active_tab: None,
            link: None,
            parent: None,
            unknown: BTreeMap::new(),
        };

        crate::store::index::save(&[
            make_s("s1", &alias_cwd),
            make_s("s2", &canon_proj.to_string_lossy()),
            make_s("s3", &missing_dir.to_string_lossy()),
            make_s("s4", &dangling_cwd),
            make_s("s5", ""),
        ])
        .unwrap();

        let roots = registered_workspace_roots();
        assert_eq!(
            roots.iter().filter(|r| **r == canon_proj).count(),
            1,
            "canonical aliases must be deduplicated"
        );
        assert!(roots.iter().all(|r| r.exists()), "missing and dangling roots must be omitted");

        // Switching TERMINALX_HOME must never leak cached roots from the previous home.
        let prev_home = std::env::var_os("TERMINALX_HOME");
        let second_home = tempfile::tempdir().unwrap();
        std::env::set_var("TERMINALX_HOME", second_home.path());
        let file_in_first_home_proj = real_proj.join("probe.txt");
        std::fs::write(&file_in_first_home_proj, "probe").unwrap();
        let second_roots = registered_workspace_roots();
        assert!(
            !second_roots.contains(&canon_proj),
            "roots from previous TERMINALX_HOME must not leak into a new store home"
        );
        assert!(read_text_confined(&file_in_first_home_proj, false).is_err());

        // Restore the first home and verify concurrent readers stay consistent with mid-flight updates.
        if let Some(prev) = prev_home {
            std::env::set_var("TERMINALX_HOME", prev);
        }
        assert!(read_text_confined(&file_in_first_home_proj, false).is_ok());

        let other_proj = container.path().join("other-proj");
        std::fs::create_dir_all(&other_proj).unwrap();
        let other_file = other_proj.join("data.txt");
        std::fs::write(&other_file, "ok").unwrap();
        let other_str = other_proj.to_string_lossy().to_string();

        std::thread::scope(|s| {
            let reader_file = file_in_first_home_proj.clone();
            for _ in 0..4 {
                let f = reader_file.clone();
                s.spawn(move || {
                    for _ in 0..30 {
                        assert!(read_text_confined(&f, false).is_ok());
                    }
                });
            }
            let writer_path = other_str.clone();
            s.spawn(move || {
                for _ in 0..5 {
                    let added = crate::store::projects::add(&writer_path).unwrap();
                    crate::store::projects::remove(&added.path).unwrap();
                }
            });
        });

        // After writer removes `other_proj`, cache must not retain stale access to it.
        assert!(read_text_confined(&other_file, false).is_err());
    }
}
