//! What a server is before TerminalX does anything to it, and what may be
//! done there (#2149, #2144).
//!
//! - [`look_script`] only reads: it writes no file, starts no program that
//!   changes anything, asks `sudo` nothing it would answer with a prompt (that
//!   it was asked is a line in the server's own log), and opens no connection
//!   but to the two addresses TerminalX needs.
//! - [`way`] decides from what was seen, in one place: one copy in the end,
//!   never an older version, and nothing cut short that nobody was asked about.

use std::collections::BTreeMap;

use semver::Version;
use serde::{Deserialize, Serialize};

use super::server_install::bring_up_script;
use crate::serve_cli::update::{signed_release, SignedRelease, Wanted};

/// The first version that has the loopback choice the set-up makes.
pub(crate) const KNOWS_WHERE_TO_LISTEN: Version = Version::new(0, 2, 52);

/// Versions a running copy was handed over from in a trial, agents at work
/// and all. A copy of any other version is replaced by stopping it, which is
/// the person's to say.
pub(crate) const HANDED_OVER_IN_A_TRIAL: [Version; 0] = [];

/// Room the program, its copy of the stores and a clone or two need.
const ROOM_KB: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Sudo {
    None,
    WithPassword,
    WithoutPassword,
}

/// How a copy of TerminalX came to be there.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Installed {
    /// By the installer or an update: `versions/<version>`.
    Version,
    /// Put there over SSH by the app before it installed properly: `bin/`.
    ByTheApp,
    /// Another way: named, and never touched.
    Otherwise,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Copy {
    pub path: String,
    pub version: Option<Version>,
    pub installed: Installed,
    /// The process serving this user's data directory, when it is this copy.
    pub pid: Option<u32>,
    /// `current` names it: the service starts this one.
    pub current: bool,
}

/// A server as it is. A field that could not be read is absent, never guessed.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerLook {
    pub os: Option<String>,
    pub os_version: Option<String>,
    pub os_name: Option<String>,
    pub arch: Option<String>,
    /// The release asset for it; absent on a system there is no program for.
    pub asset: Option<String>,
    pub user: Option<String>,
    pub is_root: bool,
    pub sudo: Option<Sudo>,
    /// A systemd service of this user can be set up, and taken back.
    pub service: bool,
    /// Its services start with the system and stay after it signs out.
    pub stays: bool,
    pub service_state: Option<String>,
    pub copies: Vec<Copy>,
    /// The version that wrote the data, where it says so.
    pub written_by: Option<Version>,
    /// Who holds TerminalX's port, when it is taken: `terminalx` or another program.
    pub port_taken_by: Option<String>,
    /// Addresses the running copy listens on.
    pub listens: Vec<String>,
    pub disk_free_kb: Option<u64>,
    pub memory_kb: Option<u64>,
    /// Each tool that is there, with its version line. An agent is only looked
    /// for and has an empty one: started, it may write into its home.
    pub tools: BTreeMap<String, String>,
    /// Whether GitHub and TerminalX's own address answer from there.
    pub reaches: BTreeMap<String, bool>,
}

/// Reads and prints, one `TXL key value` per line.
pub fn look_script() -> &'static str {
    r#"set -u; LC_ALL=C; export LC_ALL
t() { printf 'TXL %s %s\n' "$1" "$2"; }
B=$HOME/.terminalx; D=$B/data
t os "$(uname -s)"; t arch "$(uname -m)"
if [ -r /etc/os-release ]; then t osName "$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"' | head -n 1)"; t osVersion "$(sed -n 's/^VERSION_ID=//p' /etc/os-release | tr -d '"' | head -n 1)"; fi
t user "$(id -un)"; t uid "$(id -u)"
if ! command -v sudo >/dev/null 2>&1; then t sudo none; elif sudo -k -n true </dev/null >/dev/null 2>&1; then t sudo withoutPassword; elif id -nG | tr ' ' '\n' | grep -qE '^(sudo|wheel|admin)$'; then t sudo withPassword; else t sudo none; fi
XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}; export XDG_RUNTIME_DIR
if command -v systemctl >/dev/null 2>&1 && systemctl --user list-units --no-legend >/dev/null 2>&1; then t service yes; t serviceState "$(systemctl --user is-active terminalx.service 2>/dev/null)"; else t service no; fi
[ "$(loginctl show-user "$(id -un)" --property=Linger --value 2>/dev/null)" = yes ] && t stays yes || t stays no
CURRENT=$(readlink "$B/current" 2>/dev/null); t current "${CURRENT##*/}"
SERVES=
if [ ! -d /proc/self ]; then
  for n in $(ps -axo pid=,command= 2>/dev/null | grep -- "--data-dir $D " | grep -v grep | awk '$2 ~ /terminalx-serve/ { print $1 "|" $2 }'); do SERVES="$SERVES ${n%%|*}"; t runs "${n%%|*} $(readlink -f "${n#*|}" 2>/dev/null || printf %s "${n#*|}")"; done
  n=$(lsof -nP -iTCP:6768 -sTCP:LISTEN -Fp 2>/dev/null | sed -n 's/^p//p' | head -n 1)
  if [ -n "$n" ]; then who=other; for m in $SERVES; do [ "$m" = "$n" ] && who=terminalx; done; t port "$who $(lsof -nP -iTCP:6768 -sTCP:LISTEN -Fn 2>/dev/null | sed -n 's/^n\(.*\):6768$/\1/p' | head -n 1)"; fi
fi
for p in /proc/[0-9]*; do
  [ -r "$p/cmdline" ] || continue
  if tr '\0' ' ' <"$p/cmdline" 2>/dev/null | grep -q -- "--data-dir $D "; then e=$(readlink "$p/exe" 2>/dev/null); [ -n "$e" ] && SERVES="$SERVES ${p#/proc/}" && t runs "${p#/proc/} ${e% (deleted)}"; fi
done
for f in "$B"/versions/*/terminalx-serve "$B"/bin/terminalx-serve-* "$(command -v terminalx-serve 2>/dev/null)"; do
  [ -f "$f" ] && [ -x "$f" ] || continue
  t copy "$("$f" --version </dev/null 2>/dev/null | head -n 1 | sed -n 's/^terminalx-serve //p')|$(readlink -f "$f" 2>/dev/null || printf %s "$f")"
done
[ -r "$D/written-by.json" ] && t writtenBy "$(sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p' "$D/written-by.json" | head -n 1)"
if [ -r /proc/net/tcp ]; then
  for a in $(cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$4 == "0A" && $2 ~ /:1A70$/ { print $2 "/" $10 }' | sort -u); do
    who=other; for n in $SERVES; do ls -l "/proc/$n/fd" 2>/dev/null | grep -q "socket:\[${a#*/}\]" && who=terminalx; done
    t port "$who ${a%%:*}"
  done
fi
t disk "$(df -Pk "$HOME" 2>/dev/null | awk 'NR == 2 { print $4 }')"; t memory "$(sed -n 's/^MemTotal: *\([0-9]*\).*/\1/p' /proc/meminfo 2>/dev/null)"
for c in git bwrap curl; do command -v "$c" >/dev/null 2>&1 && t tool "$c $("$c" --version </dev/null 2>/dev/null | head -n 1 | cut -c 1-80)"; done
for c in gh node claude codex gemini; do command -v "$c" >/dev/null 2>&1 && t tool "$c"; done
if command -v curl >/dev/null 2>&1; then for h in github.com api.terminalx.ai; do curl -s -o /dev/null -m 6 "https://$h/" && t reaches "$h yes" || t reaches "$h no"; done; fi
t end ok
"#
}

/// The answer of [`look_script`]. `None` when it did not come to its end: a
/// half look is no basis for anything.
pub fn read_look(said: &str) -> Option<ServerLook> {
    let mut look = ServerLook::default();
    let (mut running, mut current, mut ended) = (Vec::new(), String::new(), false);
    let mut copies: BTreeMap<String, Option<Version>> = BTreeMap::new();
    for line in said.lines() {
        let Some(rest) = line.trim_end().strip_prefix("TXL ") else { continue };
        let (key, value) = rest.split_once(' ').unwrap_or((rest, ""));
        let text = || (!value.is_empty()).then(|| value.to_owned());
        match key {
            "os" => look.os = text(),
            "osName" => look.os_name = text(),
            "osVersion" => look.os_version = text(),
            "arch" => look.arch = text(),
            "user" => look.user = text(),
            "uid" => look.is_root = value == "0",
            "sudo" => {
                look.sudo = match value {
                    "none" => Some(Sudo::None),
                    "withPassword" => Some(Sudo::WithPassword),
                    "withoutPassword" => Some(Sudo::WithoutPassword),
                    _ => None,
                }
            }
            "service" => look.service = value == "yes",
            "stays" => look.stays = value == "yes",
            "serviceState" => look.service_state = text(),
            "current" => current = value.to_owned(),
            "runs" => {
                if let Some((pid, path)) = value.split_once(' ') {
                    running.push((pid.parse().ok(), path.to_owned()));
                }
            }
            "copy" => {
                if let Some((version, path)) = value.split_once('|') {
                    copies.insert(path.to_owned(), Version::parse(version).ok());
                }
            }
            "writtenBy" => look.written_by = Version::parse(value).ok(),
            "port" => {
                if let Some((who, address)) = value.split_once(' ') {
                    look.port_taken_by = Some(who.to_owned());
                    if who == "terminalx" {
                        look.listens.push(address_of(address));
                    }
                }
            }
            "disk" => look.disk_free_kb = value.parse().ok(),
            "memory" => look.memory_kb = value.parse().ok(),
            "tool" => {
                let (tool, version) = value.split_once(' ').unwrap_or((value, ""));
                look.tools.insert(tool.to_owned(), version.trim().to_owned());
            }
            "reaches" => {
                if let Some((host, answered)) = value.split_once(' ') {
                    look.reaches.insert(host.to_owned(), answered == "yes");
                }
            }
            "end" => ended = true,
            _ => {}
        }
    }
    if !ended {
        return None;
    }
    // A running copy whose file was replaced or lies elsewhere counts too.
    for (_, path) in &running {
        copies.entry(path.clone()).or_insert(None);
    }
    look.copies = copies
        .into_iter()
        .map(|(path, version)| {
            let pid = running.iter().find(|(_, file)| *file == path).and_then(|(pid, _)| *pid);
            let installed = how_installed(&path);
            let current = installed == Installed::Version && !current.is_empty() && path.contains(&format!("/versions/{current}/"));
            Copy { version: version.or_else(|| version_in(&path)), installed, pid, current, path }
        })
        .collect();
    look.asset = asset_for(look.os.as_deref(), look.arch.as_deref()).map(str::to_owned);
    Some(look)
}

fn how_installed(path: &str) -> Installed {
    // A handover runs the program from the data directory's own copy of it.
    if path.contains("/.terminalx/versions/") || path.contains("/.terminalx/data/runtime/") {
        Installed::Version
    } else if path.contains("/.terminalx/bin/terminalx-serve-") {
        Installed::ByTheApp
    } else {
        Installed::Otherwise
    }
}

/// The version a path names, for a program that did not say.
fn version_in(path: &str) -> Option<Version> {
    let after = path.split("/versions/").nth(1).map(|rest| rest.split('/').next().unwrap_or_default()).or_else(|| path.rsplit("terminalx-serve-").next())?;
    Version::parse(after).ok()
}

fn asset_for(os: Option<&str>, arch: Option<&str>) -> Option<&'static str> {
    match (os?, arch?) {
        ("Linux", "x86_64" | "amd64") => Some("terminalx-serve-linux-x64"),
        ("Linux", "aarch64" | "arm64") => Some("terminalx-serve-linux-arm64"),
        ("Darwin", "arm64" | "aarch64") => Some("terminalx-serve-macos-arm64"),
        _ => None,
    }
}

/// An address as the kernel's table writes it.
fn address_of(hex: &str) -> String {
    match hex {
        "0100007F" => "127.0.0.1".into(),
        "00000000000000000000000001000000" => "::1".into(),
        "00000000" => "0.0.0.0".into(),
        "00000000000000000000000000000000" => "::".into(),
        other => u32::from_str_radix(other, 16).map_or_else(|_| other.to_owned(), |address| std::net::Ipv4Addr::from(address.swap_bytes()).to_string()),
    }
}

/// Why nothing is done, as a reason and not as words.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "reason", rename_all_fields = "camelCase")]
pub enum Refused {
    /// There is no TerminalX for this system.
    System,
    /// No version for servers is out that may run there.
    NoVersion,
    /// The newest version for servers is older than what ran there.
    OlderThanThere { there: Version, newest: Version },
    NoRoom { free_kb: u64 },
    /// The running copy can only be replaced by a service, and none can be set up.
    NoService,
    /// Another program holds the port.
    PortTaken,
    /// A copy somebody else set up runs there: it is theirs.
    SomebodyElses { path: String },
}

/// What may be done with a server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "way", rename_all_fields = "camelCase")]
pub enum Way {
    /// It runs the wanted version already, as it should.
    Nothing,
    /// Nothing runs there: install it and start it.
    SetUp,
    /// The running copy goes on as the new version, its agents with it.
    HandOver { pid: u32, from: Version },
    /// The running copy has to be stopped first. Never without a yes.
    RestartNeeded { pid: u32, from: Option<Version> },
    Refused(Refused),
}

/// What may be done with the server `look` saw, to have `newest` there: the
/// newest version whose signature this app has checked, if there is one.
pub fn way(look: &ServerLook, newest: Option<&Version>, handed_over_in_a_trial: &[Version]) -> Way {
    if look.asset.is_none() {
        return Way::Refused(Refused::System);
    }
    let Some(newest) = newest.filter(|newest| **newest >= KNOWS_WHERE_TO_LISTEN) else { return Way::Refused(Refused::NoVersion) };
    let running = look.copies.iter().find(|copy| copy.pid.is_some());
    // Never downwards, whichever of the three says how far this server was.
    let current = look.copies.iter().filter(|copy| copy.current).filter_map(|copy| copy.version.clone());
    let there = current.chain(running.and_then(|copy| copy.version.clone())).chain(look.written_by.clone()).max();
    if let Some(there) = there.filter(|there| there > newest) {
        return Way::Refused(Refused::OlderThanThere { there, newest: newest.clone() });
    }
    if let Some(copy) = running.filter(|copy| copy.installed == Installed::Otherwise) {
        return Way::Refused(Refused::SomebodyElses { path: copy.path.clone() });
    }
    if let Some(copy) = running {
        let (pid, from) = (copy.pid.unwrap_or_default(), copy.version.clone());
        let as_it_should = copy.installed == Installed::Version && (!look.service || look.service_state.as_deref() == Some("active"));
        if from.as_ref() == Some(newest) && as_it_should {
            return Way::Nothing;
        }
        if let Some(refused) = no_room(look) {
            return Way::Refused(refused);
        }
        if !look.service {
            return Way::Refused(Refused::NoService);
        }
        return match from {
            Some(from) if handed_over_in_a_trial.contains(&from) => Way::HandOver { pid, from },
            from => Way::RestartNeeded { pid, from },
        };
    }
    if look.port_taken_by.is_some() {
        return Way::Refused(Refused::PortTaken);
    }
    no_room(look).map_or(Way::SetUp, Way::Refused)
}

fn no_room(look: &ServerLook) -> Option<Refused> {
    look.disk_free_kb.filter(|free| *free < ROOM_KB).map(|free_kb| Refused::NoRoom { free_kb })
}

/// A server reached over SSH, as the window names it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerRequest {
    pub target: String,
    #[serde(default)]
    pub ssh_port: Option<u16>,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub config_path: Option<String>,
}

/// A server as it is, and what may be done there.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Looked {
    pub look: ServerLook,
    pub way: Way,
    /// The signed version it would get.
    pub newest: Option<Version>,
    /// Why there is none, when the list could not be read or did not hold.
    pub no_version: Option<String>,
}

/// Look at a server. Changes nothing there.
pub fn look_at(server: &ServerRequest) -> Result<Looked, String> {
    looked(server).map(|(looked, _)| looked)
}

fn looked(server: &ServerRequest) -> Result<(Looked, Option<SignedRelease>), String> {
    let said = run_there(server, look_script())?;
    let look = read_look(&said).ok_or("The look at the server broke off before its end.")?;
    let own = Version::parse(env!("CARGO_PKG_VERSION")).map_err(|error| error.to_string())?;
    let (release, no_version) = match signed_release(&Wanted::UpTo(own), &KNOWS_WHERE_TO_LISTEN) {
        Ok(release) => (Some(release), None),
        Err(error) => (None, Some(format!("{error:#}"))),
    };
    let newest = release.as_ref().map(|release| release.version.clone());
    let way = way(&look, newest.as_ref(), &HANDED_OVER_IN_A_TRIAL);
    Ok((Looked { look, way, newest, no_version }, release))
}

/// How bringing a server up to date ended.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "ended", rename_all_fields = "camelCase")]
pub enum BroughtUp {
    /// The service runs the new version. `said` is its own account.
    Done { version: Version, said: String },
    /// The new version is installed and the old copy goes on: something on it
    /// would be cut short, as `said` names. The service takes over when it ends.
    Waits { version: Version, said: String },
    /// Nothing was done: this is what stands in the way.
    NotDone { way: Way },
    /// It went wrong at `why`, and this is how the server was left.
    Failed { why: String, left: Left },
}

/// How a server was left by steps that did not come to their end.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Left {
    /// What ran goes on running; at most the new version lies beside it.
    Unchanged,
    /// The old copy was stopped and runs again, as it did before.
    Back,
    /// The old copy was told to stop and is still there.
    Stopping,
    NothingRuns,
    /// The connection ended first: only another look can tell.
    Unknown,
}

/// Whether `bring_up` may run for `way` with `stop`, and the process (if any)
/// it may stop. `None` means nothing is done (`BroughtUp::NotDone`).
fn stop_for_bring_up(way: &Way, stop: Option<u32>) -> Option<Option<u32>> {
    match way {
        Way::HandOver { .. } => Some(None),
        Way::RestartNeeded { pid, .. } if stop.is_none_or(|stop| stop == *pid) => Some(stop),
        _ => None,
    }
}

/// Bring the copy this app put on a server to the signed version. Looks again
/// first, so that nothing rests on what a window still shows. Without `stop`
/// nothing is ended: the running copy goes on as the new version, agents and
/// terminals with it, or answers `Waits` when it cannot. `stop` is the process
/// a person then agreed to stop, agents and all; any other is left alone.
pub fn bring_up(server: &ServerRequest, stop: Option<u32>) -> Result<BroughtUp, String> {
    let (Looked { look, way, .. }, release) = looked(server)?;
    let Some(stop) = stop_for_bring_up(&way, stop) else { return Ok(BroughtUp::NotDone { way }) };
    let (Some(release), Some(asset)) = (release, look.asset) else { return Ok(BroughtUp::NotDone { way }) };
    let said = run_there(server, &bring_up_script(&release, &asset, stop))?;
    Ok(read_brought_up(&said, release.version))
}

fn read_brought_up(said: &str, version: Version) -> BroughtUp {
    let line = |key: &str| said.lines().find_map(|line| line.strip_prefix(key)).map(|rest| super::deploy::redact_ssh_output(rest.trim()));
    let told = || line("TXU told").unwrap_or_default();
    match line("TXU done").as_deref() {
        Some("service") => return BroughtUp::Done { version, said: told() },
        Some("waits") => return BroughtUp::Waits { version, said: told() },
        _ => {}
    }
    let left = match line("TXU left").as_deref() {
        Some("unchanged") => Left::Unchanged,
        Some("back") => Left::Back,
        Some("stopping") => Left::Stopping,
        Some("nothingRuns") => Left::NothingRuns,
        _ => Left::Unknown,
    };
    BroughtUp::Failed { why: line("TXU error").unwrap_or_else(|| "connection_ended".into()), left }
}

/// Run `script` there with the shell reading it from the connection.
fn run_there(server: &ServerRequest, script: &str) -> Result<String, String> {
    use std::io::Write;
    if let Some(key) = server.identity_file.as_deref().filter(|key| !key.is_empty()) {
        super::deploy::validate_identity_file_is_regular_file(key)?;
    }
    if let Some(config) = server.config_path.as_deref().filter(|config| !config.is_empty()) {
        super::deploy::validate_config_path_is_regular_file(config)?;
    }
    let args = super::deploy::build_ssh_exec_args(&server.target, server.ssh_port, server.identity_file.as_deref(), server.config_path.as_deref(), "sh -s")?;
    let mut child = std::process::Command::new("ssh")
        .args(&args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|error| format!("Failed to start ssh: {error}"))?;
    // A refused connection closes this early; what ssh says then tells more.
    let written = child.stdin.take().map(|mut stdin| stdin.write_all(script.as_bytes()));
    let output = child.wait_with_output().map_err(|error| format!("Failed waiting for ssh: {error}"))?;
    if output.status.success() {
        if let Some(Err(error)) = written {
            return Err(format!("Failed to send the steps to the server: {error}"));
        }
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    let stderr = super::deploy::redact_ssh_output(String::from_utf8_lossy(&output.stderr).trim());
    Err(super::host_key::format_host_key_ssh_error(&stderr, &server.target, server.ssh_port, server.config_path.as_deref()).unwrap_or(stderr))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn version(text: &str) -> Version {
        Version::parse(text).unwrap()
    }

    /// The app's own copy runs, and an older one is installed beside it.
    const TWO_COPIES: &str = "TXL os Linux\nTXL arch x86_64\nTXL osName ubuntu\nTXL osVersion 24.04\nTXL user root\nTXL uid 0\nTXL sudo withoutPassword\nTXL service yes\nTXL serviceState activating\nTXL stays yes\nTXL current 0.2.50\nTXL runs 118 /root/.terminalx/bin/terminalx-serve-0.2.70\nTXL copy 0.2.50|/root/.terminalx/versions/0.2.50/terminalx-serve\nTXL copy 0.2.70|/root/.terminalx/bin/terminalx-serve-0.2.70\nTXL port terminalx 0100007F\nTXL disk 70000000\nTXL memory 8000000\nTXL tool git git version 2.43.0\nTXL reaches github.com yes\nTXL reaches api.terminalx.ai no\nTXL end ok\n";

    #[test]
    fn a_look_says_which_copy_runs_and_how_each_came_there() {
        let look = read_look(TWO_COPIES).unwrap();
        assert_eq!((look.asset.as_deref(), look.is_root, look.sudo), (Some("terminalx-serve-linux-x64"), true, Some(Sudo::WithoutPassword)));
        let copies: Vec<_> = look.copies.iter().map(|copy| (copy.version.clone().unwrap().to_string(), copy.installed, copy.pid, copy.current)).collect();
        assert_eq!(copies, [("0.2.70".into(), Installed::ByTheApp, Some(118), false), ("0.2.50".into(), Installed::Version, None, true)]);
        assert_eq!(look.listens, ["127.0.0.1"]);
        assert_eq!((look.tools["git"].as_str(), look.reaches["github.com"], look.reaches["api.terminalx.ai"]), ("git version 2.43.0", true, false));
        // One that broke off says nothing.
        assert_eq!(read_look(&TWO_COPIES.replace("TXL end ok\n", "")), None);
    }

    #[test]
    fn the_copy_the_app_put_there_is_replaced_and_its_agents_only_with_a_yes() {
        let look = read_look(TWO_COPIES).unwrap();
        let newest = version("0.2.83");
        assert_eq!(way(&look, Some(&newest), &[]), Way::RestartNeeded { pid: 118, from: Some(version("0.2.70")) });
        assert_eq!(way(&look, Some(&newest), &[version("0.2.70")]), Way::HandOver { pid: 118, from: version("0.2.70") });
    }

    #[test]
    fn nothing_is_ever_taken_down_a_version() {
        let mut look = read_look(TWO_COPIES).unwrap();
        // The newest for servers is too old for the set-up.
        assert_eq!(way(&look, Some(&version("0.2.50")), &[]), Way::Refused(Refused::NoVersion));
        assert_eq!(way(&look, None, &[]), Way::Refused(Refused::NoVersion));
        // Whichever says how far it was: the data, although an older copy runs.
        look.written_by = Some(version("0.2.90"));
        assert_eq!(way(&look, Some(&version("0.2.83")), &[version("0.2.70")]), Way::Refused(Refused::OlderThanThere { there: version("0.2.90"), newest: version("0.2.83") }));
    }

    #[test]
    fn a_copy_somebody_else_set_up_is_named_and_left() {
        let look = read_look(&TWO_COPIES.replace("/root/.terminalx/bin/terminalx-serve-0.2.70", "/opt/tools/terminalx-serve")).unwrap();
        assert_eq!(way(&look, Some(&version("0.2.83")), &[version("0.2.70")]), Way::Refused(Refused::SomebodyElses { path: "/opt/tools/terminalx-serve".into() }));
    }

    #[test]
    fn a_fresh_server_is_set_up_unless_something_speaks_against_it() {
        let fresh = ServerLook { os: Some("Linux".into()), arch: Some("aarch64".into()), asset: Some("terminalx-serve-linux-arm64".into()), service: true, disk_free_kb: Some(9_000_000), ..ServerLook::default() };
        let newest = version("0.2.83");
        assert_eq!(way(&fresh, Some(&newest), &[]), Way::SetUp);
        assert_eq!(way(&ServerLook { asset: None, ..fresh.clone() }, Some(&newest), &[]), Way::Refused(Refused::System));
        assert_eq!(way(&ServerLook { port_taken_by: Some("other".into()), ..fresh.clone() }, Some(&newest), &[]), Way::Refused(Refused::PortTaken));
        assert_eq!(way(&ServerLook { disk_free_kb: Some(5_000), ..fresh }, Some(&newest), &[]), Way::Refused(Refused::NoRoom { free_kb: 5_000 }));
    }

    #[test]
    fn a_server_that_is_as_it_should_be_is_left_alone() {
        let as_it_should = "TXL os Linux\nTXL arch x86_64\nTXL service yes\nTXL serviceState active\nTXL current 0.2.83\nTXL runs 9 /home/dev/.terminalx/data/runtime/ab/terminalx-serve\nTXL copy 0.2.83|/home/dev/.terminalx/versions/0.2.83/terminalx-serve\nTXL end ok\n";
        let mut look = read_look(as_it_should).unwrap();
        // Handed over once, it runs from its own copy, which says no version by its path.
        for copy in &mut look.copies {
            copy.version.get_or_insert(version("0.2.83"));
        }
        assert_eq!(way(&look, Some(&version("0.2.83")), &[]), Way::Nothing);
        // The same version as a loose process beside a service that is off is not.
        look.service_state = Some("inactive".into());
        assert_eq!(way(&look, Some(&version("0.2.83")), &[]), Way::RestartNeeded { pid: 9, from: Some(version("0.2.83")) });
    }

    #[test]
    fn a_failure_says_how_the_server_was_left() {
        let read = |said: &str| read_brought_up(said, version("0.2.83"));
        assert_eq!(read("TXU told Installed.\nTXU done service\n"), BroughtUp::Done { version: version("0.2.83"), said: "Installed.".into() });
        assert_eq!(read("TXU told Busy.\nTXU done waits\n"), BroughtUp::Waits { version: version("0.2.83"), said: "Busy.".into() });
        assert_eq!(read("TXU error service_does_not_come_up\nTXU left back\n"), BroughtUp::Failed { why: "service_does_not_come_up".into(), left: Left::Back });
        assert_eq!(read(""), BroughtUp::Failed { why: "connection_ended".into(), left: Left::Unknown });
    }

    #[test]
    fn a_running_copy_is_not_stopped_where_no_service_can_take_over() {
        let look = read_look(&TWO_COPIES.replace("TXL service yes", "TXL service no")).unwrap();
        assert_eq!(way(&look, Some(&version("0.2.83")), &[]), Way::Refused(Refused::NoService));
    }

    #[test]
    fn bring_up_allows_handover_first_for_restart_needed_and_stops_only_the_looked_pid() {
        let restart = Way::RestartNeeded { pid: 118, from: Some(version("0.2.70")) };
        let handover = Way::HandOver { pid: 118, from: version("0.2.70") };
        // First press sends stop: None so handover is tried before asking to stop anything.
        assert_eq!(stop_for_bring_up(&restart, None), Some(None));
        assert_eq!(stop_for_bring_up(&restart, Some(118)), Some(Some(118)));
        assert_eq!(stop_for_bring_up(&restart, Some(999)), None);
        assert_eq!(stop_for_bring_up(&handover, None), Some(None));
        assert_eq!(stop_for_bring_up(&handover, Some(118)), Some(None));
        assert_eq!(stop_for_bring_up(&Way::Nothing, None), None);
        assert_eq!(stop_for_bring_up(&Way::SetUp, None), None);
        assert_eq!(stop_for_bring_up(&Way::Refused(Refused::NoService), None), None);
    }

    /// Run here, in a home of its own: it says something, and changes nothing.
    #[cfg(unix)]
    #[test]
    fn looking_changes_nothing() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let place = home.path().join(".terminalx/versions/0.2.83");
        std::fs::create_dir_all(&place).unwrap();
        std::fs::write(place.join("terminalx-serve"), "#!/bin/sh\n[ \"$1\" = --version ] && echo terminalx-serve 0.2.83 && exit\ntouch \"$HOME/started\"\n").unwrap();
        std::fs::set_permissions(place.join("terminalx-serve"), std::fs::Permissions::from_mode(0o755)).unwrap();
        fn below(folder: &std::path::Path, found: &mut Vec<(std::path::PathBuf, std::time::SystemTime)>) {
            for entry in std::fs::read_dir(folder).unwrap().flatten() {
                let about = entry.metadata().unwrap();
                found.push((entry.path(), about.modified().unwrap()));
                if about.is_dir() {
                    below(&entry.path(), found);
                }
            }
        }
        let tree = || {
            let mut found = vec![(home.path().to_owned(), std::fs::metadata(home.path()).unwrap().modified().unwrap())];
            below(home.path(), &mut found);
            found.sort();
            found
        };
        let before = tree();
        // No network and no sudo from a test.
        let script = look_script().replace("curl", "no-such-curl").replace("sudo", "no-such-sudo");
        let said = std::process::Command::new("sh").arg("-c").arg(script).env("HOME", home.path()).output().unwrap();
        assert_eq!(tree(), before);
        let look = read_look(&String::from_utf8_lossy(&said.stdout)).unwrap_or_else(|| panic!("{}", String::from_utf8_lossy(&said.stderr)));
        assert_eq!(look.copies.len(), 1, "{look:?}");
        assert_eq!(look.copies[0].version, Some(version("0.2.83")));
        assert!(look.user.is_some() && look.os.is_some());
    }
}
