//! `terminalx-serve pair`: let another computer operate this one, with the
//! person's consent in this terminal (docs/MACHINES.md, decision 9, "Pairing
//! by code"; the design's screen 21.06, "On the server").
//!
//! It turns hosting on (`machines.allowOperating`) if the person agrees,
//! asking the first time where the server should listen (PRO-487: "Relay
//! only" unless they choose otherwise; `hosting` changes it later),
//! makes a one-time code that works for five minutes, and waits. When a
//! computer asks with the code, it names it, shows the pairing fingerprint the
//! computer shows too, and asks "Allow? [y/N]". Only "y" approves; anything
//! else, end of input, Ctrl-C or two minutes without an answer declines.
//!
//! Only a person may answer: `pair` refuses unless its input and output are a
//! terminal, and the runtime refuses to make a code or approve for a process
//! it started or one in its terminals (`consent`).
//!
//! `pair --phone` pairs a phone the same way (PRO-359): it prints the
//! `terminalx://pair` link as a QR in the terminal, the phone scans it, and the
//! person compares the fingerprint the phone shows and answers Allow here. The
//! runtime serves that phone itself while no TerminalX window takes phones.

use std::io::{BufRead, Read, Write};
use std::path::Path;
use std::sync::mpsc::{self, RecvTimeoutError, TryRecvError};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::json;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use super::control_client::{refusal_code, Attachment, Runtime};
use crate::machine_wire::{self, CreatedCode, CreatedPhoneCode, MachineCode, Status};

const USAGE: &str = "\
Usage: terminalx-serve pair [--phone [--json]] [--ssh-accept] [--data-dir <dir>]

Let another computer operate this one. Shows a one-time pairing code to paste
into TerminalX on that computer (Settings → Updates and devices → Machines and
SSH → Add a machine), then asks you to allow it. Run it in a terminal of your
own: it will not approve for an agent or a terminal TerminalX runs.

  --phone         Pair a phone instead: shows a QR to scan with TerminalX on the
                  phone (Machines → Add), then asks you to allow it.
  --phone --json  Machine-readable JSON-lines phone pairing over SSH: prints the
                  offer and pending fingerprint, and reads approve/reject on stdin.
  --ssh-accept    Headless SSH auto-pair: reads {\"clientPublicKeyB64\":\"...\"}
                  on stdin, prints a one-time pairing code as JSON, and approves
                  only if the incoming fingerprint matches that client key.";

/// How long `pair` waits for hosting to start once it is on.
const LISTEN_WAIT: Duration = Duration::from_secs(30);

/// How long `pair --ssh-accept` waits for the expected client to connect.
const SSH_ACCEPT_WAIT: Duration = Duration::from_secs(30);

/// Maximum stdin line length read by headless JSON modes.
const MAX_STDIN_LINE_BYTES: u64 = 4096;

/// The control socket can answer a little before the local machine host.
const HOST_START_WAIT: Duration = Duration::from_secs(5);

/// How often the status is read while waiting.
const POLL: Duration = Duration::from_millis(250);

/// Run `terminalx-serve pair` with the arguments after its name.
pub fn run(args: &[String]) -> i32 {
    match pair(args) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("terminalx-serve pair: {error:#}");
            1
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PairMode {
    Interactive { phone: bool },
    SshAccept,
    PhoneJson,
    Help,
    Usage,
}

fn parse_mode(rest: &[String]) -> PairMode {
    let args: Vec<&str> = rest.iter().map(String::as_str).collect();
    match args.as_slice() {
        [] => PairMode::Interactive { phone: false },
        ["--phone"] => PairMode::Interactive { phone: true },
        ["--ssh-accept"] => PairMode::SshAccept,
        ["--phone", "--json"] | ["--json", "--phone"] => PairMode::PhoneJson,
        ["-h" | "--help" | "help"] => PairMode::Help,
        _ => PairMode::Usage,
    }
}

fn pair(args: &[String]) -> Result<i32> {
    let (flag, rest) = super::take_data_dir(args)?;
    let phone = match parse_mode(&rest) {
        PairMode::Interactive { phone } => phone,
        PairMode::SshAccept => {
            return Ok(match ssh_accept(flag.as_deref()) {
                Ok(code) => code,
                Err(error) => {
                    let _ = emit_json_line(&json!({ "status": "error", "message": format!("{error:#}") }));
                    1
                }
            });
        }
        PairMode::PhoneJson => {
            return Ok(match pair_phone_json(flag.as_deref()) {
                Ok(code) => code,
                Err(error) => {
                    let _ = emit_json_line(&json!({ "event": "error", "message": format!("{error:#}") }));
                    1
                }
            });
        }
        PairMode::Help => {
            println!("{USAGE}");
            return Ok(0);
        }
        PairMode::Usage => {
            eprintln!("{USAGE}");
            return Ok(2);
        }
    };
    if !terminal::is_terminal(0) || !terminal::is_terminal(1) {
        eprintln!("terminalx-serve pair: only a person at a terminal may pair a computer, and this one's input or output is not a terminal. Run it in a terminal of your own.");
        return Ok(2);
    }
    let data = super::resolve_data_dir(flag.as_deref())?;
    let _signals = terminal::Interrupts::catch();
    let runtime = Runtime::connect_or_start(&data)?;
    // The settings the runtime watches are in its data directory. Set before
    // any thread of this process reads the environment.
    let canonical = crate::paths::canonicalize(&data).with_context(|| format!("resolve {}", data.display()))?;
    std::env::set_var("TERMINALX_HOME", &canonical);

    let deadline = Instant::now() + HOST_START_WAIT;
    let mut status = loop {
        match runtime.status() {
            Err(error) if refusal_code(&error) == Some("unsupported") && Instant::now() < deadline => {
                std::thread::sleep(POLL);
            }
            result => break result?,
        }
    };
    // Before anything is turned on: a window pairs this Mac's phones.
    if phone && (status.phone_route || status.phones.window_open) {
        eprintln!("{}", crate::platform_profile::localize("terminalx-serve pair: TerminalX is open on this Mac, so its window pairs phones: Settings → Devices."));
        return Ok(1);
    }
    if if phone { !status.hosting() } else { !status.enabled } {
        if phone {
            // Phones reach a server through the same listener computers use.
            println!("This server does not take connections now. Phones you pair can view sessions and respond to agents.");
        } else {
            println!("Other computers may not operate this server now.");
        }
        println!("A computer you pair can run agents, terminals and Git here, and read and change files, as {}.", user_label());
        match terminal::ask("Let other computers operate this server? [y/N] ", None)? {
            terminal::Answer::Line(line) if allows(&line) => {}
            terminal::Answer::Interrupted => return Ok(130),
            _ => {
                println!("Nothing changed.");
                return Ok(1);
            }
        }
        // The first time: where it listens. A server that hosted before
        // the setting existed keeps what it had until `hosting` changes it.
        let chosen = match crate::store::settings::load().machines.listen {
            Some(_) => None,
            None => match ask_where_to_listen(&canonical)? {
                Asked::Chose(listen, allow_public) => Some((listen, allow_public)),
                Asked::Interrupted => return Ok(130),
                Asked::Nothing => {
                    println!("Nothing changed.");
                    return Ok(1);
                }
            },
        };
        turn_on(&canonical, chosen)?;
    }
    status = wait_until_listening(&runtime, status, phone)?;
    let machine_id = status.machine_id.clone().context("the runtime has no machine id")?;
    let attachment = runtime.attach()?;
    if phone {
        let program = std::env::current_exe().map(|path| path.display().to_string()).unwrap_or_else(|_| "terminalx-serve".into());
        if let Some(why) = unreachable_by_phone(&status, &program) {
            eprintln!("{why}");
            return Ok(1);
        }
        return pair_phone(&runtime, &attachment, &machine_id);
    }
    let mut first = true;
    loop {
        let created = match create_code(&attachment) {
            Ok(created) => created,
            Err(error) => {
                eprintln!("terminalx-serve pair: {error:#}");
                return Ok(1);
            }
        };
        let code = MachineCode::decode(&created.code).context("the runtime made a code this build cannot read")?;
        if first {
            print!("{}", header(&code, &machine_id));
            first = false;
        }
        println!();
        println!("Pairing code, valid for {}, works once:", clock(created.expires_at - now_ms()));
        println!("{}", created.code);
        println!();
        match wait(&runtime, &attachment, created.expires_at)? {
            Outcome::Approved => return Ok(0),
            Outcome::Declined => return Ok(1),
            Outcome::Interrupted => return Ok(130),
            Outcome::Ended(why) => {
                println!("{why}");
                match terminal::ask("Make a new code? [y/N] ", None)? {
                    terminal::Answer::Line(line) if allows(&line) => continue,
                    terminal::Answer::Interrupted => return Ok(130),
                    _ => return Ok(1),
                }
            }
        }
    }
}

/// The screen's first lines: what runs here, its name and its machine id.
fn header(code: &MachineCode, machine_id: &str) -> String {
    format!(
        "TerminalX {} · {} {}\n{:<12}{}\n{:<12}{}\n",
        code.machine.version,
        os_label(&code.machine.os.family),
        std::env::consts::ARCH,
        "Name",
        printable(&code.machine.name),
        "Machine ID",
        machine_id
    )
}

fn os_label(family: &str) -> &str {
    match family {
        "linux" => "Linux",
        "macos" => "macOS",
        other => other,
    }
}

/// Remaining time as `M:SS`, rounded up so a fresh code reads 5:00.
fn clock(remaining_ms: i64) -> String {
    let seconds = (remaining_ms.max(0) + 999) / 1000;
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

/// Only "y" or "Y" approves.
fn allows(answer: &str) -> bool {
    matches!(answer.trim(), "y" | "Y")
}

/// A name from another computer, without anything that would steer the terminal.
fn printable(text: &str) -> String {
    text.chars().filter(|character| !character.is_control()).collect()
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn user_label() -> String {
    std::env::var("USER").ok().filter(|user| !user.is_empty()).unwrap_or_else(|| "this user".into())
}

/// `machines.allowOperating` on, through the settings store so every other
/// key in the file, known or not, stays. `TERMINALX_HOME` names `data`.
/// `listen`: where it listens and whether public callers are answered, when
/// the person was just asked.
fn turn_on(data: &Path, listen: Option<(crate::listen::Listen, bool)>) -> Result<()> {
    debug_assert_eq!(crate::store::state_home_env().map(std::path::PathBuf::from).as_deref(), Some(data));
    let mut settings = crate::store::settings::load();
    settings.machines.allow_operating = true;
    if let Some((listen, allow_public)) = listen {
        settings.machines.listen = Some(listen);
        settings.machines.allow_public = Some(allow_public);
    }
    crate::store::settings::save(&settings).context("turn on \"Let other computers operate this server\" in settings.json")?;
    Ok(())
}

enum Asked {
    Chose(crate::listen::Listen, bool),
    Nothing,
    Interrupted,
}

/// Ask where the server listens, saying what each choice exposes here.
/// Enter is "Relay only"; "All interfaces" and public callers are each
/// chosen in so many words.
fn ask_where_to_listen(data: &Path) -> Result<Asked> {
    use crate::listen::Listen;
    println!();
    print!("{}", super::hosting::question(&crate::listen::interfaces()));
    let listen = loop {
        match terminal::ask("Choice [1]: ", None)? {
            terminal::Answer::Line(line) => match super::hosting::answer(&line) {
                Some(listen) => break listen,
                None => println!("Answer 1, 2, 3, 4 or 5."),
            },
            terminal::Answer::Interrupted => return Ok(Asked::Interrupted),
            _ => return Ok(Asked::Nothing),
        }
    };
    if listen == Listen::Relay && !super::hosting::signed_in(data) {
        println!("Relay only needs this server signed in to TerminalX, and it is not.");
        println!("Run `terminalx-serve login`, then `terminalx-serve pair` again.");
        return Ok(Asked::Nothing);
    }
    // Only a listener on every address is reachable from the internet by
    // itself; for the others `hosting --allow-public` says it later.
    let allow_public = if listen != Listen::All {
        false
    } else {
        match terminal::ask("Also answer callers whose own address is public? [y/N] ", None)? {
            terminal::Answer::Line(line) => allows(&line),
            terminal::Answer::Interrupted => return Ok(Asked::Interrupted),
            _ => return Ok(Asked::Nothing),
        }
    };
    println!("Listening: {}. `terminalx-serve hosting --listen …` changes it.", listen.label());
    println!();
    Ok(Asked::Chose(listen, allow_public))
}

fn wait_until_listening(runtime: &Runtime, status: Status, phone: bool) -> Result<Status> {
    wait_for_listener(status, phone, Instant::now() + LISTEN_WAIT, || runtime.status(), || std::thread::sleep(POLL))
}

/// `Needed` also describes a headless runtime before it makes its own key.
/// Wait for the listener instead of assuming that the window owns the key.
fn wait_for_listener(mut status: Status, phone: bool, deadline: Instant, mut read: impl FnMut() -> Result<Status>, mut pause: impl FnMut()) -> Result<Status> {
    let relay_wait = Instant::now() + HOST_START_WAIT;
    loop {
        let direct = status.listening.is_some();
        // Reachable through the relay, or directly once the relay had its
        // chance to register: a code made then carries its invite, so a
        // computer on another network can use it too (PRO-487).
        let reachable = status.relay.is_some() || (direct && (status.relay_state != machine_wire::RelayState::Connecting || Instant::now() >= relay_wait));
        let ready = reachable && if phone { status.hosting() } else { status.enabled };
        if ready && status.machine_id.is_some() {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            if let Some(error) = status.error {
                bail!("other computers cannot reach this server: {error}");
            }
            if status.enabled && status.host_key == machine_wire::HostKeyState::Needed {
                bail!("the runtime's host key is not ready; if TerminalX opened this runtime, pair it from Settings → Updates and devices → Machines and SSH in the window");
            }
            if status.listen.as_ref().is_some_and(|listen| listen.addresses.is_empty()) {
                let relay = match status.relay_state {
                    machine_wire::RelayState::SignedOut => "it is not signed in to TerminalX: run `terminalx-serve login`".to_string(),
                    state => format!("its relay registration is {state:?}; see the runtime's log"),
                };
                bail!("this server opens no port (`terminalx-serve hosting` says where it listens), and it is not on the TerminalX relay: {relay}");
            }
            bail!("the runtime did not start listening for computers within {} seconds", LISTEN_WAIT.as_secs());
        }
        pause();
        status = read()?;
    }
}

fn create_code(attachment: &Attachment) -> Result<CreatedCode> {
    let created = attachment.call(machine_wire::CREATE_CODE, json!({}));
    match created {
        Ok(created) => serde_json::from_value(created).context("read the pairing code"),
        Err(error) if refusal_code(&error) == Some("pairing_paused") => bail!("too many wrong pairing attempts; pairing is paused for a minute. Try again then."),
        Err(error) => Err(error),
    }
}

enum Outcome {
    Approved,
    Declined,
    Interrupted,
    /// The code expired or ended; why, to print.
    Ended(&'static str),
}

/// Wait for a computer to ask with the code, and ask the person.
fn wait(runtime: &Runtime, attachment: &Attachment, expires_at: i64) -> Result<Outcome> {
    let mut out = std::io::stdout();
    loop {
        if terminal::interrupted() {
            println!();
            return Ok(Outcome::Interrupted);
        }
        let status = runtime.status()?;
        if let Some(pending) = status.pending {
            let label = printable(&pending.label);
            write!(out, "\r\x1b[K")?;
            println!("✓ {label} asks to operate this server. Fingerprint {}.", printable(&pending.fingerprint));
            let deadline = Instant::now() + Duration::from_millis((pending.expires_at - now_ms()).max(0) as u64);
            let answer = terminal::ask("Allow? [y/N] ", Some(deadline))?;
            let approved = matches!(&answer, terminal::Answer::Line(line) if allows(line));
            if !approved {
                let _ = attachment.call(machine_wire::DECLINE, json!({ "requestId": pending.request_id }));
                return Ok(match answer {
                    terminal::Answer::Interrupted => {
                        println!("\nNot allowed.");
                        Outcome::Interrupted
                    }
                    terminal::Answer::TimedOut => {
                        println!("\nNo answer in time: not allowed.");
                        Outcome::Declined
                    }
                    terminal::Answer::Closed => {
                        println!("\nNot allowed.");
                        Outcome::Declined
                    }
                    terminal::Answer::Line(_) => {
                        println!("Not allowed.");
                        Outcome::Declined
                    }
                });
            }
            return match attachment.call(machine_wire::APPROVE, json!({ "requestId": pending.request_id })) {
                Ok(_) => {
                    println!("✓ {label} may now operate this server. `terminalx-serve devices` lists it.");
                    Ok(Outcome::Approved)
                }
                Err(error) if refusal_code(&error) == Some("not_found") => Ok(Outcome::Ended("The computer stopped waiting before it was allowed.")),
                Err(error) => {
                    eprintln!("terminalx-serve pair: {error:#}");
                    Ok(Outcome::Declined)
                }
            };
        }
        let left = expires_at - now_ms();
        if left <= 0 {
            write!(out, "\r\x1b[K")?;
            return Ok(Outcome::Ended("The code expired."));
        }
        if status.code.is_none() {
            write!(out, "\r\x1b[K")?;
            return Ok(Outcome::Ended("The code ended: the computer that used it stopped asking, or another code was made."));
        }
        write!(out, "\r\x1b[KWaiting for a computer to pair… {}", clock(left))?;
        out.flush()?;
        std::thread::sleep(POLL);
    }
}

/// Why no phone could use a code made now: the server listens to itself only
/// and is not registered with Relay. `None` when one could, or when that is
/// not known (an older runtime does not say where it listens).
fn unreachable_by_phone(status: &Status, program: &str) -> Option<String> {
    let listen = status.listen.as_ref()?;
    let beyond = listen.addresses.iter().any(|address| address.parse::<std::net::SocketAddr>().map_or(true, |address| !address.ip().is_loopback()));
    if beyond || status.relay_state == machine_wire::RelayState::Registered {
        return None;
    }
    Some(format!(
        "No phone can reach this server: it listens to itself only and is not connected to TerminalX Relay.\nEither sign it in, so that phones reach it through Relay:\n  {program} login\nor let it listen on your network:\n  {program} hosting --listen lan\nThen run `{program} pair --phone` again."
    ))
}

/// `pair --phone`: a QR for the phone, then the person's answer.
fn pair_phone(runtime: &Runtime, attachment: &Attachment, machine_id: &str) -> Result<i32> {
    let mut first = true;
    loop {
        let created = match attachment.call(machine_wire::PHONE_CODE, json!({})) {
            Ok(created) => serde_json::from_value::<CreatedPhoneCode>(created).context("read the phone pairing code")?,
            Err(error) if refusal_code(&error) == Some("window_takes_phones") => {
                eprintln!("{}", crate::platform_profile::localize("terminalx-serve pair: TerminalX is open on this Mac, so its window pairs phones: Settings → Devices."));
                return Ok(1);
            }
            Err(error) => {
                eprintln!("terminalx-serve pair: {error:#}");
                return Ok(1);
            }
        };
        if first {
            let name = crate::machine_name::computer_name().unwrap_or_else(|| "this server".into());
            print!(
                "TerminalX {} · {} {}\n{:<12}{}\n{:<12}{}\n",
                env!("CARGO_PKG_VERSION"),
                os_label(std::env::consts::OS),
                std::env::consts::ARCH,
                "Name",
                printable(&name),
                "Machine ID",
                machine_id
            );
            first = false;
        }
        println!();
        println!("Scan with TerminalX on your phone (Machines → Add). Valid for {}, works once:", clock(created.expires_at - now_ms()));
        println!();
        print!("{}", qr(&created.link)?);
        println!();
        println!("Or paste this link on the phone:");
        println!("{}", created.link);
        println!();
        match wait_phone(runtime, attachment, created.expires_at)? {
            Outcome::Approved => return Ok(0),
            Outcome::Declined => return Ok(1),
            Outcome::Interrupted => return Ok(130),
            Outcome::Ended(why) => {
                println!("{why}");
                match terminal::ask("Make a new code? [y/N] ", None)? {
                    terminal::Answer::Line(line) if allows(&line) => continue,
                    terminal::Answer::Interrupted => return Ok(130),
                    _ => return Ok(1),
                }
            }
        }
    }
}

/// `text` as a QR drawn with half blocks, two modules a character, dark on
/// light whatever the terminal's colours, with the quiet zone scanners need.
fn qr(text: &str) -> Result<String> {
    let code = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::L).context("the pairing link does not fit a QR")?;
    let width = code.width();
    let colors = code.to_colors();
    const QUIET: usize = 2;
    let dark = |x: usize, y: usize| -> bool {
        x >= QUIET && y >= QUIET && x - QUIET < width && y - QUIET < width && colors[(y - QUIET) * width + (x - QUIET)] == qrcode::Color::Dark
    };
    let side = width + 2 * QUIET;
    let mut out = String::new();
    for row in (0..side).step_by(2) {
        for column in 0..side {
            // Upper module as the foreground of "▀", lower as its background.
            let colour = |is_dark: bool| if is_dark { 16 } else { 231 };
            out.push_str(&format!("\x1b[38;5;{}m\x1b[48;5;{}m▀", colour(dark(column, row)), colour(dark(column, row + 1))));
        }
        out.push_str("\x1b[0m\n");
    }
    Ok(out)
}

/// Wait for the phone to scan the code, and ask the person.
fn wait_phone(runtime: &Runtime, attachment: &Attachment, expires_at: i64) -> Result<Outcome> {
    let mut out = std::io::stdout();
    loop {
        if terminal::interrupted() {
            println!();
            return Ok(Outcome::Interrupted);
        }
        let status = runtime.status()?;
        if let Some(pending) = status.phones.pending {
            write!(out, "\r\x1b[K")?;
            println!("✓ A phone asks to connect. Check it shows the fingerprint {}.", printable(&pending.fingerprint));
            let deadline = Instant::now() + Duration::from_millis((pending.expires_at - now_ms()).max(0) as u64);
            let answer = terminal::ask("Allow? [y/N] ", Some(deadline))?;
            if !matches!(&answer, terminal::Answer::Line(line) if allows(line)) {
                let _ = attachment.call(machine_wire::PHONE_DECLINE, json!({ "requestId": pending.request_id }));
                return Ok(match answer {
                    terminal::Answer::Interrupted => {
                        println!("\nNot allowed.");
                        Outcome::Interrupted
                    }
                    terminal::Answer::TimedOut => {
                        println!("\nNo answer in time: not allowed.");
                        Outcome::Declined
                    }
                    terminal::Answer::Closed => {
                        println!("\nNot allowed.");
                        Outcome::Declined
                    }
                    terminal::Answer::Line(_) => {
                        println!("Not allowed.");
                        Outcome::Declined
                    }
                });
            }
            return match attachment.call(machine_wire::PHONE_APPROVE, json!({ "requestId": pending.request_id })) {
                Ok(_) => {
                    println!("✓ The phone is paired. It lists this server under Machines; `terminalx-serve devices` lists it.");
                    Ok(Outcome::Approved)
                }
                Err(error) if refusal_code(&error) == Some("not_found") => Ok(Outcome::Ended("The phone stopped waiting before it was allowed.")),
                Err(error) => {
                    eprintln!("terminalx-serve pair: {error:#}");
                    Ok(Outcome::Declined)
                }
            };
        }
        let left = expires_at - now_ms();
        if left <= 0 {
            write!(out, "\r\x1b[K")?;
            return Ok(Outcome::Ended("The code expired."));
        }
        if status.phones.code.is_none() {
            write!(out, "\r\x1b[K")?;
            return Ok(Outcome::Ended("The code ended: the phone that used it stopped asking, another code was made, or a TerminalX window opened."));
        }
        write!(out, "\r\x1b[KWaiting for the phone… {}", clock(left))?;
        out.flush()?;
        std::thread::sleep(POLL);
    }
}

fn emit_json_line(value: &serde_json::Value) -> Result<()> {
    let mut out = std::io::stdout();
    writeln!(out, "{}", serde_json::to_string(value)?)?;
    out.flush()?;
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshAcceptRequest {
    client_public_key_b64: String,
}

fn parse_ssh_accept_request(line: &str) -> Result<Zeroizing<String>> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        bail!("expected a JSON line with clientPublicKeyB64 on stdin");
    }
    let request: SshAcceptRequest = serde_json::from_str(trimmed).context("invalid JSON request on stdin")?;
    let key = Zeroizing::new(request.client_public_key_b64);
    let decoded = Zeroizing::new(
        STANDARD
            .decode(key.as_str())
            .context("clientPublicKeyB64 must be valid standard base64")?,
    );
    if decoded.len() != 32 {
        bail!("clientPublicKeyB64 must decode to 32 bytes");
    }
    Ok(key)
}

fn read_single_stdin_line() -> Result<Zeroizing<String>> {
    let stdin = std::io::stdin();
    let mut limited = stdin.lock().take(MAX_STDIN_LINE_BYTES);
    let mut line = Zeroizing::new(String::new());
    limited.read_line(&mut line).context("read request from stdin")?;
    Ok(line)
}

fn compute_expected_fingerprint(code: &MachineCode, client_public_key_b64: &str) -> Result<String> {
    let host_pk: [u8; 32] = STANDARD
        .decode(&code.public_key_b64)
        .context("pairing code host key is not valid base64")?
        .try_into()
        .map_err(|_| anyhow::anyhow!("pairing code host key is not 32 bytes"))?;
    let device_token = Zeroizing::new(code.device_token.clone());
    crate::machine_host::direct::computer_fingerprint(&host_pk, client_public_key_b64, device_token.as_str())
}

fn fingerprints_match(actual: &str, expected: &str) -> bool {
    bool::from(actual.as_bytes().ct_eq(expected.as_bytes()))
}

#[derive(Debug, PartialEq, Eq)]
enum SshPendingDecision {
    Approve(String),
    Mismatch(String),
    Ended(&'static str),
    Interrupted,
}

fn await_ssh_pending(
    expected_fingerprint: &str,
    expires_at: i64,
    deadline: Instant,
    mut interrupted: impl FnMut() -> bool,
    mut read_status: impl FnMut() -> Result<Status>,
    mut now: impl FnMut() -> i64,
    mut pause: impl FnMut(),
) -> Result<SshPendingDecision> {
    loop {
        if interrupted() {
            return Ok(SshPendingDecision::Interrupted);
        }
        let status = read_status()?;
        if let Some(pending) = status.pending {
            return Ok(if fingerprints_match(&pending.fingerprint, expected_fingerprint) {
                SshPendingDecision::Approve(pending.request_id)
            } else {
                SshPendingDecision::Mismatch(pending.request_id)
            });
        }
        if now() >= expires_at {
            return Ok(SshPendingDecision::Ended("pairing code expired before client connected"));
        }
        if status.code.is_none() {
            return Ok(SshPendingDecision::Ended("pairing code ended before approval"));
        }
        if Instant::now() >= deadline {
            return Ok(SshPendingDecision::Ended("timed out waiting for client to pair"));
        }
        pause();
    }
}

/// `pair --ssh-accept`: headless SSH auto-pair with strict fingerprint verification.
/// Reads one JSON line `{"clientPublicKeyB64":"..."}` on stdin (never argv), emits
/// `{"code":"txm2....","expiresAt":<ms>,"hostName":<opt>}` on stdout, polls for
/// the pending pairing request, verifies `pending.fingerprint == expected_fp`
/// before approving, and emits `{"status":"approved"}` on exit 0.
fn ssh_accept(data_flag: Option<&Path>) -> Result<i32> {
    let _signals = terminal::Interrupts::catch();
    let line = read_single_stdin_line()?;
    let client_public_key_b64 = parse_ssh_accept_request(line.as_str())?;
    drop(line);

    let data = super::resolve_data_dir(data_flag)?;
    let runtime = Runtime::connect_or_start(&data)?;
    let canonical = crate::paths::canonicalize(&data).with_context(|| format!("resolve {}", data.display()))?;
    std::env::set_var("TERMINALX_HOME", &canonical);

    let host_deadline = Instant::now() + HOST_START_WAIT;
    let status = loop {
        match runtime.status() {
            Err(error) if refusal_code(&error) == Some("unsupported") && Instant::now() < host_deadline => {
                std::thread::sleep(POLL);
            }
            result => break result?,
        }
    };
    if !status.enabled {
        bail!("other computers may not operate this server (hosting is off)");
    }
    let _status = wait_until_listening(&runtime, status, false)?;
    let attachment = runtime.attach()?;
    let created = create_code(&attachment)?;
    let raw_code = Zeroizing::new(created.code);
    let decoded = MachineCode::decode(raw_code.as_str()).context("the runtime made a code this build cannot read")?;
    let expected_fp = compute_expected_fingerprint(&decoded, client_public_key_b64.as_str())?;
    let host_name = (!decoded.machine.name.trim().is_empty()).then(|| printable(&decoded.machine.name));

    emit_json_line(&json!({
        "code": raw_code.as_str(),
        "expiresAt": created.expires_at,
        "hostName": host_name,
    }))?;
    drop(raw_code);
    drop(decoded);
    drop(client_public_key_b64);

    let decision = await_ssh_pending(
        &expected_fp,
        created.expires_at,
        Instant::now() + SSH_ACCEPT_WAIT,
        terminal::interrupted,
        || runtime.status(),
        now_ms,
        || std::thread::sleep(POLL),
    )?;
    match decision {
        SshPendingDecision::Approve(request_id) => {
            attachment.call(machine_wire::APPROVE, json!({ "requestId": request_id }))?;
            emit_json_line(&json!({ "status": "approved" }))?;
            Ok(0)
        }
        SshPendingDecision::Mismatch(request_id) => {
            let _ = attachment.call(machine_wire::DECLINE, json!({ "requestId": request_id }));
            emit_json_line(&json!({
                "status": "error",
                "message": "pending pairing fingerprint did not match expected client key",
            }))?;
            Ok(1)
        }
        SshPendingDecision::Ended(reason) => {
            emit_json_line(&json!({ "status": "error", "message": reason }))?;
            Ok(1)
        }
        SshPendingDecision::Interrupted => {
            emit_json_line(&json!({ "status": "error", "message": "interrupted" }))?;
            Ok(130)
        }
    }
}

fn extract_phone_code(link: &str) -> String {
    url::Url::parse(link)
        .ok()
        .and_then(|url| url.query_pairs().find_map(|(k, v)| (k == "code").then(|| v.into_owned())))
        .unwrap_or_default()
}

fn spawn_stdin_lines() -> mpsc::Receiver<Option<String>> {
    let (tx, rx) = mpsc::channel();
    let _ = std::thread::Builder::new().name("pair-json-stdin".into()).spawn(move || {
        let stdin = std::io::stdin();
        let mut lock = stdin.lock();
        loop {
            let mut line = String::new();
            match lock.by_ref().take(MAX_STDIN_LINE_BYTES).read_line(&mut line) {
                Ok(0) | Err(_) => {
                    let _ = tx.send(None);
                    return;
                }
                Ok(_) => {
                    if tx.send(Some(line.trim_end_matches(['\r', '\n']).to_owned())).is_err() {
                        return;
                    }
                }
            }
        }
    });
    rx
}

/// `pair --phone --json`: machine-readable phone pairing over SSH without raw token stderr output.
fn pair_phone_json(data_flag: Option<&Path>) -> Result<i32> {
    let _signals = terminal::Interrupts::catch();
    let data = super::resolve_data_dir(data_flag)?;
    let runtime = Runtime::connect_or_start(&data)?;
    let canonical = crate::paths::canonicalize(&data).with_context(|| format!("resolve {}", data.display()))?;
    std::env::set_var("TERMINALX_HOME", &canonical);

    let host_deadline = Instant::now() + HOST_START_WAIT;
    let status = loop {
        match runtime.status() {
            Err(error) if refusal_code(&error) == Some("unsupported") && Instant::now() < host_deadline => {
                std::thread::sleep(POLL);
            }
            result => break result?,
        }
    };
    if status.phone_route || status.phones.window_open {
        bail!("{}", crate::platform_profile::localize("TerminalX is open on this Mac, so its window pairs phones: Settings → Devices."));
    }
    if !status.hosting() {
        bail!("phone hosting is off on this server");
    }
    let _status = wait_until_listening(&runtime, status, true)?;
    let attachment = runtime.attach()?;
    let created: CreatedPhoneCode = match attachment.call(machine_wire::PHONE_CODE, json!({})) {
        Ok(value) => serde_json::from_value(value).context("read the phone pairing code")?,
        Err(error) if refusal_code(&error) == Some("window_takes_phones") => {
            bail!("{}", crate::platform_profile::localize("TerminalX is open on this Mac, so its window pairs phones: Settings → Devices."));
        }
        Err(error) => return Err(error),
    };
    let offer_code = Zeroizing::new(extract_phone_code(&created.link));
    let offer_link = Zeroizing::new(created.link);
    emit_json_line(&json!({
        "event": "offer",
        "code": offer_code.as_str(),
        "link": offer_link.as_str(),
        "expiresAt": created.expires_at,
    }))?;
    drop(offer_code);
    drop(offer_link);

    let stdin_rx = spawn_stdin_lines();
    // Phase 1: wait for a phone to scan the QR/link and appear as pending.
    let pending = loop {
        if terminal::interrupted() {
            emit_json_line(&json!({ "event": "rejected" }))?;
            return Ok(130);
        }
        match stdin_rx.try_recv() {
            Ok(Some(line)) if line.trim().eq_ignore_ascii_case("reject") => {
                emit_json_line(&json!({ "event": "rejected" }))?;
                return Ok(1);
            }
            Ok(None) | Err(TryRecvError::Disconnected) => {
                emit_json_line(&json!({ "event": "rejected" }))?;
                return Ok(1);
            }
            Ok(Some(_)) | Err(TryRecvError::Empty) => {}
        }
        let status = runtime.status()?;
        if let Some(pending) = status.phones.pending {
            break pending;
        }
        if now_ms() >= created.expires_at || status.phones.code.is_none() {
            emit_json_line(&json!({ "event": "expired" }))?;
            return Ok(1);
        }
        std::thread::sleep(POLL);
    };

    emit_json_line(&json!({
        "event": "pending",
        "fingerprint": printable(&pending.fingerprint),
        "deviceName": "TerminalX Mobile",
    }))?;

    // Phase 2: wait for explicit `approve` or `reject` on stdin.
    loop {
        if terminal::interrupted() {
            let _ = attachment.call(machine_wire::PHONE_DECLINE, json!({ "requestId": pending.request_id }));
            emit_json_line(&json!({ "event": "rejected" }))?;
            return Ok(130);
        }
        match stdin_rx.recv_timeout(POLL) {
            Ok(Some(line)) if line.trim().eq_ignore_ascii_case("approve") => {
                return match attachment.call(machine_wire::PHONE_APPROVE, json!({ "requestId": pending.request_id })) {
                    Ok(_) => {
                        emit_json_line(&json!({ "event": "approved" }))?;
                        Ok(0)
                    }
                    Err(error) if refusal_code(&error) == Some("not_found") => {
                        emit_json_line(&json!({ "event": "expired" }))?;
                        Ok(1)
                    }
                    Err(error) => Err(error),
                };
            }
            Ok(Some(_)) | Ok(None) | Err(RecvTimeoutError::Disconnected) => {
                let _ = attachment.call(machine_wire::PHONE_DECLINE, json!({ "requestId": pending.request_id }));
                emit_json_line(&json!({ "event": "rejected" }))?;
                return Ok(1);
            }
            Err(RecvTimeoutError::Timeout) => {
                if now_ms() >= pending.expires_at {
                    let _ = attachment.call(machine_wire::PHONE_DECLINE, json!({ "requestId": pending.request_id }));
                    emit_json_line(&json!({ "event": "expired" }))?;
                    return Ok(1);
                }
                let status = runtime.status()?;
                if status.phones.pending.is_none() {
                    emit_json_line(&json!({ "event": "expired" }))?;
                    return Ok(1);
                }
            }
        }
    }
}

/// The person's console on Windows: what `terminal` is on Unix. Ctrl-C,
/// Ctrl-Break and closing the window are caught so `pair` declines instead
/// of leaving a computer waiting; input typed before a prompt is discarded.
#[cfg(windows)]
mod terminal {
    use std::io::IsTerminal;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{Receiver, RecvTimeoutError};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    use anyhow::Result;
    use windows_sys::Win32::System::Console::{FlushConsoleInputBuffer, GetStdHandle, SetConsoleCtrlHandler, STD_INPUT_HANDLE};

    static INTERRUPTED: AtomicBool = AtomicBool::new(false);

    pub fn is_terminal(fd: i32) -> bool {
        match fd {
            0 => std::io::stdin().is_terminal(),
            1 => std::io::stdout().is_terminal(),
            _ => std::io::stderr().is_terminal(),
        }
    }

    pub fn interrupted() -> bool {
        INTERRUPTED.load(Ordering::Relaxed)
    }

    unsafe extern "system" fn on_event(event: u32) -> windows_sys::core::BOOL {
        use windows_sys::Win32::System::Console::{CTRL_CLOSE_EVENT, CTRL_LOGOFF_EVENT, CTRL_SHUTDOWN_EVENT};
        INTERRUPTED.store(true, Ordering::Relaxed);
        // Ctrl-C and Ctrl-Break are handled: `pair` declines and exits. After
        // a closed window, a logoff or a shutdown Windows ends the process
        // once this returns, so it waits (Windows allows about 5 s) while
        // `pair` declines; its exit ends the wait sooner.
        if matches!(event, CTRL_CLOSE_EVENT | CTRL_LOGOFF_EVENT | CTRL_SHUTDOWN_EVENT) {
            std::thread::sleep(Duration::from_secs(4));
        }
        1
    }

    pub struct Interrupts;

    impl Interrupts {
        pub fn catch() -> Self {
            // SAFETY: the handler only stores to an atomic.
            unsafe { SetConsoleCtrlHandler(Some(on_event), 1) };
            Self
        }
    }

    pub enum Answer {
        Line(String),
        Closed,
        TimedOut,
        Interrupted,
    }

    /// One thread reads the console a line at a time for the life of the
    /// process; `ask` waits on what it reads with a deadline.
    fn lines() -> &'static Mutex<Receiver<Option<String>>> {
        static LINES: OnceLock<Mutex<Receiver<Option<String>>>> = OnceLock::new();
        LINES.get_or_init(|| {
            let (send, receive) = std::sync::mpsc::channel();
            std::thread::spawn(move || loop {
                let mut line = String::new();
                match std::io::stdin().read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        let _ = send.send(None);
                        return;
                    }
                    Ok(_) => {
                        line.truncate(4096);
                        if send.send(Some(line)).is_err() {
                            return;
                        }
                    }
                }
            });
            Mutex::new(receive)
        })
    }

    pub fn ask(prompt: &str, deadline: Option<Instant>) -> Result<Answer> {
        use std::io::Write;
        let lines = lines().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // Typed before the prompt: neither the lines already read nor what
        // waits in the console counts.
        while lines.try_recv().is_ok() {}
        // SAFETY: the process's own standard input handle.
        unsafe { FlushConsoleInputBuffer(GetStdHandle(STD_INPUT_HANDLE)) };
        let mut out = std::io::stdout();
        write!(out, "{prompt}")?;
        out.flush()?;
        loop {
            if interrupted() {
                return Ok(Answer::Interrupted);
            }
            let wait = match deadline {
                Some(deadline) => {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return Ok(Answer::TimedOut);
                    }
                    left.min(Duration::from_millis(200))
                }
                None => Duration::from_millis(200),
            };
            match lines.recv_timeout(wait) {
                Ok(Some(line)) => return Ok(Answer::Line(line.trim_end_matches(['\r', '\n']).to_owned())),
                // Ctrl-C ends a console read too; say which it was.
                Ok(None) | Err(RecvTimeoutError::Disconnected) => {
                    std::thread::sleep(Duration::from_millis(50));
                    return Ok(if interrupted() { Answer::Interrupted } else { Answer::Closed });
                }
                Err(RecvTimeoutError::Timeout) => {}
            }
        }
    }
}

/// The person's terminal: answers read with a deadline, and Ctrl-C caught
/// so it declines instead of leaving a computer waiting.
#[cfg(unix)]
mod terminal {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Instant;

    use anyhow::Result;

    static INTERRUPTED: AtomicBool = AtomicBool::new(false);

    pub fn is_terminal(fd: libc::c_int) -> bool {
        // SAFETY: isatty only inspects the descriptor.
        unsafe { libc::isatty(fd) == 1 }
    }

    pub fn interrupted() -> bool {
        INTERRUPTED.load(Ordering::Relaxed)
    }

    extern "C" fn on_signal(_: libc::c_int) {
        INTERRUPTED.store(true, Ordering::Relaxed);
    }

    /// Ctrl-C, a closed terminal or a stop request while `pair` runs.
    pub struct Interrupts;

    impl Interrupts {
        pub fn catch() -> Self {
            for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
                // SAFETY: the handler only stores to an atomic. No
                // SA_RESTART: a read waiting for an answer returns at once.
                unsafe {
                    let mut action: libc::sigaction = std::mem::zeroed();
                    action.sa_sigaction = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
                    libc::sigemptyset(&mut action.sa_mask);
                    action.sa_flags = 0;
                    libc::sigaction(signal, &action, std::ptr::null_mut());
                }
            }
            Self
        }
    }

    pub enum Answer {
        Line(String),
        /// End of input.
        Closed,
        TimedOut,
        Interrupted,
    }

    /// Print `prompt` and read one line, until `deadline`. Anything typed
    /// before the prompt is thrown away: only an answer to it counts.
    pub fn ask(prompt: &str, deadline: Option<Instant>) -> Result<Answer> {
        use std::io::Write;
        // SAFETY: tcflush discards input not yet read from the terminal.
        unsafe { libc::tcflush(0, libc::TCIFLUSH) };
        let mut out = std::io::stdout();
        write!(out, "{prompt}")?;
        out.flush()?;
        let mut line = Vec::new();
        loop {
            if interrupted() {
                return Ok(Answer::Interrupted);
            }
            let wait = match deadline {
                Some(deadline) => {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return Ok(Answer::TimedOut);
                    }
                    left.as_millis().min(200) as libc::c_int
                }
                None => 200,
            };
            let mut poll = libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 };
            // SAFETY: one pollfd, as counted.
            let ready = unsafe { libc::poll(&mut poll, 1, wait) };
            if ready < 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error.into());
            }
            if ready == 0 {
                continue;
            }
            let mut buffer = [0u8; 256];
            // SAFETY: reads at most the buffer's length into it.
            let read = unsafe { libc::read(0, buffer.as_mut_ptr().cast(), buffer.len()) };
            if read < 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error.into());
            }
            if read == 0 {
                return Ok(Answer::Closed);
            }
            line.extend_from_slice(&buffer[..read as usize]);
            if let Some(end) = line.iter().position(|byte| *byte == b'\n') {
                return Ok(Answer::Line(String::from_utf8_lossy(&line[..end]).into_owned()));
            }
            if line.len() > 4096 {
                return Ok(Answer::Line(String::new()));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_no_phone_can_reach_says_so_instead_of_showing_a_code() {
        let status = |addresses: &[&str], relay: &str| -> Status {
            serde_json::from_value(json!({
                "enabled": true, "hostKey": "ready", "machineId": "m", "listening": null, "phoneRoute": false, "computers": [], "error": null, "relayState": relay,
                "listen": { "choice": "loopback", "chosen": true, "addresses": addresses, "allowPublic": false, "askPublic": false, "refusedPublicAt": null },
            })).unwrap()
        };
        let why = unreachable_by_phone(&status(&["127.0.0.1:6768"], "signedOut"), "/home/dev/.terminalx/current/terminalx-serve").expect("says so");
        assert!(why.contains("listens to itself only") && why.contains("/home/dev/.terminalx/current/terminalx-serve login"), "{why}");
        assert!(unreachable_by_phone(&status(&[], "off"), "x").is_some());
        assert!(unreachable_by_phone(&status(&["127.0.0.1:6768"], "registered"), "x").is_none(), "through Relay");
        assert!(unreachable_by_phone(&status(&["127.0.0.1:6768", "192.168.1.20:6768"], "off"), "x").is_none(), "over its network");
        assert!(unreachable_by_phone(&Status { listen: None, ..status(&[], "off") }, "x").is_none(), "an older runtime does not say");
    }

    #[test]
    fn pairing_waits_for_a_headless_key_and_reports_an_unready_key_at_the_deadline() {
        let needed: Status = serde_json::from_value(json!({
            "enabled": true, "hostKey": "needed", "machineId": null, "listening": null,
            "phoneRoute": false, "computers": [], "error": null
        })).unwrap();
        let mut ready = needed.clone();
        ready.host_key = machine_wire::HostKeyState::Ready;
        ready.machine_id = Some("machine".into());
        ready.listening = Some("127.0.0.1:6768".into());
        let mut reads = 0;
        let result = wait_for_listener(needed.clone(), false, Instant::now() + Duration::from_secs(1), || {
            reads += 1;
            Ok(ready.clone())
        }, || {}).unwrap();
        assert_eq!(reads, 1);
        assert_eq!(result, ready);
        let error = wait_for_listener(needed, false, Instant::now(), || panic!("deadline must stop polling"), || {}).unwrap_err().to_string();
        assert!(error.contains("host key is not ready") && error.contains("Settings → Updates and devices → Machines and SSH"), "{error}");
    }

    #[test]
    fn only_yes_allows() {
        for yes in ["y", "Y", " y\n"] {
            assert!(allows(yes), "{yes:?}");
        }
        for no in ["", "n", "N", "no", "yes", "yy", "ok", "y please", "\u{1b}y"] {
            assert!(!allows(no), "{no:?}");
        }
    }

    #[test]
    fn the_phone_qr_is_square_with_its_quiet_zone_and_resets_colour() {
        let link = "terminalx://pair?code=".to_string() + &"A".repeat(400) + "&name=Build%20server";
        let drawn = qr(&link).unwrap();
        let side = qrcode::QrCode::with_error_correction_level(link.as_bytes(), qrcode::EcLevel::L).unwrap().width() + 4;
        let rows: Vec<&str> = drawn.lines().collect();
        assert_eq!(rows.len(), side.div_ceil(2), "two modules a row");
        assert!(rows.iter().all(|row| row.matches('▀').count() == side && row.ends_with("\x1b[0m")), "every row is the full width and resets the colour");
        assert!(rows[0].starts_with("\x1b[38;5;231m\x1b[48;5;231m▀"), "the quiet zone is light");
    }

    #[test]
    fn the_clock_rounds_up_and_never_goes_below_zero() {
        assert_eq!(clock(300_000), "5:00");
        assert_eq!(clock(299_001), "5:00");
        assert_eq!(clock(299_000), "4:59");
        assert_eq!(clock(61_000), "1:01");
        assert_eq!(clock(1), "0:01");
        assert_eq!(clock(-5), "0:00");
    }

    #[test]
    fn the_header_follows_the_design_with_the_machine_id() {
        use base64::Engine as _;
        let keypair = crate::relay_e2ee::HostKeypair::from_secret([7; 32]);
        let code = MachineCode::new(
            crate::relay_e2ee::random_token(),
            base64::engine::general_purpose::STANDARD.encode(keypair.public()),
            crate::machine_wire::MachineIdentity {
                machine_id: keypair.host_id(),
                name: "dev-server\u{1b}[2J".into(),
                os: crate::machine_wire::MachineOs { family: "linux".into(), version: Some("6.8".into()) },
                version: "0.2.33".into(),
            },
            vec!["ws://192.168.1.20:6768/machine/1".into()],
            1,
        );
        let printed = header(&code, &keypair.host_id());
        let lines: Vec<&str> = printed.lines().collect();
        assert_eq!(lines[0], format!("TerminalX 0.2.33 · Linux {}", std::env::consts::ARCH));
        assert_eq!(lines[1], "Name        dev-server[2J", "no escape reaches the terminal");
        assert_eq!(lines[2], format!("Machine ID  {}", keypair.host_id()));
        assert_eq!(os_label("macos"), "macOS");
    }

    #[test]
    fn without_a_terminal_it_refuses_before_reaching_any_runtime() {
        // Under `cargo test` neither input nor output is a terminal in CI;
        // where they are, the refusal is the serve test's to show.
        if terminal::is_terminal(0) && terminal::is_terminal(1) {
            return;
        }
        let data = tempfile::tempdir().unwrap();
        assert_eq!(run(&["--data-dir".into(), data.path().display().to_string()]), 2);
        assert!(!data.path().join("settings.json").exists(), "nothing was turned on");
    }

    #[test]
    fn parse_mode_recognizes_ssh_accept_and_phone_json_flags() {
        let args = |list: &[&str]| list.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
        assert_eq!(parse_mode(&args(&[])), PairMode::Interactive { phone: false });
        assert_eq!(parse_mode(&args(&["--phone"])), PairMode::Interactive { phone: true });
        assert_eq!(parse_mode(&args(&["--ssh-accept"])), PairMode::SshAccept);
        assert_eq!(parse_mode(&args(&["--phone", "--json"])), PairMode::PhoneJson);
        assert_eq!(parse_mode(&args(&["--json", "--phone"])), PairMode::PhoneJson);
        assert_eq!(parse_mode(&args(&["--help"])), PairMode::Help);
        for wrong in [&["--json"][..], &["--ssh-accept", "--phone"], &["--ssh-accept", "--json"], &["--unknown"]] {
            assert_eq!(parse_mode(&args(wrong)), PairMode::Usage, "{wrong:?}");
        }
    }

    #[test]
    fn ssh_accept_request_validates_32_byte_base64_public_key() {
        let valid_key = STANDARD.encode([9u8; 32]);
        let parsed = parse_ssh_accept_request(&format!(r#"{{"clientPublicKeyB64":"{valid_key}"}}"#)).unwrap();
        assert_eq!(parsed.as_str(), valid_key);

        assert!(parse_ssh_accept_request("").is_err());
        assert!(parse_ssh_accept_request("{}").is_err());
        assert!(parse_ssh_accept_request(r#"{"clientPublicKeyB64":"not-base64!!!"}"#).is_err());
        assert!(parse_ssh_accept_request(&format!(r#"{{"clientPublicKeyB64":"{}"}}"#, STANDARD.encode([1u8; 16]))).is_err());
    }

    #[test]
    fn ssh_accept_approves_only_matching_fingerprint_and_rejects_hijack() {
        let keypair = crate::relay_e2ee::HostKeypair::from_secret([11; 32]);
        let client_pub = STANDARD.encode([22u8; 32]);
        let attacker_pub = STANDARD.encode([33u8; 32]);
        let token = crate::relay_e2ee::random_token();
        let code = MachineCode::new(
            token.clone(),
            STANDARD.encode(keypair.public()),
            crate::machine_wire::MachineIdentity {
                machine_id: keypair.host_id(),
                name: "vm-box".into(),
                os: crate::machine_wire::MachineOs { family: "linux".into(), version: None },
                version: "0.2.52".into(),
            },
            vec!["ws://127.0.0.1:6768/machine/1".into()],
            9_999_999_999_999,
        );
        let expected_fp = compute_expected_fingerprint(&code, &client_pub).unwrap();
        let attacker_fp = compute_expected_fingerprint(&code, &attacker_pub).unwrap();
        assert_ne!(expected_fp, attacker_fp);

        let status_with_pending = |fp: &str| -> Status {
            serde_json::from_value(json!({
                "enabled": true,
                "hostKey": "ready",
                "machineId": keypair.host_id(),
                "listening": "127.0.0.1:6768",
                "phoneRoute": false,
                "computers": [],
                "error": null,
                "code": { "expiresAt": 9_999_999_999_999i64 },
                "pending": {
                    "requestId": "req-1",
                    "label": "MacBook",
                    "platform": "macos",
                    "fingerprint": fp,
                    "transport": "direct",
                    "requestedAt": 1,
                    "expiresAt": 9_999_999_999_999i64
                }
            }))
            .unwrap()
        };

        let approved = await_ssh_pending(
            &expected_fp,
            9_999_999_999_999,
            Instant::now() + Duration::from_secs(5),
            || false,
            || Ok(status_with_pending(&expected_fp)),
            || 10,
            || {},
        )
        .unwrap();
        assert_eq!(approved, SshPendingDecision::Approve("req-1".into()));

        let hijacked = await_ssh_pending(
            &expected_fp,
            9_999_999_999_999,
            Instant::now() + Duration::from_secs(5),
            || false,
            || Ok(status_with_pending(&attacker_fp)),
            || 10,
            || {},
        )
        .unwrap();
        assert_eq!(hijacked, SshPendingDecision::Mismatch("req-1".into()));
    }

    #[test]
    fn extract_phone_code_reads_query_param_from_pairing_link() {
        assert_eq!(extract_phone_code("terminalx://pair?code=abc_123-XYZ&name=Build%20server"), "abc_123-XYZ");
        assert_eq!(extract_phone_code("terminalx://pair?name=OnlyName"), "");
    }
}
