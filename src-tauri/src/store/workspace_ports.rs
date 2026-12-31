//! Stable, machine-local port blocks. These are assignments, not listening
//! sockets: commands must use TERMINALX_PORT (or a port from TERMINALX_PORTS).
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};
use anyhow::{bail, ensure, Result};
use super::{IndexFile, SessionEntry};

const FIRST: u16 = 20000;
const LAST: u16 = 49000;
const COUNT: u16 = 10;

#[cfg(test)]
thread_local! {
    /// How often this thread entered the cross-process locked allocation path.
    pub(crate) static TEST_LOCKED_PORT_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    /// How often this thread ran port relocation after an index mutation.
    pub(crate) static TEST_RELOCATE_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

fn canonical(path: &str) -> String {
    // A worktree has already moved when its sessions are renamed. Resolve its
    // existing ancestors too (notably /var -> /private/var on macOS).
    let path = Path::new(path);
    for parent in path.ancestors() {
        if let Ok(root) = crate::paths::canonicalize(parent) {
            return root.join(path.strip_prefix(parent).unwrap()).to_string_lossy().into_owned();
        }
    }
    PathBuf::from(path).to_string_lossy().into_owned()
}

fn canonical_with_cache(path: &str, ancestor_cache: &mut HashMap<PathBuf, Option<PathBuf>>) -> String {
    let path = Path::new(path);
    for parent in path.ancestors() {
        if let Some(cached) = ancestor_cache.get(parent) {
            if let Some(root) = cached {
                return root.join(path.strip_prefix(parent).unwrap()).to_string_lossy().into_owned();
            }
            continue;
        }
        match crate::paths::canonicalize(parent) {
            Ok(root) => {
                let resolved = root.join(path.strip_prefix(parent).unwrap()).to_string_lossy().into_owned();
                ancestor_cache.insert(parent.to_path_buf(), Some(root));
                return resolved;
            }
            Err(_) => {
                ancestor_cache.insert(parent.to_path_buf(), None);
            }
        }
    }
    PathBuf::from(path).to_string_lossy().into_owned()
}

struct CanonicalWorkspaces {
    /// Maps each canonical session `cwd` (`PathBuf`, compared by components) to
    /// the longest canonical string key matching those components.
    by_path: HashMap<PathBuf, String>,
    /// Exact canonical strings present among live sessions.
    canonical_set: HashSet<String>,
}

/// Lazily constructed workspace lookup attached to `INDEX_CACHE` snapshots and
/// carried across non-structural writes (`update_tab`, unread/layout updates).
pub(super) struct WorkspacePortsIndex {
    workspaces: Arc<CanonicalWorkspaces>,
    /// True when every entry in `file.workspace_ports` belongs to an active
    /// session workspace and all assigned ports are valid, aligned, and distinct.
    ports_clean: bool,
}

impl WorkspacePortsIndex {
    pub(super) fn build(file: &IndexFile) -> Self {
        let mut seen_raw: HashSet<&str> = HashSet::with_capacity(file.sessions.len().min(256));
        let mut ancestor_cache: HashMap<PathBuf, Option<PathBuf>> = HashMap::new();
        let mut canonical_set: HashSet<String> = HashSet::new();
        let mut by_path: HashMap<PathBuf, String> = HashMap::new();

        for session in &file.sessions {
            if seen_raw.insert(session.cwd.as_str()) {
                let canon = canonical_with_cache(&session.cwd, &mut ancestor_cache);
                let path_key = PathBuf::from(&canon);
                by_path
                    .entry(path_key)
                    .and_modify(|existing| {
                        if canon.len() > existing.len() {
                            *existing = canon.clone();
                        }
                    })
                    .or_insert_with(|| canon.clone());
                canonical_set.insert(canon);
            }
        }

        let mut used_ports: HashSet<u16> = HashSet::with_capacity(file.workspace_ports.len());
        let ports_clean = file.workspace_ports.iter().all(|(path, &port)| {
            canonical_set.contains(path)
                && (FIRST..=LAST).contains(&port)
                && (port - FIRST).is_multiple_of(COUNT)
                && used_ports.insert(port)
        });

        Self {
            workspaces: Arc::new(CanonicalWorkspaces { by_path, canonical_set }),
            ports_clean,
        }
    }

    fn closest_workspace(&self, canon_cwd: &str) -> Option<&str> {
        if self.workspaces.by_path.is_empty() {
            return None;
        }
        for ancestor in Path::new(canon_cwd).ancestors() {
            if let Some(workspace) = self.workspaces.by_path.get(ancestor) {
                return Some(workspace.as_str());
            }
        }
        // `Path::new("/abs").ancestors()` omits `""`, though `starts_with("")` is true.
        self.workspaces.by_path.get(Path::new("")).map(String::as_str)
    }
}

pub(super) fn locations(sessions: &[SessionEntry]) -> BTreeMap<String, String> {
    sessions.iter().map(|session| (session.id.clone(), session.cwd.clone())).collect()
}

/// Carry an allocation with a renamed checkout. Moving a deleted workspace's
/// sessions back to main uses main's block. Blocks of removed sessions can be
/// reclaimed on the next allocation; archived sessions retain theirs.
pub(super) fn relocate(file: &mut IndexFile, previous: &BTreeMap<String, String>) {
    #[cfg(test)]
    TEST_RELOCATE_CALLS.with(|count| count.set(count.get() + 1));
    if file.workspace_ports.is_empty() {
        return;
    }
    for session in &file.sessions {
        let Some(old) = previous.get(&session.id) else { continue };
        if old == &session.cwd || session.worktree_removed || file.sessions.iter().any(|s| &s.cwd == old) { continue; }
        let old = canonical(old);
        if !file.workspace_ports.contains_key(&old) { continue; }
        let mut seen_raw = HashSet::new();
        if file.sessions.iter().any(|s| seen_raw.insert(s.cwd.as_str()) && canonical(&s.cwd) == old) { continue; }
        if let Some(port) = file.workspace_ports.remove(&old) {
            file.workspace_ports.entry(canonical(&session.cwd)).or_insert(port);
        }
    }
}

/// Single-session counterpart to [`relocate`] used by `update_session` when one
/// session's `cwd` changed, avoiding cloning every session's `(id, cwd)` pair.
pub(super) fn relocate_single(file: &mut IndexFile, old_cwd: &str, session_idx: usize) {
    #[cfg(test)]
    TEST_RELOCATE_CALLS.with(|count| count.set(count.get() + 1));
    if file.workspace_ports.is_empty() {
        return;
    }
    let Some(session) = file.sessions.get(session_idx) else {
        return;
    };
    if old_cwd == session.cwd
        || session.worktree_removed
        || file.sessions.iter().any(|s| s.cwd == old_cwd)
    {
        return;
    }
    let old_canon = canonical(old_cwd);
    if !file.workspace_ports.contains_key(&old_canon) {
        return;
    }
    let mut seen_raw = HashSet::new();
    if file.sessions.iter().any(|s| seen_raw.insert(s.cwd.as_str()) && canonical(&s.cwd) == old_canon) {
        return;
    }
    if let Some(port) = file.workspace_ports.remove(&old_canon) {
        let new_canon = canonical(&session.cwd);
        file.workspace_ports.entry(new_canon).or_insert(port);
    }
}

fn allocate(blocks: &mut BTreeMap<String, u16>, workspace: &str) -> Result<u16> {
    let mut used = BTreeSet::new();
    for &port in blocks.values() {
        ensure!((FIRST..=LAST).contains(&port) && (port - FIRST).is_multiple_of(COUNT) && used.insert(port),
            "The workspace port assignments are invalid; no process was started.");
    }
    if let Some(&port) = blocks.get(workspace) { return Ok(port); }
    let Some(port) = (FIRST..=LAST).step_by(COUNT as usize).find(|port| !used.contains(port)) else {
        bail!("All workspace port blocks are assigned. Remove an unused workspace before starting another.");
    };
    blocks.insert(workspace.into(), port);
    Ok(port)
}

fn first_port(cwd: &str) -> Result<Option<u16>> {
    let canon_cwd = canonical(cwd);

    // Lock-free O(1) fast path via `INDEX_CACHE`: zero cross-process lock,
    // zero `SessionEntry` cloning, and zero disk reads when `file_stamp` matches.
    {
        let cached = super::load_cached_full()?;
        let ports_index = cached
            .workspace_ports_index
            .get_or_init(|| WorkspacePortsIndex::build(&cached.file));
        match ports_index.closest_workspace(&canon_cwd) {
            None => return Ok(None),
            Some(workspace) if ports_index.ports_clean => {
                if let Some(&port) = cached.file.workspace_ports.get(workspace) {
                    return Ok(Some(port));
                }
            }
            Some(_) => {}
        }
    }

    // Cold miss (unallocated workspace, stale entries to prune, or corrupt port
    // map): acquire the cross-process index lock, re-check against the latest
    // committed snapshot, and allocate/persist if needed.
    super::with_locked_path(|path| {
        #[cfg(test)]
        TEST_LOCKED_PORT_CALLS.with(|count| count.set(count.get() + 1));

        let (mut file, prev_stamp, reuse) = super::load_for_update_or_quarantine_at(path)?;
        let built_index;
        let ports_index = if let Some(existing) = reuse.as_ref().and_then(|r| r.workspace_ports_index.get()) {
            existing
        } else {
            built_index = WorkspacePortsIndex::build(&file);
            &built_index
        };
        let Some(workspace) = ports_index.closest_workspace(&canon_cwd) else {
            return Ok(None);
        };
        let workspace = workspace.to_string();
        let workspaces = Arc::clone(&ports_index.workspaces);
        let previous = file.workspace_ports.clone();
        file.workspace_ports.retain(|path, _| workspaces.canonical_set.contains(path));
        let first = allocate(&mut file.workspace_ports, &workspace)?;
        if file.workspace_ports != previous {
            let next_ports_index = OnceLock::new();
            let _ = next_ports_index.set(WorkspacePortsIndex {
                workspaces,
                ports_clean: true,
            });
            super::save_file_with_options_at(
                path,
                file,
                super::SaveOptions {
                    prev_stamp,
                    reuse_by_id: reuse.as_ref().map(|r| Arc::clone(&r.by_id)),
                    reuse_ports_index: Some(Arc::new(next_ports_index)),
                    prev_serialized: reuse.as_ref().and_then(|r| r.serialized.clone()),
                    dirty: super::SerializeDelta::TailOnly,
                    already_normalized: reuse.as_ref().is_some_and(|r| r.normalized),
                    reset_log_unchanged: true,
                },
            )?;
        }
        Ok(Some(first))
    })
}

/// Allocate before launch and persist before returning. Re-read under the
/// index lock so simultaneous launches (including in different runtimes) cannot
/// choose the same block. Subdirectories inherit their closest workspace.
pub fn environment(cwd: &str) -> Result<Vec<(String, String)>> {
    let Some(first) = first_port(cwd)? else {
        return Ok(Vec::new());
    };
    Ok(vec![
        ("TERMINALX_PORT".into(), first.to_string()),
        ("TERMINALX_PORTS".into(), (first..first + COUNT).map(|port| port.to_string()).collect::<Vec<_>>().join(",")),
    ])
}

/// The workspace's port block as numbers, first port first: the same block
/// `environment` gives its terminals as TERMINALX_PORTS (PRO-363 preview URLs).
pub fn ports(cwd: &str) -> Result<Vec<u16>> {
    let Some(first) = first_port(cwd)? else {
        return Ok(Vec::new());
    };
    Ok((first..first + COUNT).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn session(id: &str, cwd: &str) -> SessionEntry {
        serde_json::from_value(json!({ "id": id, "projectPath": "/repo", "cwd": cwd,
            "title": id, "created": "now", "modified": "now" })).unwrap()
    }

    #[test]
    fn ports_are_the_block_the_terminals_get_first_port_first() {
        let _home = crate::store::temp_home();
        super::super::save(&[session("a", "/repo/a")]).unwrap();
        let env = environment("/repo/a").unwrap();
        let ports = ports("/repo/a").unwrap();
        assert_eq!(ports.len(), COUNT as usize);
        assert_eq!(ports[0].to_string(), env[0].1);
        assert_eq!(ports.iter().map(u16::to_string).collect::<Vec<_>>().join(","), env[1].1);
        assert!(super::ports("/elsewhere").unwrap().is_empty(), "a folder outside every session has no block");
    }

    #[test]
    fn workspaces_keep_distinct_blocks_across_reload_and_other_index_writes() {
        let _home = crate::store::temp_home();
        super::super::save(&[session("a", "/repo/a"), session("b", "/repo/b"), session("a2", "/repo/a")]).unwrap();
        let a = environment("/repo/a").unwrap();
        let b = environment("/repo/b").unwrap();
        assert_ne!(a, b);
        assert!(a[1].1.split(',').all(|port| !b[1].1.split(',').any(|other| other == port)));
        assert_eq!(a[1].1.split(',').count(), COUNT as usize);
        assert_eq!(a[0].1, a[1].1.split(',').next().unwrap());
        assert_eq!(environment("/repo/a/src").unwrap(), a);
        super::super::update_session("a", |session| { session.title = "renamed".into(); Ok(()) }).unwrap();
        assert_eq!(environment("/repo/a").unwrap(), a);
        assert_eq!(environment("/repo/b").unwrap(), b);
        assert_eq!(super::super::load_file().unwrap().workspace_ports.len(), 2);
        assert!(environment("/repo/another").unwrap().is_empty());
    }

    #[test]
    fn renaming_keeps_the_block_and_deleted_workspaces_release_it() {
        let _home = crate::store::temp_home();
        super::super::save(&[session("a", "/repo/a"), session("b", "/repo/b")]).unwrap();
        let a = environment("/repo/a").unwrap();
        let b = environment("/repo/b").unwrap();
        super::super::update_session("a", |session| { session.cwd = "/repo/renamed".into(); Ok(()) }).unwrap();
        assert_eq!(environment("/repo/renamed").unwrap(), a);
        super::super::update(|sessions| { sessions.retain(|s| s.id != "a"); sessions.push(session("c", "/repo/c")); Ok(()) }).unwrap();
        assert_eq!(environment("/repo/c").unwrap(), a);
        assert_eq!(environment("/repo/b").unwrap(), b);
    }

    #[test]
    fn exhaustion_and_corruption_fail_without_reassigning_existing_blocks() {
        let mut blocks = BTreeMap::new();
        for port in (FIRST..=LAST).step_by(COUNT as usize) { blocks.insert(port.to_string(), port); }
        assert!(allocate(&mut blocks, "new").is_err());
        assert_eq!(allocate(&mut blocks, &FIRST.to_string()).unwrap(), FIRST);
        blocks.insert("duplicate".into(), FIRST);
        assert!(allocate(&mut blocks, "new").is_err());
        blocks.clear();
        blocks.insert("invalid".into(), 65535);
        assert!(allocate(&mut blocks, "new").is_err());
    }

    #[test]
    fn simultaneous_launches_allocate_once_per_workspace() {
        let _home = crate::store::temp_home();
        let sessions: Vec<_> = (0..8).map(|n| session(&n.to_string(), &format!("/repo/{n}"))).collect();
        super::super::save(&sessions).unwrap();
        let workers: Vec<_> = sessions.into_iter().map(|session| std::thread::spawn(move || {
            let first = environment(&session.cwd).unwrap();
            assert_eq!(environment(&session.cwd).unwrap(), first);
            first[0].1.clone()
        })).collect();
        let ports: BTreeSet<_> = workers.into_iter().map(|worker| worker.join().unwrap()).collect();
        assert_eq!(ports.len(), 8);
        assert_eq!(super::super::load_file().unwrap().workspace_ports.len(), 8);
    }

    #[cfg(unix)]
    #[test]
    fn a_real_pane_receives_the_assignment_and_detects_its_printed_url() {
        use std::{sync::Arc, time::{Duration, Instant}};
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        super::super::save(&[session("s", cwd)]).unwrap();
        let env = environment(cwd).unwrap();
        let terminals = crate::pty::Terminals::new();
        let sink = Arc::new(crate::sink::BroadcastSink::new(16));
        terminals.spawn(sink, "s:dock-test", crate::pty::PaneSpec { cwd, cols: 100, rows: 24,
            command: Some("/bin/sh -c 'printf \"http://localhost:%s/\\n%s\\n\" \"$TERMINALX_PORT\" \"$TERMINALX_PORTS\"'"), env: &env }).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while terminals.is_running("s:dock-test") && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(10)); }
        let output = terminals.read_output("s:dock-test").unwrap();
        let urls = terminals.local_urls("s:dock-test");
        terminals.kill_and_wait("s:dock-test", Duration::from_secs(5));
        assert!(String::from_utf8_lossy(&output).contains(&env[1].1));
        assert_eq!(urls, [format!("http://localhost:{}/", env[0].1)]);
    }

    #[cfg(unix)]
    #[test]
    fn aliases_share_one_block_and_nested_workspaces_get_their_own() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let nested = root.join("worktree");
        std::fs::create_dir_all(&nested).unwrap();
        let alias = dir.path().join("alias");
        std::os::unix::fs::symlink(&root, &alias).unwrap();
        super::super::save(&[session("a", root.to_str().unwrap()), session("alias", alias.to_str().unwrap()), session("nested", nested.to_str().unwrap())]).unwrap();
        let a = environment(root.to_str().unwrap()).unwrap();
        assert_eq!(environment(alias.to_str().unwrap()).unwrap(), a);
        assert_ne!(environment(nested.to_str().unwrap()).unwrap(), a);
    }

    #[test]
    fn environment_and_ports_hit_cache_without_disk_io_and_observe_external_changes() {
        let _home = crate::store::temp_home();
        let mut s = session("a", "/repo/a");
        s.tabs.push(serde_json::from_value(json!({"id": "t1", "harness": "claude", "created": "now"})).unwrap());
        super::super::save(&[s, session("b", "/repo/b")]).unwrap();

        // First call allocates and persists under the lock.
        TEST_LOCKED_PORT_CALLS.with(|c| c.set(0));
        super::super::TEST_WRITES.with(|c| c.set(0));
        let a = environment("/repo/a").unwrap();
        assert_eq!(TEST_LOCKED_PORT_CALLS.with(|c| c.get()), 1);
        assert_eq!(super::super::TEST_WRITES.with(|c| c.get()), 1);

        // Warm calls (exact workspace, subdirectory, ports(), and outside path) take zero locks, zero disk reads, zero writes.
        TEST_LOCKED_PORT_CALLS.with(|c| c.set(0));
        super::super::TEST_DISK_READS.with(|c| c.set(0));
        super::super::TEST_WRITES.with(|c| c.set(0));
        for _ in 0..20 {
            assert_eq!(environment("/repo/a").unwrap(), a);
            assert_eq!(environment("/repo/a/nested/dir").unwrap(), a);
            assert_eq!(ports("/repo/a").unwrap().len(), COUNT as usize);
            assert!(environment("/outside/every/session").unwrap().is_empty());
        }
        assert_eq!(TEST_LOCKED_PORT_CALLS.with(|c| c.get()), 0);
        assert_eq!(super::super::TEST_DISK_READS.with(|c| c.get()), 0);
        assert_eq!(super::super::TEST_WRITES.with(|c| c.get()), 0);

        // Non-structural `update_tab` preserves `WorkspacePortsIndex` so the next lookup stays lock-free.
        super::super::update_tab("a", "t1", |t| {
            t.status = super::super::TabStatus::InProgress;
            Ok(())
        })
        .unwrap();
        TEST_LOCKED_PORT_CALLS.with(|c| c.set(0));
        super::super::TEST_DISK_READS.with(|c| c.set(0));
        super::super::TEST_WRITES.with(|c| c.set(0));
        assert_eq!(environment("/repo/a").unwrap(), a);
        assert_eq!(TEST_LOCKED_PORT_CALLS.with(|c| c.get()), 0);
        assert_eq!(super::super::TEST_DISK_READS.with(|c| c.get()), 0);
        assert_eq!(super::super::TEST_WRITES.with(|c| c.get()), 0);

        // An external process rewriting `index.json` with a different port block is observed immediately.
        let index_path = crate::store::sessions_dir().unwrap().join("index.json");
        let mut raw: serde_json::Value = crate::store::read_json(&index_path).unwrap().unwrap();
        raw["workspacePorts"] = json!({ canonical("/repo/a"): 25000 });
        crate::store::write_json(&index_path, &raw).unwrap();
        let updated = environment("/repo/a").unwrap();
        assert_eq!(updated[0].1, "25000");
        assert_eq!(ports("/repo/a").unwrap()[0], 25000);

        // External corruption in `workspacePorts` still falls back to the locked path and errors.
        raw["workspacePorts"] = json!({ canonical("/repo/a"): 65535 });
        crate::store::write_json(&index_path, &raw).unwrap();
        assert!(environment("/repo/a").is_err());

        // Switching `TERMINALX_HOME` never serves cached port blocks from the previous home.
        let other_home = tempfile::tempdir().unwrap();
        let prev_home = std::env::var_os("TERMINALX_HOME");
        std::env::set_var("TERMINALX_HOME", other_home.path());
        assert!(environment("/repo/a").unwrap().is_empty());
        super::super::save(&[session("x", "/repo/x")]).unwrap();
        let x = environment("/repo/x").unwrap();
        assert_eq!(x[0].1, FIRST.to_string());
        if let Some(prev) = prev_home {
            std::env::set_var("TERMINALX_HOME", prev);
        }
    }
}
