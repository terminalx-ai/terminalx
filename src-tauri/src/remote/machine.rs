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

pub(super) struct WorktreeRegistration {
    pub path: PathBuf,
    admin: PathBuf,
    project_marker: Arc<Path>,
}

impl WorktreeRegistration {
    /// Recheck the Git pointers and their repository before authorizing a
    /// cached checkout.
    pub fn is_current(&self) -> bool {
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

    /// Bring the worktrees an absolute path may name up to date, at most
    /// every [`WORKTREES_FRESH_FOR`]: one made since is reachable, one
    /// removed is not. Only a machine project has any.
    pub fn refresh(&self) {
        if self.id.is_none() {
            return;
        }
        let mut refreshed = self.refreshed.lock().unwrap();
        if refreshed.is_some_and(|at| at.elapsed() < WORKTREES_FRESH_FOR) {
            return;
        }
        let marker = git_marker_stamp(&self.root);
        let owns = if marker.is_some() {
            #[cfg(test)]
            self.git_checkout_probes.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            owns_git_checkout(&self.root)
        } else {
            false
        };
        let found = if owns { worktrees_for_owned_git(&self.root) } else { Vec::new() };
        self.files.set_worktrees(found);
        self.record_git_checkout(owns, marker);
        *refreshed = Some(Instant::now());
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
        let root = crate::paths::canonicalize(path).map_err(|_| RpcError::not_found(format!("the folder of project {id} is gone")))?;
        let mut served = self.served.lock().unwrap();
        if let Some(existing) = served.get(id).filter(|existing| existing.root == root) {
            let existing = existing.clone();
            drop(served);
            existing.refresh();
            return Ok(existing);
        }
        let fresh = Arc::new(ServedProject::machine(id.to_string(), root));
        served.insert(id.to_string(), fresh.clone());
        drop(served);
        fresh.refresh();
        Ok(fresh)
    }

    /// Every project served so far: searches and uploads live in each.
    pub fn served(&self) -> Vec<Arc<ServedProject>> {
        self.served.lock().unwrap().values().cloned().collect()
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
}
