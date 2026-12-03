//! Pure-Rust self-re-exec loopback `SSH_ASKPASS` broker.
//!
//! OpenSSH invokes the TerminalX desktop executable itself in a headless askpass
//! mode (`SSH_ASKPASS=<current_exe>`, `SSH_ASKPASS_REQUIRE=force`). Prompt answers
//! travel exclusively over a nonce-authenticated `127.0.0.1` loopback TCP socket —
//! never through temporary files on disk or command-line arguments.
//!
//! Ported and adapted from MonoCode's MIT-licensed `ssh_askpass.rs`
//! (Copyright (c) MonoCode contributors, MIT License), hardened with CSPRNG
//! nonces (`OsRng`), constant-time verification (`subtle`), and bounded/one-shot
//! nonce consumption.

use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;
use subtle::ConstantTimeEq;

pub const ASKPASS_ADDRESS_ENV: &str = "TERMINALX_SSH_ASKPASS_ADDRESS";
pub const ASKPASS_SECRET_ENV: &str = "TERMINALX_SSH_ASKPASS_SECRET";
const MAX_LINE_BYTES: u64 = 16 * 1024;

/// Semantic category of an OpenSSH askpass prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AskpassPromptKind {
    HostKeyConfirm,
    Confirm,
    Passphrase,
    Password,
    Other,
}

#[derive(Debug, Serialize, Deserialize)]
struct AskpassRequest {
    secret: String,
    prompt: String,
    confirm: bool,
    #[serde(default)]
    kind: Option<AskpassPromptKind>,
}

/// Classify an OpenSSH prompt string + `SSH_ASKPASS_PROMPT` hint.
pub fn classify_prompt(prompt: &str, hint: &str) -> AskpassPromptKind {
    let lower = prompt.to_ascii_lowercase();
    if lower.contains("(yes/no/[fingerprint])")
        || lower.contains("authenticity of host")
        || lower.contains("fingerprint")
    {
        return AskpassPromptKind::HostKeyConfirm;
    }
    if hint.eq_ignore_ascii_case("confirm") || lower.contains("(yes/no)") {
        return AskpassPromptKind::Confirm;
    }
    if lower.contains("passphrase") {
        return AskpassPromptKind::Passphrase;
    }
    if lower.contains("password") || lower.contains("verification code") {
        return AskpassPromptKind::Password;
    }
    AskpassPromptKind::Other
}

/// Returns `true` when OpenSSH expects a yes/no confirmation answer.
pub fn is_confirmation_prompt(prompt: &str, hint: &str) -> bool {
    matches!(
        classify_prompt(prompt, hint),
        AskpassPromptKind::HostKeyConfirm | AskpassPromptKind::Confirm
    )
}

/// Entry point invoked very early in `main()` before GUI initialization.
///
/// If `TERMINALX_SSH_ASKPASS_ADDRESS` is set in the environment, connects to the
/// loopback broker, authenticates with the secret nonce, writes the answer to stdout,
/// and returns the process exit code (`0` on answered/confirmed, `1` on decline/error).
pub fn maybe_run() -> Option<i32> {
    let address = std::env::var(ASKPASS_ADDRESS_ENV).ok()?;
    let secret = std::env::var(ASKPASS_SECRET_ENV).ok();
    let prompt = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "SSH authentication".into());
    let hint = std::env::var("SSH_ASKPASS_PROMPT").unwrap_or_default();

    Some(run_client(&address, secret.as_deref(), &prompt, &hint).unwrap_or(1))
}

fn run_client(
    address_str: &str,
    secret: Option<&str>,
    prompt: &str,
    hint: &str,
) -> Result<i32, String> {
    let address: SocketAddr = address_str
        .parse()
        .map_err(|e| format!("Invalid askpass address: {e}"))?;
    if !address.ip().is_loopback() {
        return Err("Refusing non-loopback SSH_ASKPASS broker address".into());
    }
    let secret = secret.ok_or_else(|| "Missing SSH_ASKPASS nonce secret".to_string())?;
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(3))
        .map_err(|e| format!("Failed connecting to askpass broker: {e}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(130)))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| e.to_string())?;

    let kind = classify_prompt(prompt, hint);
    let confirm = matches!(
        kind,
        AskpassPromptKind::HostKeyConfirm | AskpassPromptKind::Confirm
    );
    let request = AskpassRequest {
        secret: secret.to_string(),
        prompt: prompt.to_string(),
        confirm,
        kind: Some(kind),
    };
    let payload = serde_json::to_string(&request).map_err(|e| e.to_string())?;
    writeln!(stream, "{payload}").map_err(|e| e.to_string())?;
    let line = read_bounded_line(&mut stream)?;
    let answer: Option<String> = serde_json::from_str(&line).map_err(|e| e.to_string())?;
    match answer {
        Some(answer) => {
            println!("{answer}");
            Ok(if confirm && answer != "yes" { 1 } else { 0 })
        }
        None => Ok(1),
    }
}

fn read_bounded_line(stream: &mut TcpStream) -> Result<String, String> {
    let mut line = String::new();
    BufReader::new(stream)
        .take(MAX_LINE_BYTES)
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    if !line.ends_with('\n') {
        return Err("SSH askpass message exceeded size limit or closed prematurely".into());
    }
    Ok(line)
}

fn generate_crypto_nonce_hex() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn constant_time_secret_eq(actual: &str, expected: &str) -> bool {
    let a = actual.as_bytes();
    let b = expected.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    bool::from(a.ct_eq(b))
}

/// Loopback TCP `SSH_ASKPASS` broker that authenticates OpenSSH callbacks with a
/// cryptographic nonce and shuts down cleanly when dropped.
pub struct AskpassBroker {
    address: SocketAddr,
    secret: String,
    stopped: Arc<AtomicBool>,
    uses: Arc<AtomicUsize>,
    max_uses: Option<usize>,
}

impl AskpassBroker {
    /// Start a broker allowing up to `max_uses` authenticated prompt exchanges
    /// (e.g. `Some(1)` for strict one-time nonce use, or `Some(8)` for a single
    /// SSH invocation that may ask for host-key trust + key passphrase).
    pub fn start_with_limit(
        max_uses: Option<usize>,
        handler: impl Fn(String, bool, AskpassPromptKind) -> Option<String> + Send + 'static,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let address = listener.local_addr().map_err(|e| e.to_string())?;
        let secret = generate_crypto_nonce_hex();
        let stopped = Arc::new(AtomicBool::new(false));
        let uses = Arc::new(AtomicUsize::new(0));

        let shutdown = Arc::clone(&stopped);
        let use_counter = Arc::clone(&uses);
        let expected = secret.clone();

        std::thread::Builder::new()
            .name("terminalx-ssh-askpass".into())
            .spawn(move || {
                while !shutdown.load(Ordering::Relaxed) {
                    if let Some(limit) = max_uses {
                        if use_counter.load(Ordering::Relaxed) >= limit {
                            break;
                        }
                    }
                    match listener.accept() {
                        Ok((mut stream, peer)) => {
                            if !peer.ip().is_loopback() {
                                continue;
                            }
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                            let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));

                            let request = read_bounded_line(&mut stream)
                                .ok()
                                .and_then(|line| serde_json::from_str::<AskpassRequest>(&line).ok());

                            let Some(request) = request else {
                                continue;
                            };
                            if !constant_time_secret_eq(&request.secret, &expected) {
                                continue;
                            }

                            let prev = use_counter.fetch_add(1, Ordering::AcqRel);
                            if let Some(limit) = max_uses {
                                if prev >= limit {
                                    break;
                                }
                            }

                            let kind = request.kind.unwrap_or_else(|| {
                                classify_prompt(&request.prompt, if request.confirm { "confirm" } else { "" })
                            });
                            let answer = handler(request.prompt, request.confirm, kind);
                            let encoded =
                                serde_json::to_string(&answer).unwrap_or_else(|_| "null".into());
                            let _ = writeln!(stream, "{encoded}");
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(25));
                        }
                        Err(_) => break,
                    }
                }
            })
            .map_err(|e| format!("Failed spawning askpass thread: {e}"))?;

        Ok(Self {
            address,
            secret,
            stopped,
            uses,
            max_uses,
        })
    }

    /// Start a strict one-time cryptographic nonce broker (single authenticated request).
    pub fn start_one_shot(
        handler: impl Fn(String, bool, AskpassPromptKind) -> Option<String> + Send + 'static,
    ) -> Result<Self, String> {
        Self::start_with_limit(Some(1), handler)
    }

    /// Start a session broker (bounded to 8 prompts for host-key + passphrase + retries).
    pub fn start(
        handler: impl Fn(String, bool, AskpassPromptKind) -> Option<String> + Send + 'static,
    ) -> Result<Self, String> {
        Self::start_with_limit(Some(8), handler)
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }

    pub fn uses(&self) -> usize {
        self.uses.load(Ordering::Relaxed)
    }

    pub fn max_uses(&self) -> Option<usize> {
        self.max_uses
    }

    /// Configure an OpenSSH `Command` to re-exec the current executable in askpass mode.
    pub fn configure(&self, command: &mut Command) -> Result<(), String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        command
            .env("SSH_ASKPASS", exe)
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env("DISPLAY", "terminalx:0")
            .env(ASKPASS_ADDRESS_ENV, self.address.to_string())
            .env(ASKPASS_SECRET_ENV, &self.secret);
        Ok(())
    }
}

impl Drop for AskpassBroker {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_host_key_passphrase_and_password_prompts() {
        assert_eq!(
            classify_prompt(
                "Are you sure you want to continue connecting (yes/no/[fingerprint])?",
                ""
            ),
            AskpassPromptKind::HostKeyConfirm
        );
        assert!(is_confirmation_prompt("Continue? (yes/no)", ""));
        assert!(is_confirmation_prompt("Allow?", "confirm"));
        assert_eq!(
            classify_prompt("Enter passphrase for key '/Users/a/.ssh/id_ed25519':", ""),
            AskpassPromptKind::Passphrase
        );
        assert!(!is_confirmation_prompt("Enter passphrase for key:", ""));
        assert_eq!(
            classify_prompt("ubuntu@gpu-1's password:", ""),
            AskpassPromptKind::Password
        );
    }

    #[test]
    fn rejects_non_loopback_addresses_before_connecting() {
        let err = run_client("198.51.100.5:2222", Some("abc"), "Passphrase?", "").unwrap_err();
        assert!(err.contains("non-loopback"));
    }

    #[test]
    fn one_shot_nonce_broker_rejects_wrong_secret_and_enforces_single_use() {
        let broker = AskpassBroker::start_one_shot(|prompt, confirm, kind| {
            assert_eq!(prompt, "Enter passphrase for key:");
            assert!(!confirm);
            assert_eq!(kind, AskpassPromptKind::Passphrase);
            Some("super-secret-passphrase".into())
        })
        .unwrap();

        // Wrong secret gets dropped with no response.
        let mut bad = TcpStream::connect(broker.address()).unwrap();
        bad.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        writeln!(
            bad,
            "{}",
            serde_json::to_string(&AskpassRequest {
                secret: "0000".into(),
                prompt: "ignored".into(),
                confirm: false,
                kind: None,
            })
            .unwrap()
        )
        .unwrap();
        assert!(read_bounded_line(&mut bad).is_err());
        assert_eq!(broker.uses(), 0);

        // Correct nonce succeeds once.
        let mut good = TcpStream::connect(broker.address()).unwrap();
        good.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        writeln!(
            good,
            "{}",
            serde_json::to_string(&AskpassRequest {
                secret: broker.secret.clone(),
                prompt: "Enter passphrase for key:".into(),
                confirm: false,
                kind: Some(AskpassPromptKind::Passphrase),
            })
            .unwrap()
        )
        .unwrap();
        let reply: Option<String> =
            serde_json::from_str(&read_bounded_line(&mut good).unwrap()).unwrap();
        assert_eq!(reply.as_deref(), Some("super-secret-passphrase"));
        assert_eq!(broker.uses(), 1);

        // Second attempt after one-shot exhaustion cannot obtain another secret.
        std::thread::sleep(Duration::from_millis(60));
        if let Ok(mut replay) = TcpStream::connect(broker.address()) {
            let _ = replay.set_read_timeout(Some(Duration::from_millis(400)));
            let _ = writeln!(
                replay,
                "{}",
                serde_json::to_string(&AskpassRequest {
                    secret: broker.secret.clone(),
                    prompt: "Replay?".into(),
                    confirm: false,
                    kind: None,
                })
                .unwrap()
            );
            assert!(read_bounded_line(&mut replay).is_err());
        }
    }

    #[test]
    fn configures_ssh_command_without_temp_files() {
        let broker = AskpassBroker::start(|_, _, _| Some("yes".into())).unwrap();
        let mut cmd = Command::new("ssh");
        broker.configure(&mut cmd).unwrap();
        let envs: BTreeMap<_, _> = cmd
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_string_lossy().to_string(), v?.to_string_lossy().to_string())))
            .collect();
        assert_eq!(envs.get("SSH_ASKPASS_REQUIRE").map(String::as_str), Some("force"));
        assert_eq!(envs.get("DISPLAY").map(String::as_str), Some("terminalx:0"));
        assert_eq!(
            envs.get(ASKPASS_ADDRESS_ENV).map(String::as_str),
            Some(broker.address().to_string().as_str())
        );
        assert_eq!(envs.get(ASKPASS_SECRET_ENV).map(String::len), Some(64));
        assert!(envs.contains_key("SSH_ASKPASS"));
    }

    use std::collections::BTreeMap;
}
