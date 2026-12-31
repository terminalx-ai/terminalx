//! `kill -9` while many sessions change at once.
//!
//! Changes that arrive together share one save, so what must hold is worth
//! checking against the real program and a real kill: a change that was
//! answered is on the disk, and the list can always be read. Twenty clients
//! rename their own session as fast as they are answered until the program is
//! killed in the middle of it, round after round in one home.

#![cfg(unix)]

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const CLIENTS: usize = 20;
const SESSIONS: usize = 300;

struct Runtime { child: Child, socket: PathBuf, token: String }

impl Drop for Runtime {
    fn drop(&mut self) { let _ = self.child.kill(); let _ = self.child.wait(); }
}

fn call(socket: &Path, token: &str, command: &str, params: Value) -> std::io::Result<Value> {
    let mut stream = UnixStream::connect(socket)?;
    stream.set_read_timeout(Some(Duration::from_secs(60)))?;
    writeln!(stream, "{}", json!({ "id": "1", "token": token, "command": command, "params": params }))?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line)?;
    serde_json::from_str(&line).map_err(std::io::Error::other)
}

impl Runtime {
    fn start(data: &Path) -> Self {
        let child = Command::new(env!("CARGO_BIN_EXE_terminalx-serve"))
            .arg("--data-dir").arg(data).args(["--idle-grace-seconds", "600"])
            .env_clear().env("PATH", "/usr/bin:/bin").env("HOME", data).env("TERMINALX_HOME", data)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
            .spawn().unwrap();
        let mut runtime = Self { child, socket: data.join("run/hooks.sock"), token: String::new() };
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            // The socket and token of the one before are still there until this one replaces them.
            if let Ok(token) = std::fs::read_to_string(data.join("run/control.token")) {
                runtime.token = token.trim().to_owned();
                if let Ok(status) = call(&runtime.socket, &runtime.token, "status", json!({})) {
                    if let Some(socket) = status["result"]["socket"].as_str() { runtime.socket = socket.into(); return runtime; }
                }
            }
            assert!(runtime.child.try_wait().unwrap().is_none(), "the runtime ended before it served");
            assert!(Instant::now() < deadline, "the runtime did not serve in time");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn kill(mut self) {
        self.child.kill().unwrap();
        assert_eq!(self.child.wait().unwrap().signal(), Some(libc::SIGKILL));
    }
}

/// The number in a title "client 3 said 41", for the client whose session it is.
fn said(session: &Value) -> u64 {
    session["title"].as_str().unwrap().rsplit(' ').next().unwrap().parse().unwrap()
}

#[test]
fn a_change_that_was_answered_survives_a_kill_and_the_list_stays_readable() {
    let home = tempfile::Builder::new().prefix("txk").tempdir_in("/tmp").unwrap();
    let data = home.path();
    std::fs::create_dir_all(data.join("sessions")).unwrap();
    std::fs::create_dir(data.join("repo")).unwrap();
    let repo = data.join("repo");
    let sessions: Vec<_> = (0..SESSIONS).map(|i| json!({
        "id": format!("s{i}"), "projectPath": repo, "cwd": repo, "title": format!("client {i} said 0"),
        "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z", "tabs": []
    })).collect();
    std::fs::write(data.join("sessions/index.json"), json!({ "sessions": sessions }).to_string()).unwrap();

    let asked: Arc<Vec<AtomicU64>> = Arc::new((0..CLIENTS).map(|_| AtomicU64::new(0)).collect());
    let answered: Arc<Vec<AtomicU64>> = Arc::new((0..CLIENTS).map(|_| AtomicU64::new(0)).collect());
    for round in 0..6u64 {
        let runtime = Runtime::start(data);
        let clients: Vec<_> = (0..CLIENTS).map(|i| {
            let (socket, token) = (runtime.socket.clone(), runtime.token.clone());
            let (asked, answered) = (asked.clone(), answered.clone());
            std::thread::spawn(move || loop {
                let next = asked[i].fetch_add(1, Ordering::SeqCst) + 1;
                match call(&socket, &token, "sessions.rename", json!({ "session": format!("s{i}"), "title": format!("client {i} said {next}") })) {
                    Ok(reply) if reply["ok"] == true => { answered[i].store(next, Ordering::SeqCst); }
                    Ok(reply) => panic!("the change was refused: {reply}"),
                    Err(_) => return,
                }
            })
        }).collect();
        // Another moment each round, and only once every client was answered in it.
        let before: Vec<_> = answered.iter().map(|count| count.load(Ordering::SeqCst)).collect();
        let deadline = Instant::now() + Duration::from_secs(60);
        while answered.iter().zip(&before).any(|(count, before)| count.load(Ordering::SeqCst) <= *before) {
            assert!(Instant::now() < deadline, "the runtime answered nobody");
            std::thread::sleep(Duration::from_millis(2));
        }
        std::thread::sleep(Duration::from_millis(37 * round % 150));
        runtime.kill();
        for client in clients { client.join().unwrap(); }

        let index: Value = serde_json::from_slice(&std::fs::read(data.join("sessions/index.json")).unwrap()).expect("the list can be read after a kill");
        let sessions = index["sessions"].as_array().unwrap();
        assert_eq!(sessions.len(), SESSIONS);
        for (i, session) in sessions.iter().take(CLIENTS).enumerate() {
            let (kept, answered, asked) = (said(session), answered[i].load(Ordering::SeqCst), asked[i].load(Ordering::SeqCst));
            assert!(kept >= answered, "round {round}: client {i} was answered for {answered}, and {kept} is on the disk");
            assert!(kept <= asked, "round {round}: client {i} asked for {asked}, and {kept} is on the disk");
        }
        assert!(sessions.iter().skip(CLIENTS).all(|session| said(session) == 0), "a session nobody changed is as it was");
    }
}
