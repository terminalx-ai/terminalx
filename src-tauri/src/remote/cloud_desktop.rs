//! Process resources for a single Linux workspace desktop. Its caller must
//! authorize the attachment before starting or opening a desktop connection.
//! RFB runs over a private `0600` Unix socket (TigerVNC `Xtigervnc`) or an
//! inherited loopback socket pair (`x11vnc`), with no TCP listener.

use std::io;
use std::os::fd::OwnedFd;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Weak};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UnixStream};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

#[path = "cloud_desktop_rfb.rs"]
mod rfb;
#[path = "cloud_desktop_theme.rs"]
mod theme;

pub(crate) use rfb::RfbStream;

const START_TIMEOUT: Duration = Duration::from_secs(8);
const STARTUP_GRACE: Duration = Duration::from_secs(1);
const HEALTH_INTERVAL: Duration = Duration::from_secs(1);
/// Written by the server's installer of the desktop's programs while it runs
/// (`installing`, its modification time refreshed every 20 s) or after it
/// gave up (`failed`), and removed once they are installed.
const SETUP_STATUS: &str = "/run/terminalx-desktop-tools.status";
/// An `installing` older than this was left by an installer that is gone.
const SETUP_FRESH: Duration = Duration::from_secs(90);

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub(crate) enum DesktopError {
    #[error("Not available in this workspace image")]
    MissingTools,
    /// The tools are missing, and the workspace is installing them now.
    #[error("The cloud desktop is being set up")]
    SettingUp,
    #[error("Could not start the cloud desktop")]
    StartupFailed,
    #[error("Chrome could not start in this workspace image")]
    ChromeStartupFailed,
    #[error("Cloud desktop access changed before open")]
    AccessChanged,
}

impl From<io::Error> for DesktopError {
    fn from(_: io::Error) -> Self {
        Self::StartupFailed
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum DesktopAccess {
    Watch,
    Control,
}

struct Tools {
    display: DisplayTools,
    xauth: PathBuf,
    manager: Manager,
    chrome: PathBuf,
    /// Optional: a desktop without one still serves Chrome.
    terminal: Option<PathBuf>,
}

/// How the X11 display and RFB stream are provided.
enum DisplayTools {
    /// Native TigerVNC X server (`Xtigervnc`): serves X11 + RFB in one process
    /// over a private Unix socket (zero screen-scraping, libjpeg-turbo Tight
    /// encoding, ContinuousUpdates and ExtendedDesktopSize dynamic resize).
    TigerVnc { xtigervnc: PathBuf },
    /// Fallback for images without TigerVNC: Xvfb + per-connection x11vnc.
    Xvfb { xvfb: PathBuf, vnc: PathBuf },
}

/// What draws the desktop around Chrome and the terminal.
enum Manager {
    /// A whole desktop session (XFCE): a panel with the application menu,
    /// launchers and window list, a wallpaper with icons, and a file manager,
    /// on a D-Bus session bus of its own.
    Session { bus: PathBuf, session: PathBuf },
    /// A bare window manager: what a workspace that installed the desktop's
    /// programs before the session's has.
    Plain(PathBuf),
}

/// The session's programs: all of them, or the bare window manager.
const SESSION_PROGRAMS: [&str; 4] = ["xfwm4", "xfce4-panel", "xfdesktop", "thunar"];

fn executable(dirs: &[&str], names: &[&str]) -> Result<PathBuf, DesktopError> {
    names
        .iter()
        .flat_map(|name| dirs.iter().map(move |dir| Path::new(dir).join(name)))
        .find(|path| {
            path.metadata()
                .is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0)
        })
        .ok_or(DesktopError::MissingTools)
}

impl Tools {
    fn discover(dirs: &[&str]) -> Result<Self, DesktopError> {
        let session = (|| {
            for program in SESSION_PROGRAMS {
                executable(dirs, &[program])?;
            }
            Ok::<_, DesktopError>(Manager::Session {
                bus: executable(dirs, &["dbus-daemon"])?,
                session: executable(dirs, &["xfce4-session"])?,
            })
        })();
        let manager = match session {
            Ok(session) => session,
            Err(_) => Manager::Plain(executable(dirs, &["openbox", "fluxbox"])?),
        };
        let terminals: &[&str] = match manager {
            Manager::Session { .. } => &["xfce4-terminal", "x-terminal-emulator", "xterm"],
            Manager::Plain(_) => &["x-terminal-emulator", "xterm"],
        };
        let display = if let Ok(xtigervnc) = executable(dirs, &["Xtigervnc"]) {
            DisplayTools::TigerVnc { xtigervnc }
        } else {
            DisplayTools::Xvfb {
                xvfb: executable(dirs, &["Xvfb"])?,
                vnc: executable(dirs, &["x11vnc"])?,
            }
        };
        Ok(Self {
            display,
            xauth: executable(dirs, &["xauth"])?,
            manager,
            chrome: executable(dirs, &["google-chrome", "chromium", "chromium-browser"])?,
            terminal: executable(dirs, terminals).ok(),
        })
    }
}

/// Where Chrome and the terminal open on a session's 1280x800 screen: side
/// by side under the 34px panel with clean margins so neither covers the other
/// or the panel. On TigerVNC, expanding the pane resizes the desktop dynamically.
const CHROME_WINDOW: [&str; 2] = ["--window-position=520,42", "--window-size=744,744"];
const XFCE_TERMINAL_WINDOW: &str = "--geometry=56x28+16+44";
const XTERM_WINDOW: [&str; 2] = ["-geometry", "60x32+16+44"];

/// The session's settings, written to the desktop's private home at each
/// start: one panel, one workspace without a compositor, the wallpaper,
/// icons, the terminal's font, and nothing saved at exit.
const SESSION_SETTINGS: [(&str, &str); 6] = [
    ("xfce4-panel.xml", include_str!("cloud_desktop_session/xfce4-panel.xml")),
    ("xfwm4.xml", include_str!("cloud_desktop_session/xfwm4.xml")),
    ("xfce4-desktop.xml", include_str!("cloud_desktop_session/xfce4-desktop.xml")),
    ("xfce4-session.xml", include_str!("cloud_desktop_session/xfce4-session.xml")),
    ("xsettings.xml", include_str!("cloud_desktop_session/xsettings.xml")),
    ("xfce4-terminal.xml", include_str!("cloud_desktop_session/xfce4-terminal.xml")),
];

/// One argument of a desktop entry's `Exec` key, quoted as the Desktop Entry
/// Specification asks; `None` for a value no entry can carry.
fn desktop_exec_arg(value: &str) -> Option<String> {
    if value.chars().any(char::is_control) {
        return None;
    }
    let mut quoted = String::from("\"");
    for c in value.chars() {
        match c {
            '"' | '`' | '$' => quoted.extend(['\\', '\\', c]),
            '\\' => quoted.push_str("\\\\\\\\"),
            '%' => quoted.push_str("%%"),
            c => quoted.push(c),
        }
    }
    quoted.push('"');
    Some(quoted)
}

/// Writes the session's modern dark theme, settings and panel launchers into
/// `home`: the terminal and the file manager open in `workdir`, and the desktop
/// shows it as an icon.
fn write_session_home(home: &Path, chrome: &Path, terminal: Option<&Path>, workdir: Option<&Path>) -> io::Result<()> {
    let config = home.join(".config/xfce4");
    let channels = config.join("xfconf/xfce-perchannel-xml");
    std::fs::create_dir_all(&channels)?;
    let wallpaper = config.join("wallpaper.svg");
    std::fs::write(&wallpaper, theme::WALLPAPER_SVG)?;
    let wallpaper_str = wallpaper.to_string_lossy();
    let choices = theme::ThemeChoices::detect();
    theme::write_xfwm4_theme(home)?;
    theme::write_gtk3_config(home, &choices)?;
    for (name, text) in SESSION_SETTINGS {
        let rendered = theme::render_template(text, &choices, &wallpaper_str);
        std::fs::write(channels.join(name), rendered)?;
    }
    let workdir = workdir.filter(|dir| dir.is_dir());
    let folder = workdir.and_then(|dir| dir.to_str()).and_then(desktop_exec_arg);
    let program = |path: &Path| path.to_str().and_then(desktop_exec_arg);
    let terminal = terminal.and_then(|path| {
        let mut exec = program(path)?;
        if let (Some(folder), Some("xfce4-terminal")) = (&folder, path.file_name().and_then(|name| name.to_str())) {
            exec.push_str(" --working-directory=");
            exec.push_str(folder);
        }
        Some(exec)
    });
    // The session needs Thunar, so it is on the panel's PATH.
    let files = Some(folder.as_ref().map_or_else(|| "thunar".to_owned(), |folder| format!("thunar {folder}")));
    let launchers = [
        (3, "terminal", "Terminal", "org.xfce.terminal", terminal),
        (4, "files", "Files", "org.xfce.thunar", files),
        (5, "browser", "Google Chrome", "google-chrome", program(chrome)),
    ];
    for (id, name, title, icon, exec) in launchers {
        let Some(exec) = exec else { continue };
        let dir = config.join(format!("panel/launcher-{id}"));
        std::fs::create_dir_all(&dir)?;
        std::fs::write(
            dir.join(format!("{name}.desktop")),
            format!("[Desktop Entry]\nType=Application\nName={title}\nIcon={icon}\nExec={exec}\n"),
        )?;
    }
    if let Some(dir) = workdir {
        let desktop = home.join("Desktop");
        std::fs::create_dir_all(&desktop)?;
        std::os::unix::fs::symlink(dir, desktop.join("Workspace"))?;
    }
    Ok(())
}

/// The runtime's own login shell for the desktop's terminals: the runtime
/// user's account shell may be `nologin`, and the environment is cleared.
fn terminal_shell() -> Option<PathBuf> {
    std::env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|shell| shell.is_absolute())
        .filter(|shell| shell.metadata().is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0))
}

/// Dropping a process stops its group while the child's id is still owned.
struct Process {
    child: Option<Child>,
    files: Option<Arc<tempfile::TempDir>>,
    #[cfg(target_os = "linux")]
    runtime_lifetime: Option<std::io::PipeWriter>,
}

impl Process {
    fn spawn(command: &mut Command, files: Option<Arc<tempfile::TempDir>>) -> io::Result<Self> {
        #[cfg(target_os = "linux")]
        let runtime_lifetime = watch_runtime(command)?;
        Ok(Self {
            child: Some(command.spawn()?),
            files,
            #[cfg(target_os = "linux")]
            runtime_lifetime: Some(runtime_lifetime),
        })
    }

    /// No process: what a slot holds between one Chrome and the next.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    fn stopped() -> Self {
        Self {
            child: None,
            files: None,
            #[cfg(target_os = "linux")]
            runtime_lifetime: None,
        }
    }

    fn child(&mut self) -> &mut Child {
        self.child
            .as_mut()
            .expect("desktop child is owned until drop")
    }

    fn id(&self) -> Option<u32> {
        self.child.as_ref().and_then(Child::id)
    }

    #[cfg(target_os = "linux")]
    fn is_running(&mut self) -> bool {
        let Some(pid) = self.id() else { return false };
        // Observe the exit without reaping. Drop still owns the process group
        // and can stop its remaining members before Tokio reaps its leader.
        let mut status: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut status,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        result == 0 && unsafe { status.si_pid() } == 0
    }

    #[cfg(not(target_os = "linux"))]
    fn is_running(&mut self) -> bool {
        self.child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        if let Some(pid) = child.id() {
            // SAFETY: the private group leader is still owned by this child.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
            let _ = child.start_kill();
            if let Some(files) = self.files.take() {
                // Keep X authority and the browser profile until the group
                // kill has been issued and the leader has been collected.
                if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                    runtime.spawn(async move {
                        let _ = child.wait().await;
                        drop(files);
                    });
                }
            }
        }
        #[cfg(target_os = "linux")]
        drop(self.runtime_lifetime.take());
    }
}

/// Give each Linux process group a watchdog with a read end of a pipe owned
/// by the runtime. Even SIGKILL closes the write end. A group member, unlike
/// the old runtime, cannot mistake a reused PGID for its own group.
#[cfg(target_os = "linux")]
fn watch_runtime(command: &mut Command) -> io::Result<std::io::PipeWriter> {
    use std::os::fd::AsRawFd;
    let (reader, writer) = std::io::pipe()?;
    // SAFETY: pre_exec and the watchdog use only async-signal-safe operations.
    // The leader execs normally. The watchdog retains only the pipe read end.
    unsafe {
        command.pre_exec(move || {
            let read_fd = reader.as_raw_fd();
            // Raw fork-style clone avoids inherited pthread atfork handlers.
            let watcher = libc::syscall(
                libc::SYS_clone,
                libc::SIGCHLD as libc::c_ulong,
                0usize,
                0usize,
                0usize,
                0usize,
            );
            if watcher < 0 {
                return Err(io::Error::last_os_error());
            }
            if watcher == 0 {
                // This process is a fork of the runtime and must stay opaque
                // to other processes belonging to the desktop user.
                if libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) == 0
                    && libc::dup2(read_fd, 0) >= 0
                {
                    // Close inherited sockets, stdio and all copies of the writer.
                    if libc::syscall(libc::SYS_close_range, 1u32, u32::MAX, 0u32) == 0 {
                        let mut byte = 0u8;
                        loop {
                            let read = libc::read(0, (&mut byte as *mut u8).cast(), 1);
                            if read == 0 {
                                break;
                            }
                            if read < 0 && *libc::__errno_location() != libc::EINTR {
                                break;
                            }
                        }
                    }
                }
                libc::kill(-libc::getpgrp(), libc::SIGKILL);
                libc::_exit(1);
            }
            Ok(())
        });
    }
    Ok(writer)
}

fn command(path: &Path) -> Command {
    let mut child = Command::new(path);
    child
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .process_group(0);
    child
}

async fn write_cookie(
    xauth: &Path,
    authority: &Path,
    files: &Arc<tempfile::TempDir>,
    display: &str,
    cookie: &str,
) -> io::Result<()> {
    let mut process = Process::spawn(
        command(xauth)
            .arg("-q")
            .arg("-f")
            .arg(authority)
            .args(["source", "-"])
            .stdin(Stdio::piped()),
        Some(files.clone()),
    )?;
    let mut input = process.child().stdin.take().expect("piped xauth stdin");
    input
        .write_all(format!("add {display} MIT-MAGIC-COOKIE-1 {cookie}\n").as_bytes())
        .await?;
    drop(input);
    if process.child().wait().await?.success() && authority.is_file() {
        Ok(())
    } else {
        Err(io::Error::other("could not write desktop X authority"))
    }
}

/// Chrome on `display`. With `debugging`, `--remote-debugging-pipe` and
/// nothing else: the DevTools protocol on fds 3 and 4, whose other ends only
/// this runtime holds. No port is opened and no profile path changes.
/// In a desktop session (`bus`), Chrome joins its bus and opens beside the
/// terminal.
fn spawn_chrome(
    chrome: &Path,
    display: &str,
    authority: &Path,
    files: &Arc<tempfile::TempDir>,
    bus: Option<&str>,
    debugging: bool,
) -> Result<(Process, Option<Arc<crate::cloud_browser::cdp::Cdp>>), DesktopError> {
    let mut app = command(chrome);
    app.env("DISPLAY", display)
        .env("XAUTHORITY", authority)
        .env("HOME", files.path())
        .current_dir(files.path())
        .args(["--no-first-run", "--no-default-browser-check"]);
    if let Some(bus) = bus {
        app.env("DBUS_SESSION_BUS_ADDRESS", bus).args(CHROME_WINDOW);
    }
    let pipes = if debugging {
        let pipes = crate::cloud_browser::cdp::ChromePipes::new().map_err(|_| DesktopError::ChromeStartupFailed)?;
        app.arg("--remote-debugging-pipe");
        pipes.hand_to(&mut app);
        Some(pipes)
    } else {
        None
    };
    app.arg("about:blank");
    let process = Process::spawn(&mut app, Some(files.clone())).map_err(|_| DesktopError::ChromeStartupFailed)?;
    Ok((process, pipes.map(crate::cloud_browser::cdp::ChromePipes::connect)))
}

/// A path as a D-Bus address value: bytes outside the optionally-escaped
/// set are written `%XX`.
fn dbus_address_value(path: &Path) -> String {
    use std::os::unix::ffi::OsStrExt;
    path.as_os_str()
        .as_bytes()
        .iter()
        .map(|&byte| match byte {
            b'-' | b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' | b'_' | b'/' | b'.' | b'\\' | b'*' => (byte as char).to_string(),
            _ => format!("%{byte:02x}"),
        })
        .collect()
}

/// A session bus for the desktop alone: its socket in the desktop's private
/// folder, its address read from the daemon once it listens.
async fn start_bus(daemon: &Path, files: &Arc<tempfile::TempDir>) -> io::Result<(Process, String)> {
    let mut bus = Process::spawn(
        command(daemon)
            .args(["--session", "--nofork", "--nopidfile", "--print-address=1"])
            .arg(format!("--address=unix:path={}", dbus_address_value(&files.path().join("bus"))))
            .env("HOME", files.path())
            .current_dir(files.path())
            .stdout(Stdio::piped()),
        Some(files.clone()),
    )?;
    let mut output = bus.child().stdout.take().expect("piped bus address");
    let mut address = Vec::new();
    while address.len() < 1024 {
        match output.read_u8().await? {
            b'\n' => break,
            byte => address.push(byte),
        }
    }
    String::from_utf8(address)
        .ok()
        .filter(|address| address.starts_with("unix:") && !address.chars().any(char::is_control))
        .map(|address| (bus, address))
        .ok_or_else(|| io::Error::other("invalid desktop bus address"))
}

fn parse_display(bytes: &[u8]) -> io::Result<u16> {
    std::str::from_utf8(bytes)
        .ok()
        .and_then(|line| line.strip_suffix('\n'))
        .filter(|number| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|number| number.parse().ok())
        .ok_or_else(|| io::Error::other("invalid display number"))
}

/// Where viewer connections attach to this desktop's RFB server.
enum RfbEndpoint {
    /// TigerVNC Unix domain socket inside the desktop's private folder.
    Unix(PathBuf),
    /// Per-connection `x11vnc` process on an ephemeral loopback socket pair.
    X11Vnc(PathBuf),
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) struct Desktop {
    // Drop graphics clients before the server, and all processes before their private files.
    chrome: Process,
    /// The runtime's DevTools pipe to Chrome, while agents may use it (PRO-209).
    devtools: Option<Arc<crate::cloud_browser::cdp::Cdp>>,
    // Not watched: closing the terminal window must not restart the desktop.
    _terminal: Option<Process>,
    manager: Process,
    /// The session's D-Bus daemon, and its address: a session desktop only.
    bus: Option<Process>,
    bus_address: Option<String>,
    display_server: Process,
    files: Arc<tempfile::TempDir>,
    display: String,
    authority: PathBuf,
    chrome_path: PathBuf,
    rfb: RfbEndpoint,
}

pub(crate) struct DesktopConnection {
    pub(crate) rfb: Option<RfbStream>,
    _server: Option<Process>,
}

impl Desktop {
    #[cfg(test)]
    pub(crate) async fn start(dirs: &[&str]) -> Result<Self, DesktopError> {
        Self::start_in(dirs, None).await
    }

    /// `workdir` is where the terminal opens (the workspace checkout).
    #[cfg(test)]
    pub(crate) async fn start_in(dirs: &[&str], workdir: Option<&Path>) -> Result<Self, DesktopError> {
        Self::start_with(dirs, workdir, false).await
    }

    /// `debugging`: Chrome takes DevTools commands from the runtime alone,
    /// over a pipe, for the cloud browser for agents (PRO-209). Only while
    /// the workspace offers that tool; otherwise Chrome starts as it always has.
    pub(crate) async fn start_with(dirs: &[&str], workdir: Option<&Path>, debugging: bool) -> Result<Self, DesktopError> {
        let tools = Tools::discover(dirs)?;
        let mut desktop = tokio::time::timeout(START_TIMEOUT, Self::launch(tools, workdir, debugging))
            .await
            .map_err(|_| DesktopError::StartupFailed)??;
        tokio::time::sleep(STARTUP_GRACE).await;
        if !desktop.display_server.is_running() || !desktop.manager.is_running() {
            return Err(DesktopError::StartupFailed);
        }
        if !desktop.chrome.is_running() && debugging {
            // Chrome would not start with the pipe: the desktop keeps a
            // Chrome without it, and the tool says it is unavailable.
            log::warn!("cloud desktop: Chrome did not start with the DevTools pipe; starting it without");
            desktop.respawn_chrome(false).await?;
            crate::cloud_browser::set_pipe_failed(true);
        } else if debugging {
            crate::cloud_browser::set_pipe_failed(false);
        }
        if !desktop.chrome.is_running() {
            return Err(DesktopError::ChromeStartupFailed);
        }
        Ok(desktop)
    }

    fn is_running(&mut self) -> bool {
        self.display_server.is_running()
            && self.manager.is_running()
            && self.bus.as_mut().is_none_or(Process::is_running)
            && self.chrome.is_running()
    }

    async fn launch(tools: Tools, workdir: Option<&Path>, debugging: bool) -> Result<Self, DesktopError> {
        let files = Arc::new(
            tempfile::Builder::new()
                .prefix("terminalx-desktop-")
                .tempdir()?,
        );
        let authority = files.path().join("Xauthority");
        let cookie = uuid::Uuid::new_v4().simple().to_string();
        // Xvfb / Xtigervnc loads the authorization protocol and cookie before
        // assigning its display number. Write the selected number for clients after startup.
        write_cookie(&tools.xauth, &authority, &files, ":0", &cookie).await?;
        let (mut display_server, rfb) = match tools.display {
            DisplayTools::TigerVnc { xtigervnc } => {
                let rfb_socket = files.path().join("rfb.sock");
                let process = Process::spawn(
                    command(&xtigervnc)
                        .args([
                            "-displayfd",
                            "1",
                            "-geometry",
                            "1280x800",
                            "-depth",
                            "24",
                            "-nolisten",
                            "tcp",
                            "-rfbport",
                            "-1",
                            "-rfbunixpath",
                        ])
                        .arg(&rfb_socket)
                        .args([
                            "-rfbunixmode",
                            "0600",
                            "-SecurityTypes",
                            "None",
                            "-AlwaysShared",
                            "-AcceptSetDesktopSize=1",
                            "-SendCutText=0",
                            "-AcceptCutText=0",
                            "-FrameRate=60",
                            "-auth",
                        ])
                        .arg(&authority)
                        .env("HOME", files.path())
                        .stdout(Stdio::piped()),
                    Some(files.clone()),
                )?;
                (process, RfbEndpoint::Unix(rfb_socket))
            }
            DisplayTools::Xvfb { xvfb, vnc } => {
                let process = Process::spawn(
                    command(&xvfb)
                        .args([
                            "-displayfd",
                            "1",
                            "-screen",
                            "0",
                            "1280x800x24",
                            "-nolisten",
                            "tcp",
                            "-auth",
                        ])
                        .arg(&authority)
                        .stdout(Stdio::piped()),
                    Some(files.clone()),
                )?;
                (process, RfbEndpoint::X11Vnc(vnc))
            }
        };
        let mut number = Vec::new();
        let mut output = display_server
            .child()
            .stdout
            .take()
            .expect("piped display number");
        for _ in 0..6 {
            let byte = output.read_u8().await?;
            number.push(byte);
            if byte == b'\n' {
                break;
            }
        }
        let display = format!(":{}", parse_display(&number)?);
        if display != ":0" {
            write_cookie(&tools.xauth, &authority, &files, &display, &cookie).await?;
        }
        let launch = |path: &Path| {
            let mut app = command(path);
            app.env("DISPLAY", &display)
                .env("XAUTHORITY", &authority)
                .env("HOME", files.path())
                .current_dir(files.path());
            app
        };
        let shell = terminal_shell();
        // A session's programs share its bus, and a UTF-8 locale.
        let in_session = |app: &mut Command, bus: &Option<String>| {
            if let Some(bus) = bus {
                app.env("DBUS_SESSION_BUS_ADDRESS", bus)
                    .env("LC_ALL", "C.UTF-8")
                    .env("NO_AT_BRIDGE", "1");
            }
            if let Some(shell) = &shell {
                app.env("SHELL", shell);
            }
        };
        let (manager, bus, bus_address) = match &tools.manager {
            Manager::Plain(path) => (Process::spawn(&mut launch(path), Some(files.clone()))?, None, None),
            Manager::Session { bus, session } => {
                write_session_home(files.path(), &tools.chrome, tools.terminal.as_deref(), workdir)?;
                let (bus, address) = start_bus(bus, &files).await?;
                let address = Some(address);
                let mut session = launch(session);
                in_session(&mut session, &address);
                (Process::spawn(&mut session, Some(files.clone()))?, Some(bus), address)
            }
        };
        let (chrome, devtools) = spawn_chrome(&tools.chrome, &display, &authority, &files, bus_address.as_deref(), debugging)?;
        let terminal = tools.terminal.as_deref().and_then(|path| {
            let mut terminal = launch(path);
            in_session(&mut terminal, &bus_address);
            let dir = workdir.filter(|dir| dir.is_dir());
            if let Some(dir) = dir {
                terminal.current_dir(dir);
            }
            if bus_address.is_some() {
                match path.file_name().and_then(|name| name.to_str()) {
                    Some("xfce4-terminal") => {
                        terminal.arg(XFCE_TERMINAL_WINDOW);
                    }
                    Some("xterm") => {
                        terminal.args(XTERM_WINDOW);
                    }
                    _ => {}
                }
            }
            Process::spawn(&mut terminal, Some(files.clone()))
                .map_err(|error| log::warn!("cloud desktop: the terminal did not start: {error}"))
                .ok()
        });
        Ok(Self {
            chrome,
            devtools,
            _terminal: terminal,
            manager,
            bus,
            bus_address,
            display_server,
            files,
            display,
            authority,
            chrome_path: tools.chrome,
            rfb,
        })
    }

    /// Start Chrome again, with or without the runtime's DevTools pipe. Its
    /// open tabs close; the rest of the desktop stays. A Chrome that will not
    /// start with the pipe is started without it: `Ok(false)`, and the tool
    /// reports itself unavailable. `Err` only when no Chrome starts at all.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    async fn relaunch_chrome(&mut self, debugging: bool) -> Result<bool, DesktopError> {
        let started = self.respawn_chrome(debugging).await;
        if !debugging {
            return started.map(|()| false);
        }
        crate::cloud_browser::set_pipe_failed(started.is_err());
        if started.is_ok() {
            return Ok(true);
        }
        log::warn!("cloud desktop: Chrome did not start with the DevTools pipe; starting it without");
        self.respawn_chrome(false).await.map(|()| false)
    }

    async fn respawn_chrome(&mut self, debugging: bool) -> Result<(), DesktopError> {
        // The old Chrome and its pipe go first: a second Chrome on the same
        // profile would hand its window to the first and exit.
        self.devtools = None;
        drop(std::mem::replace(&mut self.chrome, Process::stopped()));
        tokio::time::sleep(STARTUP_GRACE).await;
        let (chrome, devtools) = spawn_chrome(
            &self.chrome_path,
            &self.display,
            &self.authority,
            &self.files,
            self.bus_address.as_deref(),
            debugging,
        )?;
        self.chrome = chrome;
        self.devtools = devtools;
        tokio::time::sleep(STARTUP_GRACE).await;
        if !self.chrome.is_running() {
            return Err(DesktopError::ChromeStartupFailed);
        }
        Ok(())
    }

    pub(crate) async fn connect(
        &self,
        access: DesktopAccess,
    ) -> Result<DesktopConnection, DesktopError> {
        self.connect_inner(access)
            .await
            .map_err(|_| DesktopError::StartupFailed)
    }

    async fn connect_inner(&self, access: DesktopAccess) -> io::Result<DesktopConnection> {
        match &self.rfb {
            RfbEndpoint::Unix(socket_path) => {
                // TigerVNC serves RFB directly over its private 0600 Unix socket.
                // Retry briefly in case the socket appears moments after startup.
                let mut last_err = None;
                for attempt in 0..20 {
                    match UnixStream::connect(socket_path).await {
                        Ok(stream) => {
                            return Ok(DesktopConnection {
                                rfb: Some(RfbStream::unix(stream, access == DesktopAccess::Watch)),
                                _server: None,
                            });
                        }
                        Err(error)
                            if attempt + 1 < 20
                                && matches!(
                                    error.kind(),
                                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                                ) =>
                        {
                            last_err = Some(error);
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                        Err(error) => return Err(error),
                    }
                }
                Err(last_err.unwrap_or_else(|| io::Error::other("could not connect to Xtigervnc socket")))
            }
            RfbEndpoint::X11Vnc(vnc) => {
                // x11vnc expects TCP in inetd mode. Bind an ephemeral loopback
                // listener only long enough to form one socket pair. Reject a raced
                // connection before launching VNC, then close the listener.
                let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
                let rfb = TcpStream::connect(listener.local_addr()?).await?;
                let _ = rfb.set_nodelay(true);
                let (server, address) = listener.accept().await?;
                if address != rfb.local_addr()? {
                    return Err(io::Error::other("unexpected desktop loopback peer"));
                }
                let _ = server.set_nodelay(true);
                drop(listener);
                let server = server.into_std()?;
                server.set_nonblocking(false)?;
                let input: OwnedFd = server.try_clone()?.into();
                let output: OwnedFd = server.into();
                let mut process = command(vnc);
                process
                    .args(["-inetd", "-display", &self.display, "-auth"])
                    .arg(self.files.path().join("Xauthority"))
                    .args([
                        "-rfbport",
                        "0",
                        "-no6",
                        "-localhost",
                        "-norc",
                        "-nopw",
                        "-novncconnect",
                        "-noremote",
                        "-nocmds",
                        "-noultraext",
                        "-wait",
                        "5",
                        "-defer",
                        "5",
                        "-sb",
                        "0",
                        "-ncache",
                        "0",
                        "-nodpms",
                        "-cursor",
                        "most",
                    ])
                    .env("HOME", self.files.path())
                    .stdin(Stdio::from(input))
                    .stdout(Stdio::from(output));
                if access == DesktopAccess::Watch {
                    process.args(["-viewonly", "-nosel"]);
                }
                let server = Process::spawn(&mut process, Some(self.files.clone()))?;
                Ok(DesktopConnection {
                    rfb: Some(RfbStream::Tcp(rfb)),
                    _server: Some(server),
                })
            }
        }
    }
}

/// The workspace owns the pool. A live RFB stream owns one lease; after
/// the last lease closes, a later connection may reuse the warm desktop
/// until the idle timer expires.
pub(crate) struct DesktopPool {
    state: Mutex<PoolState>,
    bin_dirs: Vec<String>,
    setup_status: PathBuf,
    workdir: Option<PathBuf>,
    idle_timeout: Duration,
    runtime: tokio::runtime::Handle,
}

#[derive(Default)]
struct PoolState {
    desktop: Option<Desktop>,
    connected: usize,
    generation: u64,
}

pub(crate) struct DesktopLease {
    pub(crate) connection: DesktopConnection,
    pool: Weak<DesktopPool>,
}

/// An agent's hold on the desktop (PRO-209): it keeps the desktop up with no
/// viewer, like a stream does, and names Chrome's DevTools endpoint.
#[cfg_attr(any(not(target_os = "linux"), test), allow(dead_code))]
pub(crate) struct AgentLease {
    pub(crate) devtools: Arc<crate::cloud_browser::cdp::Cdp>,
    pool: Weak<DesktopPool>,
}

impl Drop for AgentLease {
    fn drop(&mut self) {
        DesktopPool::disconnected(self.pool.clone());
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
static SHARED: std::sync::OnceLock<Arc<DesktopPool>> = std::sync::OnceLock::new();

/// The workspace's one desktop, shared by its viewers and its agents, its
/// terminal opening in `workdir`. The first caller, on the runtime's Tokio
/// runtime, decides the folder; a workspace runtime serves one project.
pub(crate) fn shared_pool_in(workdir: Option<PathBuf>) -> Arc<DesktopPool> {
    // Each test has its own Tokio runtime, and so its own pool.
    #[cfg(test)]
    return DesktopPool::new_in(vec!["/usr/bin".into(), "/bin".into()], workdir, Duration::from_secs(60));
    #[cfg(not(test))]
    SHARED
        .get_or_init(|| DesktopPool::new_in(vec!["/usr/bin".into(), "/bin".into()], workdir, Duration::from_secs(60)))
        .clone()
}

/// The shared desktop, for an agent: set up by the relay server first.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn shared_pool() -> Option<Arc<DesktopPool>> {
    SHARED.get().cloned()
}

fn being_set_up(status: &Path) -> bool {
    let fresh = status
        .metadata()
        .and_then(|file| file.modified())
        .is_ok_and(|modified| modified.elapsed().is_ok_and(|age| age < SETUP_FRESH));
    fresh && std::fs::read_to_string(status).is_ok_and(|text| text.trim() == "installing")
}

impl DesktopPool {
    #[cfg(test)]
    pub(crate) fn new(bin_dirs: Vec<String>, idle_timeout: Duration) -> Arc<Self> {
        Self::new_in(bin_dirs, None, idle_timeout)
    }

    /// A pool that reads the installer's status from `setup_status`.
    #[cfg(test)]
    pub(crate) fn new_with_setup_status(bin_dirs: Vec<String>, idle_timeout: Duration, setup_status: PathBuf) -> Arc<Self> {
        let mut pool = Self::new_in(bin_dirs, None, idle_timeout);
        Arc::get_mut(&mut pool).expect("a new pool is not shared").setup_status = setup_status;
        pool
    }

    /// `workdir`: the folder the desktop's terminal opens in.
    pub(crate) fn new_in(bin_dirs: Vec<String>, workdir: Option<PathBuf>, idle_timeout: Duration) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::default(),
            bin_dirs,
            setup_status: PathBuf::from(SETUP_STATUS),
            workdir,
            idle_timeout,
            runtime: tokio::runtime::Handle::current(),
        })
    }

    pub(crate) async fn connect(
        self: &Arc<Self>,
        access: DesktopAccess,
        allowed: impl Fn() -> bool,
    ) -> Result<DesktopLease, DesktopError> {
        let mut state = self.state.lock().await;
        if !allowed() {
            return Err(DesktopError::AccessChanged);
        }
        if state
            .desktop
            .as_mut()
            .is_some_and(|desktop| !desktop.is_running())
        {
            state.desktop = None;
        }
        if state.desktop.is_none() {
            let dirs: Vec<_> = self.bin_dirs.iter().map(String::as_str).collect();
            let desktop = Desktop::start_with(&dirs, self.workdir.as_deref(), crate::cloud_browser::debugging_wanted())
                .await
                .map_err(|error| self.explain(error))?;
            self.watch_health(desktop.files.path().to_owned());
            state.desktop = Some(desktop);
        }
        if !allowed() {
            if state.connected == 0 {
                state.desktop = None;
            }
            return Err(DesktopError::AccessChanged);
        }
        let connection = match state
            .desktop
            .as_ref()
            .expect("desktop started")
            .connect(access)
            .await
        {
            Ok(connection) => connection,
            Err(error) => {
                if state.connected == 0 {
                    state.desktop = None;
                }
                return Err(error);
            }
        };
        state.connected += 1;
        state.generation = state.generation.wrapping_add(1);
        Ok(DesktopLease {
            connection,
            pool: Arc::downgrade(self),
        })
    }

    /// Missing tools the workspace is installing right now are "being set
    /// up": they are looked up again at the next open, so no restart is needed.
    fn explain(&self, error: DesktopError) -> DesktopError {
        if error == DesktopError::MissingTools && being_set_up(&self.setup_status) {
            DesktopError::SettingUp
        } else {
            error
        }
    }

    /// Whether this image has the desktop packages at all.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub(crate) fn tools_present(&self) -> bool {
        let dirs: Vec<_> = self.bin_dirs.iter().map(String::as_str).collect();
        Tools::discover(&dirs).is_ok()
    }

    /// Start the desktop if it is not up, and hold it for an agent. A Chrome
    /// started without the runtime's DevTools pipe is started again with it.
    #[cfg_attr(any(not(target_os = "linux"), test), allow(dead_code))]
    pub(crate) async fn agent(self: &Arc<Self>) -> Result<AgentLease, DesktopError> {
        let mut state = self.state.lock().await;
        if state.desktop.as_mut().is_some_and(|desktop| !desktop.is_running()) {
            state.desktop = None;
        }
        if state.desktop.is_none() {
            let dirs: Vec<_> = self.bin_dirs.iter().map(String::as_str).collect();
            let desktop = Desktop::start_with(&dirs, self.workdir.as_deref(), true)
                .await
                .map_err(|error| self.explain(error))?;
            self.watch_health(desktop.files.path().to_owned());
            state.desktop = Some(desktop);
        }
        let desktop = state.desktop.as_mut().expect("desktop started");
        // Chrome already failed to start with the pipe on this desktop: not
        // again (it would close the person's tabs each time) until it restarts.
        if desktop.devtools.is_none() && crate::cloud_browser::pipe_failed() {
            return Err(DesktopError::ChromeStartupFailed);
        }
        if desktop.devtools.as_ref().is_none_or(|cdp| cdp.is_closed()) && !desktop.relaunch_chrome(true).await? {
            return Err(DesktopError::ChromeStartupFailed);
        }
        let devtools = desktop.devtools.clone().ok_or(DesktopError::ChromeStartupFailed)?;
        state.connected += 1;
        state.generation = state.generation.wrapping_add(1);
        Ok(AgentLease { devtools, pool: Arc::downgrade(self) })
    }

    /// The switch changed: Chrome has the DevTools pipe only while it is on.
    /// A running Chrome that differs is started again now, never left on.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub(crate) async fn set_debugging(&self, on: bool) {
        let mut state = self.state.lock().await;
        let Some(desktop) = state.desktop.as_mut() else { return };
        if desktop.devtools.is_some() != on && desktop.relaunch_chrome(on).await.is_err() {
            // A desktop whose Chrome cannot start is stopped, not left as it was.
            state.desktop = None;
        }
    }

    fn watch_health(self: &Arc<Self>, files: PathBuf) {
        let pool = Arc::downgrade(self);
        self.runtime.spawn(async move {
            loop {
                tokio::time::sleep(HEALTH_INTERVAL).await;
                let Some(pool) = pool.upgrade() else { return };
                let mut state = pool.state.lock().await;
                let Some(desktop) = state
                    .desktop
                    .as_mut()
                    .filter(|desktop| desktop.files.path() == files)
                else {
                    return;
                };
                if !desktop.is_running() {
                    state.desktop = None;
                    return;
                }
            }
        });
    }

    fn disconnected(pool: Weak<Self>) {
        let Some(current) = pool.upgrade() else {
            return;
        };
        let runtime = current.runtime.clone();
        runtime.spawn(async move {
            let (generation, idle_timeout) = {
                let Some(current) = pool.upgrade() else {
                    return;
                };
                let mut state = current.state.lock().await;
                state.connected -= 1;
                if state.connected != 0 {
                    return;
                }
                (state.generation, current.idle_timeout)
            };
            tokio::time::sleep(idle_timeout).await;
            let Some(current) = pool.upgrade() else {
                return;
            };
            let mut state = current.state.lock().await;
            if state.connected == 0 && state.generation == generation {
                state.desktop = None;
            }
        });
    }
}

impl Drop for DesktopLease {
    fn drop(&mut self) {
        DesktopPool::disconnected(self.pool.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_a_bounded_numeric_display() {
        assert_eq!(parse_display(b"172\n").unwrap(), 172);
        for invalid in [b"\n".as_slice(), b"42", b"-1\n", b"65536\n", b":01\n"] {
            assert!(parse_display(invalid).is_err());
        }
    }

    #[test]
    fn missing_and_non_executable_tools_are_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = [dir.path().to_str().unwrap()];
        let path = dir.path().join("fixture");
        std::fs::write(&path, b"").unwrap();
        assert_eq!(
            executable(&dirs, &["fixture"]),
            Err(DesktopError::MissingTools)
        );
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(executable(&dirs, &["missing", "fixture"]), Ok(path));
    }

    #[test]
    fn only_a_fresh_installing_status_means_being_set_up() {
        let dir = tempfile::tempdir().unwrap();
        let status = dir.path().join("status");
        assert!(!being_set_up(&status), "no installer ran");
        std::fs::write(&status, "installing\n").unwrap();
        assert!(being_set_up(&status));
        std::fs::write(&status, "failed\n").unwrap();
        assert!(!being_set_up(&status), "the installer gave up");
        std::fs::write(&status, "installing\n").unwrap();
        let file = std::fs::File::options().write(true).open(&status).unwrap();
        file.set_modified(std::time::SystemTime::now() - SETUP_FRESH - Duration::from_secs(1)).unwrap();
        assert!(!being_set_up(&status), "a stale status was left by an installer that is gone");
    }

    #[tokio::test]
    async fn says_being_set_up_while_installing_and_opens_once_the_tools_arrive() {
        let tools = tempfile::tempdir().unwrap();
        let status = tools.path().join("setup-status");
        let pool = DesktopPool::new_with_setup_status(
            vec![tools.path().to_string_lossy().into_owned()],
            Duration::from_secs(1),
            status.clone(),
        );
        assert!(matches!(pool.connect(DesktopAccess::Watch, || true).await, Err(DesktopError::MissingTools)));
        std::fs::write(&status, "installing\n").unwrap();
        assert!(matches!(pool.connect(DesktopAccess::Watch, || true).await, Err(DesktopError::SettingUp)));
        // Installed after the runtime started: the same pool finds them.
        fixture(tools.path(), "xauth", "umask 077; cat > \"$3\"");
        fixture(tools.path(), "Xvfb", "printf '42\\n'; exec /bin/sleep 15");
        fixture(tools.path(), "openbox", "exec /bin/sleep 15");
        fixture(tools.path(), "x11vnc", "exec /bin/cat");
        fixture(tools.path(), "google-chrome", "exec /bin/sleep 15");
        std::fs::remove_file(&status).unwrap();
        assert!(pool.connect(DesktopAccess::Watch, || true).await.is_ok());
    }

    fn fixture(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    #[tokio::test]
    async fn starts_in_a_private_display_and_reclaims_the_files_on_drop() {
        let tools = tempfile::tempdir().unwrap();
        let dirs = [tools.path().to_str().unwrap()];
        assert!(matches!(
            Desktop::start(&dirs).await,
            Err(DesktopError::MissingTools)
        ));
        fixture(tools.path(), "xauth", "umask 077; cat > \"$3\"");
        fixture(tools.path(), "Xvfb", "printf '42\\n'; exec /bin/sleep 15");
        fixture(tools.path(), "openbox", "exec /bin/sleep 15");
        fixture(tools.path(), "x11vnc", "exit 0");
        fixture(tools.path(), "chromium", "exec /bin/sleep 15");
        let desktop = Desktop::start(&dirs).await.unwrap();
        assert_eq!(desktop.display, ":42");
        let files = desktop.files.path().to_owned();
        let auth = files.join("Xauthority");
        assert_eq!(auth.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        assert!(std::fs::read_to_string(auth)
            .unwrap()
            .starts_with("add :42 MIT-MAGIC-COOKIE-1 "));
        drop(desktop);
        tokio::time::timeout(Duration::from_secs(2), async {
            while files.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("desktop files are removed after the processes exit");
    }

    #[tokio::test]
    async fn opens_a_terminal_in_the_workspace_and_survives_it_closing() {
        let tools = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let dirs = [tools.path().to_str().unwrap()];
        let opened = tools.path().join("opened");
        fixture(tools.path(), "xauth", "umask 077; cat > \"$3\"");
        fixture(tools.path(), "Xvfb", "printf '42\\n'; exec /bin/sleep 15");
        fixture(tools.path(), "openbox", "exec /bin/sleep 15");
        fixture(tools.path(), "x11vnc", "exit 0");
        fixture(tools.path(), "chromium", "exec /bin/sleep 15");
        // Without a terminal in the image the desktop still starts.
        drop(Desktop::start_in(&dirs, Some(workspace.path())).await.unwrap());
        // The terminal records where it opened, then its window is closed.
        fixture(tools.path(), "xterm", &format!("pwd > '{}'; echo \"$DISPLAY\" >> '{}'", opened.display(), opened.display()));
        let mut desktop = Desktop::start_in(&dirs, Some(workspace.path())).await.unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        let recorded = loop {
            if let Ok(content) = std::fs::read_to_string(&opened) {
                if content.lines().count() >= 2 {
                    break content;
                }
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("timed out waiting for xterm fixture output at {}", opened.display());
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        let mut lines = recorded.lines();
        assert_eq!(Path::new(lines.next().unwrap()).canonicalize().unwrap(), workspace.path().canonicalize().unwrap());
        assert_eq!(lines.next(), Some(":42"));
        assert!(desktop.is_running(), "a closed terminal does not restart the desktop");
    }

    /// The base tools every desktop needs, as stand-ins.
    fn base_fixtures(dir: &Path) {
        fixture(dir, "xauth", "umask 077; cat > \"$3\"");
        fixture(dir, "Xvfb", "printf '42\\n'; exec /bin/sleep 15");
        fixture(dir, "x11vnc", "exec /bin/cat");
    }

    /// A stand-in that records its arguments, folder and environment in
    /// `<dir>/<name>.seen`, then stays up.
    fn recording_fixture(dir: &Path, name: &str) {
        let seen = dir.join(format!("{name}.seen"));
        fixture(
            dir,
            name,
            &format!(
                "{{ printf 'pwd=%s\\n' \"$PWD\"; for arg; do printf 'arg=%s\\n' \"$arg\"; done; env | sed 's/^/env=/'; }} > '{0}.next'; mv '{0}.next' '{0}'; exec /bin/sleep 15",
                seen.display()
            ),
        );
    }

    async fn seen(dir: &Path, name: &str) -> String {
        let path = dir.join(format!("{name}.seen"));
        tokio::time::timeout(Duration::from_secs(5), async {
            while !path.exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{name} started"));
        std::fs::read_to_string(path).unwrap()
    }

    fn session_fixtures(dir: &Path) {
        base_fixtures(dir);
        for program in SESSION_PROGRAMS {
            fixture(dir, program, "exec /bin/sleep 15");
        }
        let bus = dir.join("dbus-daemon.seen");
        fixture(
            dir,
            "dbus-daemon",
            &format!("printf 'arg=%s\\n' \"$@\" > '{}'; printf 'unix:path=/fixture/bus,guid=0\\n'; exec /bin/sleep 15", bus.display()),
        );
        recording_fixture(dir, "xfce4-session");
        recording_fixture(dir, "chromium");
        recording_fixture(dir, "xfce4-terminal");
    }

    fn running(pid: u32) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }

    /// PRO-206: a whole desktop session, with a panel, wallpaper and file
    /// manager, on its own bus; Chrome and the terminal open beside each
    /// other, the terminal in the workspace with the runtime's shell.
    #[tokio::test]
    async fn starts_a_desktop_session_on_its_own_bus_with_chrome_and_a_terminal() {
        let tools = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let dirs = [tools.path().to_str().unwrap()];
        session_fixtures(tools.path());
        // The bare window manager is there too: the session wins.
        recording_fixture(tools.path(), "openbox");
        let mut desktop = Desktop::start_in(&dirs, Some(workspace.path())).await.unwrap();
        assert!(desktop.is_running());
        assert!(!tools.path().join("openbox.seen").exists(), "no bare window manager under a session");
        let home = desktop.files.path().to_owned();

        let bus = std::fs::read_to_string(tools.path().join("dbus-daemon.seen")).unwrap();
        for arg in ["arg=--session", "arg=--nofork", "arg=--print-address=1"] {
            assert!(bus.lines().any(|line| line == arg), "{bus}");
        }
        let socket = format!("arg=--address=unix:path={}", dbus_address_value(&home.join("bus")));
        assert!(bus.lines().any(|line| line == socket), "the bus listens only in the private folder: {bus}");

        let session = seen(tools.path(), "xfce4-session").await;
        for env in [
            "env=DBUS_SESSION_BUS_ADDRESS=unix:path=/fixture/bus,guid=0".to_owned(),
            format!("env=HOME={}", home.display()),
            "env=DISPLAY=:42".to_owned(),
            format!("env=XAUTHORITY={}", home.join("Xauthority").display()),
            "env=LC_ALL=C.UTF-8".to_owned(),
        ] {
            assert!(session.lines().any(|line| line == env), "{env} in {session}");
        }
        let channels = home.join(".config/xfce4/xfconf/xfce-perchannel-xml");
        let wallpaper = home.join(".config/xfce4/wallpaper.svg");
        assert_eq!(std::fs::read_to_string(&wallpaper).unwrap(), theme::WALLPAPER_SVG);
        assert!(home.join(".themes/TerminalX/xfwm4/themerc").is_file());
        assert!(home.join(".config/gtk-3.0/gtk.css").is_file());
        assert!(home.join(".config/gtk-3.0/settings.ini").is_file());
        for (name, _) in SESSION_SETTINGS {
            let rendered = std::fs::read_to_string(channels.join(name)).unwrap();
            assert!(!rendered.contains('{') && !rendered.contains('}'), "unreplaced template placeholder in {name}: {rendered}");
        }
        let xfwm4 = std::fs::read_to_string(channels.join("xfwm4.xml")).unwrap();
        assert!(xfwm4.contains("value=\"TerminalX\""), "{xfwm4}");
        let desktop_xml = std::fs::read_to_string(channels.join("xfce4-desktop.xml")).unwrap();
        assert!(desktop_xml.contains("monitorVNC-0") && desktop_xml.contains(&wallpaper.to_string_lossy().into_owned()), "{desktop_xml}");
        let panel = std::fs::read_to_string(channels.join("xfce4-panel.xml")).unwrap();
        for plugin in ["applicationsmenu", "tasklist", "launcher", "clock"] {
            assert!(panel.contains(&format!("value=\"{plugin}\"")), "{plugin}");
        }
        let folder = desktop_exec_arg(workspace.path().to_str().unwrap()).unwrap();
        let launcher = |name: &str| std::fs::read_to_string(home.join(".config/xfce4/panel").join(name)).unwrap();
        assert!(launcher("launcher-3/terminal.desktop").contains(&format!("xfce4-terminal\" --working-directory={folder}\n")));
        assert!(launcher("launcher-4/files.desktop").contains(&format!("Exec=thunar {folder}\n")));
        assert!(launcher("launcher-5/browser.desktop").contains("/chromium\"\n"));
        assert_eq!(std::fs::read_link(home.join("Desktop/Workspace")).unwrap(), workspace.path());

        let chrome = seen(tools.path(), "chromium").await;
        for arg in CHROME_WINDOW.iter().chain(&["about:blank"]) {
            assert!(chrome.lines().any(|line| line == format!("arg={arg}")), "{arg} in {chrome}");
        }
        assert!(chrome.lines().any(|line| line == "env=DBUS_SESSION_BUS_ADDRESS=unix:path=/fixture/bus,guid=0"));

        let terminal = seen(tools.path(), "xfce4-terminal").await;
        let pwd = terminal.lines().find_map(|line| line.strip_prefix("pwd=")).unwrap();
        assert_eq!(Path::new(pwd).canonicalize().unwrap(), workspace.path().canonicalize().unwrap());
        assert!(terminal.lines().any(|line| line == format!("arg={XFCE_TERMINAL_WINDOW}")), "{terminal}");
        assert_eq!(
            terminal.lines().find_map(|line| line.strip_prefix("env=SHELL=")).map(PathBuf::from),
            terminal_shell(),
            "the runtime's shell, not the account's: {terminal}"
        );
    }

    /// Workspaces that have only the old tools keep today's desktop: the bare
    /// window manager, no bus, Chrome and the terminal where they open.
    #[tokio::test]
    async fn falls_back_to_the_bare_window_manager_without_the_whole_session() {
        let tools = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let dirs = [tools.path().to_str().unwrap()];
        base_fixtures(tools.path());
        recording_fixture(tools.path(), "chromium");
        recording_fixture(tools.path(), "xterm");
        assert_eq!(Desktop::start(&dirs).await.err(), Some(DesktopError::MissingTools), "no window manager at all");
        // Part of the session only: xfwm4 and the rest are missing.
        recording_fixture(tools.path(), "xfce4-session");
        fixture(tools.path(), "dbus-daemon", "printf 'unix:path=/fixture/bus\\n'; exec /bin/sleep 15");
        recording_fixture(tools.path(), "openbox");
        let mut desktop = Desktop::start_in(&dirs, Some(workspace.path())).await.unwrap();
        assert!(desktop.is_running());
        assert!(desktop.bus.is_none() && desktop.bus_address.is_none());
        let manager = seen(tools.path(), "openbox").await;
        assert!(!manager.lines().any(|line| line.starts_with("arg=")), "plain openbox: {manager}");
        assert!(!tools.path().join("xfce4-session.seen").exists());
        assert!(!desktop.files.path().join(".config").exists(), "no session settings");
        let chrome = seen(tools.path(), "chromium").await;
        assert!(!chrome.contains("--window-"), "{chrome}");
        assert!(!chrome.contains("DBUS_SESSION_BUS_ADDRESS"));
        let terminal = seen(tools.path(), "xterm").await;
        assert!(!terminal.lines().any(|line| line.starts_with("arg=")), "{terminal}");
        let pwd = terminal.lines().find_map(|line| line.strip_prefix("pwd=")).unwrap();
        assert_eq!(Path::new(pwd).canonicalize().unwrap(), workspace.path().canonicalize().unwrap());
        assert_eq!(terminal.lines().find_map(|line| line.strip_prefix("env=SHELL=")).map(PathBuf::from), terminal_shell());
    }

    /// The session, its bus and their programs stop with the desktop, and a
    /// session or bus that exits makes the desktop stop, not linger half up.
    #[tokio::test]
    async fn a_session_desktop_stops_whole_and_is_not_running_without_its_bus() {
        let tools = tempfile::tempdir().unwrap();
        let dirs = [tools.path().to_str().unwrap()];
        session_fixtures(tools.path());
        let desktop = Desktop::start(&dirs).await.unwrap();
        let files = desktop.files.path().to_owned();
        let pids: Vec<u32> = [&desktop.manager, desktop.bus.as_ref().unwrap(), &desktop.chrome, &desktop.display_server]
            .into_iter()
            .map(|process| process.id().unwrap())
            .collect();
        assert!(pids.iter().all(|&pid| running(pid)));
        drop(desktop);
        tokio::time::timeout(Duration::from_secs(3), async {
            while files.exists() || pids.iter().any(|&pid| running(pid)) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("every process stopped and the private folder removed");

        let mut desktop = Desktop::start(&dirs).await.unwrap();
        desktop.bus.as_mut().unwrap().child().kill().await.unwrap();
        assert!(!desktop.is_running(), "a desktop without its bus is restarted");
        let mut desktop = Desktop::start(&dirs).await.unwrap();
        desktop.manager.child().kill().await.unwrap();
        assert!(!desktop.is_running(), "a session that exited (logged out) is restarted");
    }

    #[tokio::test]
    async fn a_bus_that_never_says_where_it_listens_fails_the_start() {
        let tools = tempfile::tempdir().unwrap();
        let dirs = [tools.path().to_str().unwrap()];
        session_fixtures(tools.path());
        fixture(tools.path(), "dbus-daemon", "printf 'tcp:host=0.0.0.0\\n'; exec /bin/sleep 15");
        assert_eq!(Desktop::start(&dirs).await.err(), Some(DesktopError::StartupFailed));
        fixture(tools.path(), "dbus-daemon", "exit 1");
        assert_eq!(Desktop::start(&dirs).await.err(), Some(DesktopError::StartupFailed));
    }

    #[test]
    fn quotes_desktop_entry_arguments_and_bus_paths() {
        assert_eq!(desktop_exec_arg("/var/lib/terminalx/workspace").unwrap(), "\"/var/lib/terminalx/workspace\"");
        assert_eq!(desktop_exec_arg("/a b/$x\"`%\\").unwrap(), "\"/a b/\\\\$x\\\\\"\\\\`%%\\\\\\\\\"");
        assert_eq!(desktop_exec_arg("/a\nExec=evil"), None);
        assert_eq!(dbus_address_value(Path::new("/tmp/a b,c=d/bus")), "/tmp/a%20b%2cc%3dd/bus");
    }

    #[tokio::test]
    async fn concurrent_opens_share_one_cold_desktop_start() {
        let tools = tempfile::tempdir().unwrap();
        let counter = tools.path().join("starts");
        fixture(tools.path(), "xauth", "umask 077; cat > \"$3\"");
        fixture(
            tools.path(),
            "Xvfb",
            &format!(
                "printf 'start\\n' >> '{}'; printf '42\\n'; exec /bin/sleep 15",
                counter.display(),
            ),
        );
        fixture(tools.path(), "openbox", "exec /bin/sleep 15");
        fixture(tools.path(), "x11vnc", "exec /bin/cat");
        fixture(tools.path(), "chromium", "exec /bin/sleep 15");
        let pool = DesktopPool::new(
            vec![tools.path().to_string_lossy().into_owned()],
            Duration::from_secs(1),
        );
        let (watch, control) = tokio::join!(
            pool.connect(DesktopAccess::Watch, || true),
            pool.connect(DesktopAccess::Control, || true),
        );
        let (watch, control) = (watch.unwrap(), control.unwrap());
        assert_eq!(std::fs::read_to_string(counter).unwrap(), "start\n");
        assert_ne!(
            watch.connection._server.as_ref().and_then(Process::id),
            control.connection._server.as_ref().and_then(Process::id)
        );
        assert_eq!(pool.state.lock().await.connected, 2);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn watchdog_kills_the_desktop_group_when_runtime_pipe_closes() {
        use std::os::unix::process::ExitStatusExt;
        use tokio::io::{AsyncBufReadExt, BufReader};

        let mut leader = Process::spawn(
            command(Path::new("/bin/sh"))
                .args(["-c", "sleep 15 & printf '%s\\n' \"$!\"; wait"])
                .stdout(Stdio::piped()),
            None,
        )
        .unwrap();
        let mut line = String::new();
        let mut out = BufReader::new(leader.child().stdout.take().unwrap());
        tokio::time::timeout(Duration::from_secs(3), out.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let member: u32 = line.trim().parse().unwrap();
        let stat = PathBuf::from(format!("/proc/{member}/stat"));
        assert!(stat.exists());
        assert!(leader.is_running());

        drop(leader.runtime_lifetime.take());
        let status = tokio::time::timeout(Duration::from_secs(3), leader.child().wait())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(status.signal(), Some(libc::SIGKILL));
        tokio::time::timeout(Duration::from_secs(3), async {
            while std::fs::read_to_string(&stat).is_ok_and(|line| {
                line.rsplit_once(") ")
                    .is_some_and(|(_, state)| !state.starts_with('Z'))
            }) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the descendant was terminated with its leader");
    }

    #[tokio::test]
    async fn keeps_the_desktop_for_live_leases_and_stops_it_when_idle() {
        let tools = tempfile::tempdir().unwrap();
        fixture(tools.path(), "xauth", "umask 077; cat > \"$3\"");
        fixture(tools.path(), "Xvfb", "printf '42\\n'; exec /bin/sleep 15");
        fixture(tools.path(), "openbox", "exec /bin/sleep 15");
        fixture(tools.path(), "x11vnc", "exec /bin/cat");
        fixture(tools.path(), "chromium", "exec /bin/sleep 15");
        let pool = DesktopPool::new(
            vec![tools.path().to_str().unwrap().into()],
            Duration::from_millis(20),
        );
        let mut first = pool.connect(DesktopAccess::Watch, || true).await.unwrap();
        let second = pool.connect(DesktopAccess::Control, || true).await.unwrap();
        let files = pool
            .state
            .lock()
            .await
            .desktop
            .as_ref()
            .unwrap()
            .files
            .path()
            .to_owned();
        first
            .connection
            .rfb
            .as_mut()
            .unwrap()
            .write_all(b"x")
            .await
            .unwrap();
        assert_eq!(
            first
                .connection
                .rfb
                .as_mut()
                .unwrap()
                .read_u8()
                .await
                .unwrap(),
            b'x'
        );
        drop(first);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(files.exists());
        drop(second);
        tokio::time::timeout(Duration::from_secs(2), async {
            while files.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn refuses_early_chrome_exit_and_restarts_a_dead_display_once() {
        let tools = tempfile::tempdir().unwrap();
        let dirs = [tools.path().to_str().unwrap()];
        fixture(tools.path(), "xauth", "umask 077; cat > \"$3\"");
        fixture(
            tools.path(),
            "Xvfb",
            "printf x >> \"$0.starts\"; printf '42\\n'; exec /bin/sleep 15",
        );
        fixture(tools.path(), "openbox", "exec /bin/sleep 15");
        fixture(tools.path(), "x11vnc", "exec /bin/cat");
        let chrome = tools.path().join("chromium");
        let false_binary = ["/usr/bin/false", "/bin/false"]
            .into_iter()
            .find(|path| Path::new(path).is_file())
            .unwrap();
        std::os::unix::fs::symlink(false_binary, &chrome).unwrap();
        assert_eq!(
            Desktop::start(&dirs).await.err(),
            Some(DesktopError::ChromeStartupFailed)
        );

        std::fs::remove_file(chrome).unwrap();
        fixture(tools.path(), "chromium", "exec /bin/sleep 15");
        let pool = DesktopPool::new(vec![dirs[0].into()], Duration::from_secs(20));
        let old_lease = pool.connect(DesktopAccess::Watch, || true).await.unwrap();
        let old_files = {
            let mut state = pool.state.lock().await;
            let desktop = state.desktop.as_mut().unwrap();
            desktop.display_server.child().kill().await.unwrap();
            desktop.files.path().to_owned()
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            while pool.state.lock().await.desktop.is_some() {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert!(
            old_files.exists(),
            "the old stream still owns its X authority"
        );

        let (watch, control) = tokio::join!(
            pool.connect(DesktopAccess::Watch, || true),
            pool.connect(DesktopAccess::Control, || true),
        );
        let _leases = (watch.unwrap(), control.unwrap());
        {
            let mut state = pool.state.lock().await;
            assert_eq!(state.connected, 3);
            assert!(state.desktop.as_mut().unwrap().is_running());
        }
        drop(old_lease);
        tokio::time::timeout(Duration::from_secs(5), async {
            while old_files.exists() {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            std::fs::read(tools.path().join("Xvfb.starts")).unwrap(),
            b"xxx"
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "requires real Xvfb, xauth, a window manager, x11vnc and sandboxed Chrome on Linux"]
    async fn real_binaries_exchange_rfb_without_a_tcp_listener() -> io::Result<()> {
        use std::collections::HashSet;

        fn assert_no_listeners(process: &Process) -> io::Result<()> {
            let pid = process.id().expect("live process");
            let proc = PathBuf::from(format!("/proc/{pid}"));
            let mut sockets = HashSet::new();
            for entry in std::fs::read_dir(proc.join("fd"))? {
                let Ok(target) = std::fs::read_link(entry?.path()) else {
                    continue;
                };
                let target = target.to_string_lossy();
                if let Some(inode) = target
                    .strip_prefix("socket:[")
                    .and_then(|v| v.strip_suffix(']'))
                {
                    sockets.insert(inode.to_owned());
                }
            }
            for protocol in ["tcp", "tcp6"] {
                let table = match std::fs::read_to_string(proc.join("net").join(protocol)) {
                    Ok(table) => table,
                    Err(error) if protocol == "tcp6" && error.kind() == io::ErrorKind::NotFound => {
                        continue
                    }
                    Err(error) => return Err(error),
                };
                for row in table.lines().skip(1) {
                    let fields: Vec<_> = row.split_whitespace().collect();
                    assert!(
                        fields.get(3) != Some(&"0A")
                            || !fields.get(9).is_some_and(|inode| sockets.contains(*inode)),
                        "desktop process {pid} owns a listening {protocol} socket"
                    );
                }
            }
            Ok(())
        }

        let dirs = ["/usr/bin", "/bin"];
        if matches!(Tools::discover(&dirs), Err(DesktopError::MissingTools)) {
            eprintln!(
                "Skipping real cloud desktop test because the workspace image lacks desktop tools"
            );
            return Ok(());
        }
        let desktop = Desktop::start(&dirs)
            .await
            .expect("real desktop starts with Chrome sandbox enabled");
        for access in [DesktopAccess::Watch, DesktopAccess::Control] {
            let mut connection = desktop.connect(access).await.expect("real x11vnc starts");
            let mut version = [0; 12];
            let socket = connection.rfb.as_mut().unwrap();
            tokio::time::timeout(Duration::from_secs(5), socket.read_exact(&mut version)).await??;
            assert!(version.starts_with(b"RFB ") && version.ends_with(b"\n"));
            assert_no_listeners(&desktop.display_server)?;
            if let Some(server) = connection._server.as_ref() {
                assert_no_listeners(server)?;
            }
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "requires the real desktop tools and xdotool on Linux"]
    async fn real_viewer_pointer_input_is_discarded() -> io::Result<()> {
        async fn handshake(socket: &mut RfbStream) -> io::Result<()> {
            let mut version = [0; 12];
            socket.read_exact(&mut version).await?;
            assert_eq!(&version, b"RFB 003.008\n");
            socket.write_all(&version).await?;
            let method_count = socket.read_u8().await?;
            let mut methods = vec![0; usize::from(method_count)];
            socket.read_exact(&mut methods).await?;
            assert!(methods.contains(&1));
            socket.write_u8(1).await?;
            assert_eq!(socket.read_u32().await?, 0);
            socket.write_u8(1).await?;
            let mut init = [0; 24];
            socket.read_exact(&mut init).await?;
            let length = u32::from_be_bytes(init[20..24].try_into().unwrap()) as usize;
            assert!(length <= 4096);
            socket.read_exact(&mut vec![0; length]).await?;
            Ok(())
        }

        async fn move_pointer(socket: &mut RfbStream, x: u8, y: u8) -> io::Result<()> {
            socket.write_all(&[5, 0, 0, x, 0, y]).await
        }

        async fn pointer(desktop: &Desktop, xdotool: &Path) -> io::Result<(u16, u16)> {
            let output = command(xdotool)
                .env("DISPLAY", &desktop.display)
                .env("XAUTHORITY", desktop.files.path().join("Xauthority"))
                .args(["getmouselocation", "--shell"])
                .output()
                .await?;
            assert!(output.status.success());
            let pos = String::from_utf8(output.stdout).unwrap();
            let coordinate = |axis| {
                pos.lines()
                    .find_map(|line| line.strip_prefix(axis))
                    .unwrap()
                    .parse()
                    .unwrap()
            };
            Ok((coordinate("X="), coordinate("Y=")))
        }

        let dirs = ["/usr/bin", "/bin"];
        let Ok(xdotool) = executable(&dirs, &["xdotool"]) else {
            eprintln!("Skipping real cloud desktop pointer test because xdotool is absent");
            return Ok(());
        };
        if Tools::discover(&dirs).is_err() {
            eprintln!("Skipping real cloud desktop pointer test because desktop tools are absent");
            return Ok(());
        }
        let desktop = Desktop::start(&dirs).await.expect("real desktop starts");
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut control = desktop.connect(DesktopAccess::Control).await.unwrap();
            let control = control.rfb.as_mut().unwrap();
            handshake(control).await?;
            move_pointer(control, 30, 40).await?;
            while pointer(&desktop, &xdotool).await? != (30, 40) {
                tokio::time::sleep(Duration::from_millis(30)).await;
            }

            let mut watch = desktop.connect(DesktopAccess::Watch).await.unwrap();
            let watch = watch.rfb.as_mut().unwrap();
            handshake(watch).await?;
            move_pointer(watch, 140, 150).await?;
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert_eq!(pointer(&desktop, &xdotool).await?, (30, 40));
            move_pointer(control, 140, 150).await?;
            while pointer(&desktop, &xdotool).await? != (140, 150) {
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
            Ok::<_, io::Error>(())
        })
        .await??;
        Ok(())
    }

    /// PRO-206: with the session's programs installed, the real desktop has
    /// the panel, the wallpaper and icons, Chrome and the terminal, side by
    /// side, within ten seconds; and nothing of it is left after it stops.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "requires the real desktop tools, the XFCE session and xdotool on Linux"]
    async fn real_session_shows_panel_desktop_chrome_and_terminal() -> io::Result<()> {
        let dirs = ["/usr/bin", "/bin"];
        let Ok(xdotool) = executable(&dirs, &["xdotool"]) else {
            eprintln!("Skipping real cloud desktop session test because xdotool is absent");
            return Ok(());
        };
        if !matches!(Tools::discover(&dirs), Ok(Tools { manager: Manager::Session { .. }, .. })) {
            eprintln!("Skipping real cloud desktop session test because the session is not installed");
            return Ok(());
        }
        let workspace = tempfile::tempdir()?;
        let started = std::time::Instant::now();
        let desktop = Desktop::start_in(&dirs, Some(workspace.path())).await.expect("real session desktop starts");
        async fn visible(xdotool: &Path, desktop: &Desktop, class: &str) -> io::Result<Vec<(i32, i32, i32, i32)>> {
            let xdo = |args: &[&str]| {
                let mut run = command(xdotool);
                run.env("DISPLAY", &desktop.display)
                    .env("XAUTHORITY", &desktop.authority)
                    .args(args)
                    .stdout(Stdio::piped());
                run
            };
            let found = xdo(&["search", "--onlyvisible", "--class", class]).output().await?;
            let mut geometry = Vec::new();
            for id in String::from_utf8_lossy(&found.stdout).lines() {
                let shape = xdo(&["getwindowgeometry", "--shell", id]).output().await?;
                let shape = String::from_utf8_lossy(&shape.stdout).into_owned();
                let value = |key: &str| -> i32 {
                    shape.lines().find_map(|line| line.strip_prefix(key)).and_then(|v| v.parse().ok()).unwrap_or(0)
                };
                geometry.push((value("X="), value("Y="), value("WIDTH="), value("HEIGHT=")));
            }
            Ok(geometry)
        }
        let windows = |class: &'static str| visible(&xdotool, &desktop, class);
        let largest = |found: Vec<(i32, i32, i32, i32)>| found.into_iter().max_by_key(|(_, _, w, h)| w * h);
        let (panel, chrome, terminal) = loop {
            let panel = largest(windows("xfce4-panel").await?);
            let chrome = largest(windows("google-chrome").await?.into_iter().chain(windows("chromium").await?).collect());
            let terminal = largest(windows("xfce4-terminal").await?);
            let backdrop = largest(windows("xfdesktop").await?);
            if let (Some(panel), Some(chrome), Some(terminal), Some(_)) = (panel, chrome, terminal, backdrop) {
                break (panel, chrome, terminal);
            }
            assert!(started.elapsed() < Duration::from_secs(10), "panel, desktop, Chrome and terminal within 10 s");
            tokio::time::sleep(Duration::from_millis(200)).await;
        };
        eprintln!("session desktop up in {:?}: panel {panel:?}, Chrome {chrome:?}, terminal {terminal:?}", started.elapsed());
        let bottom = panel.1 + panel.3;
        assert!(panel.2 >= 1200 && panel.1 == 0, "the panel spans the top: {panel:?}");
        assert!(chrome.1 >= bottom && terminal.1 >= bottom, "nothing covers the panel");
        assert!(terminal.0 + terminal.2 <= chrome.0, "the terminal is beside Chrome, not under it");
        assert!(chrome.1 + chrome.3 <= 800 && chrome.0 + chrome.2 <= 1280, "Chrome is all on the screen: {chrome:?}");
        let files = desktop.files.path().to_owned();
        let group = desktop.manager.id().unwrap();
        drop(desktop);
        tokio::time::timeout(Duration::from_secs(5), async {
            // SAFETY: signal 0 only checks that a member of the group exists.
            while files.exists() || unsafe { libc::kill(-(group as i32), 0) } == 0 {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("the session's process group and private folder are gone");
        Ok(())
    }

    /// PRO-209 review: Chrome gets the DevTools protocol only on a pipe only
    /// the runtime holds, only while agents may use it; otherwise it starts
    /// exactly as before, with no port and no other profile.
    #[tokio::test]
    async fn chrome_has_a_devtools_pipe_only_while_debugging_and_never_a_port() {
        let files = Arc::new(tempfile::tempdir().unwrap());
        let chrome = files.path().join("chrome-fixture");
        let seen = files.path().join("seen");
        std::fs::write(&chrome, format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{0}.args'\n[ -e /dev/fd/3 ] && [ -e /dev/fd/4 ] && echo pipe > '{0}.fds'\nexec /bin/sleep 15\n",
            seen.display()
        )).unwrap();
        std::fs::set_permissions(&chrome, std::fs::Permissions::from_mode(0o700)).unwrap();
        for debugging in [false, true] {
            let _ = std::fs::remove_file(seen.with_extension("fds"));
            let (mut process, devtools) = spawn_chrome(&chrome, ":42", &files.path().join("Xauthority"), &files, None, debugging).unwrap();
            let args = seen.with_extension("args");
            for _ in 0..100 {
                if args.exists() && (!debugging || seen.with_extension("fds").exists()) { break; }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let argv = std::fs::read_to_string(&args).unwrap();
            assert!(!argv.contains("--remote-debugging-port") && !argv.contains("--remote-debugging-address") && !argv.contains("--user-data-dir"), "{argv}");
            assert_eq!(argv.contains("--remote-debugging-pipe"), debugging, "{argv}");
            assert_eq!(seen.with_extension("fds").exists(), debugging, "fds 3 and 4 only with the pipe");
            assert_eq!(devtools.is_some(), debugging);
            assert!(process.is_running());
            std::fs::remove_file(&args).unwrap();
        }
    }

    /// Review: a Chrome that will not start with the pipe is started without
    /// it, so the desktop stays, and the tool reports itself unavailable.
    #[tokio::test]
    async fn chrome_that_fails_with_the_pipe_runs_without_it_and_the_tool_says_unavailable() {
        let files = tempfile::tempdir().unwrap();
        let chrome = files.path().join("chrome-fixture");
        std::fs::write(&chrome, b"#!/bin/sh\ncase \"$*\" in *--remote-debugging-pipe*) exit 1;; esac\nexec /bin/sleep 15\n").unwrap();
        std::fs::set_permissions(&chrome, std::fs::Permissions::from_mode(0o700)).unwrap();
        // Warm up the newly written fixture script once so macOS first-exec
        // trust checks under parallel test load do not outlast STARTUP_GRACE.
        let _ = std::process::Command::new(&chrome).arg("--remote-debugging-pipe").status();
        let idle = || Process::spawn(command(Path::new("/bin/sleep")).arg("15"), None).unwrap();
        let mut desktop = Desktop {
            chrome: idle(),
            devtools: None,
            _terminal: None,
            manager: idle(),
            bus: None,
            bus_address: None,
            display_server: idle(),
            authority: files.path().join("Xauthority"),
            chrome_path: chrome,
            rfb: RfbEndpoint::X11Vnc(files.path().join("rfb")),
            files: Arc::new(files),
            display: ":42".into(),
        };
        assert!(!desktop.relaunch_chrome(true).await.unwrap(), "no pipe");
        assert!(crate::cloud_browser::pipe_failed());
        assert!(desktop.devtools.is_none());
        assert!(desktop.chrome.is_running(), "the desktop keeps a Chrome");
        crate::cloud_browser::set_pipe_failed(false);
    }

    #[tokio::test]
    async fn each_connection_gets_its_own_process_and_watch_mode() {
        let files = tempfile::tempdir().unwrap();
        let vnc = files.path().join("rfb-fixture");
        std::fs::write(&vnc, b"#!/bin/sh\nprintf '%s\\n' \"$@\"\n").unwrap();
        std::fs::set_permissions(&vnc, std::fs::Permissions::from_mode(0o700)).unwrap();
        let idle = || Process::spawn(command(Path::new("/bin/sleep")).arg("15"), None).unwrap();
        let desktop = Desktop {
            chrome: idle(),
            devtools: None,
            _terminal: None,
            manager: idle(),
            bus: None,
            bus_address: None,
            display_server: idle(),
            authority: files.path().join("Xauthority"),
            chrome_path: PathBuf::from("/bin/sleep"),
            files: Arc::new(files),
            display: ":42".into(),
            rfb: RfbEndpoint::X11Vnc(vnc),
        };
        let mut watch = desktop.connect(DesktopAccess::Watch).await.unwrap();
        let mut control = desktop.connect(DesktopAccess::Control).await.unwrap();
        for (socket, view_only) in [
            (watch.rfb.as_mut().unwrap(), true),
            (control.rfb.as_mut().unwrap(), false),
        ] {
            let mut flags = String::new();
            tokio::time::timeout(Duration::from_secs(2), socket.read_to_string(&mut flags))
                .await
                .unwrap()
                .unwrap();
            assert!(flags.lines().any(|arg| arg == "-inetd"));
            assert!(flags.lines().any(|arg| arg == "-no6"));
            assert!(flags.lines().any(|arg| arg == "-localhost"));
            assert!(flags.contains("-rfbport\n0\n"));
            assert!(flags.contains("-wait\n5\n"));
            assert!(flags.contains("-defer\n5\n"));
            assert!(flags.contains("-sb\n0\n"));
            assert!(flags.contains("-ncache\n0\n"));
            assert!(flags.lines().any(|arg| arg == "-nodpms"));
            assert!(flags.contains("-cursor\nmost\n"));
            assert_eq!(flags.lines().any(|arg| arg == "-viewonly"), view_only);
            assert_eq!(flags.lines().any(|arg| arg == "-nosel"), view_only);
        }
    }

    #[tokio::test]
    async fn prefers_xtigervnc_over_xvfb_and_enforces_watch_only_on_unix_socket() {
        let tools = tempfile::tempdir().unwrap();
        let dirs = [tools.path().to_str().unwrap()];
        fixture(tools.path(), "xauth", "umask 077; cat > \"$3\"");
        fixture(tools.path(), "openbox", "exec /bin/sleep 15");
        fixture(tools.path(), "chromium", "exec /bin/sleep 15");
        // Even if Xvfb and x11vnc exist, Xtigervnc wins.
        recording_fixture(tools.path(), "Xvfb");
        fixture(tools.path(), "x11vnc", "exit 1");
        let tiger_args = tools.path().join("xtigervnc.args");
        fixture(
            tools.path(),
            "Xtigervnc",
            &format!(
                "printf '%s\\n' \"$@\" > '{}'; printf '42\\n'; exec /bin/sleep 15",
                tiger_args.display()
            ),
        );

        let desktop = Desktop::start(&dirs).await.unwrap();
        assert!(!tools.path().join("Xvfb.seen").exists(), "Xtigervnc replaces Xvfb");
        let args = std::fs::read_to_string(&tiger_args).unwrap();
        assert!(args.contains("-rfbport\n-1\n"), "{args}");
        assert!(args.contains("-nolisten\ntcp\n"), "{args}");
        assert!(args.contains("-rfbunixpath\n"), "{args}");
        assert!(args.contains("-rfbunixmode\n0600\n"), "{args}");
        assert!(args.contains("-SecurityTypes\nNone\n"), "{args}");
        assert!(args.contains("-AlwaysShared\n"), "{args}");
        assert!(args.contains("-AcceptSetDesktopSize=1\n"), "{args}");
        assert!(args.contains("-SendCutText=0\n"), "{args}");
        assert!(args.contains("-AcceptCutText=0\n"), "{args}");
        assert!(args.contains("-FrameRate=60\n"), "{args}");

        // Bind a fake RFB Unix server at the expected socket path and verify
        // Watch connections strip PointerEvent while Control forwards it.
        let RfbEndpoint::Unix(socket_path) = &desktop.rfb else {
            panic!("expected Unix RFB endpoint for Xtigervnc");
        };
        let listener = tokio::net::UnixListener::bind(socket_path).unwrap();

        let (watch_conn, server_watch) = tokio::time::timeout(
            Duration::from_secs(5),
            async { tokio::join!(desktop.connect(DesktopAccess::Watch), listener.accept()) },
        )
        .await
        .expect("watch connect within timeout");
        let mut watch_rfb = watch_conn.unwrap().rfb.unwrap();
        let (mut server_watch, _) = server_watch.unwrap();
        // Handshake + PointerEvent (dropped) + FramebufferUpdateRequest (forwarded)
        watch_rfb.write_all(b"RFB 003.008\n\x01\x01").await.unwrap();
        watch_rfb.write_all(&[5, 1, 0, 50, 0, 60]).await.unwrap();
        watch_rfb.write_all(&[3, 1, 0, 0, 0, 0, 5, 0, 3, 32]).await.unwrap();
        watch_rfb.flush().await.unwrap();
        let mut received = [0u8; 24];
        tokio::time::timeout(Duration::from_secs(5), server_watch.read_exact(&mut received))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&received[..14], b"RFB 003.008\n\x01\x01");
        assert_eq!(&received[14..], &[3, 1, 0, 0, 0, 0, 5, 0, 3, 32]);

        let (control_conn, server_control) = tokio::time::timeout(
            Duration::from_secs(5),
            async { tokio::join!(desktop.connect(DesktopAccess::Control), listener.accept()) },
        )
        .await
        .expect("control connect within timeout");
        let mut control_rfb = control_conn.unwrap().rfb.unwrap();
        let (mut server_control, _) = server_control.unwrap();
        control_rfb.write_all(b"RFB 003.008\n\x01\x01").await.unwrap();
        control_rfb.write_all(&[5, 1, 0, 50, 0, 60]).await.unwrap();
        control_rfb.flush().await.unwrap();
        let mut ctrl_received = [0u8; 20];
        tokio::time::timeout(Duration::from_secs(5), server_control.read_exact(&mut ctrl_received))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&ctrl_received[..14], b"RFB 003.008\n\x01\x01");
        assert_eq!(&ctrl_received[14..], &[5, 1, 0, 50, 0, 60]);
    }
}
