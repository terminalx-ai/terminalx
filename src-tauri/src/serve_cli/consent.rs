//! Only a person may let another computer operate this machine
//! (docs/MACHINES.md, "Pairing through the account", "Who may answer"). An
//! agent on the machine has a shell and could run `terminalx-serve pair`
//! itself, so the runtime refuses to make a pairing code or approve a
//! computer for any process it started, or one whose controlling terminal is
//! one of its terminals.
//!
//! The control socket hands a request to the runtime without its connection,
//! so the runtime learns who asks another way, from the kernel: the caller
//! binds a private socket in the runtime's `run` directory (a [`Witness`])
//! and names it, with a secret nonce, in the request's `consent` parameter.
//! The runtime connects to that socket, reads the listening process's pid as
//! the kernel records it (`LOCAL_PEERPID` on macOS, `SO_PEERCRED` on Linux),
//! and sends the request's nonce; the witness answers `ok` only to its own
//! nonce, once. The witness never tells anyone the nonce, so a process that
//! connects to another's witness learns nothing, and a request that names
//! another process's witness cannot answer its challenge. The window's client
//! ([`crate::local_runtime::client`]) and `terminalx-serve pair` both send
//! one; the window is not the runtime's descendant, so it keeps working.
//!
//! A process that detaches itself from the runtime (double fork and
//! `setsid`) is no longer its descendant, and has no terminal. A headless
//! runtime, which has no window, therefore also refuses a caller with no
//! controlling terminal: there, only `pair` in a person's terminal answers.
//!
//! The window has no terminal either, so on a runtime the desktop launched
//! the window proves it is the window (PRO-369). The desktop keeps a
//! signing key in its Keychain and gives the runtime its public key at
//! launch. A caller with no terminal must sign its witness socket and nonce.
//! The pairing host key and its adoption over IPC cannot change this trust.
//!
//! What no check here can tell from a person: a process of the same user that
//! detaches and opens a new pseudo-terminal of its own to run `pair` in. A
//! desktop runtime without a pinned consent key cannot identify its window, so
//! guarded pairing actions are unavailable there, including when macOS app
//! identification fails.
//!
//! The key is pinned only in the environment of a runtime the window itself
//! launches, and a handover execs the newer runtime in the same environment,
//! so a runtime first launched without the window's key (by a build before
//! PRO-369, before the key was saved, or by another build) keeps none for
//! good. The window repairs that by launching a fresh runtime
//! (`local_runtime::window_consent`, PRO-486); nothing pins a key over IPC.

use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use ring::signature::{self, Ed25519KeyPair};
#[cfg(any(test, all(feature = "desktop", target_os = "macos")))]
use ring::signature::KeyPair as _;
use serde_json::{json, Value};

use crate::control::ControlError;
use crate::machine_wire;

/// The parameter a guarded request names its witness in. The runtime takes
/// it out before the machine host reads the rest.
pub const PARAM: &str = "consent";

/// The runtime IPC commands only a person may send.
/// Letting a disconnected computer back is an approval too (PRO-357).
/// A phone's code and its Allow are a person's to give too (PRO-359).
pub const GUARDED: [&str; 5] = [machine_wire::CREATE_CODE, machine_wire::APPROVE, machine_wire::LET_BACK, machine_wire::PHONE_CODE, machine_wire::PHONE_APPROVE];

/// How long the runtime waits for a witness to answer.
const ANSWER_WITHIN: Duration = Duration::from_secs(5);

/// The longest nonce line a witness may answer with.
const MAX_NONCE: u64 = 256;

/// Whether `command` needs a person's consent.
pub fn guards(command: &str) -> bool {
    GUARDED.contains(&command)
}

/// The bots operations of `runtime.session.bots` that give a bot more than
/// it has (PRO-468): only the window, a person, sends them. An `update` is
/// witnessed always; the runtime asks for the proof only when it gives the
/// bot more (`bots::enforce::needs_person`), or turns its memory back on.
/// The owner's writes to a bot's role and memory (PRO-470) are a person's
/// too: what a bot is told comes from them. Starting a suggestion (PRO-477)
/// gives the bot work as the owner's message. A chat-app link code (PRO-481)
/// lets the chat that sends it give the bot work.
pub const BOTS_COMMAND: &str = "runtime.session.bots";
pub const GUARDED_BOTS: [&str; 23] = ["resume", "resumeAll", "dismissResume", "create", "delete", "update", "roleWrite", "roleRestore", "memoryUndo", "memoryAdd", "memoryForget", "dutySave", "dutySwitch", "dutyDelete", "dutyDuplicate", "dutyRun", "dutyTryCheck", "quietHours", "itemHand", "briefWrite", "suggestionStart", "chatAppLink", "chatAppUnlink"];

/// The field of a bots request where the window says an `update` gives the
/// bot nothing more (less access, the same reporting line), so it sends no
/// proof. The runtime judges that again itself (`bots::update_as`).
pub const GIVES_MORE: &str = "givesMore";

/// A window registering itself proves it is the window (PRO-489): the
/// runtime recognises the registrant's process as the window, the only one
/// that may then change sessions and terminals through the runtime directly
/// while Bots is on (`control::refuse_bot_runtime_call`).
pub const WINDOW_REGISTER: &str = "runtime.window.register";

/// The fields of an `update` that can give a bot more (`bots::gives_more`).
pub const UPDATE_GIVES: [&str; 9] = ["access", "reportsTo", "worksIn", "whoCanAsk", "harness", "model", "effort", "name", "runsOn"];

/// Whether this request needs a person's consent: a guarded command, the
/// window's registration, or a guarded bots operation; an `update` only when
/// it sets a field that can give more ([`UPDATE_GIVES`]), and the window did
/// not find it gives nothing more.
pub fn guards_request(command: &str, params: &Value) -> bool {
    if guards(command) || command == WINDOW_REGISTER {
        return true;
    }
    if command != BOTS_COMMAND {
        return false;
    }
    match params["operation"].as_str() {
        Some("update") => {
            let patch = &params["params"]["patch"];
            // `effort: null` is a change too: back to the agent's default.
            let widens = UPDATE_GIVES.iter().any(|field| patch.get(field).is_some_and(|value| !value.is_null() || *field == "effort"));
            // Memory turned back on: a conversation is given notes again.
            let memory_on = patch.get("memoryOff").and_then(Value::as_bool) == Some(false);
            memory_on || (widens && params[GIVES_MORE].as_bool() != Some(false))
        }
        // Switching a duty off gives its bot nothing (PRO-471).
        Some("dutySwitch") => params["params"]["on"].as_bool() != Some(false),
        // A chosen answer may approve a bot's run (PRO-476): witnessed always, as the runtime judges whether it
        // does under the item list's lock (`bots::items::answer_as`). Typed words never approve.
        Some("itemAnswer") => !params["params"]["answer"].is_null(),
        // "Also sends to" (PRO-481): choosing a chat app sends the owner's home chat there; choosing none gives nothing.
        Some("chatAppAlsoSends") => crate::bots::chat_apps::also_sends_adds(&params["params"]),
        Some(operation) => GUARDED_BOTS.contains(&operation),
        None => false,
    }
}

/// Why a process that asks may not: it is this runtime, descends from it, or
/// sits in one of its terminals. `None` lets it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The runtime itself.
    Runtime,
    /// A process the runtime started: an agent, a shell in one of its
    /// terminals, or anything they started.
    Descendant,
    /// A process whose controlling terminal is one of the runtime's
    /// terminals, or whose session one of them leads.
    RuntimeTerminal,
    /// A process with no controlling terminal, asking a runtime with no
    /// window: on a headless server a person answers only in a terminal.
    NoTerminal,
    /// A process with no controlling terminal that did not prove it is the
    /// window, asking a runtime the desktop launched.
    NotWindow,
    /// A desktop runtime cannot establish window provenance.
    UnsupportedDesktop,
    /// A registration as the window that did not prove it with the
    /// window's key, whatever terminal it has ([`verify_window_for`]).
    Unproven,
    /// A registration as the window proved with a key other than the one
    /// this runtime pinned: one the window's Keychain holds now, replaced
    /// while this runtime lived on. Only a restart pins it (PRO-507).
    OtherKey,
}

impl Refusal {
    pub(crate) fn says(self) -> &'static str {
        match self {
            Self::Runtime => "the runtime itself asked",
            Self::Descendant => "it was asked by a process this runtime started (an agent, or a terminal it runs)",
            Self::RuntimeTerminal => "it was asked from a terminal this runtime runs",
            Self::NoTerminal => "it was asked by a process with no terminal, on a server with no window",
            Self::NotWindow => "it was asked by a process with no terminal that is not the TerminalX window",
            Self::UnsupportedDesktop => "this desktop cannot verify its window's identity; pairing is unavailable",
            Self::Unproven => "it did not prove with the window's key that it is the TerminalX window",
            Self::OtherKey => "it proved it with a key other than the one this runtime was started with",
        }
    }
}

/// Whether `peer` may create a code or approve a computer for the runtime
/// whose pid is `runtime`. `ptys` are the runtime's terminals, as
/// [`runtime_terminals`] finds them.
pub fn judge(peer: libc::pid_t, runtime: libc::pid_t, ptys: &HashSet<Device>) -> Option<Refusal> {
    if peer == runtime {
        return Some(Refusal::Runtime);
    }
    if descends_from(peer, runtime) {
        return Some(Refusal::Descendant);
    }
    if let Some(session) = session_of(peer) {
        // A shell the runtime opened leads its own session; whatever runs in
        // that terminal stays in the session after it detaches from the
        // shell, until it calls `setsid`.
        if session == runtime || (session != peer && descends_from(session, runtime)) {
            return Some(Refusal::RuntimeTerminal);
        }
    }
    if controlling_terminal(peer).is_some_and(|tty| ptys.contains(&tty)) {
        return Some(Refusal::RuntimeTerminal);
    }
    None
}

/// Who the runtime may let through with no controlling terminal.
pub enum Window {
    /// None: a runtime with no window (`TERMINALX_LOCAL_DESKTOP` unset).
    Headless,
    /// The public key pinned by the desktop when it launched this runtime.
    Keyed([u8; 32]),
    /// A desktop launch without a pinned consent key.
    Unrecognisable,
}

impl Window {
    /// Whether this window can prove it is the window: its key is pinned.
    pub fn keyed(&self) -> bool {
        matches!(self, Self::Keyed(_))
    }

    /// Whether the desktop launched this runtime without pinning its key:
    /// on a Mac, one that could not read Keychain then (PRO-489). A Linux
    /// desktop pins none, ever (`launch.rs`), so it is not said there.
    pub fn unpinned(&self) -> bool {
        cfg!(target_os = "macos") && matches!(self, Self::Unrecognisable)
    }
}

pub(crate) const WINDOW_PUBLIC_KEY_ENV: &str = "TERMINALX_LOCAL_WINDOW_CONSENT_KEY";

impl Window {
    pub fn current() -> Self {
        #[cfg(test)]
        if !WINDOW_FROM_ENVIRONMENT.load(Ordering::SeqCst) {
            return Self::Headless;
        }
        if headless() {
            return Self::Headless;
        }
        Self::desktop(std::env::var(WINDOW_PUBLIC_KEY_ENV).ok().as_deref())
    }

    fn desktop(encoded_key: Option<&str>) -> Self {
        let key = encoded_key
            .and_then(|encoded| STANDARD.decode(encoded).ok())
            .and_then(|bytes| bytes.try_into().ok());
        key.map_or(Self::Unrecognisable, Self::Keyed)
    }

    fn proven(&self, proof: Option<&str>, socket: &Path, nonce: &str) -> bool {
        let (Self::Keyed(public), Some(proof)) = (self, proof) else { return false };
        let Ok(signature) = STANDARD.decode(proof) else { return false };
        signature::UnparsedPublicKey::new(&signature::ED25519, public)
            .verify(&window_message(socket, nonce), &signature)
            .is_ok()
    }
}

/// Whether a caller with a terminal (`has_terminal`) or none may ask a
/// runtime whose window is `window`; `proven` says the caller proved it is
/// the window, and `under_sshd` says the kernel parent chain reaches a real
/// `sshd` / `sshd-session` daemon (allowing non-interactive `ssh -T` pairing
/// on a headless server without weakening detached-agent protection).
pub fn terminal_rule(window: &Window, has_terminal: bool, proven: bool, under_sshd: bool) -> Option<Refusal> {
    if matches!(window, Window::Unrecognisable) {
        return Some(Refusal::UnsupportedDesktop);
    }
    if has_terminal {
        return None;
    }
    match window {
        Window::Headless => (!under_sshd).then_some(Refusal::NoTerminal),
        Window::Keyed(_) => (!proven).then_some(Refusal::NotWindow),
        Window::Unrecognisable => Some(Refusal::UnsupportedDesktop),
    }
}

/// Whether a test process reads its window from its environment, as a
/// runtime does (PRO-574). No desktop launched a test's runtime, so it has no
/// window unless the test pins one (`control`'s `TEST_WINDOW_KEY`) or started
/// this process as a desktop launch would ([`read_window_from_environment`]).
/// Otherwise `TERMINALX_LOCAL_DESKTOP` and the window's key are whatever the
/// shell running `cargo test` has: a TerminalX pane has its own runtime's, so
/// a bot's process was refused there as the window's write, not as a bot's.
#[cfg(test)]
static WINDOW_FROM_ENVIRONMENT: AtomicBool = AtomicBool::new(false);

/// In a process a test launched as a desktop launches a runtime, with
/// `TERMINALX_LOCAL_DESKTOP` and the window's key set: read the window from
/// them ([`WINDOW_FROM_ENVIRONMENT`]). Only the Mac desktop's
/// `machine_host::window_consent_tests` start one.
#[cfg(all(test, feature = "desktop", target_os = "macos"))]
pub(crate) fn read_window_from_environment() {
    WINDOW_FROM_ENVIRONMENT.store(true, Ordering::SeqCst);
}

/// Whether this runtime has no window: one the desktop started says so in
/// `TERMINALX_LOCAL_DESKTOP`.
fn headless() -> bool {
    std::env::var("TERMINALX_LOCAL_DESKTOP").as_deref() != Ok("1")
}

/// The field of the `consent` parameter that carries the window's proof.
const WINDOW_FIELD: &str = "window";

fn window_message(socket: &Path, nonce: &str) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    [
        b"terminalx consent window v2\0",
        socket.as_os_str().as_bytes(),
        b"\0",
        nonce.as_bytes(),
    ].concat()
}

/// The public key a runtime launch pins: while a relaunch waits for its
/// fresh runtime, the one it provisioned (`provision_launch_key`), so every
/// launch it waits for pins it, however Keychain answers by then; otherwise
/// the window's key, read or created now.
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(crate) fn launch_public_key() -> Result<Option<String>> {
    if let Some(key) = PROVISIONED.lock().unwrap().clone() {
        return Ok(Some(key));
    }
    read_launch_key()
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
fn read_launch_key() -> Result<Option<String>> {
    let Some(load) = WINDOW_KEY.get() else { return Ok(None) };
    let key = load(true)?;
    let public = STANDARD.encode(key.public_key());
    // The key a launch pins is the one the window's writes prove with from now on, created now or not.
    *CACHED_KEY.lock().unwrap_or_else(|error| error.into_inner()) = Some(Held { key: Arc::new(HeldKey::new(key)), read: Instant::now() });
    Ok(Some(public))
}

/// A key read or saved before stopping a runtime so that the launch that
/// replaces it pins it (PRO-486): that launch does not depend on reading
/// Keychain again. Kept until the relaunch ends ([`forget_launch_key`]).
#[cfg(all(feature = "desktop", target_os = "macos"))]
static PROVISIONED: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// Read the window's key, or create and save it, for the next runtime
/// launch to pin as it is.
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(crate) fn provision_launch_key() -> Result<Option<String>> {
    let key = read_launch_key()?;
    *PROVISIONED.lock().unwrap() = key.clone();
    Ok(key)
}

/// The relaunch is over, whether a launch followed or not: a later launch
/// reads Keychain again (PRO-489).
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(crate) fn forget_launch_key() {
    PROVISIONED.lock().unwrap().take();
    // The window's own copy goes with it: its next write reads Keychain again.
    CACHED_KEY.lock().unwrap_or_else(|error| error.into_inner()).take();
}

/// How long the window's key is held in memory after it was read from
/// Keychain (PRO-512). A burst of guarded writes reads Keychain once; a
/// Keychain item deleted, replaced or locked while the app runs stops
/// proving the window within this long, not at the next launch.
const KEY_HELD_FOR: Duration = Duration::from_secs(60);

/// The window's key in memory, wiped when the last holder lets go of it
/// (PRO-512): `ring` keeps a key pair as plain bytes and does not clear them.
pub struct HeldKey(std::mem::ManuallyDrop<Ed25519KeyPair>);

// `wipe` is sound only while the key pair is plain bytes with nothing on the
// heap: the scalar, the prefix and the public key, 32 bytes each (ring 0.17).
// A `ring` that keeps it another way stops the build here.
const _: () = assert!(std::mem::size_of::<Ed25519KeyPair>() == 96 && !std::mem::needs_drop::<Ed25519KeyPair>());

impl HeldKey {
    fn new(key: Ed25519KeyPair) -> Self {
        Self(std::mem::ManuallyDrop::new(key))
    }

    /// Overwrite the key with zeros. It must not be used after.
    fn wipe(&mut self) {
        // SAFETY: the key pair is plain bytes (asserted above), the pointer
        // is to this value, and nothing reads it again: `wipe` is called
        // from `drop` only, and `ManuallyDrop` runs no destructor on what is left.
        unsafe { zeroize::zeroize_flat_type(&mut *self.0 as *mut Ed25519KeyPair) }
    }
}

impl std::ops::Deref for HeldKey {
    type Target = Ed25519KeyPair;

    fn deref(&self) -> &Ed25519KeyPair {
        &self.0
    }
}

impl Drop for HeldKey {
    fn drop(&mut self) {
        self.wipe();
    }
}

/// The window's key and when it was read from Keychain.
struct Held {
    key: Arc<HeldKey>,
    read: Instant,
}

/// The window's key as this process last read it from Keychain, kept in
/// memory only and for [`KEY_HELD_FOR`] at most, so a burst of guarded
/// writes does not read Keychain each time. Never written anywhere;
/// forgotten wherever the launch key is ([`forget_launch_key`]), and wiped
/// once no request signs with it.
static CACHED_KEY: std::sync::Mutex<Option<Held>> = std::sync::Mutex::new(None);

/// The window's key at `now`: the one held in `cache` if it was read within
/// [`KEY_HELD_FOR`], or read through `provider` (never created) and then
/// held. One held longer is forgotten first, so Keychain as it is now
/// decides: an item deleted, replaced or locked since stops the old key
/// signing. A read that fails is not held: the next write reads again.
/// `None` without a provider.
fn window_key_in(provider: Option<&WindowKey>, cache: &std::sync::Mutex<Option<Held>>, now: Instant) -> Result<Option<Arc<HeldKey>>> {
    let Some(provider) = provider else { return Ok(None) };
    // Held across the read, so two writes at once ask Keychain once.
    let mut held = cache.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(known) = held.as_ref() {
        if now.saturating_duration_since(known.read) < KEY_HELD_FOR {
            return Ok(Some(known.key.clone()));
        }
    }
    // Forgotten before the read: one that fails leaves no key behind.
    held.take();
    let key = Arc::new(HeldKey::new(provider(false)?));
    *held = Some(Held { key: key.clone(), read: now });
    Ok(Some(key))
}

/// What to do when the window cannot prove itself, for a refusal the runtime
/// gives any caller (`control::window_only`).
pub(crate) const KEYCHAIN_DENIED_SHORT: &str = "unlock your login Keychain and allow TerminalX access if asked.";

/// The window's consent key is in a Keychain it cannot read or write.
pub(crate) const KEYCHAIN_DENIED: &str = "TerminalX couldn’t access the window consent key in Keychain. Unlock your login Keychain, allow TerminalX access if prompted, then try again.";

/// This window's consent key is not in its Keychain: a runtime launch saves
/// one, so the runtime attached was not launched by this window with it.
#[derive(Debug)]
pub struct WindowKeyMissing;

impl std::fmt::Display for WindowKeyMissing {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("The window consent key is missing from Keychain. In TerminalX, open Settings → Updates and devices → Machines and SSH and choose Create pairing code: TerminalX restarts its runtime so it can verify the window, or offers Restart runtime there.")
    }
}

impl std::error::Error for WindowKeyMissing {}

/// Loads the window's signing key. Only runtime launch may request creation.
pub type WindowKey = Box<dyn Fn(bool) -> Result<Ed25519KeyPair> + Send + Sync>;

static WINDOW_KEY: std::sync::OnceLock<WindowKey> = std::sync::OnceLock::new();

/// Make every guarded request this process sends prove it is the window.
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub fn speak_as_window(key: WindowKey) {
    if WINDOW_KEY.set(key).is_err() {
        log::warn!("the window's consent key was installed twice");
    }
}

/// The caller's side: a private socket in the runtime's `run` directory that
/// answers `ok` to the first connection that sends this request's nonce, and
/// nothing to any other, until dropped.
pub struct Witness {
    path: PathBuf,
    nonce: zeroize::Zeroizing<String>,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Witness {
    /// Listen in `run`, the runtime's private directory.
    pub fn open(run: &Path) -> Result<Self> {
        use std::os::unix::fs::PermissionsExt;
        // As short as the runtime's own `hooks-<pid>.sock`, which the data
        // directory is checked to have room for.
        let name = format!("cw-{}.sock", &uuid::Uuid::new_v4().simple().to_string()[..10]);
        let path = run.join(name);
        let listener = UnixListener::bind(&path).with_context(|| format!("listen on {}", path.display()))?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        listener.set_nonblocking(true)?;
        let nonce = zeroize::Zeroizing::new(crate::relay_e2ee::random_token());
        let stop = Arc::new(AtomicBool::new(false));
        let expected = Arc::new(zeroize::Zeroizing::new(nonce.as_str().to_owned()));
        let stopping = stop.clone();
        let thread = std::thread::Builder::new().name("consent-witness".into()).spawn(move || {
            while !stopping.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        // Each on its own thread: a connection that sends
                        // nothing must not keep the runtime's waiting.
                        let (expected, answered) = (expected.clone(), stopping.clone());
                        let _ = std::thread::Builder::new().name("consent-challenge".into()).spawn(move || {
                            if challenge(stream, &expected) {
                                answered.store(true, Ordering::Relaxed);
                            }
                        });
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(10)),
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => std::thread::sleep(Duration::from_millis(50)),
                }
            }
        })?;
        Ok(Self { path, nonce, stop, thread: Some(thread) })
    }

    /// Whether the runtime has asked, and been answered.
    pub fn answered(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }

    /// The request's `consent` parameter.
    pub fn param(&self) -> Value {
        json!({ "socket": self.path, "nonce": self.nonce.as_str() })
    }
}

impl Drop for Witness {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Answer one challenge on `stream`: `ok` if it sends `expected`, nothing
/// otherwise. Whether it did.
fn challenge(mut stream: UnixStream, expected: &str) -> bool {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(ANSWER_WITHIN));
    let _ = stream.set_write_timeout(Some(ANSWER_WITHIN));
    let Ok(reader) = stream.try_clone() else { return false };
    let mut line = zeroize::Zeroizing::new(String::new());
    if BufReader::new(reader).take(MAX_NONCE).read_line(&mut line).is_err() {
        return false;
    }
    let sent = line.trim_end_matches('\n');
    if !bool::from(subtle::ConstantTimeEq::ct_eq(sent.as_bytes(), expected.as_bytes())) {
        return false;
    }
    stream.write_all(b"ok\n").is_ok()
}

/// `params` with a witness's `consent` parameter added, for a command that
/// needs one; `None` for one that does not. In the window's process the
/// parameter carries the window's proof too ([`speak_as_window`]).
pub fn witness_for(command: &str, run: &Path, params: &mut Value) -> Result<Option<Witness>> {
    if !guards_request(command, params) {
        return Ok(None);
    }
    // Fail locally if this window cannot read its key; read once, then held in memory.
    let key = window_key_in(WINDOW_KEY.get(), &CACHED_KEY, Instant::now())?;
    witness_proving(command, run, params, key.as_deref().map(|key| &**key))
}

#[cfg(test)]
fn witness_with_window_key(
    command: &str,
    run: &Path,
    params: &mut Value,
    provider: Option<&WindowKey>,
) -> Result<Option<Witness>> {
    if !guards_request(command, params) {
        return Ok(None);
    }
    // Fail locally if this window cannot read its key. A caller without a
    // provider still sends an ordinary witness for the runtime to judge.
    let key = provider.map(|key| key(false)).transpose()?;
    witness_proving(command, run, params, key.as_ref())
}

fn witness_proving(command: &str, run: &Path, params: &mut Value, key: Option<&Ed25519KeyPair>) -> Result<Option<Witness>> {
    if !guards_request(command, params) {
        return Ok(None);
    }
    let witness = Witness::open(run)?;
    let mut consent = witness.param();
    if let Some(key) = key {
        consent[WINDOW_FIELD] = json!(sign_witness(key, &witness.path, &witness.nonce));
    }
    let object = params.as_object_mut().context("the request's parameters must be an object")?;
    object.insert(PARAM.into(), consent);
    Ok(Some(witness))
}

/// A window keyed with `seed`, and a witness for `command` signed with it
/// (or with none), as the window's client sends one: for other modules' tests.
#[cfg(test)]
pub(crate) fn window_for_test(seed: &[u8; 32]) -> Window {
    Window::Keyed(Ed25519KeyPair::from_seed_unchecked(seed).unwrap().public_key().as_ref().try_into().unwrap())
}

#[cfg(test)]
pub(crate) fn witness_for_test(command: &str, run: &Path, params: &mut Value, seed: Option<&[u8; 32]>) -> Result<Option<Witness>> {
    let key = seed.map(|seed| Ed25519KeyPair::from_seed_unchecked(seed).unwrap());
    witness_proving(command, run, params, key.as_ref())
}

fn sign_witness(key: &Ed25519KeyPair, socket: &Path, nonce: &str) -> String {
    STANDARD.encode(key.sign(&window_message(socket, nonce)))
}

fn refused(message: impl Into<String>) -> ControlError {
    ControlError::new(
        "person_required",
        message,
        Some("Only a person may let another computer operate this machine: in Settings → Updates and devices → Machines and SSH, or with `terminalx-serve pair` in a terminal of their own.".into()),
    )
}

/// The runtime's side, for a guarded command: take the `consent` parameter
/// out of `params`, ask its witness, and refuse unless a person may have sent
/// it. `run` is the runtime's private directory.
pub fn verify(run: &Path, params: &mut Value) -> Result<(), ControlError> {
    verify_for(run, params, &Window::current())
}

/// [`verify`], for a runtime whose window is `window`.
pub fn verify_for(run: &Path, params: &mut Value, window: &Window) -> Result<(), ControlError> {
    verify_peer_for(run, params, window).map(drop)
}

/// [`verify_for`], answering the process that proved it: the witness's, as
/// the kernel says, for the caller to bind to the connection that asked.
pub fn verify_peer_for(run: &Path, params: &mut Value, window: &Window) -> Result<libc::pid_t, ControlError> {
    verify_peer(run, params, window, false)
}

/// The window's registration ([`WINDOW_REGISTER`]) on a runtime whose
/// window's key is pinned: proved with that key whatever the registrant's
/// terminal (PRO-489). A person's terminal may pair, but no process is
/// taken for the window on a terminal alone: one that holds the control
/// token and opens a pseudo-terminal of its own outside the runtime's tree
/// would otherwise be, and then pass every guard the window passes.
/// Answers the process that proved it, as [`verify_peer_for`] does.
pub fn verify_window_for(run: &Path, params: &mut Value, window: &Window) -> Result<libc::pid_t, ControlError> {
    verify_peer(run, params, window, true)
}

fn verify_peer(run: &Path, params: &mut Value, window: &Window, registering: bool) -> Result<libc::pid_t, ControlError> {
    let consent = params
        .as_object_mut()
        .and_then(|object| object.remove(PARAM))
        .ok_or_else(|| refused("This request does not say who sent it, so it is refused. Update TerminalX on both ends."))?;
    let socket = consent["socket"].as_str().map(PathBuf::from).ok_or_else(|| ControlError::invalid("consent.socket is required"))?;
    let nonce = consent["nonce"].as_str().filter(|nonce| !nonce.is_empty()).ok_or_else(|| ControlError::invalid("consent.nonce is required"))?;
    let peer = witness_pid(run, &socket, nonce).map_err(|error| refused(format!("Could not tell who sent this request ({error:#}), so it is refused.")))?;
    // SAFETY: getpid has no preconditions.
    let runtime = unsafe { libc::getpid() };
    let refusal = judge(peer, runtime, &runtime_terminals(runtime)).or_else(|| {
        let proven = window.proven(consent[WINDOW_FIELD].as_str(), &socket, nonce);
        if registering {
            if window.keyed() && !proven && consent[WINDOW_FIELD].is_string() {
                return Some(Refusal::OtherKey);
            }
            return (!(window.keyed() && proven)).then_some(Refusal::Unproven);
        }
        let has_terminal = controlling_terminal(peer).is_some();
        let under_sshd = matches!(window, Window::Headless) && !has_terminal && has_sshd_ancestor(peer);
        terminal_rule(window, has_terminal, proven, under_sshd)
    });
    if let Some(refusal) = refusal {
        log::warn!("refused a request that needs a person or the window from process {peer}: {}", refusal.says());
        if refusal == Refusal::UnsupportedDesktop {
            return Err(ControlError::new("pairing_unavailable", refusal.says(), Some("In TerminalX on a supported desktop, open Settings → Updates and devices → Machines and SSH and choose Create pairing code: TerminalX restarts its runtime so it can verify the window, or offers Restart runtime there. On a headless server, use `terminalx-serve pair` in your own terminal.".into())));
        }
        if registering {
            return Err(refused(format!("Only the TerminalX window registers as the window, and {}.", refusal.says())));
        }
        return Err(refused(format!("Only a person may do this, and {}.", refusal.says())));
    }
    Ok(peer)
}

/// The pid of the process listening on `socket`, a private socket in `run`
/// that confirms `nonce` is its request's.
fn witness_pid(run: &Path, socket: &Path, nonce: &str) -> Result<libc::pid_t> {
    private_socket(run, socket)?;
    let mut stream = UnixStream::connect(socket).context("the witness does not answer")?;
    let pid = peer_pid(&stream)?;
    stream.set_read_timeout(Some(ANSWER_WITHIN))?;
    stream.set_write_timeout(Some(ANSWER_WITHIN))?;
    stream.write_all(format!("{nonce}\n").as_bytes()).context("the witness does not answer")?;
    let mut line = String::new();
    BufReader::new(stream).take(16).read_line(&mut line).context("the witness does not answer")?;
    if line != "ok\n" {
        bail!("the witness is not this request's");
    }
    Ok(pid)
}

/// A Unix socket this user owns, private, directly in `run`.
fn private_socket(run: &Path, socket: &Path) -> Result<()> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let run = crate::paths::canonicalize(run)?;
    let parent = socket.parent().context("the witness has no directory")?;
    if crate::paths::canonicalize(parent)? != run {
        bail!("the witness must be in this runtime's private directory");
    }
    let metadata = std::fs::symlink_metadata(socket)?;
    // SAFETY: geteuid has no preconditions.
    if !metadata.file_type().is_socket() || metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o077 != 0 {
        bail!("the witness must be a private socket");
    }
    Ok(())
}

/// The process at the other end of `stream`, as the kernel recorded it: for
/// a connection this process made, the process that listens.
pub fn peer_pid(stream: &UnixStream) -> Result<libc::pid_t> {
    use std::os::fd::AsRawFd;
    #[cfg(target_os = "macos")]
    {
        let mut pid: libc::pid_t = 0;
        let mut size = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
        // SAFETY: LOCAL_PEERPID writes one pid_t into the buffer it is given.
        let read = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_LOCAL, libc::LOCAL_PEERPID, (&mut pid as *mut libc::pid_t).cast(), &mut size) };
        if read != 0 || pid <= 0 {
            bail!("the kernel does not say who listens: {}", std::io::Error::last_os_error());
        }
        Ok(pid)
    }
    #[cfg(target_os = "linux")]
    {
        // SAFETY: an all-zero ucred is valid, and SO_PEERCRED fills exactly one.
        let mut credentials: libc::ucred = unsafe { std::mem::zeroed() };
        let mut size = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        // SAFETY: as above.
        let read = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, (&mut credentials as *mut libc::ucred).cast(), &mut size) };
        if read != 0 || credentials.pid <= 0 {
            bail!("the kernel does not say who listens: {}", std::io::Error::last_os_error());
        }
        Ok(credentials.pid)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = stream.as_raw_fd();
        bail!("this system does not say who is at the other end of a socket")
    }
}

/// A terminal device: its major and minor numbers.
pub type Device = (u32, u32);

/// The parent of `pid`, while it runs.
pub fn parent_of(pid: libc::pid_t) -> Option<libc::pid_t> {
    #[cfg(target_os = "macos")]
    {
        bsd_info(pid).map(|info| info.pbi_ppid as libc::pid_t)
    }
    #[cfg(not(target_os = "macos"))]
    {
        stat_field(pid, 1)?.parse().ok()
    }
}

/// Whether `ancestor` started `pid`, or started what did.
pub fn descends_from(pid: libc::pid_t, ancestor: libc::pid_t) -> bool {
    let mut current = pid;
    // A cycle is impossible, but a bound costs nothing.
    for _ in 0..4096 {
        match parent_of(current) {
            Some(parent) if parent == ancestor => return true,
            Some(parent) if parent > 1 && parent != current => current = parent,
            _ => return false,
        }
    }
    false
}

/// Whether something `app` started, or started what did, let `pid` go: no
/// process above it and no session says so any more, but the system still
/// counts it to `app` ([`same_group`]). One whose line still reaches `app` is
/// placed by that line instead.
pub fn left_behind_by(app: libc::pid_t, pid: libc::pid_t) -> bool {
    let line = above(pid);
    !line.contains(&app) && same_group(app, pid) && !started_by_launchd(line.last().copied().unwrap_or(pid))
}

/// The processes above `pid`, nearest first, up to the one the system itself started or took over.
fn above(pid: libc::pid_t) -> Vec<libc::pid_t> {
    let mut line = Vec::new();
    let mut current = pid;
    while line.len() < 4096 {
        let Some(parent) = parent_of(current).filter(|parent| *parent > 1 && *parent != current) else { break };
        line.push(parent);
        current = parent;
    }
    line
}

/// Whether macOS counts `pid` to the same coalition as `app`: an app and all
/// it starts, whatever that does (a session of its own, a parent that has
/// exited, an empty environment). Only what launchd itself starts, as from
/// the Dock, gets another. One that cannot be read is not said to be another's.
#[cfg(target_os = "macos")]
fn same_group(app: libc::pid_t, pid: libc::pid_t) -> bool {
    const PROC_PIDCOALITIONINFO: libc::c_int = 20;
    let coalition = |pid| kernel_numbers(pid, PROC_PIDCOALITIONINFO, 1).map(|numbers| numbers[0]);
    match (coalition(app), coalition(pid)) {
        (Some(own), Some(other)) => own == other,
        (Some(_), None) => true,
        (None, _) => {
            log::warn!("macOS does not say which coalition this app is in: a process that left a tab behind is not recognised");
            false
        }
    }
}

/// Whether `pid` was started by launchd, and not only passed on to it when
/// the process that did start it exited. A TerminalX started from a terminal
/// shares its coalition with that terminal, which launchd started.
#[cfg(target_os = "macos")]
fn started_by_launchd(pid: libc::pid_t) -> bool {
    const PROC_PIDUNIQIDENTIFIERINFO: libc::c_int = 17;
    // The fifth number holds two versions: the process's own, and that of the
    // process that started it. Unlike the parent's number before them, it
    // stays when a process passed on to launchd goes on as another program.
    let versions = |pid| kernel_numbers(pid, PROC_PIDUNIQIDENTIFIERINFO, 5).map(|numbers| (numbers[4] as u32, (numbers[4] >> 32) as u32));
    matches!((versions(1), versions(pid)), (Some((launchd, _)), Some((_, starter))) if starter == launchd)
}

/// What `proc_pidinfo` says of `pid` for `flavor`, when that is at least `needed` numbers.
#[cfg(target_os = "macos")]
fn kernel_numbers(pid: libc::pid_t, flavor: libc::c_int, needed: usize) -> Option<[u64; 32]> {
    let mut numbers = [0u64; 32];
    // SAFETY: the buffer is as long as the call is told, and it says how much it filled.
    let read = unsafe { libc::proc_pidinfo(pid, flavor, 0, numbers.as_mut_ptr().cast(), std::mem::size_of_val(&numbers) as libc::c_int) };
    (read >= (needed * 8) as libc::c_int).then_some(numbers)
}

/// Whether systemd keeps `pid` in the unit it started TerminalX in: a
/// process stays in it whatever it does, and every other app and service has
/// its own. A unit not named for TerminalX (a login session, a terminal, a
/// container) holds the person's own programs too, so it says nothing.
#[cfg(target_os = "linux")]
fn same_group(app: libc::pid_t, pid: libc::pid_t) -> bool {
    let groups = |pid: libc::pid_t| std::fs::read_to_string(format!("/proc/{pid}/cgroup")).ok();
    groups(app).is_some_and(|own| shares_the_apps_unit(&own, groups(pid).as_deref()))
}

/// [`same_group`] on what `/proc/<pid>/cgroup` says of the app and of the
/// other process. One that cannot be read is not said to be in another unit.
#[cfg(any(target_os = "linux", test))]
fn shares_the_apps_unit(app: &str, other: Option<&str>) -> bool {
    // The one hierarchy's path, or else the one systemd keeps for itself beside older ones.
    let unit = |groups: &str| {
        let of = |hierarchy: &str| groups.lines().find_map(|line| line.split_once(':')?.1.strip_prefix(hierarchy).map(str::to_owned));
        of(":").filter(|path| path != "/").or_else(|| of("name=systemd:"))
    };
    let Some(own) = unit(app).filter(|path| path.rsplit('/').next().is_some_and(|name| name.to_ascii_lowercase().contains("terminalx"))) else { return false };
    other.and_then(unit).is_none_or(|path| path == own || path.strip_prefix(&own).is_some_and(|below| below.starts_with('/')))
}

/// What systemd starts has a unit of its own, so it never comes to this question.
#[cfg(target_os = "linux")]
fn started_by_launchd(_pid: libc::pid_t) -> bool {
    false
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn same_group(_app: libc::pid_t, _pid: libc::pid_t) -> bool {
    false
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn started_by_launchd(_pid: libc::pid_t) -> bool {
    false
}

/// Whether `pid` has a real `sshd` / `sshd-session` daemon in its kernel
/// parent chain (used to permit non-interactive `ssh -T` commands on a
/// headless server). A detached agent reparents to PID 1, never under `sshd`.
pub fn has_sshd_ancestor(pid: libc::pid_t) -> bool {
    ancestor_chain_has_sshd(pid, parent_of, |ancestor| {
        let name = process_name(ancestor);
        let uid = process_uid(ancestor);
        let exe = process_exe(ancestor);
        is_sshd_process(name.as_deref(), uid, exe.as_deref())
    })
}

fn ancestor_chain_has_sshd(
    pid: libc::pid_t,
    mut parent: impl FnMut(libc::pid_t) -> Option<libc::pid_t>,
    mut is_sshd: impl FnMut(libc::pid_t) -> bool,
) -> bool {
    let mut current = pid;
    for _ in 0..64 {
        match parent(current) {
            Some(p) if p > 1 && p != current => {
                if is_sshd(p) {
                    return true;
                }
                current = p;
            }
            _ => return false,
        }
    }
    false
}

fn is_sshd_name(name: &str) -> bool {
    matches!(name, "sshd" | "sshd-session")
}

fn is_system_sshd_exe(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let trimmed = raw.strip_suffix(" (deleted)").unwrap_or(&raw);
    let clean = Path::new(trimmed);
    let Some(file_name) = clean.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    if !is_sshd_name(file_name) {
        return false;
    }
    let Some(parent) = clean.parent().and_then(|dir| dir.to_str()) else {
        return false;
    };
    matches!(
        parent,
        "/usr/sbin"
            | "/sbin"
            | "/usr/libexec"
            | "/usr/libexec/openssh"
            | "/usr/lib/openssh"
            | "/usr/lib/ssh"
            | "/usr/local/sbin"
            | "/usr/local/libexec"
            | "/opt/homebrew/sbin"
            | "/opt/homebrew/libexec"
    )
}

/// Accept a root-owned `sshd`/`sshd-session` monitor/daemon, or a user-owned
/// `sshd`/`sshd-session` child whose real kernel executable is in a system
/// binary directory (handles Linux `hidepid=2` while rejecting spoofed
/// `prctl(PR_SET_NAME)` or `/tmp/sshd` processes).
fn is_sshd_process(name: Option<&str>, uid: Option<u32>, exe: Option<&Path>) -> bool {
    if uid == Some(0) && name.is_some_and(is_sshd_name) {
        return true;
    }
    exe.is_some_and(is_system_sshd_exe)
}

#[cfg(target_os = "macos")]
fn c_char_array_to_string(buf: &[libc::c_char]) -> Option<String> {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let bytes: Vec<u8> = buf[..len].iter().map(|&c| c as u8).collect();
    let s = String::from_utf8_lossy(&bytes).into_owned();
    (!s.is_empty()).then_some(s)
}

#[cfg(target_os = "macos")]
fn process_name(pid: libc::pid_t) -> Option<String> {
    let info = bsd_info(pid)?;
    c_char_array_to_string(&info.pbi_name).or_else(|| c_char_array_to_string(&info.pbi_comm))
}

#[cfg(target_os = "macos")]
fn process_uid(pid: libc::pid_t) -> Option<u32> {
    bsd_info(pid).map(|info| info.pbi_uid)
}

#[cfg(target_os = "macos")]
fn process_exe(pid: libc::pid_t) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let mut buffer = vec![0u8; 4096];
    // SAFETY: proc_pidpath writes at most buffer.len() bytes into buffer.
    let len = unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    if len <= 0 {
        return None;
    }
    buffer.truncate(len as usize);
    Some(PathBuf::from(std::ffi::OsString::from_vec(buffer)))
}

#[cfg(not(target_os = "macos"))]
fn process_name(pid: libc::pid_t) -> Option<String> {
    let comm = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    let trimmed = comm.trim_end_matches(['\r', '\n']);
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

#[cfg(not(target_os = "macos"))]
fn process_uid(pid: libc::pid_t) -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(format!("/proc/{pid}")).ok().map(|meta| meta.uid())
}

#[cfg(not(target_os = "macos"))]
fn process_exe(pid: libc::pid_t) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

/// Whether `pid` still runs: not gone, and not a zombie waiting to be reaped.
pub fn alive(pid: libc::pid_t) -> bool {
    #[cfg(target_os = "macos")]
    {
        // SZOMB, from <sys/proc.h>.
        bsd_info(pid).is_some_and(|info| info.pbi_status != 5)
    }
    #[cfg(not(target_os = "macos"))]
    {
        stat_field(pid, 0).is_some_and(|state| !matches!(state.as_str(), "Z" | "X" | "x"))
    }
}

/// When `pid` started, in the kernel's own units: with its pid, what tells a
/// process from a later one given the same pid.
pub fn started_at(pid: libc::pid_t) -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        bsd_info(pid).map(|info| info.pbi_start_tvsec.saturating_mul(1_000_000).saturating_add(info.pbi_start_tvusec))
    }
    #[cfg(not(target_os = "macos"))]
    {
        stat_field(pid, 19)?.parse().ok()
    }
}

/// The session `pid` is in: the pid of its leader.
pub fn session_of(pid: libc::pid_t) -> Option<libc::pid_t> {
    // SAFETY: getsid has no preconditions; it fails for a pid it cannot see.
    let session = unsafe { libc::getsid(pid) };
    (session > 0).then_some(session)
}

/// The controlling terminal of `pid`, if it has one.
pub fn controlling_terminal(pid: libc::pid_t) -> Option<Device> {
    #[cfg(target_os = "macos")]
    {
        let tdev = bsd_info(pid)?.e_tdev;
        // NODEV: no controlling terminal.
        (tdev != u32::MAX).then(|| split_device(u64::from(tdev)))
    }
    #[cfg(not(target_os = "macos"))]
    {
        // The kernel's own encoding, not the C library's.
        let tty: u64 = stat_field(pid, 4)?.parse().ok()?;
        (tty != 0).then_some((((tty >> 8) & 0xfff) as u32, ((tty & 0xff) | ((tty >> 12) & 0xfff00)) as u32))
    }
}

/// A device number as `stat` reports it, split.
fn split_device(device: u64) -> Device {
    #[cfg(target_os = "macos")]
    {
        (((device >> 24) & 0xff) as u32, (device & 0xff_ffff) as u32)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let major = ((device >> 32) & 0xffff_f000) | ((device >> 8) & 0xfff);
        let minor = ((device >> 12) & 0xffff_ff00) | (device & 0xff);
        (major as u32, minor as u32)
    }
}

/// The terminal device at `path`.
fn device_of(path: &Path) -> Option<Device> {
    use std::os::unix::fs::MetadataExt;
    Some(split_device(std::fs::metadata(path).ok()?.rdev()))
}

#[cfg(target_os = "macos")]
fn bsd_info(pid: libc::pid_t) -> Option<libc::proc_bsdinfo> {
    // SAFETY: an all-zero proc_bsdinfo is valid; proc_pidinfo fills at most its size.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: as above.
    let read = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) };
    (read == size).then_some(info)
}

/// Field `index` of `/proc/<pid>/stat` after the parenthesised name: 0 is
/// the state, 1 the parent, 3 the session, 4 the controlling terminal.
#[cfg(not(target_os = "macos"))]
fn stat_field(pid: libc::pid_t, index: usize) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?.1.split_whitespace().nth(index).map(str::to_owned)
}

/// The terminals `runtime` runs: the far ends of the pseudo-terminals whose
/// controlling side it holds, or (on Linux) its descendants hold.
pub fn runtime_terminals(runtime: libc::pid_t) -> HashSet<Device> {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: getpid has no preconditions.
        if runtime != unsafe { libc::getpid() } {
            return HashSet::new();
        }
        own_masters()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut terminals = HashSet::new();
        let mut pending = vec![runtime];
        let mut seen = HashSet::new();
        while let Some(pid) = pending.pop() {
            if !seen.insert(pid) || seen.len() > 4096 {
                continue;
            }
            terminals.extend(masters_of(pid));
            pending.extend(crate::local_runtime::launch::children(pid));
        }
        terminals
    }
}

/// The far ends of the pseudo-terminals this process holds the controlling
/// side of.
#[cfg(target_os = "macos")]
fn own_masters() -> HashSet<Device> {
    // _IOC(IOC_OUT, 't', 83, 128): the name of a master's far end.
    const TIOCPTYGNAME: libc::c_ulong = 0x4080_7453;
    let Ok(entries) = std::fs::read_dir("/dev/fd") else { return HashSet::new() };
    entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse::<libc::c_int>().ok())
        .filter_map(|fd| {
            let mut name = [0 as libc::c_char; 128];
            // SAFETY: TIOCPTYGNAME writes at most 128 bytes, NUL included,
            // and fails on anything that is not a pseudo-terminal master.
            if unsafe { libc::ioctl(fd, TIOCPTYGNAME, name.as_mut_ptr()) } != 0 {
                return None;
            }
            // SAFETY: the kernel wrote a NUL-terminated name.
            let name = unsafe { std::ffi::CStr::from_ptr(name.as_ptr()) };
            device_of(Path::new(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(name.to_bytes())))
        })
        .collect()
}

/// The far ends of the pseudo-terminals `pid` holds the controlling side of:
/// each `/dev/ptmx` descriptor's `tty-index`.
#[cfg(not(target_os = "macos"))]
fn masters_of(pid: libc::pid_t) -> HashSet<Device> {
    let Ok(entries) = std::fs::read_dir(format!("/proc/{pid}/fd")) else { return HashSet::new() };
    entries
        .flatten()
        .filter(|entry| std::fs::read_link(entry.path()).is_ok_and(|target| target.file_name().is_some_and(|name| name == "ptmx")))
        .filter_map(|entry| {
            let info = std::fs::read_to_string(format!("/proc/{pid}/fdinfo/{}", entry.file_name().to_str()?)).ok()?;
            let index = info.lines().find_map(|line| line.strip_prefix("tty-index:"))?.trim().to_owned();
            device_of(&Path::new("/dev/pts").join(index))
        })
        .collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    fn me() -> libc::pid_t {
        // SAFETY: getpid has no preconditions.
        unsafe { libc::getpid() }
    }

    /// A process that let go of all that could name this one: its parents have exited, its session is its own, its
    /// environment is empty, and it may have gone on as another program. It ends with its input.
    #[cfg(target_os = "macos")]
    fn let_go(as_another_program: bool) -> (libc::pid_t, std::process::ChildStdin) {
        let stay = "$| = 1; print \"$$\\n\"; <STDIN>";
        let then = if as_another_program { format!("exec '/usr/bin/perl', '-e', '{stay}'") } else { stay.to_owned() };
        let script = &format!("use POSIX; exit if fork; POSIX::setsid(); exit if fork; select(undef, undef, undef, 0.01) while getppid() != 1; {then}");
        let mut first = std::process::Command::new("/usr/bin/perl").args(["-e", script]).env_clear()
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn().unwrap();
        let mut line = String::new();
        BufReader::new(first.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let input = first.stdin.take().unwrap();
        first.wait().unwrap();
        let pid = line.trim().parse().unwrap();
        // SAFETY: getpid has no preconditions.
        let me = unsafe { libc::getpid() };
        let deadline = Instant::now() + Duration::from_secs(20);
        while descends_from(pid, me) {
            assert!(Instant::now() < deadline, "{pid} did not let go");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_ne!(session_of(pid), session_of(me));
        (pid, input)
    }

    /// Processes launchd started, as it does an app opened from the Dock, the longest running first.
    #[cfg(target_os = "macos")]
    pub(crate) fn started_by_the_system() -> Vec<libc::pid_t> {
        let listed = std::process::Command::new("ps").args(["-xo", "pid=,ppid="]).output().unwrap();
        let mut found: Vec<libc::pid_t> = String::from_utf8_lossy(&listed.stdout).lines()
            .filter_map(|line| line.trim().split_once(char::is_whitespace))
            .filter(|(_, parent)| parent.trim() == "1").filter_map(|(pid, _)| pid.parse().ok())
            .filter(|pid| started_by_launchd(*pid)).collect();
        found.sort_unstable();
        found
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_process_that_let_go_of_everything_is_still_counted_to_the_app_that_started_it() {
        // SAFETY: getpid has no preconditions.
        let me = unsafe { libc::getpid() };
        for as_another_program in [false, true] {
            let (pid, _input) = let_go(as_another_program);
            assert!(left_behind_by(me, pid), "as another program: {as_another_program}");
        }

        let mut child = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
        assert!(!left_behind_by(me, child.id() as libc::pid_t), "its line says whose it is");
        child.kill().unwrap();
        child.wait().unwrap();

        let of_launchd = started_by_the_system();
        assert!(!of_launchd.is_empty());
        for other in of_launchd {
            assert!(!left_behind_by(me, other), "{other}");
        }
    }

    #[test]
    fn a_linux_process_is_the_apps_only_in_a_unit_named_for_it() {
        let desktop = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-TerminalX-4242.scope\n";
        assert!(shares_the_apps_unit(desktop, Some(desktop)));
        assert!(shares_the_apps_unit(desktop, None), "unreadable is not another's");
        assert!(shares_the_apps_unit(desktop, Some("0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-TerminalX-4242.scope/below\n")));
        for other in ["app-gnome-cursor-77.scope", "app-gnome-TerminalX-42420.scope"] {
            assert!(!shares_the_apps_unit(desktop, Some(&format!("0::/user.slice/user-1000.slice/user@1000.service/app.slice/{other}\n"))), "{other}");
        }
        let service = "0::/system.slice/terminalx-serve.service\n";
        assert!(shares_the_apps_unit(service, Some(service)));
        // Older systems: systemd's own hierarchy beside the others.
        let older = "12:cpu:/\n1:name=systemd:/system.slice/terminalx-serve.service\n0::/\n";
        assert!(shares_the_apps_unit(older, Some(older)) && !shares_the_apps_unit(older, Some("1:name=systemd:/system.slice/cron.service\n0::/\n")));
        // These hold a person's own programs too.
        for shared in ["0::/user.slice/user-1000.slice/session-3.scope\n", "0::/user.slice/user@1000.service/app.slice/vte-spawn-1.scope\n", "0::/\n", ""] {
            assert!(!shares_the_apps_unit(shared, Some(shared)), "{shared:?}");
        }
    }

    #[test]
    fn a_process_this_one_started_descends_from_it_and_not_the_other_way() {
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let pid = child.id() as libc::pid_t;
        assert_eq!(parent_of(pid), Some(me()));
        assert!(descends_from(pid, me()));
        assert!(!descends_from(me(), pid));
        assert_eq!(judge(pid, me(), &HashSet::new()), Some(Refusal::Descendant));
        assert_eq!(judge(me(), me(), &HashSet::new()), Some(Refusal::Runtime));
        // This test's process did not start its own parent.
        let parent = parent_of(me()).unwrap();
        assert_eq!(judge(parent, me(), &HashSet::new()), None, "a process the runtime did not start may ask");
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[test]
    fn a_process_in_one_of_the_runtimes_terminals_is_refused_after_it_leaves() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
        let mut shell = pair.slave.spawn_command({
            let mut command = CommandBuilder::new("sh");
            command.args(["-c", "sleep 30"]);
            command
        }).unwrap();
        let pid = shell.process_id().unwrap() as libc::pid_t;
        let terminals = runtime_terminals(me());
        let tty = wait_for(|| controlling_terminal(pid)).expect("the shell has the terminal");
        assert!(terminals.contains(&tty), "{tty:?} is one of {terminals:?}");
        assert_eq!(session_of(pid), Some(pid), "the shell leads its own session");

        // A process whose ancestry no longer leads to the runtime, as an
        // agent's detached command would be, in that terminal: judged
        // against a "runtime" that did not start it (a sibling), only the
        // terminal gives it away.
        let mut sibling = Command::new("sleep").arg("30").spawn().unwrap();
        let unrelated = sibling.id() as libc::pid_t;
        assert_eq!(judge(pid, unrelated, &terminals), Some(Refusal::RuntimeTerminal));
        assert_eq!(judge(pid, unrelated, &HashSet::new()), None, "without its terminal it would pass");
        sibling.kill().unwrap();
        sibling.wait().unwrap();
        // And the runtime's own judgement, from its ancestry.
        assert_eq!(judge(pid, me(), &terminals), Some(Refusal::Descendant));
        shell.kill().unwrap();
        let _ = shell.wait();
    }

    #[test]
    fn a_process_with_no_terminal_has_none() {
        let mut child = Command::new("sleep").arg("30").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        // `setsid` would take the terminal; a plain child keeps this test's,
        // which may or may not exist, so only compare the two.
        assert_eq!(controlling_terminal(child.id() as libc::pid_t), controlling_terminal(me()));
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[test]
    fn the_runtime_learns_who_listens_and_refuses_a_borrowed_witness() {
        use std::os::unix::fs::PermissionsExt;
        // In /tmp, as the other witness tests are: the caller's TMPDIR (an
        // agent session's may be long) can take the witness's socket past
        // what a Unix socket's path may be (PRO-507).
        let dir = tempfile::Builder::new().prefix("cw").tempdir_in("/tmp").unwrap();
        let run = dir.path().join("run");
        std::fs::create_dir(&run).unwrap();
        std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o700)).unwrap();

        // A stranger who connects to a witness learns nothing: it is told
        // nothing until it sends the nonce, and nothing after a wrong one.
        let mut params = json!({ "epoch": "e", "lease": "l" });
        let witness = witness_for(machine_wire::APPROVE, &run, &mut params).unwrap().expect("approve is guarded");
        let socket = PathBuf::from(params[PARAM]["socket"].as_str().unwrap());
        let nonce = params[PARAM]["nonce"].as_str().unwrap().to_string();
        assert!(socket.file_name().unwrap().len() <= "hooks-4194304.sock".len(), "fits where the runtime's sockets fit");
        let mut stranger = UnixStream::connect(&socket).unwrap();
        stranger.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
        let mut heard = Vec::new();
        assert!(stranger.read_to_end(&mut heard).is_err() || heard.is_empty(), "a witness says nothing first");
        stranger.write_all(b"guess\n").unwrap();
        stranger.set_read_timeout(Some(ANSWER_WITHIN * 2)).unwrap();
        let mut heard = Vec::new();
        let _ = stranger.read_to_end(&mut heard);
        assert!(heard.is_empty(), "nothing after a wrong nonce: {heard:?}");
        assert!(!String::from_utf8_lossy(&heard).contains(&nonce));
        // A request that names this witness without its nonce is refused,
        // and does not use the witness up.
        assert!(witness_pid(&run, &socket, "another-nonce").is_err());
        assert!(!witness.answered());
        // The runtime, with the nonce: the pid is this process's.
        assert_eq!(witness_pid(&run, &socket, &nonce).unwrap(), me());
        wait_for(|| witness.answered().then_some(())).expect("the witness knows it was answered");
        drop(witness);
        assert!(!socket.exists(), "a witness removes its socket");

        // Through `verify`: this process is the "runtime" too, refused as itself.
        let mut params = json!({ "epoch": "e", "lease": "l" });
        let witness = witness_for(machine_wire::APPROVE, &run, &mut params).unwrap().unwrap();
        let error = verify(&run, &mut params).unwrap_err();
        assert_eq!(error.code, "person_required", "{error:?}");
        assert!(error.message.contains("the runtime itself"), "{}", error.message);
        assert!(params.get(PARAM).is_none(), "the machine host never sees a field it does not know");
        drop(witness);

        // Nor name a socket outside the runtime's directory.
        let outside = dir.path().join("cw-outside.sock");
        let _listener = UnixListener::bind(&outside).unwrap();
        std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(private_socket(&run, &outside).is_err());
        // Nor leave it out.
        let error = verify(&run, &mut json!({ "epoch": "e", "lease": "l", "requestId": "r" })).unwrap_err();
        assert_eq!(error.code, "person_required");
        assert!(witness_for(machine_wire::DECLINE, &run, &mut json!({})).unwrap().is_none(), "anyone may decline");
        assert!(witness_for(machine_wire::REVOKE, &run, &mut json!({})).unwrap().is_none());
    }

    #[test]
    fn window_key_failure_stops_guarded_requests_before_a_witness_is_created() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::Builder::new().prefix("cw").tempdir_in("/tmp").unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let unavailable: WindowKey = Box::new(|_| anyhow::bail!("window key unavailable"));
        let available: WindowKey = Box::new(|_| Ok(signing_key(&[7; 32])));
        for command in GUARDED {
            let mut params = json!({});
            let error = witness_with_window_key(command, dir.path(), &mut params, Some(&unavailable))
                .err().expect("a key read error stops the request locally");
            assert_eq!(error.to_string(), "window key unavailable");
            assert!(params.get(PARAM).is_none());
            assert!(std::fs::read_dir(dir.path()).unwrap().next().is_none());

            let _witness = witness_with_window_key(command, dir.path(), &mut params, Some(&available))
                .unwrap().expect("a readable key produces a witness");
            assert!(params[PARAM][WINDOW_FIELD].is_string());
            let window = keyed(&signing_key(&[7; 32]));
            let refused = verify_for(dir.path(), &mut params, &window).unwrap_err();
            assert_eq!(refused.code, "person_required");
            assert!(refused.message.contains("the runtime itself"));
        }

        assert!(witness_with_window_key(machine_wire::DECLINE, dir.path(), &mut json!({}), Some(&unavailable))
            .unwrap().is_none());
    }

    /// The window's key is read from Keychain once and held in memory: later
    /// writes do not read it again, a failed read is not held, and forgetting
    /// it makes the next write read Keychain again.
    #[test]
    fn the_window_key_is_read_once_and_held_until_forgotten() {
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let fail = Arc::new(AtomicBool::new(true));
        let provider: WindowKey = {
            let (reads, fail) = (reads.clone(), fail.clone());
            Box::new(move |create| {
                assert!(!create, "a write never creates the key");
                reads.fetch_add(1, Ordering::SeqCst);
                if fail.load(Ordering::SeqCst) { anyhow::bail!("Keychain is locked") } else { Ok(signing_key(&[9; 32])) }
            })
        };
        let cache = std::sync::Mutex::new(None);
        let now = Instant::now();
        assert!(window_key_in(None, &cache, now).unwrap().is_none());
        assert!(window_key_in(Some(&provider), &cache, now).is_err());
        assert!(cache.lock().unwrap().is_none(), "a failed read is not held");
        fail.store(false, Ordering::SeqCst);
        let first = window_key_in(Some(&provider), &cache, now).unwrap().unwrap();
        // Keychain locked again: the held key still proves the window, with no read.
        fail.store(true, Ordering::SeqCst);
        let second = window_key_in(Some(&provider), &cache, now).unwrap().unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(reads.load(Ordering::SeqCst), 2);
        cache.lock().unwrap().take();
        assert!(window_key_in(Some(&provider), &cache, now).is_err(), "forgotten, the next write reads Keychain");
        assert_eq!(reads.load(Ordering::SeqCst), 3);
    }

    /// PRO-512: the held key is good for a short time only. A Keychain item
    /// locked or deleted while the app runs stops the window signing with the
    /// key it read before, and one replaced is the key it signs with from then on.
    #[test]
    fn a_held_window_key_is_read_again_from_keychain_after_a_short_time() {
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        // 0: the first key; 1: Keychain locked, or its item deleted; 2: the item replaced.
        let keychain = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let provider: WindowKey = {
            let (reads, keychain) = (reads.clone(), keychain.clone());
            Box::new(move |_| {
                reads.fetch_add(1, Ordering::SeqCst);
                match keychain.load(Ordering::SeqCst) {
                    0 => Ok(signing_key(&[9; 32])),
                    1 => Err(anyhow::Error::new(WindowKeyMissing)),
                    _ => Ok(signing_key(&[4; 32])),
                }
            })
        };
        let cache = std::sync::Mutex::new(None);
        let start = Instant::now();
        let first = window_key_in(Some(&provider), &cache, start).unwrap().unwrap();
        let just_within = start + KEY_HELD_FOR - Duration::from_millis(1);
        assert!(Arc::ptr_eq(&first, &window_key_in(Some(&provider), &cache, just_within).unwrap().unwrap()));
        assert_eq!(reads.load(Ordering::SeqCst), 1, "a burst of writes reads Keychain once");

        // Deleted or locked meanwhile: once the time is up the old key signs nothing more.
        keychain.store(1, Ordering::SeqCst);
        let error = window_key_in(Some(&provider), &cache, start + KEY_HELD_FOR).err().expect("Keychain as it is now decides");
        assert!(error.downcast_ref::<WindowKeyMissing>().is_some());
        assert!(cache.lock().unwrap().is_none(), "the key read before is not kept behind a failed read");
        assert!(window_key_in(Some(&provider), &cache, start + KEY_HELD_FOR).is_err(), "and each later write asks Keychain again");
        assert_eq!(reads.load(Ordering::SeqCst), 3);

        // Replaced: the new key is the one held, from when it was read.
        keychain.store(2, Ordering::SeqCst);
        let later = start + KEY_HELD_FOR * 2;
        let replaced = window_key_in(Some(&provider), &cache, later).unwrap().unwrap();
        assert_eq!(replaced.public_key().as_ref(), signing_key(&[4; 32]).public_key().as_ref());
        assert_ne!(replaced.public_key().as_ref(), first.public_key().as_ref());
        assert!(Arc::ptr_eq(&replaced, &window_key_in(Some(&provider), &cache, later + KEY_HELD_FOR / 2).unwrap().unwrap()));
        assert_eq!(reads.load(Ordering::SeqCst), 4);
    }

    /// PRO-512: the key held in memory is wiped when it is dropped, and a
    /// request still signing with it keeps it whole until it is done.
    #[test]
    fn the_held_window_key_is_wiped_when_dropped() {
        fn bytes(key: &HeldKey) -> Vec<u8> {
            let at = (&*key.0 as *const Ed25519KeyPair).cast::<u8>();
            // SAFETY: the key pair is 96 plain bytes with no padding (asserted beside `HeldKey`), read while it is owned.
            unsafe { std::slice::from_raw_parts(at, std::mem::size_of::<Ed25519KeyPair>()) }.to_vec()
        }
        // What `drop` does, on a value that is then never dropped or used: its bytes are read where they still are.
        let mut held = std::mem::ManuallyDrop::new(HeldKey::new(signing_key(&[9; 32])));
        let public = signing_key(&[9; 32]).public_key().as_ref().to_vec();
        let before = bytes(&held);
        assert!(before.windows(32).any(|part| part == public) && before.iter().filter(|byte| **byte != 0).count() > 64, "the key is in memory");
        held.wipe();
        assert_eq!(bytes(&held), vec![0; 96], "nothing of the key is left");

        // The cache forgets the key while a request holds it: it signs on, and is wiped with that last holder.
        let cache = std::sync::Mutex::new(None);
        let provider: WindowKey = Box::new(|_| Ok(signing_key(&[9; 32])));
        let signing = window_key_in(Some(&provider), &cache, Instant::now()).unwrap().unwrap();
        cache.lock().unwrap().take();
        let socket = Path::new("/tmp/cw-x.sock");
        let proof = sign_witness(&signing, socket, "nonce");
        assert!(keyed(&signing_key(&[9; 32])).proven(Some(&proof), socket, "nonce"), "a request in flight still proves the window");
        assert_eq!(Arc::strong_count(&signing), 1, "the request is the last holder: its drop drops, and so wipes, the key");
    }

    /// The window's launch key and its in-memory copy are forgotten together (macOS only: elsewhere no key is pinned).
    #[cfg(all(feature = "desktop", target_os = "macos"))]
    #[test]
    fn forgetting_the_launch_key_forgets_the_window_key_held_in_memory() {
        *CACHED_KEY.lock().unwrap() = Some(Held { key: Arc::new(HeldKey::new(signing_key(&[5; 32]))), read: Instant::now() });
        forget_launch_key();
        assert!(CACHED_KEY.lock().unwrap().is_none());
    }

    #[test]
    fn a_headless_runtime_refuses_a_caller_with_no_terminal() {
        let headless = Window::Headless;
        assert_eq!(terminal_rule(&headless, false, false, false), Some(Refusal::NoTerminal), "a detached agent on a server");
        assert_eq!(terminal_rule(&headless, false, true, false), Some(Refusal::NoTerminal), "a server has no window to prove");
        assert_eq!(terminal_rule(&headless, false, false, true), None, "ssh -T under a real sshd ancestor");
        assert_eq!(terminal_rule(&headless, true, false, false), None, "pair in a person's terminal");
    }

    #[test]
    fn a_desktop_runtime_lets_through_only_the_window_with_no_terminal() {
        let keyed = keyed(&signing_key(&[7; 32]));
        assert_eq!(terminal_rule(&keyed, false, true, false), None, "the window");
        assert_eq!(terminal_rule(&keyed, false, false, false), Some(Refusal::NotWindow), "a detached agent");
        assert_eq!(terminal_rule(&keyed, false, false, true), Some(Refusal::NotWindow), "sshd ancestor does not bypass desktop window proof");
        assert_eq!(terminal_rule(&keyed, true, false, false), None, "pair in a person's terminal");
    }

    #[test]
    fn sshd_ancestor_check_requires_real_sshd_in_parent_chain() {
        // Real sshd process detection: root-owned sshd/sshd-session, or system exe path.
        assert!(is_sshd_process(Some("sshd"), Some(0), None));
        assert!(is_sshd_process(Some("sshd-session"), Some(0), None));
        assert!(is_sshd_process(Some("sshd"), Some(1000), Some(Path::new("/usr/sbin/sshd"))));
        assert!(is_sshd_process(Some("sshd-session"), Some(1000), Some(Path::new("/usr/libexec/sshd-session"))));
        assert!(is_sshd_process(Some("sshd-session"), Some(1000), Some(Path::new("/usr/lib/openssh/sshd-session"))));
        assert!(is_sshd_process(Some("sshd"), Some(1000), Some(Path::new("/usr/sbin/sshd (deleted)"))));
        // Spoofed user processes must be rejected.
        assert!(!is_sshd_process(Some("sshd"), Some(1000), None), "non-root comm spoof without system exe");
        assert!(!is_sshd_process(Some("sshd"), Some(1000), Some(Path::new("/tmp/sshd"))), "user-writable /tmp/sshd");
        assert!(!is_sshd_process(Some("sshd-session"), Some(1000), Some(Path::new("/usr/bin/python3"))), "wrong exe");
        assert!(!is_sshd_process(Some("systemd"), Some(0), Some(Path::new("/usr/lib/systemd/systemd"))));

        // Parent chain traversal: peer(50) -> sh(40) -> sshd-session(30) -> sshd(20) -> init(1).
        let parents = |pid: libc::pid_t| match pid {
            50 => Some(40),
            40 => Some(30),
            30 => Some(20),
            20 => Some(1),
            _ => None,
        };
        assert!(ancestor_chain_has_sshd(50, parents, |pid| pid == 30 || pid == 20));
        // Peer itself being named sshd does not count (must be an ancestor).
        assert!(!ancestor_chain_has_sshd(50, |_| Some(1), |pid| pid == 50));
        // Detached process reparented to PID 1 has no sshd ancestor.
        assert!(!ancestor_chain_has_sshd(99, |pid| (pid == 99).then_some(1), |_| true));
        // Self-loop terminates safely.
        assert!(!ancestor_chain_has_sshd(77, Some, |_| false));

        // Live kernel checks: PID 1 never has an sshd ancestor.
        assert!(!has_sshd_ancestor(1));
    }

    #[test]
    fn a_desktop_requires_a_valid_launch_key() {
        let key = signing_key(&[7; 32]);
        let public = STANDARD.encode(key.public_key());
        let socket = Path::new("/run/cw-a.sock");
        let proof = sign_witness(&key, socket, "nonce");
        assert!(Window::desktop(Some(&public)).proven(Some(&proof), socket, "nonce"));
        for invalid in [None, Some("invalid base64"), Some("AA==")] {
            assert!(matches!(Window::desktop(invalid), Window::Unrecognisable));
        }
    }

    fn signing_key(seed: &[u8; 32]) -> Ed25519KeyPair {
        Ed25519KeyPair::from_seed_unchecked(seed).unwrap()
    }

    fn keyed(key: &Ed25519KeyPair) -> Window {
        Window::Keyed(key.public_key().as_ref().try_into().unwrap())
    }

    #[test]
    fn an_unrecognisable_desktop_refuses_pairing_even_with_a_terminal_or_proof() {
        for terminal in [false, true] {
            for proof in [false, true] {
                for under_sshd in [false, true] {
                    assert_eq!(terminal_rule(&Window::Unrecognisable, terminal, proof, under_sshd), Some(Refusal::UnsupportedDesktop));
                }
            }
        }
    }

    #[test]
    fn a_window_proof_holds_for_one_key_one_witness_and_one_nonce() {
        let keyed = keyed(&signing_key(&[7; 32]));
        let socket = Path::new("/run/cw-a.sock");
        let proof = sign_witness(&signing_key(&[7; 32]), socket, "nonce");
        assert!(keyed.proven(Some(&proof), socket, "nonce"));
        assert!(!keyed.proven(None, socket, "nonce"));
        assert!(!keyed.proven(Some(&sign_witness(&signing_key(&[8; 32]), socket, "nonce")), socket, "nonce"), "another key");
        assert!(!keyed.proven(Some(&proof), Path::new("/run/cw-b.sock"), "nonce"), "another witness");
        assert!(!keyed.proven(Some(&proof), socket, "other"), "another request");
        assert!(!keyed.proven(Some(&STANDARD.encode([0; 64])), socket, "nonce"));
    }

    /// The detached process of
    /// [`a_detached_process_with_no_terminal_is_refused_unless_it_proves_it_is_the_window`];
    /// a no-op when the harness runs it as a test.
    #[test]
    fn detached_helper() {
        const STAGE: &str = "TERMINALX_CONSENT_HELPER_STAGE";
        match std::env::var(STAGE).as_deref() {
            // The first stage starts the second in a new session, and exits:
            // the second is no longer the test's descendant, and has no terminal.
            Ok("1") => {
                use std::os::unix::process::CommandExt;
                let mut next = Command::new(std::env::current_exe().unwrap());
                next.args(helper_args()).env(STAGE, "2").stdin(Stdio::null());
                // With a pseudo-terminal of its own (PRO-489): opened here, and
                // made the new session's controlling terminal. The second
                // stage inherits both ends, so the terminal outlives this one.
                let tty = std::env::var_os("TERMINALX_CONSENT_HELPER_TTY").is_some().then(|| {
                    let (mut master, mut slave) = (-1, -1);
                    // SAFETY: two out-pointers to ints; no name, termios or size.
                    let opened = unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) };
                    assert_eq!(opened, 0, "openpty: {}", std::io::Error::last_os_error());
                    slave
                });
                // SAFETY: setsid and ioctl are async-signal-safe.
                unsafe {
                    next.pre_exec(move || {
                        if libc::setsid() < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                        if let Some(slave) = tty {
                            if libc::ioctl(slave, libc::TIOCSCTTY as _, 0) < 0 {
                                return Err(std::io::Error::last_os_error());
                            }
                        }
                        Ok(())
                    });
                }
                next.spawn().unwrap();
                std::process::exit(0);
            }
            // The second listens, says what it would send, and waits to be told it is done.
            Ok("2") => {
                let run = PathBuf::from(std::env::var("TERMINALX_CONSENT_HELPER_RUN").unwrap());
                let command = std::env::var("TERMINALX_CONSENT_HELPER_COMMAND").unwrap();
                let secret = std::env::var("TERMINALX_CONSENT_HELPER_KEY").ok().map(|hex| -> [u8; 32] {
                    (0..32).map(|index| u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).unwrap()).collect::<Vec<_>>().try_into().unwrap()
                });
                let mut params = json!({ "epoch": "e", "lease": "l" });
                let witness = witness_proving(&command, &run, &mut params, secret.as_ref().map(signing_key).as_ref()).unwrap().unwrap();
                let report = json!({ "pid": me(), "terminal": controlling_terminal(me()).is_some(), "params": params });
                // libtest can write the test name without a trailing newline.
                println!("\nCONSENT {report}");
                for _ in 0..600 {
                    if run.join("done").exists() {
                        break;
                    }
                    if witness.answered() {
                        // Alive while the runtime judges it.
                        std::thread::sleep(Duration::from_secs(2));
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                std::process::exit(0);
            }
            _ => {}
        }
    }

    fn helper_args() -> [&'static str; 4] {
        ["--exact", "serve_cli::consent::tests::detached_helper", "--nocapture", "--test-threads=1"]
    }

    /// What a process detached from this test (the "runtime") sends for
    /// `command`, proving `key` if given: its pid, whether it has a terminal,
    /// and its parameters.
    fn detached_request(run: &Path, command: &str, key: Option<&[u8; 32]>) -> (libc::pid_t, bool, Value) {
        detached_request_with(run, command, key, false)
    }

    /// [`detached_request`] from a process in a new session that has a
    /// pseudo-terminal of its own (`tty`), as `script` gives one.
    pub(crate) fn detached_request_with(run: &Path, command: &str, key: Option<&[u8; 32]>, tty: bool) -> (libc::pid_t, bool, Value) {
        let mut first = Command::new(std::env::current_exe().unwrap());
        if tty {
            first.env("TERMINALX_CONSENT_HELPER_TTY", "1");
        } else {
            first.env_remove("TERMINALX_CONSENT_HELPER_TTY");
        }
        first
            .args(helper_args())
            .env("TERMINALX_CONSENT_HELPER_STAGE", "1")
            .env("TERMINALX_CONSENT_HELPER_RUN", run)
            .env("TERMINALX_CONSENT_HELPER_COMMAND", command)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        match key {
            Some(key) => first.env("TERMINALX_CONSENT_HELPER_KEY", key.iter().map(|byte| format!("{byte:02x}")).collect::<String>()),
            None => first.env_remove("TERMINALX_CONSENT_HELPER_KEY"),
        };
        let mut first = first.spawn().unwrap();
        let stdout = first.stdout.take().unwrap();
        assert!(first.wait().unwrap().success());
        let line = BufReader::new(stdout).lines().map(Result::unwrap).find_map(|line| line.strip_prefix("CONSENT ").map(str::to_owned)).expect("the detached process reports");
        let report: Value = serde_json::from_str(&line).unwrap();
        (report["pid"].as_i64().unwrap() as libc::pid_t, report["terminal"].as_bool().unwrap(), report["params"].clone())
    }

    #[test]
    fn a_detached_process_with_no_terminal_is_refused_unless_it_proves_it_is_the_window() {
        use std::os::unix::fs::PermissionsExt;
        // Short: the witness's socket path must fit in sun_path.
        let dir = tempfile::Builder::new().prefix("cw").tempdir_in("/tmp").unwrap();
        let run = dir.path().join("run");
        std::fs::create_dir(&run).unwrap();
        std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o700)).unwrap();
        let key = [42u8; 32];
        let desktop = keyed(&signing_key(&key));

        // Each request asks a fresh process: a witness answers once.
        let not_window = |result: Result<(), ControlError>, case: &str| {
            let error = result.expect_err(case);
            assert_eq!(error.code, "person_required", "{case}: {error:?}");
            assert!(error.message.contains("not the TerminalX window"), "{case}: {}", error.message);
        };
        for command in GUARDED {
            // The agent: detached with `setsid`, no terminal, no key.
            let (pid, terminal, mut params) = detached_request(&run, command, None);
            assert!(!terminal, "a process in a new session has no terminal");
            assert!(!descends_from(pid, me()), "{command}: the agent no longer descends from the runtime");
            not_window(verify_for(&run, &mut params, &desktop), &format!("{command}: a detached agent"));
            // A desktop that keeps its own key cannot identify its window.
            let (_, _, mut params) = detached_request(&run, command, None);
            let error = verify_for(&run, &mut params, &Window::Unrecognisable).unwrap_err();
            assert_eq!(error.code, "pairing_unavailable", "{command}");

            // The window, which holds the key: the same kind of process, with its proof.
            let (_, _, mut params) = detached_request(&run, command, Some(&key));
            assert!(verify_for(&run, &mut params, &desktop).is_ok(), "{command}: the window is let through");
            let (_, _, mut params) = detached_request(&run, command, Some(&key));
            not_window(verify_for(&run, &mut params, &keyed(&signing_key(&[1; 32]))), &format!("{command}: another key"));
            let (_, _, mut params) = detached_request(&run, command, Some(&key));
            let error = verify_for(&run, &mut params, &Window::Headless).unwrap_err();
            assert!(error.message.contains("no window"), "{command}: a server has no window: {}", error.message);

            // A request that copies the window's proof onto its own witness.
            let (_, _, window) = detached_request(&run, command, Some(&key));
            let (_, _, mut agent) = detached_request(&run, command, None);
            agent[PARAM][WINDOW_FIELD] = window[PARAM][WINDOW_FIELD].clone();
            not_window(verify_for(&run, &mut agent, &desktop), &format!("{command}: a borrowed proof"));
        }
        std::fs::write(run.join("done"), b"").unwrap();
    }

    /// The window's registration is witnessed like pairing (PRO-489): with
    /// the window's key it passes and names the process that proved it, the
    /// one the runtime then recognises; a detached process without it does not.
    #[test]
    fn a_window_registering_proves_it_and_is_named_by_its_witness() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::Builder::new().prefix("cw").tempdir_in("/tmp").unwrap();
        let run = dir.path().join("run");
        std::fs::create_dir(&run).unwrap();
        std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o700)).unwrap();
        let key = [43u8; 32];
        let desktop = keyed(&signing_key(&key));
        assert!(guards_request(WINDOW_REGISTER, &json!({})), "the window's client always witnesses its registration");
        let (pid, _, mut params) = detached_request(&run, WINDOW_REGISTER, Some(&key));
        assert_eq!(verify_window_for(&run, &mut params, &desktop).unwrap(), pid);
        assert!(params.get(PARAM).is_none(), "taken out before the registration is read");
        let (_, _, mut params) = detached_request(&run, WINDOW_REGISTER, None);
        assert_eq!(verify_window_for(&run, &mut params, &desktop).unwrap_err().code, "person_required");
        // M1: a process with a pseudo-terminal of its own, outside the
        // runtime's tree, pairs as a person would, but is no window without
        // the key's proof; with it, it is.
        let (_, terminal, mut pairing) = detached_request_with(&run, WINDOW_REGISTER, None, true);
        assert!(terminal, "the helper has a terminal of its own");
        assert!(verify_peer_for(&run, &mut pairing, &desktop).is_ok(), "a terminal of its own passes where a person's would");
        let (_, _, mut params) = detached_request_with(&run, WINDOW_REGISTER, None, true);
        let error = verify_window_for(&run, &mut params, &desktop).unwrap_err();
        assert_eq!(error.code, "person_required");
        assert!(error.message.contains("window's key"), "{}", error.message);
        let (pid, _, mut params) = detached_request_with(&run, WINDOW_REGISTER, Some(&key), true);
        assert_eq!(verify_window_for(&run, &mut params, &desktop).unwrap(), pid);
        // PRO-507: proved with another key (the Keychain's was replaced since
        // the runtime pinned one), which only a restart repairs, and said so.
        let (_, _, mut params) = detached_request(&run, WINDOW_REGISTER, Some(&[44u8; 32]));
        let error = verify_window_for(&run, &mut params, &desktop).unwrap_err();
        assert_eq!(error.code, "person_required");
        assert!(error.message.contains(Refusal::OtherKey.says()), "{}", error.message);
        // Where no key is pinned, nothing proves the window.
        let (_, _, mut params) = detached_request_with(&run, WINDOW_REGISTER, Some(&key), true);
        assert!(verify_window_for(&run, &mut params, &Window::Headless).is_err());
        assert!(desktop.keyed() && !Window::Headless.keyed() && !Window::Unrecognisable.keyed());
        std::fs::write(run.join("done"), b"").unwrap();
    }

    #[test]
    fn a_person_in_a_terminal_of_their_own_is_let_through() {
        // A process in another session, with no tie to the "runtime": this
        // test's parent stands for the person's shell.
        let parent = parent_of(me()).unwrap();
        let unrelated = Command::new("sleep").arg("30").spawn().unwrap();
        let pid = unrelated.id() as libc::pid_t;
        // Judged against a "runtime" that is the sleeping process: the test
        // process did not descend from it.
        assert_eq!(judge(me(), pid, &HashSet::new()), None);
        assert_eq!(judge(parent, pid, &HashSet::new()), None);
        let mut unrelated = unrelated;
        unrelated.kill().unwrap();
        unrelated.wait().unwrap();
    }

    fn wait_for<T>(mut check: impl FnMut() -> Option<T>) -> Option<T> {
        for _ in 0..100 {
            if let Some(value) = check() {
                return Some(value);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        None
    }
}
