//! Installing an agent's CLI and signing in to it from inside the app
//! (PRO-152), in a terminal the reader watches.
//!
//! Both steps are the provider's own: its official install script (a native
//! build, so a stock Mac needs no Node) and its CLI's own sign-in, which opens
//! the browser itself. TerminalX adds a thin wrapper around each, so the end
//! of a step says what went wrong in a way the app can explain:
//!
//! - before the download, every folder the installer writes must be writable
//!   or creatable ([`exit::NO_PERMISSION`]);
//! - the script is fetched with `curl` first, so a network that cannot reach
//!   the provider ([`exit::OFFLINE`]) is told apart from a download that was
//!   refused or came back as something else ([`exit::DOWNLOAD`]);
//! - a step that fails afterwards asks the provider once more: no answer is
//!   [`exit::OFFLINE`], an answer is the step's own failure
//!   ([`exit::INSTALL`], [`exit::LOGIN`]).
//!
//! An exit from a signal (128 and over) is passed on as it is: the reader
//! closed the terminal, or something ended the program.
//!
//! The pane is `setup:<harness>:<run>` and belongs to no session. The webview
//! names only the agent and the step; the command is made here, from the
//! registry. Nothing here reads, copies or logs a credential: the CLI keeps
//! its login where it always does, and readiness is probed afterwards.

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};

/// The pane namespace of agent setup terminals, like `tab:` for an agent tab's own.
pub const PANE_NAMESPACE: &str = "setup";

/// How a setup step ended, beyond success (0) and a signal (128 and over).
/// The webview reads the same numbers (`src/lib/agentSetupFlow.ts`).
pub mod exit {
    /// A folder the installer writes cannot be written.
    pub const NO_PERMISSION: i32 = 70;
    /// The provider could not be reached.
    pub const OFFLINE: i32 = 71;
    /// The installer could not be downloaded, or was not an installer.
    pub const DOWNLOAD: i32 = 72;
    /// The installer ran and failed.
    pub const INSTALL: i32 = 73;
    /// The sign-in ran and did not finish.
    pub const LOGIN: i32 = 74;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Install,
    Login,
    /// Updating a CLI whose package manager may ask something (`super::updates`).
    Update,
}

impl Step {
    pub fn parse(step: &str) -> Result<Self> {
        match step {
            "install" => Ok(Self::Install),
            "login" => Ok(Self::Login),
            "update" => Ok(Self::Update),
            _ => bail!("unknown setup step"),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Login => "login",
            Self::Update => "update",
        }
    }
}

/// Each agent's last step started in this runtime, by agent: its pane and
/// which step. Only a hint for [`current`]: the pane's own state is the truth.
static RUNS: std::sync::Mutex<std::collections::BTreeMap<String, (String, Step)>> = std::sync::Mutex::new(std::collections::BTreeMap::new());

/// Steps started from another computer (a machine's page, PRO-350), in a
/// terminal of the machine connection rather than a setup pane: terminal id
/// to agent. Both kinds count in [`running`], so neither side starts a
/// second step while the other's runs.
static ELSEWHERE: std::sync::Mutex<std::collections::BTreeMap<String, String>> = std::sync::Mutex::new(std::collections::BTreeMap::new());

/// Note a step of `harness` that runs in terminal `id` for another computer.
pub fn began_elsewhere(harness: &str, id: &str) {
    ELSEWHERE.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string(), harness.to_string());
}

/// Terminal `id`'s step is over (it exited or was closed).
pub fn ended_elsewhere(id: &str) {
    ELSEWHERE.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
}

/// The steps of `harness` running for another computer.
pub fn running_elsewhere(harness: &str) -> Vec<String> {
    ELSEWHERE.lock().unwrap_or_else(|e| e.into_inner()).iter().filter(|(_, agent)| agent.as_str() == harness).map(|(id, _)| id.clone()).collect()
}

/// Start `step` for `harness` in pane `id` with `spawn`, unless one of the
/// agent's setup panes still runs (`running` lists them): two installers
/// would write the same folders, and two sign-ins wait on the same local
/// callback. Another window, or a page loaded again during a run, would
/// otherwise start one under a pane of its own. Decided under one lock, so
/// two requests at once cannot both pass.
///
/// `id` is `None` for a step started from another computer, whose terminal
/// id is made as it starts: [`current`] answers for setup panes only, so it
/// is not recorded there ([`began_elsewhere`] keeps it).
pub fn begin(harness: &str, id: Option<&str>, step: Step, running: impl Fn() -> Vec<String>, spawn: impl FnOnce() -> Result<()>) -> Result<()> {
    let mut runs = RUNS.lock().unwrap_or_else(|e| e.into_inner());
    if !running().is_empty() || !running_elsewhere(harness).is_empty() {
        bail!("{} is already being set up.", super::display_name(harness));
    }
    spawn()?;
    if let Some(id) = id {
        runs.insert(harness.to_string(), (id.to_string(), step));
    }
    Ok(())
}

/// The setup step running for `harness` now, if one is, for a window that
/// did not start it: its pane and which step. `running` lists the agent's
/// setup panes that still run.
pub fn current(harness: &str, running: &[String]) -> Option<(String, Step)> {
    let runs = RUNS.lock().unwrap_or_else(|e| e.into_inner());
    match runs.get(harness) {
        Some((pane, step)) if running.contains(pane) => Some((pane.clone(), *step)),
        // Started by a runtime this one took over from (#765): its step is not known here.
        _ => running.first().map(|pane| (pane.clone(), Step::Install)),
    }
}

/// Whether `id` is a setup pane for `harness`: `setup:<harness>:<run>`, the
/// run a short token of the webview's own.
pub fn is_pane(harness: &str, id: &str) -> bool {
    pane_harness(id) == Some(harness)
}

/// The agent a setup pane is for, if `id` is one.
pub fn pane_harness(id: &str) -> Option<&str> {
    let rest = id.strip_prefix(PANE_NAMESPACE)?.strip_prefix(':')?;
    let (harness, run) = rest.split_once(':')?;
    let token = |s: &str| !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    (token(harness) && token(run)).then_some(harness)
}

/// What `curl` may fetch, and be redirected to: only HTTPS, so nothing on the
/// way can swap the script for one it serves over plain HTTP.
const PROTOCOLS: &str = "=https";

/// The command a setup pane runs for this step, made from the registry.
pub fn command(harness: &str, step: Step) -> Result<String> {
    command_for(harness, step, false)
}

/// The command for a step that a person at another computer started and
/// watches (a machine's page, PRO-350): the same installer, and the CLI's
/// sign-in that needs no browser here where it has one.
pub fn command_elsewhere(harness: &str, step: Step) -> Result<String> {
    command_for(harness, step, true)
}

/// Unified login specifications across all 6 supported CLIs (PRO-610):
/// Claude, Codex, Gemini, OpenCode, Copilot, and Kimi.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CliLoginSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub binary: &'static str,
    pub login: &'static [&'static str],
    pub login_elsewhere: Option<&'static [&'static str]>,
    pub probe: &'static str,
}

/// Login specs for the 6 CLIs supported by TerminalX's unified sign-in flow.
pub const CLI_LOGIN_SPECS: &[CliLoginSpec] = &[
    CliLoginSpec {
        id: "claude",
        name: "Claude Code",
        binary: "claude",
        login: &["auth", "login", "--claudeai"],
        login_elsewhere: None,
        probe: "https://claude.ai/install.sh",
    },
    CliLoginSpec {
        id: "codex",
        name: "Codex",
        binary: "codex",
        login: &["login"],
        login_elsewhere: Some(&["login", "--device-auth"]),
        probe: "https://chatgpt.com/codex/install.sh",
    },
    CliLoginSpec {
        id: "gemini",
        name: "Gemini CLI",
        binary: "gemini",
        login: &["auth", "login"],
        login_elsewhere: None,
        probe: "https://accounts.google.com",
    },
    CliLoginSpec {
        id: "opencode",
        name: "OpenCode",
        binary: "opencode",
        login: &["auth", "login"],
        login_elsewhere: None,
        probe: "https://opencode.ai",
    },
    CliLoginSpec {
        id: "copilot",
        name: "GitHub Copilot",
        binary: "copilot",
        login: &["login"],
        login_elsewhere: Some(&["login", "--device-code"]),
        probe: "https://github.com",
    },
    CliLoginSpec {
        id: "kimi",
        name: "Kimi",
        binary: "kimi",
        login: &["login"],
        login_elsewhere: None,
        probe: "https://code.kimi.com",
    },
];

/// Look up the unified login specification for any of the 6 supported CLIs.
pub fn cli_login_spec(harness: &str) -> Option<CliLoginSpec> {
    CLI_LOGIN_SPECS.iter().copied().find(|spec| spec.id == harness)
}

/// Generate a POSIX `BROWSER=` interceptor script that atomically writes the
/// OAuth URL (`$1`) to `$0.url` for copy-link capture. When `open_browser` is
/// true (and `TERMINALX_NO_BROWSER_OPEN != 1`), it also opens the URL in the
/// system browser in the background.
#[cfg(unix)]
pub fn browser_capture_script(open_browser: bool) -> String {
    if !open_browser {
        return "#!/bin/sh\nprintf '%s' \"$1\" > \"$0.tmp\" && mv \"$0.tmp\" \"$0.url\"\n".to_string();
    }
    #[cfg(target_os = "macos")]
    {
        "#!/bin/sh\nprintf '%s' \"$1\" > \"$0.tmp\" && mv \"$0.tmp\" \"$0.url\"\nif [ \"${TERMINALX_NO_BROWSER_OPEN:-}\" != \"1\" ] && [ -x /usr/bin/open ]; then\n  /usr/bin/open \"$1\" >/dev/null 2>&1 &\nfi\n".to_string()
    }
    #[cfg(not(target_os = "macos"))]
    {
        "#!/bin/sh\nprintf '%s' \"$1\" > \"$0.tmp\" && mv \"$0.tmp\" \"$0.url\"\nif [ \"${TERMINALX_NO_BROWSER_OPEN:-}\" != \"1\" ] && command -v xdg-open >/dev/null 2>&1; then\n  xdg-open \"$1\" >/dev/null 2>&1 &\nfi\n".to_string()
    }
}

/// Wrap a POSIX setup-pane login command with `BROWSER=<browser_script>` so the
/// sign-in link can be captured for copy-link / incognito use.
#[allow(dead_code)]
pub fn login_line_with_browser_capture(name: &str, probe: &str, protocols: &str, binary: &Path, login: &[&str], browser_script: &Path) -> String {
    let mut args = vec![
        name.to_string(),
        probe.to_string(),
        protocols.to_string(),
        "env".to_string(),
        format!("BROWSER={}", browser_script.display()),
        binary.to_string_lossy().into_owned(),
    ];
    args.extend(login.iter().map(|word| word.to_string()));
    wrapped(LOGIN, &args)
}

fn command_for(harness: &str, step: Step, elsewhere: bool) -> Result<String> {
    if step == Step::Update {
        if elsewhere || cfg!(windows) { bail!("This agent is updated on its own computer.") }
        let words = super::updates::terminal_command(harness)?;
        return Ok(wrapped(UPDATE, &std::iter::once(super::display_name(harness).to_string()).chain(words).collect::<Vec<_>>()));
    }
    if step == Step::Login {
        if let Some(cli_spec) = cli_login_spec(harness) {
            crate::binpath::invalidate();
            let Some(binary) = crate::binpath::resolve(cli_spec.binary) else { bail!("{} is not installed.", cli_spec.name) };
            let login = match cli_spec.login_elsewhere {
                Some(login) if elsewhere => login,
                _ => cli_spec.login,
            };
            if cfg!(windows) {
                return Ok(windows::login_line(cli_spec.name, cli_spec.probe, &binary, login));
            }
            return Ok(login_line(cli_spec.name, cli_spec.probe, PROTOCOLS, &binary, login));
        }
    }
    let spec = super::REGISTRY.iter().find(|spec| spec.id == harness && super::visible(spec.id)).context("unknown agent")?;
    let Some(setup) = spec.setup.as_ref() else { bail!("{} cannot be installed from TerminalX. Follow its setup guide.", spec.name) };
    let home = dirs::home_dir().context("no home directory")?;
    if cfg!(windows) {
        let Some(windows) = setup.windows.as_ref() else { bail!("{} has no Windows installer TerminalX can run. Follow its setup guide.", spec.name) };
        return Ok(match step {
            Step::Install => windows::install_line(spec.name, windows.installer, windows.env, &windows.writes.iter().map(|dir| home.join(dir)).collect::<Vec<_>>()),
            Step::Update => unreachable!("answered above"),
            Step::Login => {
                crate::binpath::invalidate();
                let Some(binary) = crate::binpath::resolve(spec.binary) else { bail!("{} is not installed.", spec.name) };
                let login = match setup.login_elsewhere {
                    Some(login) if elsewhere => login,
                    _ => setup.login,
                };
                windows::login_line(spec.name, windows.installer, &binary, login)
            }
        });
    }
    Ok(match step {
        Step::Install => install_line(spec.name, setup.installer, PROTOCOLS, setup.runner, &setup.writes.iter().map(|dir| home.join(dir)).collect::<Vec<_>>()),
        Step::Update => unreachable!("answered above"),
        Step::Login => {
            // Just installed: the miss from before must not be believed.
            crate::binpath::invalidate();
            let Some(binary) = crate::binpath::resolve(spec.binary) else { bail!("{} is not installed.", spec.name) };
            let login = match setup.login_elsewhere {
                Some(login) if elsewhere => login,
                _ => setup.login,
            };
            login_line(spec.name, setup.probe, PROTOCOLS, &binary, login)
        }
    })
}

/// Arguments: the agent's name, the installer's address, the protocols `curl`
/// may use ([`PROTOCOLS`]), how many folders follow, the folders, then what
/// runs the downloaded script.
///
/// The scripts are passed in single quotes through the user's login shell
/// (`$SHELL -l -c "exec …"`, `pty::Terminals::spawn`), so they hold no single
/// quote and no backslash: fish reads `\'` and `\\` even inside single quotes.
/// `@NAME@` is the [`exit`] code of that name.
const INSTALL: &str = r##"name=$1
url=$2
protocols=$3
count=$4
shift 4
echo "==> Installing $name with its official installer"
echo "    $url"
echo
while [ "$count" -gt 0 ]; do
  dir=$1
  shift
  count=$((count - 1))
  at=$dir
  while [ ! -e "$at" ]; do at=$(dirname "$at"); done
  if [ ! -d "$at" ] || [ ! -w "$at" ]; then
    echo "$name cannot be installed: $at is not writable by $(id -un)." >&2
    exit @NO_PERMISSION@
  fi
done
tmp=$(mktemp -d "${TMPDIR:-/tmp}/terminalx-setup.XXXXXX") || exit @NO_PERMISSION@
cleanup() { rm -rf -- "$tmp"; }
trap cleanup EXIT
echo "==> Downloading the installer"
curl --proto "$protocols" --proto-redir "$protocols" -fsSL --connect-timeout 20 -o "$tmp/install.sh" "$url"
status=$?
case $status in
  0) ;;
  5|6|7|28|35|52|55|56)
    echo "Could not reach $url. Check the internet connection, then try again." >&2
    exit @OFFLINE@ ;;
  *)
    echo "The installer could not be downloaded (curl exited with $status)." >&2
    exit @DOWNLOAD@ ;;
esac
case $(head -c 2 "$tmp/install.sh") in
  "#!") ;;
  *)
    echo "What came back from $url is not an installer." >&2
    exit @DOWNLOAD@ ;;
esac
echo "==> Running the installer"
"$@" "$tmp/install.sh"
status=$?
if [ "$status" -eq 0 ]; then
  echo
  echo "==> $name is installed"
  exit 0
fi
if [ "$status" -ge 128 ]; then exit "$status"; fi
if ! curl --proto "$protocols" --proto-redir "$protocols" -fsSL --connect-timeout 10 -o /dev/null "$url"; then exit @OFFLINE@; fi
exit @INSTALL@
"##;

/// Arguments: the agent's name, a page to ask after a failure, the protocols
/// `curl` may use for it, then the CLI and its sign-in arguments.
const LOGIN: &str = r#"name=$1
probe=$2
protocols=$3
shift 3
echo "==> Signing in to $name"
echo "    Your browser opens to finish. If it does not, open the link below."
echo
"$@"
status=$?
if [ "$status" -eq 0 ]; then exit 0; fi
if [ "$status" -ge 128 ]; then exit "$status"; fi
if ! curl --proto "$protocols" --proto-redir "$protocols" -fsSL --connect-timeout 10 -o /dev/null "$probe"; then exit @OFFLINE@; fi
exit @LOGIN@
"#;

/// Arguments: the agent's name, then the command that updates it.
const UPDATE: &str = r#"name=$1
shift
echo "==> Updating $name"
echo "    $*"
echo
"$@"
status=$?
if [ "$status" -eq 0 ]; then exit 0; fi
if [ "$status" -ge 128 ]; then exit "$status"; fi
exit @INSTALL@
"#;

fn install_line(name: &str, installer: &str, protocols: &str, runner: &[&str], writes: &[PathBuf]) -> String {
    let mut args = vec![name.to_string(), installer.to_string(), protocols.to_string(), writes.len().to_string()];
    args.extend(writes.iter().map(|dir| dir.to_string_lossy().into_owned()));
    args.extend(runner.iter().map(|word| word.to_string()));
    wrapped(INSTALL, &args)
}

fn login_line(name: &str, probe: &str, protocols: &str, binary: &Path, login: &[&str]) -> String {
    let mut args = vec![name.to_string(), probe.to_string(), protocols.to_string(), binary.to_string_lossy().into_owned()];
    args.extend(login.iter().map(|word| word.to_string()));
    wrapped(LOGIN, &args)
}

fn wrapped(script: &str, args: &[String]) -> String {
    debug_assert!(!script.contains(['\'', '\\']));
    let script = [("@NO_PERMISSION@", exit::NO_PERMISSION), ("@OFFLINE@", exit::OFFLINE), ("@DOWNLOAD@", exit::DOWNLOAD), ("@INSTALL@", exit::INSTALL), ("@LOGIN@", exit::LOGIN)]
        .iter()
        .fold(script.to_string(), |script, (name, code)| script.replace(name, &code.to_string()));
    debug_assert!(!script.contains("exit @"), "an exit code without a name");
    let mut line = format!("/bin/sh -c {} terminalx-setup", quote(&script));
    for arg in args {
        line.push(' ');
        line.push_str(&quote(arg));
    }
    line
}

/// One word for a POSIX shell (translated safely by `pty::spawn_after` for fish).
fn quote(word: &str) -> String {
    crate::pty::posix_quote(word)
}

/// The same two steps on Windows, in Windows PowerShell: the provider's
/// `install.ps1`, then the CLI's sign-in, with the same checks and the same
/// [`exit`] codes as the POSIX scripts above.
///
/// The line starts `powershell.exe` by its absolute path, so the pane runs it
/// directly (`pty::direct_program`) whatever shell the reader uses, with no
/// profile. The script goes as `-EncodedCommand`, its values written into it
/// as single-quoted PowerShell strings: nothing in them is read as code.
mod windows {
    use std::borrow::Cow;
    use std::path::{Path, PathBuf};

    use base64::Engine;

    const INSTALL: &str = r#"$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Write-Host "==> Installing $name with its official installer"
Write-Host "    $url"
Write-Host ''
foreach ($dir in $writes) {
  $at = $dir
  while (-not (Test-Path -LiteralPath $at)) { $up = Split-Path -Parent $at; if (-not $up) { break }; $at = $up }
  $probe = Join-Path $at ('.terminalx-setup-' + [guid]::NewGuid().ToString('N'))
  try { [IO.File]::WriteAllText($probe, ''); Remove-Item -LiteralPath $probe -Force }
  catch { [Console]::Error.WriteLine("$name cannot be installed: $at is not writable by $env:USERNAME."); exit @NO_PERMISSION@ }
}
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('terminalx-setup-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
$script = Join-Path $tmp 'install.ps1'
Write-Host '==> Downloading the installer'
try {
  $response = Invoke-WebRequest -Uri $url -OutFile $script -PassThru -UseBasicParsing -TimeoutSec 60
} catch {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  if ($_.Exception.Response) { [Console]::Error.WriteLine("The installer could not be downloaded ($($_.Exception.Message))."); exit @DOWNLOAD@ }
  [Console]::Error.WriteLine("Could not reach $url. Check the internet connection, then try again.")
  exit @OFFLINE@
}
$final = $response.BaseResponse.ResponseUri
$text = Get-Content -LiteralPath $script -Raw
$start = "$text".TrimStart()
# A page of markup is not an installer; a script may still open with a <# ... #> help block.
if (($final -and $final.Scheme -ne 'https') -or -not $text -or ($start.StartsWith('<') -and -not $start.StartsWith('<#'))) {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  [Console]::Error.WriteLine("What came back from $url is not an installer.")
  exit @DOWNLOAD@
}
Write-Host '==> Running the installer'
& "$PSHOME\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File $script
$status = $LASTEXITCODE
Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
if ($status -eq 0) { Write-Host ''; Write-Host "==> $name is installed"; exit 0 }
try { Invoke-WebRequest -Uri $url -Method Head -UseBasicParsing -TimeoutSec 10 | Out-Null } catch { if (-not $_.Exception.Response) { exit @OFFLINE@ } }
exit @INSTALL@
"#;

    const LOGIN: &str = r#"$ProgressPreference = 'SilentlyContinue'
Write-Host "==> Signing in to $name"
Write-Host '    Your browser opens to finish. If it does not, open the link below.'
Write-Host ''
& $exe @loginArgs
$status = $LASTEXITCODE
if ($status -eq 0) { exit 0 }
try { Invoke-WebRequest -Uri $probe -Method Head -UseBasicParsing -TimeoutSec 10 | Out-Null } catch { if (-not $_.Exception.Response) { exit @OFFLINE@ } }
exit @LOGIN@
"#;

    pub(super) fn install_line(name: &str, installer: &str, env: &[(&str, &str)], writes: &[PathBuf]) -> String {
        let settings: String = env.iter().map(|(key, value)| format!("$env:{key} = {}\n", literal(value))).collect();
        let values = [("name", literal(name)), ("url", literal(installer)), ("writes", list(writes.iter().map(|dir| dir.to_string_lossy())))];
        line(&format!("{settings}{}", script(INSTALL, &values)))
    }

    pub(super) fn login_line(name: &str, probe: &str, binary: &Path, login: &[&str]) -> String {
        let values = [("name", literal(name)), ("probe", literal(probe)), ("exe", literal(&binary.to_string_lossy())), ("loginArgs", list(login.iter().map(|word| Cow::Borrowed(*word))))];
        line(&script(LOGIN, &values))
    }

    /// The script with its values set first, and its exit codes by number.
    fn script(body: &str, values: &[(&str, String)]) -> String {
        let mut text: String = values.iter().map(|(name, value)| format!("${name} = {value}\n")).collect();
        let body = [("@NO_PERMISSION@", super::exit::NO_PERMISSION), ("@OFFLINE@", super::exit::OFFLINE), ("@DOWNLOAD@", super::exit::DOWNLOAD), ("@INSTALL@", super::exit::INSTALL), ("@LOGIN@", super::exit::LOGIN)]
            .iter()
            .fold(body.to_string(), |body, (name, code)| body.replace(name, &code.to_string()));
        debug_assert!(!body.contains("exit @"), "an exit code without a name");
        text.push_str(&body);
        text
    }

    /// A PowerShell string that is only text: single quotes, a quote in it doubled. PowerShell takes the typographic
    /// single quotes (U+2018, U+2019, U+201A, U+201B) as quotes too, so those are doubled as well: a home folder
    /// named with a curly apostrophe stays text.
    pub(super) fn literal(value: &str) -> String {
        let mut text = String::with_capacity(value.len() + 2);
        text.push('\'');
        for character in value.chars() {
            if matches!(character, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}') {
                text.push(character);
            }
            text.push(character);
        }
        text.push('\'');
        text
    }

    fn list<'a>(items: impl Iterator<Item = Cow<'a, str>>) -> String {
        format!("@({})", items.map(|item| literal(&item)).collect::<Vec<_>>().join(", "))
    }

    /// The pane's command: Windows PowerShell by its absolute path, the script encoded.
    fn line(script: &str) -> String {
        // The Windows folder as the system reports it, never the `SystemRoot` variable.
        #[cfg(windows)]
        let root = crate::binpath::windows_dir().to_string_lossy().into_owned();
        #[cfg(not(windows))]
        let root = String::from(r"C:\Windows");
        let powershell = format!(r"{root}\System32\WindowsPowerShell\v1.0\powershell.exe");
        let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
        format!("{} -NoLogo -NoProfile -ExecutionPolicy Bypass -EncodedCommand {encoded}", super::quote(&powershell))
    }

    /// The script a line carries, for tests to read.
    #[cfg(test)]
    pub(super) fn decode(line: &str) -> String {
        let encoded = line.rsplit(' ').next().unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(encoded).unwrap();
        let units: Vec<u16> = bytes.chunks(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
        String::from_utf16(&units).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_for_another_computer_and_a_windows_setup_pane_exclude_each_other() {
        // An agent id of this test's own: the notes are process-wide.
        let harness = "pro-350-agent";
        began_elsewhere(harness, "pty-remote-1");
        let refused = begin(harness, Some("setup:pro-350-agent:r1"), Step::Install, Vec::new, || Ok(()));
        assert!(refused.is_err(), "the window waits for the step another computer started");
        ended_elsewhere("pty-remote-1");
        let mut spawned = false;
        begin(harness, Some("setup:pro-350-agent:r1"), Step::Install, Vec::new, || { spawned = true; Ok(()) }).unwrap();
        assert!(spawned);
        // A remote step records no pane for `current`, which answers for the window's panes only.
        begin(harness, None, Step::Login, Vec::new, || Ok(())).unwrap();
        assert_eq!(current(harness, &["setup:pro-350-agent:r1".to_string()]), Some(("setup:pro-350-agent:r1".to_string(), Step::Install)));
    }

    #[test]
    fn setup_panes_name_their_agent_and_nothing_else_is_one() {
        assert_eq!(pane_harness("setup:claude:r1"), Some("claude"));
        assert!(is_pane("codex", "setup:codex:0f3a-9"));
        assert!(!is_pane("claude", "setup:codex:r1"));
        for id in ["setup:claude", "setup:claude:", "setup::r1", "setup:claude:r 1", "setup:claude:r1:x", "tab:abc", "01a0814c:1", "setupx:claude:r1"] {
            assert_eq!(pane_harness(id), None, "{id}");
        }
        // Not a shell tab of a session called "setup", either.
        assert!(!crate::pty::is_shell_id("setup:claude:r1"));
    }

    #[test]
    fn one_setup_runs_per_agent_and_another_window_can_find_it() {
        // Its own agent name, so tests at once do not share a run.
        let agent = "one-at-a-time-test";
        let started = std::cell::Cell::new(0);
        let spawn = || { started.set(started.get() + 1); Ok(()) };
        begin(agent, Some("setup:x:a"), Step::Install, Vec::new, spawn).unwrap();
        assert_eq!(current(agent, &["setup:x:a".into()]), Some(("setup:x:a".into(), Step::Install)));
        // While it runs, no other pane (or the same one) starts a step for this agent.
        for pane in ["setup:x:b", "setup:x:a"] {
            let refused = begin(agent, Some(pane), Step::Login, || vec!["setup:x:a".into()], spawn).unwrap_err();
            assert!(refused.to_string().contains("already being set up"), "{refused}");
        }
        assert_eq!(started.get(), 1);
        // Once it has ended, the next step goes on, and is the one reported.
        begin(agent, Some("setup:x:a"), Step::Login, Vec::new, spawn).unwrap();
        assert_eq!(current(agent, &["setup:x:a".into()]), Some(("setup:x:a".into(), Step::Login)));
        assert_eq!(current(agent, &[]), None);
        // A pane this runtime did not start (handed over): found, step not known.
        assert_eq!(current(agent, &["setup:x:z".into()]), Some(("setup:x:z".into(), Step::Install)));
        // A step that cannot start is not recorded.
        assert!(begin(agent, Some("setup:x:c"), Step::Install, Vec::new, || anyhow::bail!("spawn failed")).is_err());
        assert_eq!(current(agent, &["setup:x:a".into()]), Some(("setup:x:a".into(), Step::Login)));
    }

    #[test]
    fn steps_parse_only_by_name() {
        assert_eq!(Step::parse("install").unwrap(), Step::Install);
        assert_eq!(Step::parse("login").unwrap(), Step::Login);
        assert_eq!(Step::parse("update").unwrap(), Step::Update);
        assert!(Step::parse("rm -rf").is_err());
    }

    #[test]
    fn only_the_offered_agents_with_an_installer_are_installed_here() {
        for id in ["cursor", "opencode", "nope"] {
            assert!(command(id, Step::Install).is_err(), "{id}");
        }
        #[cfg(unix)]
        {
            let line = command("claude", Step::Install).unwrap();
            assert!(line.contains("'https://claude.ai/install.sh'"), "{line}");
            let line = command("codex", Step::Install).unwrap();
            assert!(line.contains("'https://chatgpt.com/codex/install.sh'") && line.contains("'CODEX_NON_INTERACTIVE=1'"), "{line}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_update_says_what_it_runs_and_how_it_ended() {
        let run = |words: &[&str]| {
            let args: Vec<String> = std::iter::once("Codex").chain(words.iter().copied()).map(Into::into).collect();
            let out = std::process::Command::new("/bin/sh").arg("-c").arg(wrapped(UPDATE, &args)).output().unwrap();
            (out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned())
        };
        assert_eq!(run(&["echo", "it's done"]), (Some(0), "==> Updating Codex\n    echo it's done\n\nit's done\n".into()));
        assert_eq!(run(&["false"]).0, Some(exit::INSTALL));
        assert!(command_elsewhere("codex", Step::Update).is_err(), "another computer does not start one here");
    }

    #[cfg(unix)]
    #[test]
    fn the_wrapper_survives_quotes_in_its_arguments() {
        assert_eq!(quote("it's"), r#"'it'\''s'"#);
        let line = wrapped("echo \"$1\"", &["it's here".into()]);
        let out = std::process::Command::new("/bin/sh").arg("-c").arg(&line).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "it's here\n");
    }

    #[test]
    fn unified_login_specs_cover_all_six_clis() {
        for id in ["claude", "codex", "gemini", "opencode", "copilot", "kimi"] {
            let spec = cli_login_spec(id).unwrap_or_else(|| panic!("missing login spec for {id}"));
            assert!(!spec.binary.is_empty());
            assert!(!spec.login.is_empty());
            assert!(spec.probe.starts_with("https://"));
        }
        assert!(cli_login_spec("unknown").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn browser_capture_script_atomically_writes_url_without_opening_browser() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("capture-browser");
        std::fs::write(&script, browser_capture_script(false)).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();

        let cli = dir.path().join("fake-cli");
        std::fs::write(&cli, "#!/bin/sh\n\"$BROWSER\" \"https://claude.ai/oauth/authorize?code=true\"\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();

        let line = login_line_with_browser_capture("Claude Code", "https://claude.ai", "=https", &cli, &["auth", "login"], &script);
        let status = std::process::Command::new("/bin/sh").args(["-c", &line]).status().unwrap();
        assert!(status.success());
        let captured = std::fs::read_to_string(dir.path().join("capture-browser.url")).unwrap();
        assert_eq!(captured, "https://claude.ai/oauth/authorize?code=true");
    }

    #[cfg(unix)]
    mod e2e {
        //! install → sign in → ready, with a stubbed installer (PRO-152): the
        //! real wrapper in a real terminal through the login shell, `curl`
        //! fetching the stub over `file://`, the stub installing a stand-in
        //! CLI, its sign-in, and the readiness probe the app shows.

        use super::super::*;
        use crate::harness::readiness::{self, State};
        use crate::pty::{PaneSpec, Terminals};
        use crate::sink::{BroadcastSink, EventSink};
        use std::os::unix::fs::PermissionsExt;
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        /// The stubs are served over `file://` and a closed local port; the
        /// app itself allows only HTTPS ([`PROTOCOLS`]).
        const TEST_PROTOCOLS: &str = "=https,http,file";

        /// A stand-in `claude`: a version, a login status read from a file
        /// next to it, and a sign-in that writes that file.
        const FAKE_CLAUDE: &str = r#"#!/bin/sh
here=$(cd "$(dirname "$0")" && pwd)
case "$1 $2" in
  "--version "*) echo "2.1.318 (Claude Code)" ;;
  "auth status") if [ -f "$here/.signed-in" ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; fi ;;
  "auth login") echo "Opening the browser to sign in"; touch "$here/.signed-in" ;;
  *) exit 2 ;;
esac
"#;

        /// Each pane's exit, in the order they came.
        type Exits = Arc<Mutex<Vec<(String, Option<i32>)>>>;

        struct World {
            dir: tempfile::TempDir,
            sink: Arc<dyn EventSink>,
            exits: Exits,
            terminals: Terminals,
        }

        impl World {
            fn new() -> Self {
                let dir = tempfile::tempdir().unwrap();
                std::fs::create_dir_all(dir.path().join("home")).unwrap();
                // What the provider's script would do: put the CLI in ~/.local/bin.
                std::fs::write(dir.path().join("fake-claude"), FAKE_CLAUDE).unwrap();
                std::fs::write(
                    dir.path().join("install.sh"),
                    format!("#!/bin/sh\nset -e\necho \"downloading claude-darwin-arm64\"\nmkdir -p \"$HOME/.local/bin\"\ncp '{}' \"$HOME/.local/bin/claude\"\nchmod +x \"$HOME/.local/bin/claude\"\n", dir.path().join("fake-claude").display()),
                )
                .unwrap();
                std::fs::write(dir.path().join("broken.sh"), "#!/bin/sh\necho 'Checksum verification failed' >&2\nexit 1\n").unwrap();
                std::fs::write(dir.path().join("page.html"), "<html>blocked</html>\n").unwrap();
                let sink = Arc::new(BroadcastSink::new(64));
                let exits: Exits = Arc::default();
                let seen = exits.clone();
                sink.listen("pty_exit", Box::new(move |payload| {
                    let exit: crate::pty::PtyExit = serde_json::from_str(payload).unwrap();
                    seen.lock().unwrap().push((exit.id, exit.code));
                }));
                Self { dir, sink, exits, terminals: Terminals::new() }
            }

            fn home(&self) -> PathBuf {
                self.dir.path().join("home")
            }

            fn url(&self, file: &str) -> String {
                format!("file://{}", self.dir.path().join(file).display())
            }

            /// Run one step in `id`, in the place of the step before, as the
            /// runtime does, and wait for its exit code.
            fn run(&self, id: &str, command: &str) -> Option<i32> {
                let home = self.home().to_string_lossy().into_owned();
                let env = [("HOME".to_string(), home.clone())];
                let before = self.exits.lock().unwrap().len();
                self.terminals.respawn(self.sink.clone(), id, PaneSpec { cwd: &home, cols: 100, rows: 24, command: Some(command), env: &env }).unwrap();
                let deadline = Instant::now() + Duration::from_secs(60);
                loop {
                    if let Some((_, code)) = self.exits.lock().unwrap()[before..].iter().find(|(pane, _)| pane == id) {
                        return *code;
                    }
                    assert!(Instant::now() < deadline, "{id} did not finish: {}", self.output(id));
                    std::thread::sleep(Duration::from_millis(20));
                }
            }

            fn install(&self, id: &str, installer: &str) -> Option<i32> {
                self.install_with(id, installer, TEST_PROTOCOLS)
            }

            fn install_with(&self, id: &str, installer: &str, protocols: &str) -> Option<i32> {
                let writes = [".local/bin", ".local/share/claude", ".claude"].map(|dir| self.home().join(dir));
                self.run(id, &install_line("Claude Code", installer, protocols, &["sh"], &writes))
            }

            fn output(&self, id: &str) -> String {
                String::from_utf8_lossy(&self.terminals.read_output(id).unwrap_or_default()).into_owned()
            }
        }

        #[test]
        fn install_then_sign_in_then_ready_in_one_terminal() {
            // A key another test saves for Claude would make it ready before anyone signs in.
            let _home = crate::store::temp_home();
            let world = World::new();
            let claude = world.home().join(".local/bin/claude");
            assert_eq!(readiness::check_binary("claude", None).state, State::Missing);

            assert_eq!(world.install("setup:claude:r1", &world.url("install.sh")), Some(0), "{}", world.output("setup:claude:r1"));
            assert!(claude.metadata().unwrap().permissions().mode() & 0o111 != 0);
            let installed = readiness::check_binary("claude", Some(claude.to_string_lossy().into_owned()));
            assert_eq!((installed.state, installed.version.as_deref()), (State::SignedOut, Some("2.1.318")));

            // Sign-in follows in the same terminal: what the installer printed stays above it.
            let login = login_line("Claude Code", &world.url("install.sh"), TEST_PROTOCOLS, &claude, &["auth", "login"]);
            assert_eq!(world.run("setup:claude:r1", &login), Some(0));
            let output = world.output("setup:claude:r1");
            let (installing, signing_in) = (output.find("downloading claude-darwin-arm64").unwrap(), output.find("Opening the browser to sign in").unwrap());
            assert!(installing < signing_in, "{output}");
            assert!(output.contains("==> Claude Code is installed"), "{output}");
            assert_eq!(readiness::check_binary("claude", Some(claude.to_string_lossy().into_owned())).state, State::Ready);
            world.terminals.kill_all();
        }

        #[test]
        fn each_failure_ends_with_its_own_code() {
            let world = World::new();
            // Nothing listens on port 9 here: the network cannot reach the provider.
            assert_eq!(world.install("setup:claude:offline", "http://127.0.0.1:9/install.sh"), Some(exit::OFFLINE), "{}", world.output("setup:claude:offline"));
            assert!(world.output("setup:claude:offline").contains("Check the internet connection"));
            // Refused, and something that is not an installer (a captive portal's page).
            assert_eq!(world.install("setup:claude:gone", &world.url("missing.sh")), Some(exit::DOWNLOAD));
            assert_eq!(world.install("setup:claude:html", &world.url("page.html")), Some(exit::DOWNLOAD));
            // What the app allows: HTTPS only, so a script from anywhere else is not run.
            assert_eq!(world.install_with("setup:claude:plain", &world.url("install.sh"), PROTOCOLS), Some(exit::DOWNLOAD));
            assert!(!world.home().join(".local/bin/claude").exists());
            // The script ran and failed, while the provider still answers.
            assert_eq!(world.install("setup:claude:broken", &world.url("broken.sh")), Some(exit::INSTALL));
            assert!(world.output("setup:claude:broken").contains("Checksum verification failed"));
            // A sign-in that does not finish.
            let failing = login_line("Claude Code", &world.url("install.sh"), TEST_PROTOCOLS, Path::new("/usr/bin/false"), &[]);
            assert_eq!(world.run("setup:claude:login", &failing), Some(exit::LOGIN));
            let offline = login_line("Claude Code", "http://127.0.0.1:9/", TEST_PROTOCOLS, Path::new("/usr/bin/false"), &[]);
            assert_eq!(world.run("setup:claude:login-offline", &offline), Some(exit::OFFLINE));
            // A folder it must write that is not writable: nothing is downloaded.
            std::fs::create_dir_all(world.home().join(".claude")).unwrap();
            std::fs::set_permissions(world.home().join(".claude"), std::fs::Permissions::from_mode(0o555)).unwrap();
            if std::fs::write(world.home().join(".claude/probe"), "").is_ok() {
                eprintln!("skipped the permission case: running as a user who writes anywhere");
            } else {
                assert_eq!(world.install("setup:claude:denied", &world.url("install.sh")), Some(exit::NO_PERMISSION));
                let output = world.output("setup:claude:denied");
                assert!(output.contains("is not writable by") && !output.contains("Downloading"), "{output}");
                assert!(!world.home().join(".local/bin/claude").exists());
            }
            std::fs::set_permissions(world.home().join(".claude"), std::fs::Permissions::from_mode(0o755)).unwrap();
            world.terminals.kill_all();
        }
    }
}

/// The Windows steps' lines, read back as the script they carry. They are made
/// on every system, so these run everywhere.
#[cfg(test)]
mod windows_tests {
    use super::*;

    #[test]
    fn the_windows_install_runs_the_provider_s_script_through_powershell_with_the_same_exit_codes() {
        let line = windows::install_line("Codex", "https://chatgpt.com/codex/install.ps1", &[("CODEX_NON_INTERACTIVE", "1")], &[PathBuf::from(r"C:\Users\ada\.codex")]);
        assert!(line.starts_with('\'') && line.contains(r"\System32\WindowsPowerShell\v1.0\powershell.exe' -NoLogo -NoProfile -ExecutionPolicy Bypass -EncodedCommand "), "{line}");
        let script = windows::decode(&line);
        for expected in [
            "$env:CODEX_NON_INTERACTIVE = '1'\n",
            "$name = 'Codex'\n",
            "$url = 'https://chatgpt.com/codex/install.ps1'\n",
            r"$writes = @('C:\Users\ada\.codex')",
            "-ExecutionPolicy Bypass -File $script",
            "$final.Scheme -ne 'https'",
        ] {
            assert!(script.contains(expected), "missing {expected:?} in\n{script}");
        }
        for code in [exit::NO_PERMISSION, exit::OFFLINE, exit::DOWNLOAD, exit::INSTALL] {
            assert!(script.contains(&format!("exit {code}")), "exit {code}");
        }
        assert!(!script.contains("exit @"), "every exit code has its number");
    }

    #[test]
    fn the_windows_sign_in_runs_the_cli_itself_and_says_why_it_ended() {
        let line = windows::login_line("Claude Code", "https://claude.ai/install.ps1", std::path::Path::new(r"C:\Users\ada\.local\bin\claude.exe"), &["auth", "login"]);
        let script = windows::decode(&line);
        assert!(script.contains(r"$exe = 'C:\Users\ada\.local\bin\claude.exe'"), "{script}");
        assert!(script.contains("$loginArgs = @('auth', 'login')"), "{script}");
        assert!(script.contains("& $exe @loginArgs"));
        assert!(script.contains(&format!("exit {}", exit::LOGIN)) && script.contains(&format!("exit {}", exit::OFFLINE)));
    }

    #[test]
    fn a_value_with_a_quote_stays_text_in_the_windows_script() {
        assert_eq!(windows::literal("it's"), "'it''s'");
        // PowerShell ends a string at a typographic quote too: each is doubled the same way.
        assert_eq!(windows::literal("O\u{2019}Brien"), "'O\u{2019}\u{2019}Brien'");
        assert_eq!(windows::literal("\u{2018}a\u{201A}b\u{201B}"), "'\u{2018}\u{2018}a\u{201A}\u{201A}b\u{201B}\u{201B}'");
        let line = windows::install_line("A'; Remove-Item x; '", "https://example.com/install.ps1", &[], &[]);
        let script = windows::decode(&line);
        assert!(script.contains("$name = 'A''; Remove-Item x; '''\n"), "{script}");
    }

    /// On Windows the registry's agents with a Windows installer are installable, and their install
    /// step is the PowerShell one.
    #[cfg(windows)]
    #[test]
    fn on_windows_claude_and_codex_install_from_the_app() {
        for agent in ["claude", "codex"] {
            let line = command(agent, Step::Install).unwrap();
            assert!(line.contains("-EncodedCommand"), "{agent}: {line}");
            assert!(windows::decode(&line).contains(".ps1'"), "{agent}");
        }
    }
}
