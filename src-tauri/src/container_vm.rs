//! The Local VM: a Linux desktop in a container on this machine, for the
//! reader to watch (the right panel's Computer tab) and for agents to work in
//! (the `computer` MCP server their CLIs are started with while it is on).
//!
//! It runs on whichever container runtime is installed, Docker or Podman, from
//! a pinned XFCE image that serves noVNC on 6901 and ships `cua-driver`, the
//! computer-use driver agents speak MCP to. The viewer port is published on
//! loopback only, behind a random VNC password kept in `~/.raccoon/computer`.
//! The container gets no mount of this machine: what it sees of the reader's
//! work is what a dev server serves, at `host.docker.internal`.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use crate::computer_targets::{Capability, Runtime, Target};

pub const CONTAINER: &str = "terminalx-computer";
/// Told to the window when the VM was started or stopped from outside it (`terminalx vm …`).
pub const CHANGED_EVENT: &str = "local_vm_changed";
/// The official multi-architecture Cua XFCE image (amd64 + arm64), by digest.
pub const IMAGE: &str = "docker.io/trycua/xfce-cua@sha256:274eb636f5cf3fc58f705916ee72b7a701270b3877369d08533a385c5325be9b";
const LABEL: &str = "ai.terminalx.computer";
const VIEWER_PORT: u16 = 6901;
const QUICK: Duration = Duration::from_secs(20);
const PULL: Duration = Duration::from_secs(20 * 60);
/// The longest a start, stop or reset of a running container takes: its
/// QUICK steps, the 60 s wait for the screen and the 15 s one for the driver.
#[cfg(unix)]
const LIFECYCLE: Duration = Duration::from_secs(5 * 60);
/// A one-shot `vm call`.
const CALL: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VmState {
    /// Neither Docker nor Podman is installed.
    NoRuntime,
    /// The CLI is there but its daemon (Docker Desktop, Colima, the Podman machine) is not running.
    RuntimeDown,
    NotCreated,
    Stopped,
    Running,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Viewer {
    /// Loopback port of the noVNC server; its RFB socket is `/websockify`.
    pub port: u16,
    pub password: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VmStatus {
    pub state: VmState,
    /// `docker` or `podman`.
    pub runtime: Option<String>,
    /// Colima is installed, so a stopped Docker can be started from here.
    pub colima: bool,
    pub viewer: Option<Viewer>,
}

/// What survives a restart: whether the reader wants the VM on (agents are
/// only offered it then) and its VNC password.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct Saved {
    enabled: bool,
    password: String,
}

fn state_path() -> Result<PathBuf> {
    Ok(crate::store::ensure_dir(crate::store::root()?.join("computer"))?.join("local-vm.json"))
}

fn load() -> Saved {
    state_path().ok().and_then(|path| std::fs::read(path).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

fn save(saved: &Saved) -> Result<()> {
    let path = state_path()?;
    let mut options = std::fs::OpenOptions::new();
    options.create(true).write(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    use std::io::Write;
    options.open(&path)?.write_all(&serde_json::to_vec(saved)?)?;
    Ok(())
}

/// Maximum screenshot payload accepted from the container (32 MiB).
const MAX_SCREENSHOT_BYTES: usize = 32 * 1024 * 1024;
const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

/// Generate a high-entropy (128-bit) VNC password using the OS CSPRNG.
fn generate_password() -> String {
    use base64::{engine::general_purpose, Engine};
    use rand_core::{OsRng, RngCore};
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// The saved password, made on first use with 128 bits of CSPRNG entropy.
fn password() -> Result<String> {
    let mut saved = load();
    if saved.password.len() < 8 {
        saved.password = generate_password();
        save(&saved)?;
    }
    Ok(saved.password)
}

/// Write `VNC_PW=<password>` into a short-lived `0600` (owner-only) env file
/// so the VNC password never appears in `docker run` / `podman run` argv (`ps`).
fn write_vnc_env_file(password: &str) -> Result<tempfile::NamedTempFile> {
    use std::io::Write;
    let dir = crate::store::ensure_dir(crate::store::root()?.join("computer"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    #[cfg(windows)]
    {
        let _ = crate::win::fs::create_private_dir_all(&dir);
    }
    let mut builder = tempfile::Builder::new();
    builder.prefix(".vnc-env-").suffix(".env");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(unix)]
    let mut file = builder.tempfile_in(&dir).context("create private VNC env file")?;
    #[cfg(windows)]
    let mut file = builder
        .make_in(&dir, crate::win::fs::create_new_private)
        .context("create private VNC env file")?;
    writeln!(file, "VNC_PW={password}")?;
    file.as_file().sync_all()?;
    Ok(file)
}

fn set_enabled(enabled: bool) -> Result<()> {
    let mut saved = load();
    if saved.enabled != enabled {
        saved.enabled = enabled;
        save(&saved)?;
    }
    Ok(())
}

/// Docker first, then Podman, on the reader's login PATH.
fn runtime() -> Option<PathBuf> {
    ["docker", "podman"].into_iter().find_map(crate::binpath::resolve)
}

fn runtime_name(path: &Path) -> String {
    path.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_else(|| "docker".into())
}

/// A command that ran to its end and exited unsuccessfully, as opposed to one
/// given up on: whatever it started inside the container has ended too.
#[derive(Debug)]
struct Exited(String);

impl std::fmt::Display for Exited {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { out.write_str(&self.0) }
}

impl std::error::Error for Exited {}

/// Whether `result` came from a command that exited, successfully or not.
#[cfg(unix)]
fn exited<T>(result: &Result<T>) -> bool {
    result.as_ref().err().is_none_or(|error| error.downcast_ref::<Exited>().is_some())
}

/// Run `program args`, reading stdout as raw bytes capped at `max_bytes`.
fn run_bytes_capped(program: &Path, args: &[&str], timeout: Duration, max_bytes: usize) -> Result<Vec<u8>> {
    let mut child = Command::new(program)
        .args(args)
        .env("PATH", crate::binpath::login_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("run {}", program.display()))?;
    let (out, err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let limit = (max_bytes as u64).saturating_add(1);
    let out_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out.take(limit).read_to_end(&mut buf);
        buf
    });
    let err_reader = std::thread::spawn(move || {
        let mut stderr = String::new();
        let _ = err.take(64 * 1024).read_to_string(&mut stderr);
        stderr
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("{} {} took too long", runtime_name(program), args.first().unwrap_or(&""));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let stdout = out_reader.join().map_err(|_| anyhow!("read command stdout"))?;
    let stderr = err_reader.join().map_err(|_| anyhow!("read command stderr"))?;
    if !status.success() {
        let reason = stderr.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("failed").trim().to_string();
        return Err(Exited(reason).into());
    }
    if stdout.len() > max_bytes {
        bail!("screenshot exceeded maximum allowed size ({max_bytes} bytes)");
    }
    Ok(stdout)
}

fn validate_png(bytes: &[u8]) -> Result<()> {
    if bytes.len() > MAX_SCREENSHOT_BYTES {
        bail!("screenshot exceeded maximum allowed size ({MAX_SCREENSHOT_BYTES} bytes)");
    }
    if bytes.len() < 24 || !bytes.starts_with(PNG_SIGNATURE) {
        bail!("container did not return a valid PNG screenshot");
    }
    Ok(())
}

/// Atomically write verified PNG bytes to `out`, refusing symlink destinations.
fn write_screenshot_atomic(out: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    validate_png(bytes)?;
    if let Ok(meta) = std::fs::symlink_metadata(out) {
        if meta.file_type().is_symlink() || meta.is_dir() {
            bail!("refusing to write screenshot to symlink or directory {}", out.display());
        }
    }
    let parent = out.parent().context("screenshot destination has no parent directory")?;
    std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".screen-").suffix(".png.tmp");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o600));
    }
    let mut tmp = builder.tempfile_in(parent).context("stage screenshot file")?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(out).map_err(|e| anyhow!("save screenshot to {}: {}", out.display(), e.error))?;
    Ok(())
}

/// Cap captured text output from container runtime / VM subprocesses so a
/// compromised or noisy guest cannot OOM the host process.
const MAX_RUN_OUTPUT_BYTES: u64 = 4 * 1024 * 1024;

/// Run `program args`, failing after `timeout` with what it printed to stderr.
fn run(program: &Path, args: &[&str], timeout: Duration) -> Result<String> {
    let mut child = Command::new(program)
        .args(args)
        .env("PATH", crate::binpath::login_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("run {}", program.display()))?;
    let (out, err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    // Drain stdout and stderr concurrently with a bounded cap to prevent pipe
    // deadlocks (child filling stderr while stdout stays open) and OOM.
    let out_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out.take(MAX_RUN_OUTPUT_BYTES).read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });
    let err_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = err.take(MAX_RUN_OUTPUT_BYTES).read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("{} {} took too long", runtime_name(program), args.first().unwrap_or(&""));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let stdout = out_reader.join().map_err(|_| anyhow!("read command stdout"))?;
    let stderr = err_reader.join().map_err(|_| anyhow!("read command stderr"))?;
    if !status.success() {
        let reason = stderr.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("failed").trim().to_string();
        return Err(Exited(reason).into());
    }
    Ok(stdout)
}

fn daemon_up(runtime: &Path) -> bool {
    run(runtime, &["info", "--format", "{{.ServerVersion}}"], Duration::from_secs(8)).is_ok()
}

/// `true` running, `false` stopped, `None` absent.
fn container_running(runtime: &Path) -> Option<bool> {
    container_running_within(runtime, QUICK)
}

fn container_running_within(runtime: &Path, timeout: Duration) -> Option<bool> {
    run(runtime, &["inspect", "--format", "{{.State.Running}}", CONTAINER], timeout).ok().map(|out| out.trim() == "true")
}

/// Whether the container of that name is the one this app made (its label), and so ours to start, stop or remove.
fn ours(runtime: &Path) -> Result<()> {
    let label = run(runtime, &["inspect", "--format", &format!("{{{{index .Config.Labels \"{LABEL}\"}}}}"), CONTAINER], QUICK)?;
    if label.trim() != "1" {
        bail!("a container named {CONTAINER} exists that TerminalX did not create");
    }
    Ok(())
}

fn inspect_identity(path: &Path, runtime: Runtime, selector: &str, timeout: Duration) -> Result<(Target, bool)> {
    let output = run(path, &["inspect", "--format", "{{json .}}", selector], timeout)?;
    let value: serde_json::Value = serde_json::from_str(&output).context("Unreadable container identity")?;
    let id = value["Id"].as_str().context("Container ID is missing")?;
    let running = value["State"]["Running"].as_bool().context("Container running state is missing")?;
    if value["Config"]["Labels"][LABEL].as_str() != Some("1") {
        bail!("Container is not owned by TerminalX");
    }
    let target = Target::LinuxContainer { runtime, id: id.into() };
    target.require(Capability::AttachedDesktop)?;
    Ok((target, running))
}

pub fn identity(path: &Path, runtime: Runtime) -> Result<(Target, bool)> {
    inspect_identity(path, runtime, CONTAINER, Duration::from_secs(3))
}

/// The Local VM's own container, as `terminalx vm call|tools|screenshot`
/// reach it without `--target`.
pub fn default_target() -> Result<Target> {
    let path = runtime().context("Docker or Podman is not installed")?;
    let kind = match runtime_name(&path).as_str() { "podman" => Runtime::Podman, _ => Runtime::Docker };
    let (target, running) = identity(&path, kind).context("The Local VM has not been created; run `terminalx vm start`")?;
    if !running { bail!("The Local VM is stopped; run `terminalx vm start`"); }
    Ok(target)
}

pub(crate) fn validate_at(path: &Path, target: &Target, timeout: Duration) -> Result<()> {
    target.require(Capability::AttachedDesktop)?;
    let Target::LinuxContainer { runtime, id } = target else { bail!("An exact Linux desktop container is required; no OS fallback") };
    let (actual, running) = inspect_identity(path, *runtime, id, timeout).context("Selected container unavailable; no fallback")?;
    if &actual != target || !running { bail!("Selected container changed or stopped; no fallback"); }
    Ok(())
}

pub fn selected_runtime(target: &Target) -> Result<PathBuf> {
    target.require(Capability::AttachedDesktop)?;
    let Target::LinuxContainer { runtime, .. } = target else { bail!("This route requires an exact Linux desktop container; no OS fallback"); };
    let path = crate::binpath::resolve(runtime.name()).context("Selected container runtime is unavailable; no fallback")?;
    validate_at(&path, target, Duration::from_secs(3))?;
    Ok(path)
}

/// Read only, including stopped containers. Absence or a reused name is never
/// an exit receipt for an earlier exact target.
#[cfg(unix)]
pub(crate) fn exit_evidence(target: &Target) -> Result<serde_json::Value> {
    target.require(Capability::AttachedDesktop)?;
    let Target::LinuxContainer { runtime, id } = target else { bail!("An exact Linux desktop container is required; no OS fallback") };
    let path = crate::binpath::resolve(runtime.name()).context("Selected container runtime is unavailable")?;
    let output = run(&path, &["inspect", "--format", "{{json .}}", id], Duration::from_secs(3))?;
    parse_exit_evidence(target, &serde_json::from_str(&output)?)
}

#[cfg(any(unix, test))]
pub(crate) fn parse_exit_evidence(target: &Target, value: &serde_json::Value) -> Result<serde_json::Value> {
    target.require(Capability::AttachedDesktop)?;
    let Target::LinuxContainer { id, .. } = target else { bail!("An exact Linux desktop container is required; no OS fallback") };
    if value["Id"].as_str() != Some(id) || value["Config"]["Labels"][LABEL] != "1" {
        bail!("Exact owned container identity was not confirmed; ownership remains fenced");
    }
    if !matches!(value["HostConfig"]["PidMode"].as_str(), Some("" | "private")) {
        bail!("Private container PID namespace was not confirmed; ownership remains fenced");
    }
    let state = &value["State"];
    if state["Status"] != "exited" || state["Running"] != false || state["Pid"] != 0
        || state["Paused"] != false || state["Restarting"] != false || state["Dead"] != false {
        bail!("No supported container exit proof; ownership remains fenced");
    }
    let started = chrono::DateTime::parse_from_rfc3339(state["StartedAt"].as_str().context("Missing container start receipt")?)?;
    let finished = chrono::DateTime::parse_from_rfc3339(state["FinishedAt"].as_str().context("Missing container exit receipt")?)?;
    if started.timestamp() <= 0 || finished < started { bail!("Invalid container exit interval"); }
    Ok(serde_json::json!({"target":target,"status":"exited","running":false,"pid":0,
        "pidMode":value["HostConfig"]["PidMode"],"startedAt":state["StartedAt"],"finishedAt":state["FinishedAt"]}))
}

#[cfg(unix)]
pub fn selected_status(target: &Target) -> Result<VmStatus> {
    let path = selected_runtime(target)?;
    let Target::LinuxContainer { runtime, id } = target else { bail!("An exact Linux desktop container is required; no OS fallback") };
    let port = parse_port(&run(&path, &["port", id, "6901/tcp"], QUICK)?).context("Selected viewer has no loopback binding")?;
    Ok(VmStatus { state: VmState::Running, runtime: Some(runtime.name().into()), colima: false, viewer: Some(Viewer { port, password: password()? }) })
}

/// `127.0.0.1:32768` (and `[::1]:32768`) to the port, loopback bindings only.
pub fn parse_port(out: &str) -> Option<u16> {
    out.lines().find_map(|line| {
        let (host, port) = line.trim().rsplit_once(':')?;
        matches!(host, "127.0.0.1" | "[::1]" | "localhost").then(|| port.parse().ok()).flatten()
    })
}

const STATUS_INSPECT_FORMAT: &str = "{{.State.Running}}\n{{json .NetworkSettings.Ports}}";
const STATUS_PROBE_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InspectFailure {
    NotCreated,
    RuntimeDown,
    Unknown,
}

fn classify_inspect_error(err: &anyhow::Error) -> InspectFailure {
    let Some(exited) = err.downcast_ref::<Exited>() else {
        return InspectFailure::RuntimeDown;
    };
    let lower = exited.0.to_ascii_lowercase();
    if lower.contains("no such object")
        || lower.contains("no such container")
        || lower.contains("no container with name")
    {
        return InspectFailure::NotCreated;
    }
    if lower.contains("cannot connect to the docker daemon")
        || lower.contains("is the docker daemon running")
        || lower.contains("cannot connect to podman")
        || lower.contains("unable to connect to podman")
        || lower.contains("podman machine")
        || lower.contains("error during connect")
        || lower.contains("connection refused")
        || lower.contains("connect: no such file or directory")
    {
        return InspectFailure::RuntimeDown;
    }
    InspectFailure::Unknown
}

fn parse_loopback_port_from_ports_json(ports_json: &str) -> Result<Option<u16>> {
    let value: serde_json::Value = serde_json::from_str(ports_json)?;
    let key = format!("{VIEWER_PORT}/tcp");
    let Some(bindings) = value.get(&key).and_then(|v| v.as_array()) else {
        return Ok(None);
    };
    let port = bindings.iter().find_map(|binding| {
        let host = binding
            .get("HostIp")
            .or_else(|| binding.get("HostIP"))
            .and_then(|v| v.as_str())?
            .trim();
        let port_str = binding.get("HostPort").and_then(|v| v.as_str())?.trim();
        matches!(host, "127.0.0.1" | "::1" | "[::1]" | "localhost")
            .then(|| port_str.parse::<u16>().ok())
            .flatten()
    });
    Ok(port)
}

fn viewer_port(runtime: &Path) -> Option<u16> {
    run(runtime, &["port", CONTAINER, &format!("{VIEWER_PORT}/tcp")], QUICK).ok().as_deref().and_then(parse_port)
}

fn status_for_runtime(path: &Path, colima: bool) -> VmStatus {
    let name = Some(runtime_name(path));
    match run(path, &["inspect", "--format", STATUS_INSPECT_FORMAT, CONTAINER], STATUS_PROBE_TIMEOUT) {
        Ok(out) => {
            let mut lines = out.lines();
            let running = lines.next().is_some_and(|line| line.trim() == "true");
            if !running {
                return VmStatus { state: VmState::Stopped, runtime: name, colima, viewer: None };
            }
            let ports_json = lines.collect::<Vec<_>>().join("\n");
            let port = match parse_loopback_port_from_ports_json(ports_json.trim()) {
                Ok(port) => port,
                Err(_) => viewer_port(path),
            };
            let viewer = port.zip(password().ok()).map(|(port, password)| Viewer { port, password });
            VmStatus { state: VmState::Running, runtime: name, colima, viewer }
        }
        Err(err) => {
            let state = match classify_inspect_error(&err) {
                InspectFailure::NotCreated => VmState::NotCreated,
                InspectFailure::RuntimeDown => VmState::RuntimeDown,
                InspectFailure::Unknown => {
                    if daemon_up(path) {
                        VmState::NotCreated
                    } else {
                        VmState::RuntimeDown
                    }
                }
            };
            VmStatus { state, runtime: name, colima, viewer: None }
        }
    }
}

pub fn status() -> VmStatus {
    let colima = crate::binpath::resolve("colima").is_some();
    let Some(path) = runtime() else {
        return VmStatus { state: VmState::NoRuntime, runtime: None, colima, viewer: None };
    };
    status_for_runtime(&path, colima)
}

/// The arguments the container is created with: loopback-only viewer, no
/// mounts, capped resources, every capability dropped but the two its
/// supervisor needs to step down to the desktop user. `env_file` carries
/// `VNC_PW` inside an owner-only file so the password never appears in argv.
pub fn run_args(runtime: &str, env_file: &Path) -> Vec<String> {
    let mut args: Vec<String> = ["run", "-d", "--name", CONTAINER, "--hostname", CONTAINER, "--label"].map(String::from).to_vec();
    args.push(format!("{LABEL}=1"));
    args.extend(
        [
            "--memory", "4g", "--cpus", "2", "--pids-limit", "512", "--shm-size", "512m",
            "--ipc", "private", "--cgroupns", "private",
            "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID",
        ]
        .map(String::from),
    );
    // Firefox's sandbox chroots, which Podman's default seccomp profile gates on this capability.
    if runtime == "podman" {
        args.extend(["--cap-add", "SYS_CHROOT"].map(String::from));
    }
    // Dev servers on this machine, reached from the VM's browser.
    args.extend(["--add-host", "host.docker.internal:host-gateway", "--env-file"].map(String::from));
    args.push(env_file.to_string_lossy().into_owned());
    args.push("-p".into());
    args.push(format!("127.0.0.1::{VIEWER_PORT}"));
    args.push(IMAGE.into());
    args
}

/// Bring the VM up: the image (pulled once), the container (made once), and
/// the driver agents talk to. From now on new agent sessions are offered it.
pub fn start() -> Result<VmStatus> {
    let path = runtime().context("Docker or Podman is not installed")?;
    let name = runtime_name(&path);
    if !daemon_up(&path) {
        bail!("{name} is not running");
    }
    #[cfg(unix)]
    let admission = lifecycle_admission(&path, false)?;
    // A container that is stopped now shows that whatever an earlier
    // operation left running in it has ended.
    #[cfg(unix)]
    let stopped = admission.as_ref().filter(|admission| admission.fenced()).and_then(|admission| exit_evidence(&admission.target).ok());
    if run(&path, &["image", "inspect", IMAGE], QUICK).is_err() {
        run(&path, &["pull", IMAGE], PULL).context("download the desktop image")?;
    }
    match container_running(&path) {
        None => {
            let password = password()?;
            let env_file = write_vnc_env_file(&password)?;
            let args = run_args(&name, env_file.path());
            run(&path, &args.iter().map(String::as_str).collect::<Vec<_>>(), QUICK).context("create the Local VM")?;
        }
        Some(running) => {
            // A container of that name that this app did not make is not ours to start.
            ours(&path)?;
            if !running {
                run(&path, &["start", CONTAINER], QUICK).context("start the Local VM")?;
            }
        }
    }
    // Up means the viewer answers and the desktop's X display exists; the driver needs the display.
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let viewer = viewer_port(&path).is_some_and(|port| std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(1)).is_ok());
        if viewer && run(&path, &["exec", "-u", "cua", CONTAINER, "test", "-S", "/tmp/.X11-unix/X1"], QUICK).is_ok() {
            break;
        }
        if Instant::now() >= deadline {
            bail!("the Local VM started but its screen did not come up");
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    // The driver reports usage by default; this one does not. Then its daemon, which `cua-driver mcp` needs.
    let _ = run(&path, &["exec", "-u", "cua", CONTAINER, "cua-driver", "telemetry", "disable"], QUICK);
    if run(&path, &["exec", "-u", "cua", CONTAINER, "cua-driver", "status"], QUICK).is_err() {
        run(&path, &["exec", "-d", "-u", "cua", "-e", "DISPLAY=:1", CONTAINER, "cua-driver", "serve"], QUICK).context("start the computer driver")?;
        // An agent started the moment this returns must find the driver listening.
        let deadline = Instant::now() + Duration::from_secs(15);
        while run(&path, &["exec", "-u", "cua", CONTAINER, "cua-driver", "status"], QUICK).is_err() {
            if Instant::now() >= deadline {
                bail!("the computer driver did not start in the Local VM");
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    }
    set_enabled(true)?;
    #[cfg(unix)]
    if let Some(admission) = admission {
        match stopped { Some(evidence) => admission.ended(evidence)?, None => admission.ended_keeping_prior()? }
    }
    Ok(status())
}

/// Stop the VM; it keeps its state for the next start. Agents are no longer offered it.
pub fn stop() -> Result<VmStatus> {
    if let Some(path) = runtime() {
        #[cfg(unix)]
        let admission = lifecycle_admission(&path, false)?;
        if container_running(&path) == Some(true) {
            ours(&path)?;
            run(&path, &["stop", "-t", "5", CONTAINER], QUICK).context("stop the Local VM")?;
        }
        // Stopped, every process in it has ended, including one an earlier
        // desktop operation left without an exit receipt.
        #[cfg(unix)]
        if let Some(admission) = admission {
            match exit_evidence(&admission.target) { Ok(evidence) => admission.ended(evidence)?, Err(_) => admission.ended_keeping_prior()? }
        }
    }
    set_enabled(false)?;
    Ok(status())
}

/// Throw the VM away; the next start makes a fresh one.
pub fn reset() -> Result<VmStatus> {
    if let Some(path) = runtime() {
        #[cfg(unix)]
        let admission = lifecycle_admission(&path, true)?;
        if container_running(&path).is_some() {
            ours(&path)?;
            run(&path, &["rm", "-f", CONTAINER], QUICK).context("remove the Local VM")?;
        }
        #[cfg(unix)]
        if let Some(admission) = admission {
            let evidence = serde_json::json!({"target":admission.target,"status":"removed","removedAt":chrono::Utc::now().to_rfc3339()});
            admission.ended(evidence)?;
        }
    }
    set_enabled(false)?;
    Ok(status())
}

/// Start the container runtime itself: Colima when it is installed, else Docker Desktop.
pub fn start_runtime() -> Result<VmStatus> {
    if let Some(colima) = crate::binpath::resolve("colima") {
        run(&colima, &["start"], Duration::from_secs(5 * 60)).context("start Colima")?;
    } else if cfg!(target_os = "macos") {
        run(Path::new("/usr/bin/open"), &["-a", "Docker"], QUICK).context("open Docker Desktop")?;
        let deadline = Instant::now() + Duration::from_secs(90);
        while runtime().is_some_and(|path| !daemon_up(&path)) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_secs(1));
        }
    } else {
        bail!("start Docker or Podman, then try again");
    }
    Ok(status())
}

/// One computer-use tool, run by the VM's driver: what an agent without the
/// `computer` MCP server (started before the VM was) uses instead.
pub fn call(target: &Target, tool: &str, arguments: &str) -> Result<String> {
    if tool.is_empty() || !tool.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        bail!("unknown tool {tool:?}");
    }
    serde_json::from_str::<serde_json::Value>(arguments).context("the tool's arguments must be JSON")?;
    let path = selected_runtime(target)?;
    let Target::LinuxContainer { id, .. } = target else { bail!("An exact Linux desktop container is required; no OS fallback") };
    #[cfg(unix)]
    let admission = call_admission(target, CALL)?;
    let result = run(&path, &["exec", "-u", "cua", "-e", "DISPLAY=:1", id, "cua-driver", "call", tool, arguments], CALL);
    // A call that exited, even unsuccessfully, has ended in the container;
    // only one given up on leaves the container fenced (review 2).
    #[cfg(unix)]
    if exited(&result) { admission.completed()?; }
    result
}

/// The driver's tools, or one tool's description and argument schema.
pub fn tools(target: &Target, tool: Option<&str>) -> Result<String> {
    let path = selected_runtime(target)?;
    let Target::LinuxContainer { id, .. } = target else { bail!("An exact Linux desktop container is required; no OS fallback") };
    match tool {
        Some(tool) if !tool.is_empty() && tool.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') => {
            run(&path, &["exec", "-u", "cua", id, "cua-driver", "describe", tool], QUICK)
        }
        Some(tool) => bail!("unknown tool {tool:?}"),
        None => run(&path, &["exec", "-u", "cua", id, "cua-driver", "list-tools"], QUICK),
    }
}

/// The VM's whole screen as a PNG on this machine, at `out` or in `~/.raccoon/computer/screens`.
/// Streams PNG bytes directly from container stdout with a strict size cap and
/// PNG magic-header check instead of staging in container `/tmp` + `docker cp`.
pub fn screenshot(target: &Target, out: Option<PathBuf>) -> Result<PathBuf> {
    let path = selected_runtime(target)?;
    let Target::LinuxContainer { id, .. } = target else { bail!("An exact Linux desktop container is required; no OS fallback") };
    let out = match out {
        Some(out) => std::path::absolute(&out).context("where to save the screenshot")?,
        None => crate::store::ensure_dir(crate::store::root()?.join("computer").join("screens"))?.join(format!("screen-{}.png", chrono::Utc::now().format("%Y%m%d-%H%M%S%3f"))),
    };
    #[cfg(unix)]
    let admission = call_admission(target, QUICK)?;
    let captured = run_bytes_capped(
        &path,
        &[
            "exec", "-u", "cua", id,
            "ffmpeg", "-loglevel", "error", "-f", "x11grab", "-i", ":1",
            "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1",
        ],
        QUICK,
        MAX_SCREENSHOT_BYTES,
    )
    .context("capture the screen");
    #[cfg(unix)]
    if exited(&captured) { admission.completed()?; }
    let bytes = captured?;
    write_screenshot_atomic(&out, &bytes)?;
    Ok(out)
}

pub(crate) fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// What an agent with the Local VM's tools is told (Claude Code only).
const AGENT_NOTE: &str = "A Linux desktop (the TerminalX Local VM) is available through the `computer` MCP tools: screenshots, clicks, typing, launching apps such as Firefox. Use it whenever a task needs a VM, a desktop or a browser to check UI visually; never install or start another VM, desktop image, X server or VNC. Servers running on this machine are reached inside it at http://host.docker.internal:<port>, not localhost. The user may be watching it, or holding control of it. `terminalx skills get local-vm` has the details.";
/// The same, for a tab that chose one exact container.
const SELECTED_NOTE: &str = "A Linux desktop (the TerminalX Local VM) is available through the `computer` MCP tools: screenshots, clicks, typing, launching apps such as Firefox. The agent, shell and project files remain on the host; only desktop tools use this selected container. Use it for desktop or browser actions; never install or start another VM, desktop image, X server or VNC. Servers running on this machine are reached inside it at http://host.docker.internal:<port>, not localhost. The user may be watching it, or holding control of it. `terminalx skills get local-vm` has the details.";

/// What a new agent gains while the VM is on, when its tab has chosen no
/// other computer: on its command line, the VM's driver as an MCP server
/// named `computer` (`args`), and for Claude Code a note saying how to reach
/// this machine's dev servers from it (`note`), which the launch joins with
/// its other appended prompts, since Claude Code honours one
/// `--append-system-prompt`. Empty while it is off, and for a container that
/// is enrolled as a task environment, whose desktop is leased to its tasks.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct VmLaunch {
    pub args: String,
    pub note: Option<&'static str>,
}

pub fn launch_args(harness: &str) -> VmLaunch {
    if !load().enabled {
        return VmLaunch::default();
    }
    let Some(path) = runtime() else { return VmLaunch::default() };
    // Asked on every agent launch: a runtime that hangs costs it seconds, not the usual wait.
    if container_running_within(&path, Duration::from_secs(3)) != Some(true) {
        return VmLaunch::default();
    }
    #[cfg(unix)]
    if leased_to_tasks(&path) {
        return VmLaunch::default();
    }
    VmLaunch { args: agent_args(harness, &path.to_string_lossy()), note: agent_note(harness) }
}

/// Whether the VM's container is enrolled as a task environment: its desktop
/// then goes only to a tab that chose it, through that environment's lease.
#[cfg(unix)]
fn leased_to_tasks(path: &Path) -> bool {
    let Ok(root) = crate::local_vm::host::root() else { return false };
    if !root.join("journal.json").exists() { return false; }
    let kind = match runtime_name(path).as_str() { "podman" => Runtime::Podman, _ => Runtime::Docker };
    let Ok((target, _)) = identity(path, kind) else { return false };
    // A journal that cannot be read cannot show the container is free.
    crate::local_vm::journal::Journal::open_existing(&root).and_then(|journal| journal.read()).map_or(true, |state| {
        state.environments.values().any(|env| env.deleted_at.is_none() && env.transport.container().as_ref() == Some(&target))
    })
}

/// The note an agent of `harness` is given while the VM is on.
pub fn agent_note(harness: &str) -> Option<&'static str> {
    (harness == "claude").then_some(AGENT_NOTE)
}

/// What a tab that chose one exact container gains: the same server, through
/// a proxy that holds that container's lease while the agent runs. A stale
/// selection fails launch; it must not silently start an agent with a
/// different desktop.
pub fn launch_selected(target: &Target, harness: &str) -> Result<VmLaunch> {
    if !matches!(harness, "claude" | "codex") { bail!("This agent does not support attached desktop tools"); }
    let path = selected_runtime(target)?;
    let Target::LinuxContainer { id, .. } = target else { bail!("An exact Linux desktop container is required; no OS fallback") };
    let note = (harness == "claude").then_some(SELECTED_NOTE);
    #[cfg(unix)]
    {
        let _ = (path, id);
        let executable = std::env::current_exe()?;
        let serialized = serde_json::to_string(target)?;
        let home = crate::store::root()?;
        Ok(VmLaunch { args: mcp_args(harness, &executable.to_string_lossy(), &["container-computer-stdio", &serialized, &home.to_string_lossy()]), note })
    }
    #[cfg(not(unix))]
    Ok(VmLaunch { args: mcp_args(harness, &path.to_string_lossy(), &driver_args(id)), note })
}

/// `docker exec` of the driver's MCP server in `container`.
fn driver_args(container: &str) -> [&str; 9] {
    ["exec", "-i", "-u", "cua", "-e", "DISPLAY=:1", container, "cua-driver", "mcp"]
}

pub fn agent_args(harness: &str, runtime: &str) -> String {
    mcp_args(harness, runtime, &driver_args(CONTAINER))
}

/// `command args` as an MCP server named `computer` on `harness`'s command line.
pub(crate) fn mcp_args(harness: &str, runtime: &str, args: &[&str]) -> String {
    match harness {
        "claude" => {
            let config = serde_json::json!({ "mcpServers": { "computer": { "command": runtime, "args": args } } });
            format!(" --mcp-config {}", shell_quote(&config.to_string()))
        }
        "codex" => {
            let mut table = toml::map::Map::new();
            table.insert("command".into(), toml::Value::String(runtime.into()));
            table.insert("args".into(), toml::Value::Array(args.iter().map(|arg| toml::Value::String((*arg).into())).collect()));
            let inline = toml::Value::Table(table).to_string();
            format!(" -c {}", shell_quote(&format!("mcp_servers.computer={}", inline.trim())))
        }
        _ => String::new(),
    }
}

#[cfg(unix)]
fn lifecycle_admission(path: &Path, deleting: bool) -> Result<Option<crate::local_vm::admission::Lifecycle>> {
    if container_running(path).is_none() { return Ok(None); }
    let runtime = match runtime_name(path).as_str() { "docker" => Runtime::Docker, "podman" => Runtime::Podman, _ => bail!("Unknown container runtime") };
    let (target, _) = identity(path, runtime)?;
    let journal = crate::local_vm::host::journal()?;
    if deleting && journal.read()?.environments.values().any(|e| e.transport.container().as_ref() == Some(&target)) {
        bail!("This container has retained guest task history. Reset requires explicit guest disposition; it cannot remove that history through the desktop shortcut");
    }
    Ok(Some(crate::local_vm::admission::Lifecycle::begin(&crate::local_vm::host::root()?, &target, &journal, LIFECYCLE)?))
}

#[cfg(unix)]
fn attach(target: &Target, within: Option<Duration>) -> Result<crate::local_vm::admission::Guard> {
    crate::local_vm::admission::Guard::attach(&crate::local_vm::host::root()?, target, &crate::local_vm::host::journal()?, within)
}

/// A one-shot call or screenshot: shared with other calls, so a long
/// `launch_app` no longer turns an agent's screenshot away (#978).
#[cfg(unix)]
fn call_admission(target: &Target, within: Duration) -> Result<crate::local_vm::admission::Guard> {
    crate::local_vm::admission::Guard::call(&crate::local_vm::host::root()?, target, &crate::local_vm::host::journal()?, within)
}

/// The attached MCP proxy holds admission for its entire lifetime. A crash or
/// transport failure retains an unknown-operation record instead of releasing
/// the container to a queued task merely because a host process disappeared.
///
/// Its agent's ordinary end releases it (review 2): when the agent closes the
/// proxy's input, or its tab is stopped and the agent's process group is sent
/// SIGTERM, the driver's input is closed, and `docker exec` returns only once
/// the driver it ran has exited, so its exit status confirms the release. The
/// exec runs in a process group of its own, so the signal reaches this proxy
/// rather than killing it first.
#[cfg(unix)]
pub fn run_stdio_cli() -> Option<i32> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) != Some("container-computer-stdio") { return None; }
    let result = (|| -> Result<()> {
        if args.len() != 3 || !Path::new(&args[2]).is_absolute() { bail!("An exact container target and owner home are required"); }
        std::env::set_var("TERMINALX_HOME", &args[2]);
        // Before any other thread, so that none is the one a stop signal kills.
        let signals = crate::local_vm::stdio_exit::watch()?;
        let target: Target = serde_json::from_str(&args[1])?;
        let path = selected_runtime(&target)?;
        let Target::LinuxContainer { id, .. } = &target else { bail!("An exact Linux desktop container is required; no OS fallback") };
        // As long as the tab's agent: a handover carries it over.
        let admission = attach(&target, None)?;
        let mut command = Command::new(path);
        command.args(["exec", "-i", "-u", "cua", "-e", "DISPLAY=:1", id, "cua-driver", "mcp"]);
        proxy(command, &signals, std::io::stdin(), admission)
    })();
    if let Err(error) = &result { eprintln!("Container desktop: {error:#}"); }
    Some(if result.is_ok() { 0 } else { 1 })
}

/// Runs the driver `command` with the agent's `input` until the agent closes
/// it or a stop signal arrives, then closes the driver's input: its exit status
/// releases `admission`, and only a driver not seen to exit keeps it.
#[cfg(unix)]
fn proxy(mut command: Command, signals: &crate::local_vm::stdio_exit::Signals, input: impl Read + Send + 'static,
    admission: crate::local_vm::admission::Guard) -> Result<()> {
    command.stdin(Stdio::piped()).stdout(Stdio::inherit()).stderr(Stdio::inherit());
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    crate::local_vm::stdio_exit::unblock_in_child(&mut command);
    let mut child = command.spawn()?;
    let driver = std::sync::Arc::new(std::sync::Mutex::new(child.stdin.take()));
    let pump = driver.clone();
    std::thread::Builder::new().name("proxy-input".into()).spawn(move || {
        use std::io::Write;
        let mut input = input;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let count = match input.read(&mut buffer) { Ok(0) | Err(_) => break, Ok(count) => count };
            let mut driver = pump.lock().unwrap();
            let Some(stdin) = driver.as_mut() else { return };
            if stdin.write_all(&buffer[..count]).and_then(|_| stdin.flush()).is_err() { break; }
        }
        // The agent closed its end: the driver's input ends with it.
        pump.lock().unwrap().take();
    })?;
    let exited = loop {
        if let Some(status) = child.try_wait()? { break Some(status); }
        if signals.try_recv() {
            driver.lock().unwrap().take();
            break wait_within(&mut child, Duration::from_secs(10))?;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    match exited {
        Some(status) if status.code().is_some() => admission.completed(),
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            bail!("Attached desktop transport ended without its driver's exit being confirmed; the container stays reserved until the Local VM is stopped");
        }
    }
}

/// The child's exit status once it has exited, or `None` after `budget`.
#[cfg(unix)]
fn wait_within(child: &mut std::process::Child, budget: Duration) -> Result<Option<std::process::ExitStatus>> {
    let deadline = Instant::now() + budget;
    loop {
        if let Some(status) = child.try_wait()? { return Ok(Some(status)); }
        if Instant::now() >= deadline { return Ok(None); }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_proof_requires_exact_owned_container_and_complete_stopped_state() {
        for runtime in [Runtime::Docker, Runtime::Podman] {
            let target = Target::LinuxContainer { runtime, id: "a".repeat(64) };
            let valid = serde_json::json!({"Id":"a".repeat(64),"Config":{"Labels":{"ai.terminalx.computer":"1"}},"HostConfig":{"PidMode":"private"},
                "State":{"Status":"exited","Running":false,"Pid":0,"Paused":false,"Restarting":false,"Dead":false,
                    "StartedAt":"2026-10-28T01:00:00Z","FinishedAt":"2026-10-28T01:00:01Z"}});
            assert!(parse_exit_evidence(&target,&valid).is_ok());
            for (path, bad) in [("/Id",serde_json::json!("b".repeat(64))), ("/Config/Labels/ai.terminalx.computer",serde_json::json!("0")),
                ("/HostConfig/PidMode",serde_json::json!("host")),("/HostConfig/PidMode",serde_json::Value::Null),
                ("/State/Status",serde_json::json!("running")),("/State/Running",serde_json::json!(true)),("/State/Pid",serde_json::json!(2)),
                ("/State/Paused",serde_json::json!(true)),("/State/Restarting",serde_json::json!(true)),("/State/Dead",serde_json::json!(true)),
                ("/State/FinishedAt",serde_json::json!("2026-10-28T00:00:00Z")),("/State/StartedAt",serde_json::Value::Null)] {
                let mut value = valid.clone(); *value.pointer_mut(path).unwrap()=bad;
                assert!(parse_exit_evidence(&target,&value).is_err(),"{path}");
            }
        }
    }

    #[test]
    fn only_a_loopback_binding_is_the_viewer() {
        assert_eq!(parse_port("127.0.0.1:32768\n"), Some(32768));
        assert_eq!(parse_port("[::1]:32770\n127.0.0.1:32768"), Some(32770));
        assert_eq!(parse_port("0.0.0.0:6901"), None);
        assert_eq!(parse_port(""), None);
    }

    #[test]
    fn status_inspect_ports_json_accepts_only_loopback_for_docker_and_podman() {
        assert_eq!(
            parse_loopback_port_from_ports_json(r#"{"6901/tcp":[{"HostIp":"127.0.0.1","HostPort":"32768"}]}"#).unwrap(),
            Some(32768)
        );
        // Podman emits HostIP with uppercase IP.
        assert_eq!(
            parse_loopback_port_from_ports_json(r#"{"6901/tcp":[{"HostIP":"::1","HostPort":"32770"}]}"#).unwrap(),
            Some(32770)
        );
        assert_eq!(
            parse_loopback_port_from_ports_json(r#"{"6901/tcp":[{"HostIp":"0.0.0.0","HostPort":"6901"}]}"#).unwrap(),
            None
        );
        assert_eq!(parse_loopback_port_from_ports_json("null").unwrap(), None);
        assert!(parse_loopback_port_from_ports_json("not-json").is_err());
    }

    #[test]
    fn classify_inspect_error_distinguishes_missing_container_from_daemon_down() {
        assert_eq!(
            classify_inspect_error(&Exited("Error: No such object: terminalx-computer".into()).into()),
            InspectFailure::NotCreated
        );
        assert_eq!(
            classify_inspect_error(&Exited("Error response from daemon: No such container: terminalx-computer".into()).into()),
            InspectFailure::NotCreated
        );
        assert_eq!(
            classify_inspect_error(&Exited("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?".into()).into()),
            InspectFailure::RuntimeDown
        );
        assert_eq!(
            classify_inspect_error(&Exited("Cannot connect to Podman. Try podman machine start".into()).into()),
            InspectFailure::RuntimeDown
        );
        assert_eq!(
            classify_inspect_error(&Exited("unexpected localized failure".into()).into()),
            InspectFailure::Unknown
        );
        assert_eq!(
            classify_inspect_error(&anyhow!("docker inspect took too long")),
            InspectFailure::RuntimeDown
        );
    }

    #[cfg(unix)]
    #[test]
    fn status_for_runtime_uses_single_inspect_call_across_all_known_states() {
        use std::os::unix::fs::PermissionsExt;
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let docker = dir.path().join("docker");
        let log = dir.path().join("calls.log");

        let write_fixture = |body: &str| {
            let _ = std::fs::remove_file(&log);
            let script = format!("#!/bin/sh\necho \"$1\" >> \"{}\"\n{body}\n", log.display());
            std::fs::write(&docker, script).unwrap();
            std::fs::set_permissions(&docker, std::fs::Permissions::from_mode(0o700)).unwrap();
        };
        let calls = || -> Vec<String> {
            std::fs::read_to_string(&log)
                .unwrap_or_default()
                .lines()
                .map(String::from)
                .collect()
        };

        // Running: single `inspect` call returns state + loopback port, no `info` or `port`.
        write_fixture(r#"printf 'true\n{"6901/tcp":[{"HostIp":"127.0.0.1","HostPort":"32768"}]}\n'"#);
        let running = status_for_runtime(&docker, false);
        assert_eq!(running.state, VmState::Running);
        assert_eq!(running.viewer.as_ref().map(|v| v.port), Some(32768));
        assert_eq!(calls(), vec!["inspect"]);

        // Stopped: single `inspect` call.
        write_fixture(r#"printf 'false\n{"6901/tcp":null}\n'"#);
        let stopped = status_for_runtime(&docker, false);
        assert_eq!(stopped.state, VmState::Stopped);
        assert!(stopped.viewer.is_none());
        assert_eq!(calls(), vec!["inspect"]);

        // NotCreated: single `inspect` call classified from stderr, no `info`.
        write_fixture(r#"echo "Error: No such object: terminalx-computer" >&2; exit 1"#);
        let absent = status_for_runtime(&docker, false);
        assert_eq!(absent.state, VmState::NotCreated);
        assert_eq!(calls(), vec!["inspect"]);

        // RuntimeDown: single `inspect` call classified from stderr, no `info`.
        write_fixture(r#"echo "Cannot connect to the Docker daemon. Is the docker daemon running?" >&2; exit 1"#);
        let down = status_for_runtime(&docker, true);
        assert_eq!(down.state, VmState::RuntimeDown);
        assert!(down.colima);
        assert_eq!(calls(), vec!["inspect"]);

        // Ambiguous stderr safely falls back to `info` to distinguish NotCreated vs RuntimeDown.
        write_fixture(r#"if [ "$1" = "inspect" ]; then echo "ambiguous error" >&2; exit 1; fi; echo "25.0.5""#);
        let fallback_up = status_for_runtime(&docker, false);
        assert_eq!(fallback_up.state, VmState::NotCreated);
        assert_eq!(calls(), vec!["inspect", "info"]);
    }

    #[test]
    fn the_container_is_loopback_only_locked_down_and_mounts_nothing() {
        let env_path = Path::new("/tmp/vnc.env");
        let args = run_args("docker", env_path);
        let joined = args.join(" ");
        assert!(joined.contains("-p 127.0.0.1::6901"), "{joined}");
        assert!(joined.contains("--cap-drop ALL"));
        assert!(joined.contains("--env-file /tmp/vnc.env"), "{joined}");
        assert!(!joined.contains("VNC_PW="), "VNC password must never appear in CLI argv: {joined}");
        assert!(joined.contains(&format!("--label {LABEL}=1")));
        assert!(!joined.contains("--mount") && !joined.contains(" -v "));
        assert!(!joined.contains("SYS_CHROOT"));
        assert!(run_args("podman", env_path).contains(&"SYS_CHROOT".to_string()));
        assert_eq!(args.last().map(String::as_str), Some(IMAGE));
    }

    /// Review 2: the attached proxy kept the container reserved after its
    /// agent's ordinary end, a closed input or a tab stop's SIGTERM.
    #[cfg(unix)]
    #[test]
    fn the_proxy_releases_the_container_when_its_agent_goes_or_its_tab_stops() {
        use std::os::unix::thread::JoinHandleExt;
        let dir = tempfile::tempdir().unwrap();
        let journal = crate::local_vm::journal::Journal::open(&dir.path().join("journal")).unwrap();
        let target = Target::LinuxContainer { runtime: Runtime::Docker, id: "a".repeat(64) };
        let marker = dir.path().join(format!("computer-admission/docker-{}.json", "a".repeat(64)));
        let signals = crate::local_vm::stdio_exit::watch().unwrap();
        // A driver that, like `cua-driver mcp`, reads until its input ends.
        let driver = || { let mut command = Command::new("/bin/sh"); command.args(["-c", "cat >/dev/null"]); command };
        // The agent closes its end.
        let admission = crate::local_vm::admission::Guard::attach(dir.path(), &target, &journal, None).unwrap();
        proxy(driver(), &signals, std::io::Cursor::new(b"{}\n".to_vec()), admission).unwrap();
        assert!(!marker.exists());
        // The tab is stopped while the agent's end stays open.
        let (agent, _kept_open) = std::os::unix::net::UnixStream::pair().unwrap();
        let admission = crate::local_vm::admission::Guard::attach(dir.path(), &target, &journal, None).unwrap();
        // SAFETY: the watcher thread is alive and blocks SIGTERM.
        assert_eq!(unsafe { libc::pthread_kill(signals.watcher().as_pthread_t(), libc::SIGTERM) }, 0);
        proxy(driver(), &signals, agent, admission).unwrap();
        assert!(!marker.exists());
        // A driver that ignores the end of its input is not seen to exit.
        let mut stubborn = Command::new("/bin/sh");
        stubborn.args(["-c", "trap '' TERM; while :; do sleep 1; done"]);
        let (agent, _kept_open) = std::os::unix::net::UnixStream::pair().unwrap();
        let admission = crate::local_vm::admission::Guard::attach(dir.path(), &target, &journal, None).unwrap();
        unsafe { libc::pthread_kill(signals.watcher().as_pthread_t(), libc::SIGTERM) };
        assert!(proxy(stubborn, &signals, agent, admission).is_err());
        assert!(marker.exists(), "the container stays reserved");
    }

    /// A command that exits, however it exits, has ended; one given up on
    /// at its deadline has not been seen to (review 2).
    #[cfg(unix)]
    #[test]
    fn only_a_command_given_up_on_counts_as_still_running() {
        assert!(exited(&run(Path::new("/bin/sh"), &["-c", "true"], QUICK)));
        let failed = run(Path::new("/bin/sh"), &["-c", "echo refused >&2; exit 3"], QUICK);
        assert_eq!(failed.as_ref().unwrap_err().to_string(), "refused");
        assert!(exited(&failed));
        assert!(exited(&failed.context("capture the screen")), "context keeps what happened");
        let abandoned = run(Path::new("/bin/sh"), &["-c", "sleep 5"], Duration::from_millis(200));
        assert!(abandoned.is_err() && !exited(&abandoned));
    }

    #[test]
    fn generated_vnc_password_has_full_entropy_and_writes_private_env_file() {
        let _home = crate::store::temp_home();
        let a = generate_password();
        let b = generate_password();
        assert_ne!(a, b);
        assert!(a.len() >= 22, "expected 128-bit base64url password, got len {}", a.len());
        let env_file = write_vnc_env_file(&a).unwrap();
        let content = std::fs::read_to_string(env_file.path()).unwrap();
        assert_eq!(content.trim(), format!("VNC_PW={a}"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(env_file.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn screenshot_validation_rejects_non_png_and_symlink_targets() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("shot.png");
        assert!(validate_png(b"not a png at all 12345678901234567890").is_err());
        assert!(validate_png(b"\x89PNG\r\n\x1a\nshort").is_err());
        let mut valid = PNG_SIGNATURE.to_vec();
        valid.extend_from_slice(&[0u8; 32]);
        write_screenshot_atomic(&dest, &valid).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), valid);
        #[cfg(unix)]
        {
            let target = dir.path().join("victim");
            std::fs::write(&target, b"keep").unwrap();
            let link = dir.path().join("link.png");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(write_screenshot_atomic(&link, &valid).is_err());
            assert_eq!(std::fs::read(&target).unwrap(), b"keep");
        }
    }

    #[test]
    fn agents_get_the_driver_as_an_mcp_server_named_computer() {
        let claude = agent_args("claude", "/opt/homebrew/bin/docker");
        assert!(claude.starts_with(" --mcp-config '{\"mcpServers\":{\"computer\":{\"args\":[\"exec\",\"-i\""), "{claude}");
        assert!(claude.contains("\"command\":\"/opt/homebrew/bin/docker\""));
        // The note is joined with the launch's other prompts, never a flag of its own.
        assert!(!claude.contains("--append-system-prompt"));
        assert!(agent_note("claude").is_some_and(|note| note.contains("host.docker.internal")));
        assert_eq!(agent_note("codex"), None);
        let codex = agent_args("codex", "/usr/local/bin/docker");
        assert!(codex.starts_with(" -c 'mcp_servers.computer={"), "{codex}");
        assert!(codex.contains("\"terminalx-computer\"") && codex.contains("\"cua-driver\""));
        assert_eq!(agent_args("opencode", "docker"), "");
        // A chosen container is reached by its exact id, never by name.
        let selected = mcp_args("codex", "/usr/local/bin/docker", &driver_args(&"a".repeat(64)));
        assert!(selected.contains(&"a".repeat(64)) && !selected.contains(CONTAINER));
    }

    #[cfg(unix)]
    #[test]
    fn a_replaced_container_is_never_reached_by_a_saved_selection() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let executable = directory.path().join("docker-fixture");
        let old = "a".repeat(64);
        let replacement = "b".repeat(64);
        let target = Target::LinuxContainer { runtime: Runtime::Docker, id: old.clone() };
        let fixture = |id: &str, running: bool, label: &str| {
            let value = serde_json::json!({"Id":id,"State":{"Running":running},"Config":{"Labels":{LABEL:label}}});
            // The fixture refuses name-based resolution on the execution path.
            let script = format!("#!/bin/sh\n[ \"$1\" = inspect ] && [ \"$4\" = {old} ] || exit 41\nprintf '%s\\n' '{}'\n", value);
            std::fs::write(&executable, script).unwrap();
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        };
        // Preserve the production three-second probe budget; allow scheduling
        // headroom for this subprocess fixture in the parallel workspace suite.
        fixture(&old, true, "1");
        validate_at(&executable, &target, Duration::from_secs(30)).unwrap();
        for harness in ["claude", "codex"] {
            let command = mcp_args(harness, executable.to_str().unwrap(), &driver_args(&old));
            assert!(command.contains(&old));
            assert!(!command.contains(CONTAINER));
        }
        fixture(&replacement, true, "1");
        assert!(validate_at(&executable, &target, Duration::from_secs(30)).is_err());
        fixture(&old, false, "1");
        assert!(validate_at(&executable, &target, Duration::from_secs(30)).is_err());
        fixture(&old, true, "0");
        assert!(validate_at(&executable, &target, Duration::from_secs(30)).is_err());
        std::fs::remove_file(&executable).unwrap();
        assert!(validate_at(&executable, &target, Duration::from_secs(30)).is_err());
    }

    /// Against the machine's real Docker or Podman: `cargo test --lib container_vm -- --ignored`.
    #[test]
    #[ignore]
    fn starts_a_real_vm_an_agent_can_drive_then_stops_it() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("TERMINALX_HOME", home.path());
        let up = start().expect("start");
        assert_eq!(up.state, VmState::Running);
        let viewer = up.viewer.expect("viewer");
        assert!(viewer.password.len() >= 8);
        assert!(std::net::TcpStream::connect(("127.0.0.1", viewer.port)).is_ok());
        assert!(launch_args("claude").args.contains("cua-driver"));
        let docker = runtime().unwrap();
        let (target, _) = identity(&docker, Runtime::Docker).unwrap();
        assert!(launch_selected(&target, "claude").unwrap().args.contains("container-computer-stdio"));
        // What an agent's CLI runs, spoken to as MCP.
        let docker = runtime().unwrap();
        let mut child = Command::new(&docker)
            .args(["exec", "-i", "-u", "cua", "-e", "DISPLAY=:1", CONTAINER, "cua-driver", "mcp"])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        {
            use std::io::Write;
            let stdin = child.stdin.as_mut().unwrap();
            for line in [
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"0"}}}"#,
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_screen_size","arguments":{}}}"#,
            ] {
                writeln!(stdin, "{line}").unwrap();
            }
        }
        let mut reader = std::io::BufReader::new(child.stdout.take().unwrap());
        // The reply to request 2, past the handshake and any notification a warm driver sends first.
        let mut answer = String::new();
        for _ in 0..10 {
            answer.clear();
            std::io::BufRead::read_line(&mut reader, &mut answer).unwrap();
            if answer.contains("\"id\":2") {
                break;
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        assert!(answer.contains("\"width\":1280"), "{answer}");
        assert!(call(&target, "get_screen_size", "{}").unwrap().contains("1280"));
        assert!(tools(&target, None).unwrap().contains("launch_app"));
        assert!(tools(&target, Some("launch_app")).unwrap().contains("urls"));
        assert!(call(&target, "bad tool", "{}").is_err());
        let shot = screenshot(&target, Some(home.path().join("s.png"))).unwrap();
        assert!(std::fs::read(&shot).unwrap().starts_with(b"\x89PNG"));
        let down = stop().expect("stop");
        assert_eq!(down.state, VmState::Stopped);
        assert_eq!(launch_args("claude"), VmLaunch::default());
        assert!(launch_selected(&target, "claude").is_err());
        reset().expect("reset");
    }
}
