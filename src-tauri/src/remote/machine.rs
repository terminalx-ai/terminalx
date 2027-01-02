//! `machine/1` (PRO-340, docs/MACHINES.md): one runtime serving every project
//! of the machine it runs on, over one connection.
//!
//! - A project is one the machine's store already knows (`store::projects`),
//!   named by a `projectId` derived from its path, never by the path itself.
//! - Calls that name no session, tab, terminal, pipeline, search or watch take
//!   the `projectId`; their paths stay inside that project's folder and its
//!   own worktrees ([`ServedProject`]).
//! - A machine connection is never granted `keys/1`, `mirror/1` or
//!   `collab/1`, which belong to a cloud workspace's API and organisation.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::files::WorkspaceFiles;
use super::git::WorkspaceGit;
use super::protocol::RpcError;
use crate::store::projects::{Project, ProjectKind};

pub const MACHINE: &str = "machine/1";

/// `machine/2` (PRO-345): `directEndpoints` in `machine.describe` and
/// `machine.changed`, and `machine.relayAccess` for a paired computer
/// (docs/MACHINES.md, "As built (PRO-345)").
pub const MACHINE_2: &str = "machine/2";

/// `machine/3` (PRO-354): `machine.updateStatus`, `machine.update` and the
/// `machine.updateChanged` notification (docs/MACHINES.md, "Versions and
/// updates (PRO-354)"; `machine_update.rs`).
pub const MACHINE_3: &str = "machine/3";

/// `machine/4` (PRO-350): `machine.agentSetup` and
/// `machine.agentSetupRunning`, an agent's install or sign-in in a terminal
/// on the machine (docs/MACHINES.md, "As built (PRO-350): the machine page").
pub const MACHINE_4: &str = "machine/4";

/// `machine/5` (PRO-357): `machine.rotateCredential`, a fresh device token
/// each time a computer connects (docs/MACHINES.md, "Trust model").
pub const MACHINE_5: &str = "machine/5";
/// `machine/6` (PRO-351): `machine.browse`, `machine.addProject`,
/// `machine.removeProject` and the clone calls, a machine's projects from
/// another computer (docs/MACHINES.md, "As built (PRO-351)";
/// `machine_projects.rs`).
pub const MACHINE_6: &str = "machine/6";

/// `machine/7` (PRO-403): `machine.sessionActions`, `machine.runAction`,
/// `machine.setupRerun` and `machine.setupStop`, a machine session's Setup
/// and Run from another computer (docs/MACHINES.md, "As built (PRO-403)").
pub const MACHINE_7: &str = "machine/7";

/// `machine/8` (PRO-408): `session.usage`, `session.prepareContinuation` and
/// `session.checkFailures`, a machine session's cost chip, Continue in a new
/// tab and Fix check errors read and done on the machine (docs/MACHINES.md
/// "Session feature parity"; `machine_session.rs`).
pub const MACHINE_8: &str = "machine/8";

/// `machine/9` (PRO-487): `machine.setListen`, choosing where the machine
/// listens and whether it answers public callers, from its page on another
/// computer. `machine.describe` says where it listens and who it runs as to
/// any connection (docs/MACHINES.md "As built (PRO-487)").
pub const MACHINE_9: &str = "machine/9";

/// `machine/10` (#2149): `machine.setKeepUpToDate`, whether a server installs
/// newer signed versions by itself. `machine.updateStatus` says how it stands
/// (`auto`, `waits`).
pub const MACHINE_10: &str = "machine/10";

/// `machine/11`: `machine.phoneCode`, `machine.phoneStatus`,
/// `machine.phoneAllow` and `machine.phoneDecline`, pairing a phone with this
/// machine from its page on another computer. The person there compares the
/// fingerprint and allows; only a paired computer is answered, and only over
/// the connection it made the code on. `machine.phones` says which phones may
/// reach this machine and where each was let in from, and
/// `machine.phoneRemove` ends one the asking computer let in, or one let in
/// from a computer that is no longer paired.
pub const MACHINE_11: &str = "machine/11";

/// Whether a connection has ended.
pub type Ended = Box<dyn Fn() -> bool + Send>;

/// The calls of [`MACHINE_11`].
pub const PHONE_PAIRING: [&str; 6] = ["machine.phoneCode", "machine.phoneStatus", "machine.phoneAllow", "machine.phoneDecline", "machine.phones", "machine.phoneRemove"];

/// Namespaces a machine connection is never granted: the content key opens
/// checkpoints the cloud API keeps, the mirror is a cloud workspace's, and
/// sharing with other people is out of scope (docs/MACHINES.md, Method table).
pub const WITHHELD: [&str; 6] = ["keys/1", "mirror/1", "collab/1", super::protocol::CLOUD_DESKTOP, "workspace-transfer/3", super::protocol::WORKSPACE_SSH];

/// Methods of namespaces a machine does grant that it does not serve: each
/// exists for a cloud workspace's mailbox, API or lifecycle.
pub const UNSERVED: [&str; 4] = ["session.nudge", "pipeline.noteMerge", "pipeline.noteTracker", "lifecycle.dispositionFacts"];

/// How often to discover new registrations. Existing registrations are
/// checked against disk whenever a path uses them.
const WORKTREES_FRESH_FOR: Duration = Duration::from_secs(2);

/// Whether `method` with `params` names a project rather than something the
/// runtime resolves (a session, tab, terminal, pipeline, search or watch).
pub fn needs_project(method: &str, params: &Value) -> bool {
    match method {
        "session.create" => true,
        // A session's terminal opens in that session's folder (`pty/2`).
        "pty.create" => params.get("sessionId").is_none_or(Value::is_null),
        "fs.cancel" | "fs.unwatch" => false,
        _ => method.starts_with("fs.") || method.starts_with("git."),
    }
}

/// `projectId`: the first 16 base64url characters of
/// `SHA-256("terminalx-project-id/1" || 0x00 || path)`, for the path the
/// machine's store keys the project by. Derived, never stored.
pub fn project_id(path: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"terminalx-project-id/1");
    digest.update([0u8]);
    digest.update(path.as_bytes());
    URL_SAFE_NO_PAD.encode(digest.finalize())[..16].to_string()
}

/// Who this machine is, from what hosts it.
#[derive(Debug, Clone)]
pub struct Identity {
    /// The relay host id of the machine's host key (`HostKeypair::host_id`).
    pub machine_id: String,
    /// A desktop app runs here, or the runtime is headless.
    pub has_window: bool,
}

/// `machine.describe`. `machine/2` adds `directEndpoints`, which only the
/// runtime's machine host knows ([`MachineAccess::direct_endpoints`]).
pub fn describe(identity: &Identity) -> Value {
    json!({
        "machineId": identity.machine_id,
        "name": crate::machine_name::current().name,
        "os": { "family": os_family(), "version": os_version() },
        "arch": std::env::consts::ARCH,
        "version": env!("CARGO_PKG_VERSION"),
        "hasWindow": identity.has_window,
    })
}

/// What a machine's host adds to its workspace RPC (`machine/2`, PRO-345):
/// the addresses its direct listener answers on, and relay access for a
/// paired computer. The runtime's `machine_host` answers both.
pub trait MachineAccess: Send + Sync + 'static {
    /// The machine's current `ws://…:6768/machine/1` addresses, computed as
    /// for a pairing code; empty while nothing listens.
    fn direct_endpoints(&self) -> Vec<String>;
    /// `machine.relayAccess` for the connection of `device_id` (a paired
    /// computer's id on the direct route, its relay device id on the
    /// relay): `{ relay: {…} }` with a fresh single-use invite, or
    /// `{ relay: null }` with no relay registration.
    fn relay_access(&self, device_id: &str) -> futures_util::future::BoxFuture<'static, Result<Value, RpcError>>;
    /// The paired computers connected now, other than the one connected as
    /// `caller` (a paired computer's id on the direct route, its relay
    /// device id on the relay); every one when `caller` is `None`
    /// (`machine/3` `otherComputers`).
    fn other_computers(&self, caller: Option<&str>) -> Vec<super::machine_update::OtherComputer>;
    /// A desktop window is attached to this runtime now, so the app on this
    /// machine can run its updater (`machine/3`, `method: "app"`).
    fn window_available(&self) -> bool;
    /// Put what the connection of `device_id` did in the machine's activity
    /// log (PRO-357): `method` succeeded in `project_id`, with `detail` (a
    /// version). Never a prompt, a command or a file's contents.
    fn note(&self, _device_id: &str, _method: &str, _project_id: Option<&str>, _detail: Option<&str>) {}
    /// `machine.rotateCredential` for the connection of `device_id`:
    /// `{ deviceToken }`, a fresh token the computer keeps in place of its own.
    fn rotate_credential(&self, _device_id: &str) -> futures_util::future::BoxFuture<'static, Result<Value, RpcError>> {
        Box::pin(async { Err(RpcError::new("method_not_found", "this runtime does not rotate credentials")) })
    }
    /// `listen` and `runsAs` of `machine.describe` (PRO-487): where the
    /// machine listens and who it answers
    /// (`crate::machine_wire::ListenStatus`), and the user its runtime runs
    /// as (`crate::listen::RunsAs`). `None`: it does not say.
    fn hosting_facts(&self) -> Option<(Value, Value)> {
        None
    }
    /// `machine.setListen` (`machine/9`): `{ listen, allowPublic? }` is
    /// written to the machine's settings; answers `{ listen }`, the status
    /// as it will be.
    fn set_listen(&self, _params: Value) -> futures_util::future::BoxFuture<'static, Result<Value, RpcError>> {
        Box::pin(async { Err(RpcError::new("method_not_found", "this runtime does not choose where it listens")) })
    }
    /// One of [`PHONE_PAIRING`] for `connection` of `device_id`; `ended` says
    /// whether that connection is gone by now.
    fn phone_pairing(&self, _device_id: &str, _connection: u64, _ended: Ended, _method: &str, _params: Value) -> futures_util::future::BoxFuture<'static, Result<Value, RpcError>> {
        Box::pin(async { Err(RpcError::new("method_not_found", "this runtime does not pair phones")) })
    }
    /// `connection` ended: a phone code made over it ends too.
    fn connection_ended(&self, _connection: u64) {}
}

/// `macos`, `linux` or `windows`, as Rust names them.
fn os_family() -> &'static str {
    std::env::consts::OS
}

/// The operating system's own version: `15.3` on macOS, `24.04` on Ubuntu.
fn os_version() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("/usr/bin/sw_vers").arg("-productVersion").output().ok()?;
        let version = String::from_utf8(output.stdout).ok()?.trim().to_string();
        (output.status.success() && !version.is_empty()).then_some(version)
    }
    // `ver` says `10.0.26100` for both 10 and 11; the build says which
    // (22000 and later are 11), so the tag reads as Windows names itself.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let output = std::process::Command::new(crate::binpath::system_tool("cmd")?).args(["/d", "/c", "ver"]).creation_flags(CREATE_NO_WINDOW).output().ok()?;
        if !output.status.success() {
            return None;
        }
        windows_version(&String::from_utf8_lossy(&output.stdout))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let release = std::fs::read_to_string("/etc/os-release").ok()?;
        release.lines().find_map(|line| line.strip_prefix("VERSION_ID=")).map(|value| value.trim_matches('"').to_string()).filter(|value| !value.is_empty())
    }
}

/// `11 (build 26100)` from `ver`'s `Microsoft Windows [Version 10.0.26100.4061]`.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_version(ver: &str) -> Option<String> {
    let version = ver.split("Version ").nth(1)?.split(']').next()?.trim();
    let mut parts = version.split('.').map(str::parse::<u32>);
    let (major, _minor, build) = (parts.next()?.ok()?, parts.next()?.ok()?, parts.next()?.ok()?);
    let release = if major == 10 && build >= 22000 { 11 } else { major };
    Some(format!("{release} (build {build})"))
}

pub(super) fn registered() -> Result<Vec<Project>, RpcError> {
    crate::store::projects::list().map(|(projects, _)| projects).map_err(RpcError::internal)
}

/// `machine.projects`: every project the machine knows, archived ones too
/// (they say so), in the store's order.
pub fn projects() -> Result<Value, RpcError> {
    let listed: Vec<Value> = registered()?.iter().map(project_row).collect();
    Ok(json!({ "projects": listed }))
}

/// One project as `machine.projects` lists it, and as `machine/6` returns
/// the one it added.
pub fn project_row(project: &Project) -> Value {
    let git = owns_git_checkout(Path::new(&project.path));
    json!({
        "projectId": project_id(&project.path),
        "name": project.name,
        "path": project.path,
        "kind": if git { "git" } else { "folder" },
        "defaultBranch": if git { crate::git::default_branch(Path::new(&project.path)) } else { None },
        "archived": project.archived,
    })
}

/// What `machine.changed` compares: the name and the project set.
pub fn fingerprint() -> Option<String> {
    let projects: Vec<(String, String, bool, bool)> = registered()
        .ok()?
        .into_iter()
        .map(|project| (project.path, project.name, project.archived, project.kind == ProjectKind::Git))
        .collect();
    Some(format!("{}\u{0}{projects:?}", crate::machine_name::current().name))
}

/// The machine's projects by path, as sessions and pipelines name theirs.
pub fn ids_by_path() -> HashMap<String, String> {
    registered().unwrap_or_default().into_iter().map(|project| (project_id(&project.path), project.path)).map(|(id, path)| (path, id)).collect()
}

#[derive(Clone)]
pub(super) struct WorktreeRegistration {
    pub path: PathBuf,
    admin: PathBuf,
    project_marker: Arc<Path>,
}

#[cfg(test)]
thread_local! {
    static TEST_WORKTREE_SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static TEST_IS_CURRENT_CHECKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

impl WorktreeRegistration {
    /// Recheck the Git pointers and their repository before authorizing a
    /// cached checkout.
    pub fn is_current(&self) -> bool {
        #[cfg(test)]
        TEST_IS_CURRENT_CHECKS.with(|count| count.set(count.get() + 1));
        let Some(registry) = self.admin.parent() else { return false };
        let Some(common) = registry.parent() else { return false };
        let marker = self.path.join(".git");
        git_link(&marker, "gitdir: ") == Some(self.admin.clone())
            && git_link(&self.admin.join("gitdir"), "") == Some(marker)
            && git_link(&self.admin.join("commondir"), "").as_deref() == Some(common)
            && self.project_uses_registry(registry, common)
    }

    fn project_uses_registry(&self, registry: &Path, common: &Path) -> bool {
        let marker = self.project_marker.as_ref();
        let git_dir = if marker.is_dir() {
            crate::paths::canonicalize(marker).ok()
        } else {
            git_link(marker, "gitdir: ")
        };
        git_dir.is_some_and(|dir| {
            dir == common || (dir.parent() == Some(registry)
                && git_link(&dir.join("gitdir"), "").as_deref() == Some(marker)
                && git_link(&dir.join("commondir"), "").as_deref() == Some(common))
        })
    }
}

/// Git writes these pointers in both directions, relative to the pointer
/// file's directory or as absolute paths.
fn git_link(file: &Path, prefix: &str) -> Option<PathBuf> {
    crate::paths::canonicalize(git_link_path(file, prefix)?).ok()
}

fn git_link_path(file: &Path, prefix: &str) -> Option<PathBuf> {
    let meta = std::fs::symlink_metadata(file).ok()?;
    if !meta.is_file() || meta.len() > 8192 {
        return None;
    }
    let mut text = String::new();
    std::fs::File::open(file).ok()?.take(8193).read_to_string(&mut text).ok()?;
    let link = text.trim_end_matches(['\r', '\n']).strip_prefix(prefix)?;
    if link.is_empty() || text.len() > 8192 {
        return None;
    }
    Some(file.parent()?.join(link))
}

/// Linked worktrees registered in this project's Git repository. A settings
/// change only affects where future worktrees are created.
pub(super) fn worktrees(project: &Path) -> Vec<WorktreeRegistration> {
    worktree_registrations(project).into_iter().filter(WorktreeRegistration::is_current).collect()
}

fn worktrees_for_owned_git(project: &Path) -> Vec<WorktreeRegistration> {
    worktree_registrations_for_owned_git(project).into_iter().filter(WorktreeRegistration::is_current).collect()
}

/// A damaged checkout can still be valuable. Its registration protects it
/// from directory mutations while the checkout marker is missing or broken.
pub(super) fn registered_worktree_paths(project: &Path) -> impl Iterator<Item = PathBuf> {
    worktree_registrations(project).into_iter().map(|registration| registration.path)
}

fn worktree_registrations(project: &Path) -> Vec<WorktreeRegistration> {
    if !owns_git_checkout(project) {
        return Vec::new();
    }
    worktree_registrations_for_owned_git(project)
}

fn worktree_registrations_for_owned_git(project: &Path) -> Vec<WorktreeRegistration> {
    #[cfg(test)]
    TEST_WORKTREE_SCANS.with(|count| count.set(count.get() + 1));
    let Some(registry) = crate::git::common_dir(project).map(|common| common.join("worktrees")) else { return Vec::new() };
    let Ok(entries) = std::fs::read_dir(&registry) else { return Vec::new() };
    let project_marker: Arc<Path> = Arc::from(project.join(".git"));
    let mut found: Vec<_> = entries.filter_map(Result::ok).filter_map(|entry| {
        let admin = entry.path();
        if !entry.file_type().ok()?.is_dir() || crate::paths::canonicalize(&admin).ok()? != admin {
            return None;
        }
        let marker = git_link_path(&admin.join("gitdir"), "")?;
        if marker.file_name()? != ".git" {
            return None;
        }
        let path = crate::paths::canonicalize(marker.parent()?).ok()?;
        let registration = WorktreeRegistration { path, admin, project_marker: project_marker.clone() };
        (registration.path != project).then_some(registration)
    }).collect();
    found.sort_by(|a, b| a.path.cmp(&b.path));
    found
}

/// A registered folder within an enclosing repository has only its own
/// filesystem scope. Git's upward discovery cannot give it a registry.
pub(super) fn owns_git_checkout(project: &Path) -> bool {
    project.join(".git").exists() && crate::git::is_own_worktree(project)
}

/// Lightweight metadata fingerprint of `<project>/.git` so cached git-checkout
/// ownership invalidates immediately when `.git` is created, removed, or replaced.
#[derive(Clone, Copy, PartialEq, Eq)]
struct GitMarkerStamp {
    is_dir: bool,
    is_file: bool,
    is_symlink: bool,
    len: u64,
    modified: Option<std::time::SystemTime>,
}

fn git_marker_stamp(project: &Path) -> Option<GitMarkerStamp> {
    let meta = std::fs::symlink_metadata(project.join(".git")).ok()?;
    let ft = meta.file_type();
    Some(GitMarkerStamp {
        is_dir: ft.is_dir(),
        is_file: ft.is_file(),
        is_symlink: ft.is_symlink(),
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

struct CachedGitCheckout {
    owns: bool,
    checked_at: Instant,
    marker: Option<GitMarkerStamp>,
}

/// One project as the calls that name it are served: its canonical folder,
/// and the files and Git of that folder alone.
pub struct ServedProject {
    /// `None` for a cloud workspace or `--project-root` runtime's one root.
    pub id: Option<String>,
    pub root: PathBuf,
    pub files: Arc<WorkspaceFiles>,
    pub git: WorkspaceGit,
    refreshed: Mutex<Option<Instant>>,
    git_checkout: Mutex<Option<CachedGitCheckout>>,
    #[cfg(test)]
    git_checkout_probes: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    worktree_refreshes: std::sync::atomic::AtomicUsize,
}

/// Result of a fresh Git discovery for a [`ServedProject`].
pub(super) struct RefreshedWorktrees {
    owns_git: bool,
    worktrees: Vec<WorktreeRegistration>,
}

impl ServedProject {
    /// The one root of a workspace runtime, served as before `machine/1`.
    pub fn workspace(root: PathBuf) -> Self {
        let files = Arc::new(WorkspaceFiles::new(root.clone()));
        Self {
            id: None,
            git: WorkspaceGit::new(root.clone(), files.clone()),
            files,
            root,
            refreshed: Mutex::new(None),
            git_checkout: Mutex::new(None),
            #[cfg(test)]
            git_checkout_probes: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            worktree_refreshes: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    fn machine(id: String, root: PathBuf) -> Self {
        let files = Arc::new(WorkspaceFiles::for_machine_project(root.clone()));
        Self {
            id: Some(id),
            git: WorkspaceGit::for_project(root.clone(), files.clone()),
            files,
            root,
            refreshed: Mutex::new(None),
            git_checkout: Mutex::new(None),
            #[cfg(test)]
            git_checkout_probes: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            worktree_refreshes: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    /// Whether this project root owns its own Git checkout, cached for
    /// [`WORKTREES_FRESH_FOR`] and invalidated immediately whenever `<root>/.git`
    /// appears, disappears, or changes metadata.
    pub(super) fn owns_git_checkout(&self) -> bool {
        let marker = git_marker_stamp(&self.root);
        {
            let cache = self.git_checkout.lock().unwrap();
            if let Some(cached) = cache.as_ref() {
                if cached.checked_at.elapsed() < WORKTREES_FRESH_FOR && cached.marker == marker {
                    return cached.owns;
                }
            }
        }
        let owns = if marker.is_some() {
            #[cfg(test)]
            self.git_checkout_probes.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            owns_git_checkout(&self.root)
        } else {
            false
        };
        self.record_git_checkout(owns, marker);
        owns
    }

    fn record_git_checkout(&self, owns: bool, marker: Option<GitMarkerStamp>) {
        let mut cache = self.git_checkout.lock().unwrap();
        *cache = Some(CachedGitCheckout { owns, checked_at: Instant::now(), marker });
    }

    #[cfg(test)]
    pub(super) fn git_checkout_probes(&self) -> usize {
        self.git_checkout_probes.load(std::sync::atomic::Ordering::Relaxed)
    }

    #[cfg(test)]
    pub(super) fn worktree_refreshes(&self) -> usize {
        self.worktree_refreshes.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Bring the worktrees an absolute path may name up to date, at most
    /// every [`WORKTREES_FRESH_FOR`]: one made since is reachable, one
    /// removed is not. Only a machine project has any.
    pub fn refresh(&self) {
        let _ = self.refresh_if_stale();
    }

    /// Like [`Self::refresh`], returning `Some(RefreshedWorktrees)` when Git
    /// discovery ran during this call, or `None` when the cached list was
    /// still within [`WORKTREES_FRESH_FOR`].
    pub(super) fn refresh_if_stale(&self) -> Option<RefreshedWorktrees> {
        self.id.as_ref()?;
        let mut refreshed = self.refreshed.lock().unwrap();
        if refreshed.is_some_and(|at| at.elapsed() < WORKTREES_FRESH_FOR) {
            return None;
        }
        let discovered = self.discover_worktrees_uncached();
        self.files.set_worktrees(discovered.worktrees.clone());
        *refreshed = Some(Instant::now());
        Some(discovered)
    }

    /// Force an immediate worktree discovery from Git, updating both the
    /// project's file scope and its freshness timestamps.
    pub(super) fn refresh_worktrees_now(&self) -> RefreshedWorktrees {
        let mut refreshed = self.refreshed.lock().unwrap();
        let discovered = self.discover_worktrees_uncached();
        self.files.set_worktrees(discovered.worktrees.clone());
        if self.id.is_some() {
            *refreshed = Some(Instant::now());
        }
        discovered
    }

    fn discover_worktrees_uncached(&self) -> RefreshedWorktrees {
        #[cfg(test)]
        self.worktree_refreshes.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let marker = git_marker_stamp(&self.root);
        let owns_git = if marker.is_some() {
            #[cfg(test)]
            self.git_checkout_probes.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            owns_git_checkout(&self.root)
        } else {
            false
        };
        let worktrees = if owns_git { worktrees_for_owned_git(&self.root) } else { Vec::new() };
        self.record_git_checkout(owns_git, marker);
        RefreshedWorktrees { owns_git, worktrees }
    }

    /// The session's authorized checkout in fs/1 and git/1 coordinates.
    pub fn session_checkout(&self, session: &crate::store::index::SessionEntry) -> Option<(String, Option<String>)> {
        session_checkout(&self.root, &self.files, session, || self.owns_git_checkout())
    }
}

pub(super) fn session_checkout(
    root: &Path, files: &WorkspaceFiles, session: &crate::store::index::SessionEntry, project_has_git: impl FnOnce() -> bool,
) -> Option<(String, Option<String>)> {
    if session.worktree_removed {
        return None;
    }
    let cwd = match crate::paths::canonicalize(&session.cwd) {
        Ok(cwd) => cwd.is_dir().then_some(cwd),
        Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => None,
        Err(_) => return None,
    };
    let (path, exact) = match cwd {
        Some(cwd) => (cwd, false),
        None => (crate::paths::canonicalize(session.checkout_root()?).ok()?, true),
    };
    if !path.is_dir() {
        return None;
    }
    let mut checkout = files.containing_worktree(&path);
    if checkout.is_none() && path != root && (exact || session.worktree_name.is_some() || !path.starts_with(root)) {
        // A newly created checkout can arrive before the next discovery.
        files.set_worktrees(worktrees(root));
        checkout = files.containing_worktree(&path);
    }
    if let Some(checkout) = checkout.filter(|checkout| !exact || *checkout == path) {
        let name = files.relative(&checkout);
        return Some((name.clone(), Some(name)));
    }
    if path != root && (exact || !path.starts_with(root)) {
        return None;
    }
    // Containment is not checkout identity: a separately registered nested
    // project (or any other repository) under the root is a different Git
    // repository, so the root's checkout is never that session's to use.
    let own_repository = path.ancestors().take_while(|dir| *dir != root).all(|dir| !dir.join(".git").exists());
    Some((String::new(), (own_repository && project_has_git()).then(|| ".".into())))
}

/// A machine's projects as served, made when first named and kept while
/// their folder stays the same.
#[derive(Default)]
pub struct Projects {
    served: Mutex<HashMap<String, Arc<ServedProject>>>,
}

impl Projects {
    /// The project `id` names, read from the store each time so a project
    /// added or removed on the machine is served or refused at once.
    pub fn get(&self, id: &str) -> Result<Arc<ServedProject>, RpcError> {
        let project = registered()?.into_iter().find(|project| project_id(&project.path) == id);
        let Some(project) = project else {
            self.served.lock().unwrap().remove(id);
            return Err(RpcError::not_found(format!("no project {id} on this machine")));
        };
        self.get_at(id, &project.path)
    }

    /// Use a path from the registered-project snapshot used to list sessions.
    pub fn get_at(&self, id: &str, path: &str) -> Result<Arc<ServedProject>, RpcError> {
        let (project, _) = self.get_at_with_refresh(id, path)?;
        Ok(project)
    }

    /// Like [`Self::get_at`], also returning the freshly discovered Git
    /// ownership and worktrees when [`ServedProject::refresh_if_stale`] ran
    /// during this call.
    pub(super) fn get_at_with_refresh(
        &self,
        id: &str,
        path: &str,
    ) -> Result<(Arc<ServedProject>, Option<RefreshedWorktrees>), RpcError> {
        let root = crate::paths::canonicalize(path).map_err(|_| RpcError::not_found(format!("the folder of project {id} is gone")))?;
        let mut served = self.served.lock().unwrap();
        if let Some(existing) = served.get(id).filter(|existing| existing.root == root) {
            let existing = existing.clone();
            drop(served);
            let fresh = existing.refresh_if_stale();
            return Ok((existing, fresh));
        }
        let fresh_project = Arc::new(ServedProject::machine(id.to_string(), root));
        served.insert(id.to_string(), fresh_project.clone());
        drop(served);
        let fresh = fresh_project.refresh_if_stale();
        Ok((fresh_project, fresh))
    }

    /// Every project served so far: searches and uploads live in each.
    pub fn served(&self) -> Vec<Arc<ServedProject>> {
        self.served.lock().unwrap().values().cloned().collect()
    }
}

/// Result of canonicalizing a session's directory path within a single pass.
#[derive(Clone)]
enum CanonicalDir {
    Dir(PathBuf),
    /// Missing, not a directory, or a path component was not a directory.
    NotDirOrMissing,
    /// Any other I/O error: fails `cwd` without falling back to `checkout_root`.
    OtherError,
}

/// Per-project checkout state cached for the lifetime of a single
/// [`SessionCheckoutPass`].
struct ProjectPassState {
    project: Arc<ServedProject>,
    /// Worktree registrations keyed by canonical path, paired with whether
    /// `is_current()` has been verified in this pass (`None` means copied from
    /// `WorkspaceFiles` and verified lazily on first match).
    worktrees: HashMap<PathBuf, (WorktreeRegistration, Option<bool>)>,
    /// Whether worktrees were freshly discovered from Git during this pass.
    refreshed: bool,
    /// Memoized `project.owns_git_checkout()` for this pass.
    has_git: Option<bool>,
    /// Memoized `own_repository` checks for directories strictly under `root`.
    own_repo_dirs: HashMap<PathBuf, bool>,
}

impl ProjectPassState {
    fn new(project: Arc<ServedProject>, fresh: Option<RefreshedWorktrees>) -> Self {
        let (worktrees, refreshed, has_git) = match fresh {
            Some(discovered) => (
                discovered.worktrees.into_iter().map(|reg| (reg.path.clone(), (reg, Some(true)))).collect(),
                true,
                Some(discovered.owns_git),
            ),
            None => (
                project.files.worktrees_snapshot().into_iter().map(|reg| (reg.path.clone(), (reg, None))).collect(),
                false,
                None,
            ),
        };
        Self {
            project,
            worktrees,
            refreshed,
            has_git,
            own_repo_dirs: HashMap::new(),
        }
    }

    fn containing_worktree(&mut self, path: &Path) -> Option<PathBuf> {
        if self.worktrees.is_empty() {
            return None;
        }
        // `Path::ancestors()` yields component prefixes longest-first, so the
        // first current match equals `max_by_key(|w| w.path.as_os_str().len())`.
        for ancestor in path.ancestors() {
            if let Some((registration, verified)) = self.worktrees.get_mut(ancestor) {
                let current = *verified.get_or_insert_with(|| registration.is_current());
                if current {
                    return Some(registration.path.clone());
                }
            }
        }
        None
    }

    fn refresh_worktrees(&mut self) {
        let discovered = self.project.refresh_worktrees_now();
        self.worktrees = discovered.worktrees.into_iter().map(|reg| (reg.path.clone(), (reg, Some(true)))).collect();
        self.has_git = Some(discovered.owns_git);
        self.refreshed = true;
    }

    fn has_git(&mut self) -> bool {
        let project = &self.project;
        *self.has_git.get_or_insert_with(|| project.owns_git_checkout())
    }

    fn is_own_repository(&mut self, path: &Path) -> bool {
        let root = self.project.root.as_path();
        if path == root {
            return true;
        }
        if let Some(&cached) = self.own_repo_dirs.get(path) {
            return cached;
        }
        let mut chain = Vec::new();
        let mut current = Some(path);
        let mut result = true;
        while let Some(dir) = current {
            if dir == root {
                break;
            }
            if let Some(&cached) = self.own_repo_dirs.get(dir) {
                result = cached;
                break;
            }
            if dir.join(".git").exists() {
                result = false;
                chain.push(dir.to_path_buf());
                break;
            }
            chain.push(dir.to_path_buf());
            current = dir.parent();
        }
        for dir in chain {
            self.own_repo_dirs.insert(dir, result);
        }
        result
    }

    fn resolve_checkout(
        &mut self,
        path: &Path,
        exact: bool,
        session: &crate::store::index::SessionEntry,
    ) -> Option<(String, Option<String>)> {
        let is_root = path == self.project.root;
        let under_root = is_root || path.starts_with(&self.project.root);
        let mut checkout = self.containing_worktree(path);
        if checkout.is_none()
            && !is_root
            && (exact || session.worktree_name.is_some() || !under_root)
            && !self.refreshed
        {
            // A newly created checkout can arrive before the next discovery.
            // Refresh at most once per project per pass so pruned or stale
            // sessions do not re-spawn Git on every miss.
            self.refresh_worktrees();
            checkout = self.containing_worktree(path);
        }
        if let Some(checkout) = checkout.filter(|checkout| !exact || *checkout == path) {
            let name = self.project.files.relative(&checkout);
            return Some((name.clone(), Some(name)));
        }
        if !is_root && (exact || !under_root) {
            return None;
        }
        // Containment is not checkout identity: a separately registered nested
        // project (or any other repository) under the root is a different Git
        // repository, so the root's checkout is never that session's to use.
        let own_repository = self.is_own_repository(path);
        Some((String::new(), (own_repository && self.has_git()).then(|| ".".into())))
    }
}

/// Scoped per-pass checkout resolver for multi-session wire serialization
/// (`session.list` and `broadcast_sessions`).
///
/// Created once at the start of a serialization pass and dropped when it ends:
/// - each project's Git worktree registry is refreshed at most once per pass;
/// - `WorktreeRegistration::is_current()`, canonical directory lookups, project
///   Git ownership, and nested-`.git` ancestor checks are memoized within the
///   pass only, leaving single-session and file-RPC containment verification
///   unchanged.
#[derive(Default)]
pub struct SessionCheckoutPass {
    machine_projects: HashMap<String, Option<PathBuf>>,
    projects: HashMap<PathBuf, ProjectPassState>,
    canonical_dirs: HashMap<String, CanonicalDir>,
}

impl SessionCheckoutPass {
    fn canonicalize_dir(&mut self, raw: &str) -> CanonicalDir {
        if let Some(cached) = self.canonical_dirs.get(raw) {
            return cached.clone();
        }
        let resolved = match crate::paths::canonicalize(raw) {
            Ok(path) if path.is_dir() => CanonicalDir::Dir(path),
            Ok(_) => CanonicalDir::NotDirOrMissing,
            Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => CanonicalDir::NotDirOrMissing,
            Err(_) => CanonicalDir::OtherError,
        };
        self.canonical_dirs.insert(raw.to_string(), resolved.clone());
        resolved
    }

    fn resolve_session_dir(&mut self, session: &crate::store::index::SessionEntry) -> Option<(PathBuf, bool)> {
        match self.canonicalize_dir(&session.cwd) {
            CanonicalDir::Dir(cwd) => Some((cwd, false)),
            CanonicalDir::OtherError => None,
            CanonicalDir::NotDirOrMissing => match self.canonicalize_dir(session.checkout_root()?) {
                CanonicalDir::Dir(root) => Some((root, true)),
                CanonicalDir::NotDirOrMissing | CanonicalDir::OtherError => None,
            },
        }
    }

    /// Resolve a session's authorized checkout for a machine project within
    /// this pass, caching project lookup and refreshing worktrees at most once
    /// per project.
    pub fn session_checkout_for_machine(
        &mut self,
        projects: &Projects,
        id: &str,
        project_path: &str,
        session: &crate::store::index::SessionEntry,
    ) -> Option<(String, Option<String>)> {
        if session.worktree_removed {
            return None;
        }
        let (path, exact) = self.resolve_session_dir(session)?;
        let root = match self.machine_projects.get(project_path) {
            Some(Some(root)) => root.clone(),
            Some(None) => return None,
            None => match projects.get_at_with_refresh(id, project_path) {
                Ok((served, fresh)) => {
                    let root = served.root.clone();
                    self.projects
                        .entry(root.clone())
                        .or_insert_with(|| ProjectPassState::new(served, fresh));
                    self.machine_projects.insert(project_path.to_string(), Some(root.clone()));
                    root
                }
                Err(_) => {
                    self.machine_projects.insert(project_path.to_string(), None);
                    return None;
                }
            },
        };
        self.projects.get_mut(&root)?.resolve_checkout(&path, exact, session)
    }

    /// Resolve a session's authorized checkout against a known [`ServedProject`]
    /// within this pass.
    #[cfg(test)]
    pub(super) fn session_checkout(
        &mut self,
        project: &Arc<ServedProject>,
        session: &crate::store::index::SessionEntry,
    ) -> Option<(String, Option<String>)> {
        if session.worktree_removed {
            return None;
        }
        let (path, exact) = self.resolve_session_dir(session)?;
        let state = self
            .projects
            .entry(project.root.clone())
            .or_insert_with(|| ProjectPassState::new(project.clone(), None));
        state.resolve_checkout(&path, exact, session)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_is_named_by_its_release_and_build_not_its_kernel_version() {
        assert_eq!(windows_version("\r\nMicrosoft Windows [Version 10.0.26100.4061]\r\n").as_deref(), Some("11 (build 26100)"));
        assert_eq!(windows_version("Microsoft Windows [Version 10.0.22000.1]").as_deref(), Some("11 (build 22000)"));
        assert_eq!(windows_version("Microsoft Windows [Version 10.0.19045.5737]").as_deref(), Some("10 (build 19045)"));
        assert_eq!(windows_version("Microsoft Windows [Version 10.0]"), None);
        assert_eq!(windows_version("not a version"), None);
    }

    #[test]
    fn project_ids_match_the_architecture_notes_vectors() {
        assert_eq!(project_id("/Users/me/code/terminalx"), "1_xp39fWQj0RTKD0");
        assert_eq!(project_id("/home/me/repos/terminalx"), "oV5UO5z-ckp09tDS");
        let id = project_id("/any/where");
        assert_eq!(id.len(), 16);
        assert!(id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')));
    }

    #[test]
    fn project_calls_are_the_ones_that_name_no_runtime_object() {
        for method in ["session.create", "fs.read", "fs.watch", "fs.search", "git.status", "git.repositories"] {
            assert!(needs_project(method, &json!({})), "{method}");
        }
        assert!(needs_project("pty.create", &json!({ "sessionId": null })));
        for (method, params) in [("pty.create", json!({ "sessionId": "s" })), ("fs.cancel", json!({})), ("fs.unwatch", json!({})), ("session.list", json!({})), ("pipeline.act", json!({}))] {
            assert!(!needs_project(method, &params), "{method}");
        }
    }

    #[test]
    fn served_project_caches_git_checkout_ownership_and_invalidates_on_git_marker_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(dir.path()).unwrap().join("proj");
        std::fs::create_dir_all(&root).unwrap();

        let project = ServedProject::machine(project_id(&root.to_string_lossy()), root.clone());
        let session: crate::store::index::SessionEntry = serde_json::from_value(json!({
            "id": "sess-cache",
            "projectPath": root.to_string_lossy(),
            "cwd": root.to_string_lossy(),
            "title": "Cache test",
            "created": "",
            "modified": "",
        }))
        .unwrap();

        // Plain folder without `.git`: never spawns git.
        for _ in 0..10 {
            assert_eq!(project.session_checkout(&session), Some((String::new(), None)));
        }
        assert_eq!(project.git_checkout_probes(), 0);

        // Initializing `.git` invalidates the cached non-git state immediately, then caches across repeated calls.
        crate::cloud_agents::launch::init_blank_repository(&root, "main").unwrap();
        for _ in 0..50 {
            assert_eq!(project.session_checkout(&session), Some((String::new(), Some(".".into()))));
        }
        assert_eq!(project.git_checkout_probes(), 1, "repeated session_checkout calls must reuse cached ownership");

        // Removing `.git` invalidates immediately without waiting for TTL or spawning git.
        std::fs::remove_dir_all(root.join(".git")).unwrap();
        assert_eq!(project.session_checkout(&session), Some((String::new(), None)));
        assert_eq!(project.git_checkout_probes(), 1);

        // Re-initializing `.git` is detected immediately on the next call.
        crate::cloud_agents::launch::init_blank_repository(&root, "main").unwrap();
        assert_eq!(project.session_checkout(&session), Some((String::new(), Some(".".into()))));
        assert_eq!(project.git_checkout_probes(), 2);

        // `refresh()` primes the cache so follow-up `session_checkout` calls perform zero extra probes.
        let fresh = ServedProject::machine(project_id(&root.to_string_lossy()), root);
        fresh.refresh();
        assert_eq!(fresh.git_checkout_probes(), 1);
        for _ in 0..50 {
            assert_eq!(fresh.session_checkout(&session), Some((String::new(), Some(".".into()))));
        }
        assert_eq!(fresh.git_checkout_probes(), 1);
    }

    fn git_in(dir: &Path, args: &[&str]) {
        let output = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn make_test_session(
        id: &str,
        project_path: &Path,
        cwd: &Path,
        worktree_name: Option<&str>,
        worktree_removed: bool,
        checkout_root: Option<&Path>,
    ) -> crate::store::index::SessionEntry {
        let mut entry: crate::store::index::SessionEntry = serde_json::from_value(json!({
            "id": id,
            "projectPath": project_path.to_string_lossy(),
            "cwd": cwd.to_string_lossy(),
            "worktreeName": worktree_name,
            "worktreeRemoved": worktree_removed,
            "title": id,
            "created": "",
            "modified": "",
        }))
        .unwrap();
        if let Some(root) = checkout_root {
            entry.set_checkout_root(root.to_str());
        }
        entry
    }

    fn reset_test_counters() {
        TEST_WORKTREE_SCANS.with(|c| c.set(0));
        TEST_IS_CURRENT_CHECKS.with(|c| c.set(0));
    }

    fn test_worktree_scans() -> usize {
        TEST_WORKTREE_SCANS.with(std::cell::Cell::get)
    }

    fn test_is_current_checks() -> usize {
        TEST_IS_CURRENT_CHECKS.with(std::cell::Cell::get)
    }

    #[test]
    fn session_checkout_pass_matches_unbatched_across_checkouts_and_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let base = crate::paths::canonicalize(dir.path()).unwrap();
        let root = base.join("proj");
        std::fs::create_dir_all(&root).unwrap();
        crate::cloud_agents::launch::init_blank_repository(&root, "main").unwrap();
        std::fs::write(root.join("README.md"), "hello\n").unwrap();
        git_in(&root, &["add", "README.md"]);
        git_in(&root, &["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "init"]);

        // External worktree, nested-inside-project worktree, and nested worktree inside worktree.
        let ext_wt = base.join("worktrees/ext-one");
        std::fs::create_dir_all(ext_wt.parent().unwrap()).unwrap();
        git_in(&root, &["worktree", "add", "-q", "-b", "ext-one", ext_wt.to_str().unwrap()]);
        let ext_sub = ext_wt.join("packages/ui");
        std::fs::create_dir_all(&ext_sub).unwrap();

        let inner_wt = root.join("nested/in-repo-wt");
        std::fs::create_dir_all(inner_wt.parent().unwrap()).unwrap();
        git_in(&root, &["worktree", "add", "-q", "-b", "in-repo", inner_wt.to_str().unwrap()]);
        let inner_sub = inner_wt.join("src");
        std::fs::create_dir_all(&inner_sub).unwrap();

        let outer_wt = base.join("worktrees/outer");
        git_in(&root, &["worktree", "add", "-q", "-b", "outer", outer_wt.to_str().unwrap()]);
        let deeper_wt = outer_wt.join("deeper");
        git_in(&root, &["worktree", "add", "-q", "-b", "deeper", deeper_wt.to_str().unwrap()]);
        let deeper_sub = deeper_wt.join("sub");
        std::fs::create_dir_all(&deeper_sub).unwrap();

        // Regular subdir inside main repo + separately initialized nested repo under root.
        let main_sub = root.join("crates/core");
        std::fs::create_dir_all(&main_sub).unwrap();
        let separate_nested = root.join("vendor/other-repo");
        std::fs::create_dir_all(&separate_nested).unwrap();
        crate::cloud_agents::launch::init_blank_repository(&separate_nested, "main").unwrap();
        let separate_nested_sub = separate_nested.join("lib");
        std::fs::create_dir_all(&separate_nested_sub).unwrap();

        // Pruned/stale directory outside root + missing directory + file at cwd.
        let stale_dir = base.join("worktrees/pruned-wt");
        std::fs::create_dir_all(&stale_dir).unwrap();
        let unrelated_dir = base.join("unrelated");
        std::fs::create_dir_all(&unrelated_dir).unwrap();
        let missing_dir = ext_wt.join("deleted-subdir");
        let file_cwd = ext_wt.join("not-a-dir.txt");
        std::fs::write(&file_cwd, "file").unwrap();

        // Plain non-git folder project.
        let plain_root = base.join("plain-folder");
        std::fs::create_dir_all(plain_root.join("sub")).unwrap();

        // Symlink alias to external worktrees (unix).
        #[cfg(unix)]
        let alias = {
            let alias = base.join("wt-alias");
            std::os::unix::fs::symlink(base.join("worktrees"), &alias).unwrap();
            alias
        };

        let mut cases = vec![
            make_test_session("main-root", &root, &root, None, false, None),
            make_test_session("main-sub", &root, &main_sub, None, false, None),
            make_test_session("main-sub-wt-name", &root, &main_sub, Some("stale-name"), false, None),
            make_test_session("ext-root", &root, &ext_wt, Some("ext-one"), false, None),
            make_test_session("ext-sub", &root, &ext_sub, Some("ext-one"), false, None),
            make_test_session("inner-root", &root, &inner_wt, Some("in-repo"), false, None),
            make_test_session("inner-sub", &root, &inner_sub, Some("in-repo"), false, None),
            make_test_session("deeper-sub", &root, &deeper_sub, Some("deeper"), false, None),
            make_test_session("separate-nested", &root, &separate_nested_sub, None, false, None),
            make_test_session("pruned-stale", &root, &stale_dir, Some("pruned"), false, None),
            make_test_session("unrelated-dir", &root, &unrelated_dir, None, false, None),
            make_test_session("removed-flag", &root, &ext_wt, Some("ext-one"), true, None),
            make_test_session("missing-cwd-exact-wt", &root, &missing_dir, Some("ext-one"), false, Some(&ext_wt)),
            make_test_session("missing-cwd-non-exact-sub", &root, &missing_dir, Some("ext-one"), false, Some(&ext_sub)),
            make_test_session("file-cwd-exact-wt", &root, &file_cwd, Some("ext-one"), false, Some(&ext_wt)),
            make_test_session("missing-cwd-exact-main", &root, &missing_dir, None, false, Some(&root)),
            make_test_session("missing-cwd-no-fallback", &root, &missing_dir, Some("ext-one"), false, None),
        ];
        #[cfg(unix)]
        cases.push(make_test_session("symlink-ext-sub", &root, &alias.join("ext-one/packages/ui"), Some("ext-one"), false, None));

        let proj_id = project_id(&root.to_string_lossy());
        let unbatched = Arc::new(ServedProject::machine(proj_id.clone(), root.clone()));
        unbatched.refresh();
        let batched_projects = Projects::default();
        let mut pass = SessionCheckoutPass::default();
        let mut direct_pass = SessionCheckoutPass::default();

        for session in &cases {
            let expected = unbatched.session_checkout(session);
            let actual = pass.session_checkout_for_machine(&batched_projects, &proj_id, &session.project_path, session);
            assert_eq!(actual, expected, "mismatch for session {}", session.id);
            let direct = direct_pass.session_checkout(&unbatched, session);
            assert_eq!(direct, expected, "direct pass mismatch for session {}", session.id);
        }

        // Plain folder project and missing project directory parity.
        let plain_id = project_id(&plain_root.to_string_lossy());
        let plain_unbatched = ServedProject::machine(plain_id.clone(), plain_root.clone());
        let plain_session = make_test_session("plain-sub", &plain_root, &plain_root.join("sub"), None, false, None);
        assert_eq!(
            pass.session_checkout_for_machine(&batched_projects, &plain_id, &plain_session.project_path, &plain_session),
            plain_unbatched.session_checkout(&plain_session)
        );
        let gone_root = base.join("does-not-exist");
        let gone_session = make_test_session("gone-proj", &gone_root, &unrelated_dir, None, false, None);
        assert_eq!(
            pass.session_checkout_for_machine(&batched_projects, &project_id(&gone_root.to_string_lossy()), &gone_session.project_path, &gone_session),
            None
        );

        // Tamper with `deeper` worktree's `.git` link while cached (within TTL):
        // the next pass must fall back to `outer`, matching unbatched `session_checkout`.
        let deeper_git_file = deeper_wt.join(".git");
        let saved_deeper_git = std::fs::read(&deeper_git_file).unwrap();
        std::fs::write(&deeper_git_file, "gitdir: /nonexistent\n").unwrap();
        let mut tamper_pass = SessionCheckoutPass::default();
        let deeper_session = make_test_session("deeper-after-tamper", &root, &deeper_sub, Some("deeper"), false, None);
        let expected_after_tamper = unbatched.session_checkout(&deeper_session);
        let actual_after_tamper = tamper_pass.session_checkout_for_machine(&batched_projects, &proj_id, &deeper_session.project_path, &deeper_session);
        assert_eq!(actual_after_tamper, expected_after_tamper);
        assert_eq!(actual_after_tamper, Some((outer_wt.to_string_lossy().into_owned(), Some(outer_wt.to_string_lossy().into_owned()))));
        std::fs::write(&deeper_git_file, saved_deeper_git).unwrap();

        // Symlink swap between passes must be rejected immediately on the next pass.
        #[cfg(unix)]
        {
            std::fs::create_dir_all(unrelated_dir.join("ext-one/packages/ui")).unwrap();
            std::fs::remove_file(&alias).unwrap();
            std::os::unix::fs::symlink(&unrelated_dir, &alias).unwrap();
            let symlink_session = make_test_session("symlink-swapped", &root, &alias.join("ext-one/packages/ui"), Some("ext-one"), false, None);
            let mut swap_pass = SessionCheckoutPass::default();
            assert_eq!(
                swap_pass.session_checkout_for_machine(&batched_projects, &proj_id, &symlink_session.project_path, &symlink_session),
                None
            );
            assert_eq!(unbatched.session_checkout(&symlink_session), None);
        }
    }

    #[test]
    fn session_checkout_pass_bounds_refreshes_and_discovers_new_worktrees_next_pass() {
        let dir = tempfile::tempdir().unwrap();
        let base = crate::paths::canonicalize(dir.path()).unwrap();
        let root = base.join("proj");
        std::fs::create_dir_all(&root).unwrap();
        crate::cloud_agents::launch::init_blank_repository(&root, "main").unwrap();
        std::fs::write(root.join("README.md"), "hello\n").unwrap();
        git_in(&root, &["add", "README.md"]);
        git_in(&root, &["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "init"]);

        let wt_dir = base.join("worktrees");
        std::fs::create_dir_all(&wt_dir).unwrap();
        let mut live_wts = Vec::new();
        for i in 0..5 {
            let wt = wt_dir.join(format!("wt-{i}"));
            git_in(&root, &["worktree", "add", "-q", "-b", &format!("br-{i}"), wt.to_str().unwrap()]);
            live_wts.push(wt);
        }
        let stale = base.join("stale-pruned");
        std::fs::create_dir_all(&stale).unwrap();

        // 250 sessions: 150 hits across live worktrees + main checkout, 100 pruned misses.
        let mut sessions = Vec::with_capacity(250);
        for i in 0..150 {
            let (cwd, wt_name) = if i % 6 == 0 {
                (root.as_path(), None)
            } else {
                (live_wts[i % live_wts.len()].as_path(), Some("live"))
            };
            sessions.push(make_test_session(&format!("hit-{i}"), &root, cwd, wt_name, false, None));
        }
        for i in 0..100 {
            sessions.push(make_test_session(&format!("miss-{i}"), &root, &stale, Some("pruned"), false, None));
        }

        let proj_id = project_id(&root.to_string_lossy());
        let projects = Projects::default();

        // Pass 1 (cold project): `get_at_with_refresh` refreshes once; 100 misses trigger 0 extra refreshes.
        reset_test_counters();
        let mut pass1 = SessionCheckoutPass::default();
        for session in &sessions {
            let res = pass1.session_checkout_for_machine(&projects, &proj_id, &session.project_path, session);
            if session.id.starts_with("miss-") {
                assert_eq!(res, None);
            } else {
                assert!(res.is_some(), "expected checkout for {}", session.id);
            }
        }
        let served = projects.get_at(&proj_id, &root.to_string_lossy()).unwrap();
        assert_eq!(served.worktree_refreshes(), 1, "cold pass with 100 misses must refresh worktrees once");
        assert_eq!(test_worktree_scans(), 1, "cold pass with 100 misses must scan git worktrees once");

        // Pass 2 (warm project inside WORKTREES_FRESH_FOR, 100 misses): refreshes at most once.
        reset_test_counters();
        let mut pass2 = SessionCheckoutPass::default();
        for session in &sessions {
            let _ = pass2.session_checkout_for_machine(&projects, &proj_id, &session.project_path, session);
        }
        assert_eq!(served.worktree_refreshes(), 2, "warm pass with 100 misses must add at most 1 refresh");
        assert_eq!(test_worktree_scans(), 1, "warm pass with 100 misses must scan git worktrees once");
        assert!(
            test_is_current_checks() <= 15,
            "pass must memoize is_current() per worktree instead of re-checking on all 250 sessions (got {})",
            test_is_current_checks()
        );

        // Pass 3 (warm project, hits only): 0 refreshes and at most 1 is_current() per unique worktree.
        reset_test_counters();
        let mut pass3 = SessionCheckoutPass::default();
        for session in sessions.iter().filter(|s| s.id.starts_with("hit-")) {
            assert!(pass3.session_checkout_for_machine(&projects, &proj_id, &session.project_path, session).is_some());
        }
        assert_eq!(served.worktree_refreshes(), 2, "hits-only warm pass must not spawn git refresh");
        assert_eq!(test_worktree_scans(), 0);
        assert_eq!(test_is_current_checks(), live_wts.len(), "each live worktree verified exactly once per pass");

        // Create a brand-new worktree between pass 3 and pass 4 (still inside WORKTREES_FRESH_FOR TTL):
        // pass 4 must discover it immediately on first miss.
        let added_wt = wt_dir.join("wt-added-between-passes");
        git_in(&root, &["worktree", "add", "-q", "-b", "added-branch", added_wt.to_str().unwrap()]);
        let added_session = make_test_session("added", &root, &added_wt, Some("added-branch"), false, None);
        reset_test_counters();
        let mut pass4 = SessionCheckoutPass::default();
        let added_checkout = pass4.session_checkout_for_machine(&projects, &proj_id, &added_session.project_path, &added_session);
        let expected_path = added_wt.to_string_lossy().into_owned();
        assert_eq!(added_checkout, Some((expected_path.clone(), Some(expected_path))));
        assert_eq!(served.worktree_refreshes(), 3);
        assert_eq!(test_worktree_scans(), 1);
    }

    #[test]
    #[ignore = "real git benchmark comparing unbatched vs SessionCheckoutPass"]
    fn bench_session_checkout_pass_before_and_after() {
        let dir = tempfile::tempdir().unwrap();
        let base = crate::paths::canonicalize(dir.path()).unwrap();
        let root = base.join("repo");
        std::fs::create_dir_all(&root).unwrap();
        crate::cloud_agents::launch::init_blank_repository(&root, "main").unwrap();
        std::fs::write(root.join("README.md"), "hello\n").unwrap();
        git_in(&root, &["add", "README.md"]);
        git_in(&root, &["-c", "user.name=bench", "-c", "user.email=bench@example.com", "commit", "-qm", "init"]);

        let wt_dir = base.join("worktrees");
        std::fs::create_dir_all(&wt_dir).unwrap();
        let mut live_wts = Vec::new();
        for w in 0..10 {
            let wt = wt_dir.join(format!("wt-{w}"));
            git_in(&root, &["worktree", "add", "-q", "-b", &format!("branch-{w}"), wt.to_str().unwrap()]);
            live_wts.push(wt);
        }
        let stale_dir = base.join("stale-wt");
        std::fs::create_dir_all(&stale_dir).unwrap();
        let proj_id = project_id(&root.to_string_lossy());

        for (label, total, misses) in [
            ("NORMAL (50 sessions, 2 misses)", 50usize, 2usize),
            ("BAD-1 (1,000 sessions, 100 misses)", 1000usize, 100usize),
            ("BAD-2 (2,000 sessions, 250 misses)", 2000usize, 250usize),
        ] {
            let mut sessions = Vec::with_capacity(total);
            for i in 0..(total - misses) {
                let wt = &live_wts[i % live_wts.len()];
                sessions.push(make_test_session(&format!("s-{i}"), &root, wt, Some("wt"), false, None));
            }
            for i in 0..misses {
                sessions.push(make_test_session(&format!("m-{i}"), &root, &stale_dir, Some("stale"), false, None));
            }

            // BEFORE: unbatched `Projects::get_at` + `ServedProject::session_checkout` per session.
            let projects_before = Projects::default();
            let _ = projects_before.get_at(&proj_id, &root.to_string_lossy()).unwrap();
            reset_test_counters();
            let t_before = Instant::now();
            let mut before_results = Vec::with_capacity(total);
            for session in &sessions {
                let checkout = projects_before
                    .get_at(&proj_id, &session.project_path)
                    .ok()
                    .and_then(|project| project.session_checkout(session));
                before_results.push(checkout);
            }
            let before_ms = t_before.elapsed().as_secs_f64() * 1000.0;
            let before_scans = test_worktree_scans();
            let before_is_current = test_is_current_checks();

            // AFTER: pass-scoped `SessionCheckoutPass::session_checkout_for_machine`.
            let projects_after = Projects::default();
            let _ = projects_after.get_at(&proj_id, &root.to_string_lossy()).unwrap();
            reset_test_counters();
            let t_after = Instant::now();
            let mut pass = SessionCheckoutPass::default();
            let mut after_results = Vec::with_capacity(total);
            for session in &sessions {
                let checkout = pass.session_checkout_for_machine(&projects_after, &proj_id, &session.project_path, session);
                after_results.push(checkout);
            }
            let after_ms = t_after.elapsed().as_secs_f64() * 1000.0;
            let after_scans = test_worktree_scans();
            let after_is_current = test_is_current_checks();

            assert_eq!(before_results, after_results, "parity failed in {label}");
            println!(
                "[{label}]\n  BEFORE: {before_ms:.2} ms | scans={before_scans} (git spawns={}) | is_current={before_is_current}\n  AFTER:  {after_ms:.2} ms | scans={after_scans} (git spawns={}) | is_current={after_is_current}\n  SPEEDUP: {:.1}x",
                before_scans * 2,
                after_scans * 2,
                before_ms / after_ms.max(0.001),
            );
        }
    }
}
