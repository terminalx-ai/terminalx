//! Process-bounded owner lifecycle regressions. Shell children exercise Host
//! drain and cancellation only; they are not provider compatibility evidence.
#[cfg(unix)]
use crate::paths::Canonical;
use super::*;
use std::sync::mpsc;
use serde_json::json;

const CASE: &str = "TERMINALX_TEST_STDIO_OWNER_CASE";
const WAIT: Duration = Duration::from_secs(3);
static BEFORE_NATIVE_SPAWN: Mutex<Option<Box<dyn FnOnce() + Send>>> = Mutex::new(None);
pub(super) fn before_native_spawn() {
    let hook = BEFORE_NATIVE_SPAWN.lock().unwrap().take();
    if let Some(hook) = hook { hook(); }
}

type LineHook = Arc<dyn Fn(&str) + Send + Sync>;
/// Called with each line of Codex's before it is taken in, and before its end is.
static BEFORE_LINE: Mutex<Option<LineHook>> = Mutex::new(None);
static BEFORE_END: Mutex<Option<Arc<dyn Fn() + Send + Sync>>> = Mutex::new(None);
/// Called before a stop looks at the tab's Codex, and before the app ends one that is over.
static BEFORE_STOP: Mutex<Option<Box<dyn FnOnce() + Send>>> = Mutex::new(None);
static BEFORE_RETIRE: Mutex<Option<Box<dyn FnOnce() + Send>>> = Mutex::new(None);
pub(super) fn before_stop() {
    let hook = BEFORE_STOP.lock().unwrap().take();
    if let Some(hook) = hook { hook(); }
}
pub(super) fn before_retire() {
    let hook = BEFORE_RETIRE.lock().unwrap().take();
    if let Some(hook) = hook { hook(); }
}
pub(super) fn before_line(line: &str) {
    let hook = BEFORE_LINE.lock().unwrap().clone();
    if let Some(hook) = hook { hook(line); }
}
pub(super) fn before_end() {
    let hook = BEFORE_END.lock().unwrap().clone();
    if let Some(hook) = hook { hook(); }
}

thread_local! {
    static FULL_PIPE: std::cell::RefCell<Option<mpsc::Sender<()>>> = const { std::cell::RefCell::new(None) };
    static HANDOFF_FENCED: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    static EMPTY_WRITE: std::cell::Cell<Option<std::io::ErrorKind>> = const { std::cell::Cell::new(None) };
    static AFTER_EMPTY_WRITE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    static AFTER_PARTIAL_WRITE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    static WRITTEN: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
pub(super) fn try_write_stdin(child: &crate::harness::host::LiveChild, bytes: &[u8]) -> std::io::Result<usize> {
    if let Some(kind) = EMPTY_WRITE.with(|hook| hook.take()) { return Err(kind.into()); }
    let result = child.try_write_stdin(bytes);
    if let Ok(count) = result { WRITTEN.with(|written| written.set(written.get() + count)); }
    result
}
pub(super) fn after_partial_write() {
    let hook = AFTER_PARTIAL_WRITE.with(|hook| hook.borrow_mut().take());
    if let Some(run) = hook { run(); }
}
pub(super) fn after_empty_write() {
    let hook = AFTER_EMPTY_WRITE.with(|hook| hook.borrow_mut().take());
    if let Some(run) = hook { run(); }
}
pub(super) fn handoff_fenced() {
    HANDOFF_FENCED.with(|hook| { if let Some(run) = hook.borrow_mut().take() { run(); } });
}
pub(super) fn observed_full_pipe() {
    FULL_PIPE.with(|hook| { if let Some(tx) = hook.borrow_mut().take() { tx.send(()).unwrap(); } });
}

/// A fixture's own limits for Codex's version, in milliseconds: one while the
/// engine is chosen, one at the start.
pub(super) fn patience(limit: Duration) -> Option<Duration> {
    let name = if limit == CHOOSING { "TERMINALX_TEST_CODEX_CHOOSING_MS" } else { "TERMINALX_TEST_CODEX_STARTING_MS" };
    std::env::var(name).ok().map(|ms| Duration::from_millis(ms.parse().unwrap()))
}

pub(super) fn before_version_probe() {
    if std::env::var(CASE).as_deref() == Ok("share-slow-start") {
        // Delay asynchronous preparation beyond the fixture's protocol budget,
        // outside the real version probe's five-second deadline.
        std::thread::sleep(WAIT + Duration::from_secs(1));
    }
}

#[cfg(unix)]
#[test]
fn empty_write_retries_revalidate_mobile_and_shared_authority() {
    for mobile in [true, false] {
        for kind in [std::io::ErrorKind::WouldBlock, std::io::ErrorKind::Interrupted] {
            let _home = store::temp_home();
            let root = store::root().unwrap();
            let session: index::SessionEntry = serde_json::from_value(json!({
                "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
                "created":index::now(), "modified":index::now(),
                "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
            })).unwrap();
            index::save(&[session]).unwrap();
            let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
                Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
                Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
            let rt_arc = manager.runtime("stdio-owner", "tab").unwrap();
            let mut engine = Stdio::new(root.to_string_lossy().into_owned(), String::new(), None, "auto".into(), None);
            engine.thread = Some("thread".into());
            engine.ready = true;
            let frame = engine.prompt("revocable prompt".into(), vec![]).unwrap().into_iter().find_map(|action| match action {
                StdioAction::Write(frame) => Some(frame), _ => None,
            }).unwrap();
            let launch = engine.launch.clone();
            let mut rt = rt_arc.lock().unwrap();
            rt.engine = Engine::CodexStdio(engine);
            let seq = manager.publish(&mut rt, Payload::UserMessage { author: None, bot: None, text: "revocable prompt".into(), images: vec![], files: Vec::new(), baseline: None, queued: true, cwd: None }, None).seq;
            rt.stdio_followups.active = Some((seq, false));
            rt.open_turn();
            let sink = Arc::new(StdioSink { manager: manager.clone(), rt: rt_arc.clone(), launch: launch.clone(), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) });
            let args = vec!["-c".into(), "cat > received".into()];
            let child = manager.host.spawn(&rt.key(), SpawnSpec { program: Path::new("/bin/sh"), args: &args, cwd: &root, env: &[], unset: &[] }, sink).unwrap();
            rt.child_pid = Some(child.pid);
            rt.child = Some(child.clone());
            drop(rt);

            let mut authority = Authority { collaboration: None, session: "stdio-owner".into(), tab: "tab".into(), seq: Some(seq), mobile: None, shared: None, privacy: None, portfolio_manager: false };
            let lifetime = crate::local_runtime::Lifetime::new(Duration::from_secs(60));
            let revoking = manager.clone();
            if mobile {
                store::write_json(&root.join("devices.json"), &json!({"devices":[{
                    "id":"driver","label":"Fixture","platform":"test","token":"fixture-hash",
                    "scope":"driver","provenance":"explicit","bindingGeneration":0,"createdAt":index::now()
                }]})).unwrap();
                let lease = lifetime.command("runtime.attach", json!({"protocol":1})).unwrap();
                let actor: crate::local_runtime::mobile::Actor = serde_json::from_value(json!({"epoch":lease["epoch"],"lease":lease["lease"],"generation":1,"userId":null})).unwrap();
                manager.mobile.register(&lifetime, actor.clone(), "connection", "driver").unwrap();
                authority.mobile = Some(manager.mobile.permit(&actor, "connection", "stdio-owner", "tab").unwrap());
                AFTER_EMPTY_WRITE.with(|hook| *hook.borrow_mut() = Some(Box::new(move || { revoking.mobile.revoke_device(&actor, "driver").unwrap(); })));
            } else {
                let now = chrono::Utc::now().timestamp_millis();
                let mut share = crate::local_sharing::tests::fixture();
                let link = share.links.get_mut("link").unwrap();
                link.settings.expires_at = now + 3_600_000;
                link.credential_expires_at = now + 3_600_000;
                let mut guest = crate::local_sharing::tests::guest("guest-connection", "alice");
                guest.verified_until = now + 3_600_000;
                share.join(guest, now).unwrap();
                authority.shared = Some(share.write_permit("guest-connection", "tab").unwrap());
                manager.sharing.lock().unwrap().sessions.insert("stdio-owner".into(), share);
                AFTER_EMPTY_WRITE.with(|hook| *hook.borrow_mut() = Some(Box::new(move || { revoking.sharing.lock().unwrap().sessions.remove("stdio-owner"); })));
            }
            EMPTY_WRITE.with(|hook| hook.set(Some(kind)));
            WRITTEN.with(|written| written.set(0));
            manager.write_codex_frame(&Arc::downgrade(&rt_arc), &launch, frame, Some(authority), None, None).unwrap();
            let written = WRITTEN.with(|written| written.get());
            let events: Vec<AgentEvent> = store::read_lines(&store::log_path("stdio-owner", "tab").unwrap()).unwrap();
            let usable = matches!(&rt_arc.lock().unwrap().engine, Engine::CodexStdio(engine) if !engine.blocked && !engine.exited);
            manager.stop("stdio-owner", "tab").unwrap();
            assert_eq!(written, 0, "mobile={mobile}, error={kind:?}: revoked prompt reached stdin");
            assert!(usable);
            assert!(events.iter().any(|event| matches!(event.payload, Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } if prompt_seq == seq)));
        }
    }
}

#[test]
fn recreated_runtime_reconciles_pending_prompts_and_acknowledged_turns() {
    for state in ["pending", "acknowledged", "started", "active-with-pending", "completed", "completed-with-pending", "withdrawn", "other-conversation", "live"] {
        let _home = store::temp_home();
        let root = store::root().unwrap();
        let session: index::SessionEntry = serde_json::from_value(json!({
            "id":"stdio-recovery", "projectPath":root, "cwd":root, "title":"fixture",
            "created":index::now(), "modified":index::now(),
            "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
        })).unwrap();
        index::save(&[session]).unwrap();
        let make_manager = || SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
            Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
            Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
        let manager = make_manager();
        let rt_arc = manager.runtime("stdio-recovery", "tab").unwrap();
        let mut rt = rt_arc.lock().unwrap();
        let user = |text: &str| Payload::UserMessage { author: None, bot: None, text: text.into(), images: vec![], files: Vec::new(), baseline: None, queued: true, cwd: None };
        let first = manager.publish(&mut rt, user("first"), None).seq;
        if matches!(state, "acknowledged" | "started" | "active-with-pending" | "completed" | "completed-with-pending") {
            manager.publish(&mut rt, Payload::PromptAbsorbed { prompt_seq: first }, None);
        }
        if matches!(state, "started" | "active-with-pending" | "completed" | "completed-with-pending") {
            manager.publish(&mut rt, Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: Some(first), started_by: None, initiating_prompt: None }, None);
        }
        let pending = if matches!(state, "active-with-pending" | "completed-with-pending") {
            manager.publish(&mut rt, user("follow-up"), None).seq
        } else { first };
        if matches!(state, "completed" | "completed-with-pending") {
            manager.publish(&mut rt, Payload::TurnCompleted { status: TurnStatus::Ok, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }, None);
        }
        if state == "withdrawn" { manager.publish(&mut rt, Payload::PromptWithdrawn { prompt_seq: first, unconfirmed: false }, None); }
        if state == "other-conversation" {
            manager.publish(&mut rt, Payload::Conversation { id: Some("new".into()), harness: "codex".into(), resumed: false }, None);
        }
        if state == "live" {
            rt.open_turn();
            rt.status = TabStatus::InProgress;
            rt.queued.push(PendingMessage { message: QueuedMessage { id: first.to_string(), text: "first".into(), images: vec![] }, privacy: None, seq: first });
        }
        drop(rt);
        // The new manager has neither the previous writer nor its queue.
        let reopened = if state == "live" { manager.clone() } else { make_manager() };
        let events = reopened.load_events("stdio-recovery", "tab").unwrap();
        let withdrawn: Vec<_> = events.iter().filter_map(|event| match event.payload {
            Payload::PromptWithdrawn { prompt_seq, unconfirmed } => Some((prompt_seq, unconfirmed)), _ => None,
        }).collect();
        let expected = match state {
            "pending" | "active-with-pending" | "completed-with-pending" => vec![(pending, true)],
            "withdrawn" => vec![(first, false)],
            _ => vec![],
        };
        assert_eq!(withdrawn, expected, "{state}");
        let rt = reopened.runtime("stdio-recovery", "tab").unwrap();
        let expected_recovery = match state {
            "acknowledged" | "started" | "active-with-pending" => Some(RecoveryKind::Disconnected),
            "pending" | "completed-with-pending" => Some(RecoveryKind::DeliveryUnconfirmed),
            _ => None,
        };
        assert_eq!(rt.lock().unwrap().recovery, expected_recovery, "{state}");
        if matches!(state, "pending" | "completed-with-pending") {
            let saved = unsent::said_in(&store::log_path("stdio-recovery", "tab").unwrap(), None);
            assert_eq!(saved.since.last().unwrap().seq, pending, "{state}: restore by prompt identity");
            assert!(saved.since.last().unwrap().unconfirmed);
            assert!(reopened.resend_unsent("stdio-recovery", "tab", true).unwrap_err().to_string().contains("unconfirmed"));
        }
        assert!(events.iter().any(|event| matches!(&event.payload, Payload::UserMessage { text, .. } if text == "first")));
        assert_eq!(rt.lock().unwrap().queued.len(), usize::from(state == "live"));
        let again = reopened.load_events("stdio-recovery", "tab").unwrap();
        assert_eq!(again.iter().filter(|event| matches!(event.payload, Payload::PromptWithdrawn { .. })).count(), expected.len(), "repeated load: {state}");
        if state != "live" {
            let restarted = make_manager();
            let again = restarted.load_events("stdio-recovery", "tab").unwrap();
            assert_eq!(again.iter().filter(|event| matches!(event.payload, Payload::PromptWithdrawn { .. })).count(), expected.len(), "second restart: {state}");
        }
    }
}

#[test]
fn owned_stdio_lifecycle_is_process_bounded() {
    for case in ["admission-drain", "retain-drained-child", "full-input-pipe", "expired-input-pipe", "stale-control", "private-diagnostics", "refused-handshake", "refused-exit", "resume-thread", "resume-other-thread", "settings", "to-terminal",
        "phone-input", "phone-compact", "phone-revoked", "phone-reconcile-race", "share-input", "share-slow-start", "share-ended", "host-while-shared",
        "continuation-delivered", "continuation-undelivered", "continuation-stopped", "resend-after-restart", "resend-no-helper-tools",
        "native-fallback-send", "native-fallback-start", "native-supported-start", "cloud-launch", "local-launch", "outside-project-approved", "outside-project-unapproved", "outside-project-changes", "outside-project-cloud", "outside-project-terminal", "outside-project-terminal-unapproved", "outside-project-terminal-ordinary", "outside-project-terminal-ordinary-unapproved", "streamed-reply", "streamed-stopped",
        "mailbox-after-refusal", "mailbox-turn-failed", "mailbox-route-gone", "mailbox-route-sign-in", "mailbox-route-outage", "mailbox-route-start-fails", "mailbox-cli-waiting", "busy-while-working", "queued-while-working", "queued-stop", "queued-interrupt", "queued-share-ended", "queued-overflow", "handover-stop", "handover-exit", "handover-descendant"] {
        let dir = tempfile::tempdir().unwrap();
        let log = std::fs::File::create(dir.path().join("child.log")).unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "session::codex_stdio::tests::child_fixture", "--nocapture"])
            .env(CASE, case).env("TERMINALX_HOME", dir.path().join("store"))
            .stdin(std::process::Stdio::null()).stdout(log.try_clone().unwrap()).stderr(log)
            .spawn().unwrap();
        let until = Instant::now() + Duration::from_secs(15);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() { break status; }
            if Instant::now() >= until {
                child.kill().unwrap(); child.wait().unwrap();
                panic!("{case}: owner lifecycle exceeded process deadline");
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(status.success(), "{case}: {}", std::fs::read_to_string(dir.path().join("child.log")).unwrap());
    }
}

/// Exercise the actual stdout reader and watcher together: activity during a
/// long turn must renew the silence deadline, and stale launch output cannot.
#[test]
fn codex_stdout_renews_activity_and_clears_only_watcher_timeouts() {
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-activity", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let rt = manager.runtime("stdio-activity", "tab").unwrap();
    let mut engine = Stdio::new(root.to_string_lossy().into_owned(), String::new(), None, "auto".into(), None);
    engine.thread = Some("thread".into());
    engine.ready = true;
    let launch = engine.launch.clone();
    let sink = StdioSink { manager: manager.clone(), rt: rt.clone(), launch, startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) };
    let patience = recovery::Patience::DEFAULT;
    {
        let mut rt = rt.lock().unwrap();
        rt.engine = Engine::CodexStdio(engine);
        rt.open_turn();
        rt.status = TabStatus::InProgress;
        rt.last_activity = Instant::now() - patience.stall - Duration::from_secs(1);
    }
    // A tool result, rather than assistant text, must count as activity too.
    let frame = json!({"method":"item/completed", "params":{"threadId":"thread", "turnId":"turn",
        "item":{"id":"tool", "type":"commandExecution", "status":"completed", "exitCode":0, "aggregatedOutput":"ok"}}}).to_string();
    sink.stdout_line(frame.clone());
    manager.watch_tabs(patience, Instant::now(), |_| None);
    assert_eq!(rt.lock().unwrap().recovery, None, "recent native output must not be called a five-minute stall");
    assert_eq!(rt.lock().unwrap().status, TabStatus::InProgress);

    // Genuine silence still warns. The next tool result clears that guess
    // immediately and starts a fresh deadline, without another user prompt.
    let deadline = rt.lock().unwrap().last_activity + patience.stall;
    manager.watch_tabs(patience, deadline, |_| None);
    assert_eq!(rt.lock().unwrap().recovery, Some(RecoveryKind::Timeout));
    let stale = StdioSink { manager: manager.clone(), rt: rt.clone(), launch: Arc::new(()), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) };
    let before = rt.lock().unwrap().last_activity;
    stale.stdout_line(frame.clone());
    assert_eq!(rt.lock().unwrap().last_activity, before);
    assert_eq!(rt.lock().unwrap().recovery, Some(RecoveryKind::Timeout));
    sink.stdout_line(frame.clone());
    assert_eq!(rt.lock().unwrap().recovery, None);
    manager.watch_tabs(patience, Instant::now(), |_| None);
    assert_eq!(rt.lock().unwrap().status, TabStatus::InProgress);

    // An explicit provider failure is not a silence guess. Do not erase it
    // just because more transport output arrives.
    manager.needs_recovery(&mut rt.lock().unwrap(), RecoveryKind::SignedOut, crate::recovery_log::Source::SignIn);
    sink.stdout_line(frame);
    assert_eq!(rt.lock().unwrap().recovery, Some(RecoveryKind::SignedOut));
}

#[cfg(unix)]
struct GateSink {
    sink: StdioSink,
    entered: mpsc::Sender<()>,
    release: Mutex<mpsc::Receiver<()>>,
    settled: mpsc::Sender<()>,
}
#[cfg(unix)]
impl Sink for GateSink {
    fn stdout_line(&self, line: String) {
        self.entered.send(()).unwrap();
        self.release.lock().unwrap().recv_timeout(WAIT).unwrap();
        self.sink.stdout_line(line);
        self.settled.send(()).unwrap();
    }
    fn stderr_line(&self, line: String) { self.sink.stderr_line(line); }
    fn stdout_closed(&self, end: crate::harness::host::ReaderEnd) { self.sink.stdout_closed(end); }
    fn exited(&self, pid: u32, code: Option<i32>) { self.sink.exited(pid, code); }
    fn drained(&self, receipt: &TerminalReceipt) { self.sink.drained(receipt); }
}

/// Stands in for Codex at the process boundary: answers the version probe and
/// the handshake, records each frame it is sent, and plays one turn per
/// `turn/start` or manual compaction until its input closes. While a `hold`
/// file exists it does not answer the thread request, so a test can act
/// between a send and the write of its prompt. A `mode` file beside it, read
/// for each frame, makes it exit after `initialize` (`die`) or never answer
/// the thread request (`hang`). Shell built-ins keep helper-process startup
/// out of the protocol's existing deadlines.
#[cfg(unix)]
const RESUMING_CODEX: &str = r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi
here=${0%/*}
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$here/received"
  id=${line#'{"id":'}
  id=${id%%,*}
  mode=
  if [ -f "$here/mode" ]; then IFS= read -r mode < "$here/mode"; fi
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id"; [ "$mode" = die ] && exit 0 ;;
    *'"method":"thread/start"'*|*'"method":"thread/resume"'*)
      while [ -f "$here/hold" ]; do sleep 0.02; done
      if [ "$mode" != hang ]; then
        IFS= read -r answer < "$here/answer"
        printf '{"id":%s,"result":{"thread":{"id":"%s"}}}\n' "$id" "$answer"
      fi ;;
    *'"method":"thread/compact/start"'*)
      printf '{"id":%s,"result":{}}\n' "$id"
      printf '{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-%s"}}}\n' "$id"
      printf '{"method":"item/started","params":{"threadId":"thread-1","turnId":"turn-%s","item":{"type":"contextCompaction","id":"c%s"}}}\n' "$id" "$id"
      printf '{"method":"item/completed","params":{"threadId":"thread-1","turnId":"turn-%s","item":{"type":"contextCompaction","id":"c%s"}}}\n' "$id" "$id"
      printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-%s","status":"completed"}}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-%s"}}}\n' "$id" "$id"
      printf '{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-%s"}}}\n' "$id"
      printf '{"method":"item/agentMessage/delta","params":{"threadId":"thread-1","turnId":"turn-%s","itemId":"m%s","delta":"resumed"}}\n' "$id" "$id"
      printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-%s","status":"completed"}}}\n' "$id" ;;
  esac
done
"#;

/// Codex can be slow to answer: a busy computer, or the system's check of a
/// program just updated. That is not an old Codex and not a missing one.
#[cfg(unix)]
#[test]
fn a_codex_that_answers_late_still_takes_the_message() {
    slow_codex_case("slow-codex-late");
}

#[cfg(unix)]
#[test]
fn a_codex_that_never_answers_leaves_the_message_to_be_sent_again() {
    slow_codex_case("slow-codex-silent");
}

#[cfg(unix)]
#[test]
fn an_old_codex_that_answers_late_moves_to_the_terminal_with_the_next_message() {
    slow_codex_case("slow-codex-old");
}

#[cfg(unix)]
#[test]
fn stop_ends_a_start_that_waits_for_codex_and_nothing_is_sent_later() {
    slow_codex_case("slow-codex-stopped");
}

/// What is asked of Codex to choose a tab's engine, or to start it in the terminal, is asked before the admission that
/// every other tab's messages and starts wait for.
#[cfg(unix)]
#[test]
fn a_codex_that_never_answers_keeps_no_other_tab_waiting() {
    std::thread::scope(|scope| for case in ["silent-codex-native-send", "silent-codex-native-open", "silent-codex-terminal-send", "silent-codex-terminal-open"] {
        scope.spawn(move || slow_codex_case(case));
    });
}

#[cfg(unix)]
fn silent_codex_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap();
    std::env::set_var("CODEX_HOME", root.join("user-codex"));
    std::env::set_var("TERMINALX_TEST_CODEX_STARTING_MS", "300");
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), "#!/bin/sh\necho \"$*\" >> \"$(dirname \"$0\")/asked\"\nexec sleep 600\n").unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    let transport = if case.contains("native") { "experimentalCodexStdio" } else { "pty" };
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":transport, "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let work = std::thread::spawn({
        let (manager, sends) = (manager.clone(), case.ends_with("send"));
        move || if sends { manager.send("stdio-owner", "tab", "hello".into(), Vec::new()).map(|_| ()) } else { manager.ensure_started("stdio-owner", "tab") }
    });
    let until = Instant::now() + Duration::from_secs(20);
    while !bin.join("asked").exists() {
        assert!(Instant::now() < until, "{case}: Codex was asked nothing");
        std::thread::sleep(Duration::from_millis(5));
    }
    let mut longest = Duration::ZERO;
    while !work.is_finished() {
        let at = Instant::now();
        drop(crate::issue_pipeline::admission::lock_for("another", "tab"));
        longest = longest.max(at.elapsed());
        std::thread::sleep(Duration::from_millis(5));
    }
    let _ = work.join().unwrap();
    assert!(longest < Duration::from_secs(2), "{case}: another tab waited {longest:?}; asked: {}", std::fs::read_to_string(bin.join("asked")).unwrap());
    let _ = manager.stop("stdio-owner", "tab");
}

#[cfg(unix)]
fn slow_codex_case(case: &str) {
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "session::codex_stdio::tests::child_fixture", "--nocapture"])
        .env(CASE, case).output().unwrap();
    assert!(out.status.success(), "{case}\n{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
}

#[cfg(unix)]
fn slow_codex_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap();
    std::env::set_var("CODEX_HOME", root.join("user-codex"));
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    // It waits as long as `slow` says before it tells its version.
    let slow = if case == "slow-codex-old" { FIRST_LAUNCH_CODEX } else { CLOUD_CODEX }
        .replacen("#!/bin/sh\n", "#!/bin/sh\ncase \"$*\" in *--version) sleep \"$(cat \"$(dirname \"$0\")/slow\")\" ;; esac\n", 1);
    std::fs::write(bin.join("codex"), slow).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(bin.join("version"), "codex-cli 0.163.0\n").unwrap();
    std::fs::write(bin.join("slow"), match case { "slow-codex-late" => "6", "slow-codex-old" => "2", _ => "600" }).unwrap();
    // The late one meets the real limits.
    if case != "slow-codex-late" { std::env::set_var("TERMINALX_TEST_CODEX_CHOOSING_MS", "300"); }
    if case == "slow-codex-silent" { std::env::set_var("TERMINALX_TEST_CODEX_STARTING_MS", "300"); }
    assert!(crate::binpath::set_priority_dir(&bin));
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let events = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap_or_default();
    let transport = || index::get("stdio-owner").unwrap().tab("tab").unwrap().transport;
    let prompts = || std::fs::read_to_string(bin.join("received")).unwrap_or_default().lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
        .filter(|frame| frame["method"] == "turn/start")
        .map(|frame| frame["params"]["input"][0]["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let wait = |why: &str, done: &dyn Fn() -> bool| {
        let until = Instant::now() + Duration::from_secs(40);
        while !done() {
            assert!(Instant::now() < until, "{case}: {why}: {:?}; provider received: {:?}", events().iter().map(|event| &event.payload).collect::<Vec<_>>(), prompts());
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let ended = |turns: usize| events().iter().filter(|event| matches!(event.payload, Payload::TurnCompleted { .. })).count() == turns;
    manager.send("stdio-owner", "tab", "keep my words".into(), Vec::new()).unwrap();
    assert_eq!(transport(), AgentTransport::ExperimentalCodexStdio, "{case}: a slow answer is no reason to leave native Codex");
    if case == "slow-codex-stopped" {
        // Well into the wait of the start, which has its real limit here.
        std::thread::sleep(Duration::from_secs(1));
        manager.stop("stdio-owner", "tab").unwrap();
        assert!(ended(1), "the turn is closed");
        std::fs::write(bin.join("slow"), "0").unwrap();
        std::thread::sleep(Duration::from_secs(1));
        assert!(!bin.join("received").exists(), "Codex was started after Stop");
        manager.send("stdio-owner", "tab", "next".into(), Vec::new()).unwrap();
        wait("the next message", &|| ended(2));
        assert_eq!(prompts(), ["next"], "the stopped one is not sent later");
        manager.stop("stdio-owner", "tab").unwrap();
        return;
    }
    wait("the first turn ends", &|| ended(1));
    if case == "slow-codex-late" {
        assert_eq!(prompts(), ["keep my words"]);
        assert!(!events().iter().any(|event| matches!(event.payload, Payload::Error { .. })), "{:?}", events().iter().map(|event| &event.payload).collect::<Vec<_>>());
        manager.stop("stdio-owner", "tab").unwrap();
        return;
    }
    let rt = manager.runtime("stdio-owner", "tab").unwrap();
    wait("the chat asks for the person", &|| rt.lock().unwrap().recovery == Some(RecoveryKind::Unsent));
    let said = events();
    let sent = said.iter().find(|event| matches!(&event.payload, Payload::UserMessage { text, .. } if text == "keep my words")).expect("the text stays in the chat").seq;
    assert!(said.iter().any(|event| matches!(event.payload, Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } if prompt_seq == sent)), "it is offered again: {said:?}");
    let why = said.iter().find_map(|event| match &event.payload { Payload::Error { detail, .. } => detail.clone(), _ => None }).unwrap();
    assert!(prompts().is_empty(), "nothing was sent");
    if case == "slow-codex-old" {
        assert!(why.contains("0.163.0") && why.contains("Update Codex"), "{why}");
        manager.send("stdio-owner", "tab", "again".into(), Vec::new()).unwrap();
        assert_eq!(transport(), AgentTransport::Pty, "now it is known to be too old");
        manager.stop("stdio-owner", "tab").unwrap();
        return;
    }
    assert!(why.contains("did not answer") && why.contains("Send it again"), "{why}");
    // No Stop in between: the same tab, once Codex answers.
    std::fs::write(bin.join("slow"), "0").unwrap();
    std::env::remove_var("TERMINALX_TEST_CODEX_CHOOSING_MS");
    std::env::remove_var("TERMINALX_TEST_CODEX_STARTING_MS");
    manager.send("stdio-owner", "tab", "keep my words".into(), Vec::new()).unwrap();
    wait("the message goes through", &|| prompts() == ["keep my words"] && ended(2));
    assert_eq!(transport(), AgentTransport::ExperimentalCodexStdio);
    manager.stop("stdio-owner", "tab").unwrap();
}

/// PRO-478: native Codex runs no hooks, so a bot's gate meets its approval
/// requests. At Read and report a `git push` is refused: the card says why and
/// Codex is told no at once. At Ask before outward actions it waits on the card,
/// which says why it asks.
#[cfg(unix)]
#[test]
fn a_bots_gate_answers_native_codex_approvals() {
    for case in ["bot-approval-refused", "bot-approval-asked", "bot-approval-own-chat", "bot-approval-not-once"] {
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "session::codex_stdio::tests::child_fixture", "--nocapture"])
            .env(CASE, case).output().unwrap();
        assert!(out.status.success(), "{case}\n{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    }
}

/// Codex's app server, whose connection the test tries: each turn ends at once, except as `mode` says. Whatever stands
/// in `say` is sent as it is, once.
#[cfg(unix)]
const TRIED_CODEX: &str = r#"#!/bin/sh
here=${0%/*}
if [ "$1" = "--version" ]; then echo "codex-cli 0.180.0"; exit 0; fi
echo launched >> "$here/launches"
( while [ -d "$here" ]; do if mv "$here/say" "$here/said" 2>/dev/null; then cat "$here/said"; fi; sleep 0.02; done ) &
trap 'kill $! 2>/dev/null' EXIT
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$here/received"
  id=${line#'{"id":'}
  id=${id%%,*}
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"thread/start"'*|*'"method":"thread/resume"'*) printf '{"id":%s,"result":{"thread":{"id":"thread-1"}}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      IFS= read -r mode < "$here/mode"
      printf '{"id":%s,"result":{"turn":{"id":"turn"}}}\n' "$id"
      printf '{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn"}}}\n'
      [ "$mode" = open ] && continue
      [ "$mode" = stubborn ] && { trap '' TERM; continue; }
      printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn","status":"completed"}}}\n'
      [ "$mode" = leave ] && exit 0
      [ "$mode" = linger ] && { trap - EXIT; exit 0; } ;;
  esac
done
"#;

#[cfg(unix)]
fn tried_codex_case(case: &str) {
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "session::codex_stdio::tests::child_fixture", "--nocapture"])
        .env(CASE, case).output().unwrap();
    assert!(out.status.success(), "{case}\n{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
}

/// Nothing was asked of it, so nothing is lost: the next message starts Codex again on the same thread.
#[cfg(unix)]
#[test]
fn a_codex_that_ends_while_idle_is_started_again_by_the_next_message() { tried_codex_case("tried-codex-leaves"); }

/// Its process is seen to end before its last lines are read: the turn they end is finished, and not cut off.
#[cfg(unix)]
#[test]
fn a_turn_codex_finished_before_it_ended_is_finished() { tried_codex_case("tried-codex-leaves-unread"); }

/// Nobody has noticed that it ended when the next message is sent.
#[cfg(unix)]
#[test]
fn a_message_to_a_codex_that_has_just_ended_starts_another() { tried_codex_case("tried-codex-leaves-unseen"); }

/// What it left running keeps its output open: that is ended first, and no other session's message waits meanwhile.
#[cfg(unix)]
#[test]
fn a_message_that_waits_for_the_end_of_codex_holds_no_other_session_up() { tried_codex_case("tried-codex-lingers"); }

/// It ends after the message was sent and before a byte of it was written: the message was certainly not received.
#[cfg(unix)]
#[test]
fn a_message_that_was_never_written_is_not_called_unconfirmed() { tried_codex_case("tried-codex-unwritten"); }

/// Codex may begin a turn of its own just as a message is on its way: the message waits for that turn, as any message
/// sent while Codex works.
#[cfg(unix)]
#[test]
fn a_message_that_codex_forestalls_waits_for_its_turn() { tried_codex_case("tried-codex-forestalls"); }

/// A connection that broke in a turn ends that turn, and its Codex: no Stop is asked for before the next message, and
/// the loss is told once.
#[cfg(unix)]
#[test]
fn a_connection_that_breaks_needs_no_stop_before_the_next_message() { tried_codex_case("tried-codex-breaks"); }

/// The app is still ending the Codex of a connection that broke when the person presses Stop: that waits for it, and
/// is not refused.
#[cfg(unix)]
#[test]
fn a_stop_while_the_app_ends_a_broken_connection_waits_for_it() { tried_codex_case("tried-codex-stopped"); }

/// The app begins to end it, or has ended it, just after the stop saw a Codex in the tab.
#[cfg(unix)]
#[test]
fn a_stop_the_app_is_just_ahead_of_is_not_refused() {
    for case in ["tried-codex-stopped-ending", "tried-codex-stopped-ended"] { tried_codex_case(case); }
}

/// The runtime ends in order, by a signal or by stopping every tab: what nobody has seen yet, and what needs somebody,
/// is there after it. A turn that was cut off goes on and says so, and if that comes to nothing somebody is asked.
#[cfg(unix)]
#[test]
fn an_orderly_end_leaves_a_codex_chat_as_nobody_had_looked_at_it() {
    for case in ["unread-signal", "unread-stopped", "warned-signal", "warned-stopped", "cut-signal", "cut-stopped"] { tried_codex_case(&format!("tried-codex-ends-{case}")); }
}

/// The runtime is killed while a card waits: the next one tells Codex of the command that ran, and not of the one that
/// nobody had allowed.
#[cfg(unix)]
#[test]
fn a_command_that_waited_for_its_permission_is_not_called_one_that_may_have_run() { tried_codex_case("tried-codex-killed-asking"); }

/// An agent Codex started asks on the same connection: the person is shown its request, and the answer reaches it.
#[cfg(unix)]
#[test]
fn an_agents_request_is_the_persons_to_answer() { tried_codex_case("tried-codex-agent"); }

#[cfg(unix)]
fn tried_codex_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap().canonicalize().unwrap();
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), TRIED_CODEX).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let mode = |mode: &str| std::fs::write(bin.join("mode"), format!("{mode}\n")).unwrap();
    // Written beside it and moved there, so it is never read half written.
    let say = |frames: &str| { std::fs::write(bin.join("next"), frames).unwrap(); std::fs::rename(bin.join("next"), bin.join("say")).unwrap(); };
    assert!(crate::binpath::set_priority_dir(&bin));
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "providerSessionId":"thread-1", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)), Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    struct Owner(SessionManager);
    impl Drop for Owner { fn drop(&mut self) { let _ = self.0.stop("stdio-owner", "tab"); } }
    let _owner = Owner(manager.clone());
    let rt = manager.runtime("stdio-owner", "tab").unwrap();
    let events = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap_or_default();
    let prompts = || std::fs::read_to_string(bin.join("received")).unwrap_or_default().lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()).filter(|frame| frame["method"] == "turn/start")
        .map(|frame| frame["params"]["input"][0]["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let launches = || std::fs::read_to_string(bin.join("launches")).unwrap_or_default().lines().count();
    let wait = |why: &str, done: &dyn Fn() -> bool| {
        let until = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < until, "{case}: {why}: {:?}; prompts: {:?}", events().iter().map(|event| &event.payload).collect::<Vec<_>>(), prompts());
            std::thread::sleep(Duration::from_millis(10));
        }
    };
    let ended = |turns: usize| events().iter().filter(|event| matches!(event.payload, Payload::TurnCompleted { .. })).count() == turns;
    let warned = || events().iter().filter(|event| matches!(event.payload, Payload::Error { .. } | Payload::Recovery { kind: Some(_) })).map(|event| format!("{:?}", event.payload)).collect::<Vec<_>>();
    let send = |text: &str| manager.send("stdio-owner", "tab", text.into(), Vec::new());
    let over = Arc::new(std::sync::atomic::AtomicBool::new(false));
    match case {
        "tried-codex-leaves-unread" => {
            let rt = Arc::downgrade(&rt);
            let first = std::sync::atomic::AtomicBool::new(true);
            *BEFORE_LINE.lock().unwrap() = Some(Arc::new(move |line| {
                if !line.contains("turn/completed") || !first.swap(false, std::sync::atomic::Ordering::SeqCst) { return; }
                let until = Instant::now() + Duration::from_secs(8);
                let seen = || {
                    let Some(rt) = rt.upgrade() else { return true };
                    let rt = rt.lock().unwrap();
                    matches!(&rt.engine, Engine::CodexStdio(engine) if engine.exited)
                };
                while !seen() {
                    assert!(Instant::now() < until, "its exit was never seen");
                    std::thread::sleep(Duration::from_millis(5));
                }
            }));
        }
        "tried-codex-leaves-unseen" => {
            let over = over.clone();
            *BEFORE_END.lock().unwrap() = Some(Arc::new(move || {
                let until = Instant::now() + Duration::from_secs(8);
                while !over.load(std::sync::atomic::Ordering::SeqCst) && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
            }));
        }
        _ => {}
    }
    mode(match case { _ if case.starts_with("tried-codex-ends-") && !case.contains("unread") => "open", "tried-codex-leaves" | "tried-codex-leaves-unread" | "tried-codex-leaves-unseen" => "leave", "tried-codex-lingers" => "linger", "tried-codex-breaks" | "tried-codex-agent" | "tried-codex-stopped-ended" | "tried-codex-killed-asking" => "open", "tried-codex-stopped" | "tried-codex-stopped-ending" => "stubborn", _ => "answer" });
    let first = send("first").unwrap().events[0].seq;
    match case {
        _ if case.starts_with("tried-codex-ends-") => {
            let end = |manager: &SessionManager| {
                if !case.ends_with("signal") { return manager.stop_all_confirmed().unwrap(); }
                // As the runtime does when it is told to end.
                let child = manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().child.clone();
                manager.begin_shutdown();
                manager.host.kill_all_and_wait(Duration::from_secs(5));
                wait("its Codex is gone", &|| child.as_ref().is_none_or(|child| child.terminal_receipt().is_some()));
            };
            let start = || (idle_orphaned_tabs_except(&Default::default(), &Default::default()), SessionManager::new(
                Arc::new(crate::sink::BroadcastSink::new(256)), Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
                Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap()));
            let tab = || { let tab = index::get("stdio-owner").unwrap().tab("tab").unwrap().clone(); (tab.status, tab.goes_on_at()) };
            let warning = |manager: &SessionManager| manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().recovery;
            if case.contains("unread") {
                wait("the turn ends", &|| ended(1) && tab().0 == TabStatus::Completed);
                end(&manager);
                assert_eq!(tab(), (TabStatus::Completed, None), "nobody has read it");
                let (left, later) = start();
                later.settle_left_waiting(&left);
                assert_eq!(tab(), (TabStatus::Completed, None), "nor after the start");
                return;
            }
            wait("the turn runs", &|| events().iter().any(|event| matches!(event.payload, Payload::TurnStarted { .. })));
            if case.contains("warned") {
                say("{\"method\":\"turn/completed\",\"params\":{\"threadId\":\"thread-1\",\"turn\":{\"id\":\"turn\",\"status\":\"failed\",\"error\":{\"message\":\"You have hit your usage limit.\"}}}}\n");
                wait("it stops at its limit", &|| tab().0 == TabStatus::Waiting);
                assert_eq!(warning(&manager), Some(RecoveryKind::UsageLimit));
                end(&manager);
                let (left, later) = start();
                later.settle_left_waiting(&left);
                assert_eq!((tab(), warning(&later)), ((TabStatus::Waiting, None), Some(RecoveryKind::UsageLimit)));
                return;
            }
            end(&manager);
            assert!(ended(1), "the turn was stopped with its Codex");
            let (_, later) = start();
            later.enable_local_auto_resume();
            later.auto_resume().leave_cut_off_for_tests("stdio-owner", "tab", first);
            later.continue_cut_off_turns(&Default::default(), &Default::default());
            let armed = later.auto_resume().get("stdio-owner", "tab").expect("it goes on by itself");
            assert_eq!((tab(), warning(&later)), ((TabStatus::Waiting, Some(armed.resume_at_ms)), Some(RecoveryKind::Disconnected)), "and says so until then");
            // The runtime ends once more, before it went on.
            end(&later);
            let (left, last) = start();
            assert_eq!(tab(), (TabStatus::Waiting, None), "nothing of the old timer is left");
            last.settle_left_waiting(&left);
            assert_eq!((tab(), warning(&last)), ((TabStatus::Waiting, None), Some(RecoveryKind::Disconnected)), "somebody is asked");
            assert_eq!(prompts(), ["first"]);
        }
        "tried-codex-leaves-unseen" => {
            wait("the first turn ends", &|| ended(1));
            let pid = rt.lock().unwrap().child_pid.unwrap();
            wait("its process ends", &|| crate::harness::host::has_ended(pid));
            assert!(matches!(&rt.lock().unwrap().engine, Engine::CodexStdio(engine) if !engine.exited), "nobody has noticed");
            mode("answer");
            let noticed = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                over.store(true, std::sync::atomic::Ordering::SeqCst);
            });
            send("second").unwrap();
            noticed.join().unwrap();
            wait("the second turn ends", &|| ended(2));
            assert_eq!((prompts(), launches()), (vec!["first".to_owned(), "second".into()], 2));
            assert!(warned().is_empty(), "{:?}", warned());
        }
        "tried-codex-lingers" => {
            wait("the first turn ends", &|| ended(1));
            let pid = rt.lock().unwrap().child_pid.unwrap();
            wait("its process ends", &|| crate::harness::host::has_ended(pid));
            assert!(rt.lock().unwrap().child.as_ref().is_some_and(|child| child.terminal_receipt().is_none()), "its output is still open");
            mode("answer");
            let sending = std::thread::spawn({
                let manager = manager.clone();
                move || {
                    let at = Instant::now();
                    manager.send("stdio-owner", "tab", "second".into(), Vec::new()).map(|_| at.elapsed())
                }
            });
            let mut longest = Duration::ZERO;
            while !sending.is_finished() {
                let at = Instant::now();
                drop(crate::issue_pipeline::admission::lock_for("another", "tab"));
                longest = longest.max(at.elapsed());
                std::thread::sleep(Duration::from_millis(5));
            }
            // First: a wait that held admission would refuse the message as well.
            assert!(longest < Duration::from_secs(1), "another session waited {longest:?}");
            let waited = sending.join().unwrap().unwrap();
            assert!(waited >= ENDED_WITHIN, "it had nothing to wait for: {waited:?}");
            wait("the second turn ends", &|| ended(2));
            assert_eq!((prompts(), launches()), (vec!["first".to_owned(), "second".into()], 2));
            assert!(warned().is_empty(), "{:?}", warned());
        }
        "tried-codex-unwritten" => {
            wait("the first turn ends", &|| ended(1));
            let pid = rt.lock().unwrap().child_pid.unwrap();
            *PROMPT_QUEUED.lock().unwrap() = Some(Box::new(move || {
                crate::harness::host::terminate(pid);
                let until = Instant::now() + Duration::from_secs(8);
                while !crate::harness::host::has_ended(pid) && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
            }));
            let sent = send("second").unwrap().events[0].seq;
            wait("the message is offered again", &|| rt.lock().unwrap().recovery == Some(RecoveryKind::Unsent));
            assert!(events().iter().any(|event| matches!(event.payload, Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } if prompt_seq == sent)));
            assert_eq!(prompts(), ["first"]);
            wait("the next message is taken", &|| send("third").is_ok());
            wait("its turn ends", &|| ended(3));
            assert_eq!((prompts(), launches()), (vec!["first".to_owned(), "third".into()], 2));
        }
        "tried-codex-leaves" | "tried-codex-leaves-unread" => {
            wait("the first turn ends", &|| ended(1));
            wait("Codex is gone", &|| { let rt = rt.lock().unwrap(); rt.child.as_ref().is_none_or(|child| child.terminal_receipt().is_some()) });
            assert!(warned().is_empty(), "{:?}", warned());
            assert_eq!(rt.lock().unwrap().recovery, None);
            assert_eq!(manager.status_of("stdio-owner", "tab"), TabStatus::Completed, "its answer is as unread as it was");
            mode("answer");
            send("second").unwrap();
            wait("the second turn ends", &|| ended(2));
            assert_eq!((prompts(), launches()), (vec!["first".to_owned(), "second".into()], 2));
            assert!(warned().is_empty(), "{:?}", warned());
        }
        "tried-codex-forestalls" => {
            wait("the first turn ends", &|| ended(1));
            // The message has left the window and is not written yet when Codex says it began a turn.
            let (release, held) = std::sync::mpsc::channel::<()>();
            *PROMPT_QUEUED.lock().unwrap() = Some(Box::new(move || { let _ = held.recv_timeout(Duration::from_secs(8)); }));
            mode("open");
            let sent = send("second").unwrap().events[0].seq;
            say("{\"method\":\"turn/started\",\"params\":{\"threadId\":\"thread-1\",\"turn\":{\"id\":\"own\"}}}\n");
            let begun = |prompt: Option<u64>| events().iter().any(|event| matches!(&event.payload, Payload::TurnStarted { prompt_seq, .. } if event.seq > sent && *prompt_seq == prompt));
            wait("Codex's own turn is shown, as nobody's message", &|| begun(None));
            release.send(()).unwrap();
            wait("the message waits behind it", &|| rt.lock().unwrap().queued.iter().any(|queued| queued.seq == sent && queued.message.text == "second"));
            assert_eq!(prompts(), ["first"]);
            assert_eq!(manager.status_of("stdio-owner", "tab"), TabStatus::InProgress);
            say("{\"method\":\"turn/completed\",\"params\":{\"threadId\":\"thread-1\",\"turn\":{\"id\":\"own\",\"status\":\"completed\"}}}\n");
            wait("the message is the next turn", &|| begun(Some(sent)));
            assert_eq!((prompts(), launches()), (vec!["first".to_owned(), "second".into()], 1), "sent once, over the same connection");
            assert!(warned().is_empty(), "{:?}", warned());
        }
        "tried-codex-killed-asking" => {
            wait("the turn runs", &|| events().iter().any(|event| matches!(event.payload, Payload::TurnStarted { .. })));
            for (id, command) in [("ran", "make release"), ("asked", "git push origin main")] {
                say(&format!("{}\n", json!({"method":"item/started","params":{"threadId":"thread-1","turnId":"turn","item":{"id":id,"type":"commandExecution","command":command,"cwd":root,"status":"inProgress"}}})));
                wait("the command is shown", &|| events().iter().any(|event| matches!(&event.payload, Payload::ToolCallStarted { call_id, .. } if call_id == id)));
            }
            say(&format!("{}\n", json!({"id":7,"method":"item/commandExecution/requestApproval","params":{"threadId":"thread-1","turnId":"turn","itemId":"asked","command":"git push origin main","cwd":root}})));
            wait("its card", &|| !rt.lock().unwrap().pending.is_empty());
            // Killed: nothing settles the card.
            idle_orphaned_tabs();
            let later = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)), Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
                Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
            later.auto_resume().leave_cut_off_for_tests("stdio-owner", "tab", first);
            later.continue_cut_off_turns(&Default::default(), &Default::default());
            let told = later.auto_resume().get("stdio-owner", "tab").and_then(|entry| entry.cut_off).expect("it goes on by itself");
            assert_eq!(told.unfinished, ["make release"]);
        }
        "tried-codex-agent" => {
            wait("the turn runs", &|| events().iter().any(|event| matches!(event.payload, Payload::TurnStarted { .. })));
            let recorded = include_str!("harness/codex/fixtures/agent_approvals_0180.jsonl").replace("\"threadId\": \"thread\"", "\"threadId\": \"thread-1\"");
            let said = |lines: std::ops::Range<usize>| recorded.lines().skip(lines.start).take(lines.len()).map(|line| format!("{line}\n")).collect::<String>();
            say(&said(0..4));
            let card = || rt.lock().unwrap().pending.keys().next().cloned();
            wait("the card", &|| card().is_some());
            manager.respond_permission("stdio-owner", "tab", &card().unwrap(), "allow").unwrap();
            let answered = |id: u64, decision: &str| std::fs::read_to_string(bin.join("received")).unwrap_or_default().lines().any(|line| serde_json::from_str::<serde_json::Value>(line).unwrap() == json!({"id": id, "result": {"decision": decision}}));
            wait("the agent told yes", &|| answered(0, "accept"));
            say(&said(4..6));
            wait("the second card", &|| card().is_some());
            // The turn the person sees ends first.
            say("{\"method\":\"turn/completed\",\"params\":{\"threadId\":\"thread-1\",\"turn\":{\"id\":\"turn\",\"status\":\"completed\"}}}\n");
            wait("the turn ends", &|| ended(1));
            wait("the agent told no", &|| answered(1, "decline"));
            assert!(card().is_none() && warned().is_empty(), "{:?}", warned());
            assert_ne!(manager.status_of("stdio-owner", "tab"), TabStatus::Waiting);
            mode("answer");
            send("second").unwrap();
            wait("the second turn ends", &|| ended(2));
            assert_eq!(launches(), 1, "over the same connection");
        }
        "tried-codex-stopped-ending" | "tried-codex-stopped-ended" => {
            wait("the turn runs", &|| events().iter().any(|event| matches!(event.payload, Payload::TurnStarted { .. })));
            let (go, held) = std::sync::mpsc::channel::<()>();
            let (reached, at_the_end) = std::sync::mpsc::channel::<()>();
            *BEFORE_RETIRE.lock().unwrap() = Some(Box::new(move || {
                reached.send(()).unwrap();
                let _ = held.recv_timeout(Duration::from_secs(8));
            }));
            let (tab, ending) = (rt.clone(), case == "tried-codex-stopped-ending");
            *BEFORE_STOP.lock().unwrap() = Some(Box::new(move || {
                go.send(()).unwrap();
                let until = Instant::now() + Duration::from_secs(8);
                loop {
                    let there = { let rt = tab.lock().unwrap(); if ending { rt.stop_in_flight } else { matches!(rt.engine, Engine::None) } };
                    if there { return; }
                    assert!(Instant::now() < until, "the app never got ahead");
                    std::thread::sleep(Duration::from_millis(1));
                }
            }));
            say("no frame of Codex's\n");
            at_the_end.recv_timeout(Duration::from_secs(10)).unwrap();
            manager.stop("stdio-owner", "tab").unwrap();
            {
                let rt = rt.lock().unwrap();
                assert!(matches!(rt.engine, Engine::None) && rt.recovery.is_none() && !rt.stopping && !rt.stop_in_flight);
            }
            mode("answer");
            send("second").unwrap();
            wait("the second turn ends", &|| ended(2));
            assert_eq!((prompts(), launches()), (vec!["first".to_owned(), "second".into()], 2));
        }
        "tried-codex-stopped" => {
            wait("the turn runs", &|| events().iter().any(|event| matches!(event.payload, Payload::TurnStarted { .. })));
            let broken = rt.lock().unwrap().child_pid.unwrap();
            say("no frame of Codex's\n");
            wait("the app ends its Codex", &|| rt.lock().unwrap().stop_in_flight);
            assert!(crate::harness::host::group_or_process_alive(broken));
            manager.stop("stdio-owner", "tab").unwrap();
            assert!(!crate::harness::host::group_or_process_alive(broken));
            {
                let rt = rt.lock().unwrap();
                assert!(matches!(rt.engine, Engine::None) && rt.recovery.is_none() && !rt.stopping && !rt.stop_in_flight);
            }
            mode("answer");
            send("second").unwrap();
            wait("the second turn ends", &|| ended(2));
            assert_eq!((prompts(), launches()), (vec!["first".to_owned(), "second".into()], 2));
        }
        _ => {
            wait("the turn runs", &|| events().iter().any(|event| matches!(event.payload, Payload::TurnStarted { .. })));
            let broken = rt.lock().unwrap().child_pid.unwrap();
            say("no frame of Codex's\n");
            wait("the turn ends", &|| ended(1));
            assert_eq!(rt.lock().unwrap().recovery, Some(RecoveryKind::Disconnected));
            wait("its Codex ends", &|| !crate::harness::host::group_or_process_alive(broken));
            mode("answer");
            wait("the next message is taken", &|| send("second").is_ok());
            wait("the second turn ends", &|| ended(2));
            assert_eq!((prompts(), launches()), (vec!["first".to_owned(), "second".into()], 2), "nothing is sent twice");
            assert_eq!(events().iter().filter(|event| matches!(event.payload, Payload::Recovery { kind: Some(RecoveryKind::Disconnected) })).count(), 1, "{:?}", warned());
        }
    }
}

#[cfg(unix)]
fn bot_approval_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap().canonicalize().unwrap();
    let mut settings = store::settings::load();
    settings.experimental.bots = true;
    store::settings::save(&settings).unwrap();
    // Before the hire: a new bot's home is checked for agent configuration with git, which reads the login path.
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    let sink = Arc::new(crate::sink::BroadcastSink::new(256));
    let bot = crate::bots::create(sink.as_ref(), "cto", "Atlas").unwrap();
    let access = if case == "bot-approval-refused" { crate::bots::BotAccess::ReadReport } else { crate::bots::BotAccess::AskOutward };
    crate::bots::update(sink.as_ref(), &bot.id, crate::bots::BotPatch { access: Some(access), harness: Some("codex".into()), ..Default::default() }).unwrap();
    // The request as codex-cli 0.180.0 sends it, with a command that changes something.
    let mut request: serde_json::Value = serde_json::from_str(include_str!("harness/codex/fixtures/command_approvals_0180.jsonl").lines().next().unwrap()).unwrap();
    request["id"] = json!("approval");
    for (field, value) in [("threadId", json!("thread-1")), ("turnId", json!("turn-now")), ("itemId", json!("tool")), ("command", json!("/bin/zsh -lc 'git push origin main'")), ("proposedExecpolicyAmendment", json!(["git", "push"]))] {
        assert!(request["params"].get(field).is_some(), "{field}");
        request["params"][field] = value;
    }
    if case == "bot-approval-not-once" { request["params"]["availableDecisions"] = json!(["acceptForSession", "cancel"]); }
    std::fs::write(bin.join("request"), format!("{request}\n")).unwrap();
    let answers = "      printf '{\"method\":\"item/agentMessage/delta\"";
    let script = RESUMING_CODEX.replace(answers, &format!("      sed \"s/turn-now/turn-$id/\" \"$here/request\"\n      continue\n{answers}"));
    assert_ne!(script, RESUMING_CODEX);
    std::fs::write(bin.join("codex"), script).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(bin.join("answer"), "thread-1").unwrap();
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(), "bot": (case != "bot-approval-own-chat").then(|| json!({"id": bot.id})),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"plan", "providerSessionId":"thread-1", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(sink, Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    struct Owner(SessionManager);
    impl Drop for Owner { fn drop(&mut self) { let _ = self.0.stop("stdio-owner", "tab"); } }
    let _owner = Owner(manager.clone());
    let events = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap_or_default();
    let frames = || std::fs::read_to_string(bin.join("received")).unwrap_or_default().lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()).collect::<Vec<_>>();
    let wait = |why: &str, done: &dyn Fn() -> bool| {
        let until = Instant::now() + Duration::from_secs(8);
        while !done() {
            assert!(Instant::now() < until, "{why}: {:?}; provider received: {:?}", events().iter().map(|event| &event.payload).collect::<Vec<_>>(), frames());
            std::thread::sleep(Duration::from_millis(10));
        }
    };
    manager.send("stdio-owner", "tab", "ship it".into(), Vec::new()).unwrap();
    if case == "bot-approval-not-once" {
        wait("the person told", &|| events().iter().any(|event| matches!(&event.payload, Payload::Status { text, .. } if text.contains("Nothing was approved"))));
        wait("Codex told no", &|| frames().iter().any(|frame| frame["id"] == "approval" && frame["result"] == json!({"decision": "decline"})));
        assert!(!events().iter().any(|event| matches!(event.payload, Payload::Error { .. } | Payload::Recovery { .. })), "no lost connection: {:?}", events());
        let rt = manager.runtime("stdio-owner", "tab").unwrap();
        let rt = rt.lock().unwrap();
        assert!(rt.turn_open && rt.pending.is_empty(), "the turn goes on with nothing to press");
        return;
    }
    wait("the card", &|| events().iter().any(|event| matches!(event.payload, Payload::PermissionRequested { .. })));
    let reason = events().iter().find_map(|event| match &event.payload { Payload::PermissionRequested { reason, .. } => reason.clone(), _ => None }).unwrap_or_default();
    let rt = manager.runtime("stdio-owner", "tab").unwrap();
    let answered = || frames().into_iter().find(|frame| frame["id"] == "approval").map(|frame| frame["result"].clone());
    if case == "bot-approval-refused" {
        assert!(reason.contains("Read and report") && reason.contains("`git push origin main`"), "{reason}");
        wait("Codex told no", &|| answered().is_some());
        assert_eq!(answered().unwrap(), json!({"decision": "decline"}));
        wait("the card settled", &|| rt.lock().unwrap().pending.is_empty());
        assert!(events().iter().any(|event| matches!(event.payload, Payload::PermissionDecided { allowed: false, .. })));
        return;
    }
    if case == "bot-approval-own-chat" {
        assert_eq!(reason, "", "no bot, so no rule of one");
    } else {
        assert!(reason.contains("asks before it changes anything") && reason.contains("`git push origin main`"), "{reason}");
        assert!(!reason.contains("asks for more"), "{reason}");
    }
    std::thread::sleep(Duration::from_millis(200));
    let request = {
        let rt = rt.lock().unwrap();
        assert_eq!(rt.pending.len(), 1, "it waits for the owner");
        rt.pending.keys().next().unwrap().clone()
    };
    assert_eq!(answered(), None, "nothing answered for them");
    manager.respond_permission("stdio-owner", "tab", &request, "allow").unwrap();
    wait("Codex told yes", &|| answered().is_some());
    assert_eq!(answered().unwrap(), json!({"decision": "accept"}), "this once, and none of the lasting rules Codex offers");
    wait("the card settled", &|| rt.lock().unwrap().pending.is_empty());
}

#[cfg(unix)]
/// A tab whose connection ended (app restart, Stop) keeps its thread: the next
/// send resumes that thread in a new connection, and a reply naming any other
/// thread gets no prompt.
fn resume_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), RESUMING_CODEX).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(bin.join("answer"), if case == "resume-other-thread" { "thread-2" } else { "thread-1" }).unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "providerSessionId":"thread-1", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    manager.send("stdio-owner", "tab", "carry on".into(), Vec::new()).unwrap();
    let events = || -> Vec<AgentEvent> { store::read_lines(&store::log_path("stdio-owner", "tab").unwrap()).unwrap() };
    let until = Instant::now() + WAIT;
    let settled = |events: &[AgentEvent]| events.iter().any(|event| matches!(&event.payload, Payload::TurnCompleted { .. } | Payload::Error { .. }));
    while !settled(&events()) {
        assert!(Instant::now() < until, "{case}: no outcome: {:?}; provider received: {:?}",
            events().iter().map(|event| &event.payload).collect::<Vec<_>>(), std::fs::read_to_string(bin.join("received")));
        std::thread::sleep(Duration::from_millis(20));
    }
    let received: Vec<serde_json::Value> = std::fs::read_to_string(bin.join("received")).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    let methods: Vec<_> = received.iter().map(|frame| frame["method"].as_str().unwrap()).collect();
    assert_eq!(index::get("stdio-owner").unwrap().tab("tab").unwrap().provider_session_id.as_deref(), Some("thread-1"));
    assert_eq!(received[2]["params"]["threadId"], "thread-1");
    assert_eq!(received[2]["params"]["excludeTurns"], true);
    let events = events();
    if case == "settings" {
        return settings_fixture(&manager, &bin, &received);
    }
    if case == "to-terminal" {
        return to_terminal_fixture(&manager);
    }
    if matches!(case, "handover-stop" | "handover-exit") {
        assert!(rt_bound(&manager), "the native connection owns compaction observations");
        let held = manager.hold_tabs(WAIT, |held| held).unwrap();
        assert_eq!(held.unadoptable.len(), 1, "a live native connection needs approval to stop");
        let rt = manager.runtime("stdio-owner", "tab").unwrap();
        let (child, launch, token) = {
            let rt = rt.lock().unwrap();
            let Engine::CodexStdio(engine) = &rt.engine else { panic!("native owner missing") };
            (rt.child.clone().unwrap(), engine.launch.clone(), rt.stdio_compaction.clone().unwrap())
        };
        if case == "handover-exit" {
            child.end();
            let until = Instant::now() + WAIT;
            while child.terminal_receipt().is_none() {
                assert!(Instant::now() < until, "native readers never drained");
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(rt.lock().unwrap().compaction.is_idle(), "spontaneous drain retires its observation owner too");
        }
        manager.stop("stdio-owner", "tab").unwrap();
        {
            let rt = rt.lock().unwrap();
            assert_eq!(rt.status, TabStatus::Idle);
            assert!(!rt.stopping && !rt.stop_in_flight && !rt.stdio_starting && rt.restart_claim.is_none());
            assert!(rt.compaction.is_idle(), "no drained compaction binding can hold handover off");
        }
        assert!(manager.publish_compaction(&token, CompactionObservation::ContinuityLost {
            generation: token.generation(), reason: CompactionLoss::Exited,
        }, false).is_err(), "a drained token no longer owns even a loss observation");
        for _ in 0..2 {
            let held = manager.hold_tabs(WAIT, |held| held).expect("a stopped native tab must not keep handover busy");
            assert!(held.unadoptable.is_empty());
        }
        manager.send("stdio-owner", "tab", "resume after stop".into(), Vec::new()).unwrap();
        let until = Instant::now() + WAIT;
        while !rt_bound(&manager) {
            assert!(Instant::now() < until, "new native owner never bound");
            std::thread::sleep(Duration::from_millis(10));
        }
        let stale = StdioSink { manager: manager.clone(), rt: rt.clone(), launch, startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) };
        stale.drained(&child.terminal_receipt().unwrap());
        assert!(!rt.lock().unwrap().compaction.is_idle(), "an old drain cannot release the replacement's binding");
        manager.stop("stdio-owner", "tab").unwrap();
        assert!(manager.hold_tabs(WAIT, |held| held.unadoptable.is_empty()).unwrap());
        return;
    }
    if case == "resume-thread" {
        assert_eq!(methods, ["initialize", "initialized", "thread/resume", "turn/start"]);
        assert_eq!(received[3]["params"]["input"][0]["text"], "carry on");
        let said: Vec<_> = events.iter().filter_map(|event| match &event.payload {
            Payload::AssistantText { text, .. } => Some(text.as_str()),
            Payload::TurnCompleted { status, .. } => Some(if *status == TurnStatus::Ok { "ok" } else { "not ok" }),
            _ => None,
        }).collect();
        assert_eq!(said, ["resumed", "ok"]);
        assert!(rt_bound(&manager), "the resumed thread must own compaction status again");
    } else {
        assert_eq!(methods, ["initialize", "initialized", "thread/resume"], "no prompt for another thread");
        assert!(events.iter().any(|event| matches!(&event.payload, Payload::Error { detail: Some(detail), .. } if detail.contains("resumed a different thread"))), "{:?}", events.iter().map(|event| &event.payload).collect::<Vec<_>>());
    }
    manager.stop("stdio-owner", "tab").unwrap();
}

/// Model and effort reach a live connection with its next turn. A permission
/// mode is only taken between turns: the connection stops, and the next send
/// resumes the thread under the new approval policy and sandbox.
#[cfg(unix)]
fn settings_fixture(manager: &SessionManager, bin: &Path, first: &[serde_json::Value]) {
    let frames = || -> Vec<serde_json::Value> { std::fs::read_to_string(bin.join("received")).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect() };
    let turns = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap().iter().filter(|event| matches!(event.payload, Payload::TurnCompleted { .. })).count();
    let idle_after = |n: usize| {
        let until = Instant::now() + WAIT;
        while turns() < n || manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().turn_open {
            assert!(Instant::now() < until, "turn {n} did not settle");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    assert_eq!(first[3]["params"]["model"], serde_json::Value::Null);
    idle_after(1);
    manager.set_model("stdio-owner", "tab", "gpt-next").unwrap();
    manager.set_effort("stdio-owner", "tab", Some("high")).unwrap();
    assert!(matches!(manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().engine, Engine::CodexStdio(_)), "model and effort keep the connection");
    manager.send("stdio-owner", "tab", "next".into(), Vec::new()).unwrap();
    idle_after(2);
    let sent = frames();
    assert_eq!(sent.len(), 5, "the same connection takes the next turn");
    assert_eq!((&sent[4]["method"], &sent[4]["params"]["model"], &sent[4]["params"]["effort"]), (&json!("turn/start"), &json!("gpt-next"), &json!("high")));
    for ask in ["manual", "default"] {
        let refused = manager.set_permission_mode("stdio-owner", "tab", ask).unwrap_err();
        assert!(refused.to_string().contains("Ask every time"), "{refused:#}");
    }
    manager.set_permission_mode("stdio-owner", "tab", "plan").unwrap();
    assert!(matches!(manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().engine, Engine::None), "the old approval policy and sandbox are not kept running");
    manager.send("stdio-owner", "tab", "planned".into(), Vec::new()).unwrap();
    idle_after(3);
    let sent = frames();
    let methods: Vec<_> = sent[5..].iter().map(|frame| frame["method"].as_str().unwrap()).collect();
    assert_eq!(methods, ["initialize", "initialized", "thread/resume", "turn/start"]);
    let resumed = &sent[7]["params"];
    assert_eq!((&resumed["threadId"], &resumed["approvalPolicy"], &resumed["sandbox"], &resumed["model"]), (&json!("thread-1"), &json!("on-request"), &json!("read-only"), &json!("gpt-next")));
    assert_eq!(sent[8]["params"]["effort"], "high");
    manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().turn_open = true;
    let refused = manager.set_permission_mode("stdio-owner", "tab", "auto").unwrap_err();
    assert!(refused.to_string().contains("between turns"), "{refused:#}");
    manager.stop("stdio-owner", "tab").unwrap();
}

/// Opening the terminal view hands the thread to Codex's own terminal: never
/// mid-turn: the request waits without fencing its writer. Once idle it moves
/// only after the connection has exited, and for good.
#[cfg(unix)]
fn to_terminal_fixture(manager: &SessionManager) {
    let rt = manager.runtime("stdio-owner", "tab").unwrap();
    let local_move = |defer| {
        let mut params = json!({"sessionId":"stdio-owner", "tabId":"tab"});
        if defer { params["deferUntilIdle"] = json!(true); }
        crate::local_runtime::calls::execute(manager, &manager.sink, "runtime.session.toTerminal", params)
    };
    let chat = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap().into_iter()
        .filter(|event| !matches!(event.payload, Payload::ContextCompactionLifecycle { .. } | Payload::Recovery { .. })).count();
    let before = chat();
    rt.lock().unwrap().turn_open = true;
    crate::issue_pipeline::admission::observe_next_lock(Some(Box::new(|| {
        assert!(!crate::issue_pipeline::admission::held("stdio-owner", "tab"), "checking an active turn must not fence its writer");
    })), None);
    assert!(!manager.codex_stdio_to_terminal("stdio-owner", "tab").unwrap(), "an active turn defers the switch without an error");
    assert!(local_move(false).unwrap_err().to_string().contains("still working"), "a protocol 1 caller cannot interpret a deferred success");
    assert!(!serde_json::from_value::<bool>(local_move(true).unwrap()).unwrap());
    assert!(matches!(rt.lock().unwrap().engine, Engine::CodexStdio(_)));
    rt.lock().unwrap().turn_open = false;
    // Interrupt was queued just before natural completion. Release its writer
    // inside the real handoff's fence, before missing history refuses the move.
    let (launch, interrupt) = {
        let mut rt = rt.lock().unwrap();
        let Engine::CodexStdio(engine) = &mut rt.engine else { unreachable!() };
        engine.handle(r#"{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"finishing"}}}"#).unwrap();
        let StdioAction::Write(frame) = engine.interrupt().unwrap().remove(0) else { panic!("missing interrupt") };
        engine.handle(r#"{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"finishing","status":"completed"}}}"#).unwrap();
        (engine.launch.clone(), frame)
    };
    let (writer, runtime) = (manager.clone(), Arc::downgrade(&rt));
    HANDOFF_FENCED.with(|hook| *hook.borrow_mut() = Some(Box::new(move || {
        assert!(crate::issue_pipeline::admission::held("stdio-owner", "tab"));
        writer.write_codex_frame(&runtime, &launch, interrupt, None, None, None).expect("a completed turn's queued interrupt must retire without failing its owner");
    })));
    let refused = manager.codex_stdio_to_terminal("stdio-owner", "tab").unwrap_err();
    assert!(refused.to_string().contains("saved conversation is not available"), "{refused:#}");
    assert!(matches!(&rt.lock().unwrap().engine, Engine::CodexStdio(engine) if !engine.failed()), "a missing rollout keeps the native owner usable");
    assert_eq!(rt.lock().unwrap().recovery, None);
    let relative = "sessions/2026/11/01/rollout-2026-11-01T00-00-00-thread-1.jsonl";
    let source = codex::home::native_root().unwrap().join(relative);
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(&source, "{}\n").unwrap();
    // A previous refused handoff's copy must not hide later native work.
    let managed = codex::home::managed_root().unwrap().join(relative);
    std::fs::create_dir_all(managed.parent().unwrap()).unwrap();
    std::fs::write(&managed, "").unwrap();
    // An exit Stop cannot confirm leaves the tab where it was, to retry.
    rt.lock().unwrap().stop_in_flight = true;
    assert!(manager.codex_stdio_to_terminal("stdio-owner", "tab").is_err());
    assert_eq!(index::get("stdio-owner").unwrap().tab("tab").unwrap().transport, AgentTransport::ExperimentalCodexStdio);
    rt.lock().unwrap().stop_in_flight = false;
    manager.needs_recovery(&mut rt.lock().unwrap(), RecoveryKind::Timeout, crate::recovery_log::Source::Watcher);
    let child = rt.lock().unwrap().child.clone().expect("a running connection");
    manager.codex_stdio_to_terminal("stdio-owner", "tab").unwrap();
    assert!(child.terminal_receipt().is_some(), "the connection exits before the tab changes engine");
    assert!(matches!(rt.lock().unwrap().engine, Engine::None) && rt.lock().unwrap().child.is_none());
    let tab = index::get("stdio-owner").unwrap().tab("tab").unwrap().clone();
    assert_eq!((tab.transport, tab.provider_session_id.as_deref()), (AgentTransport::Pty, Some("thread-1")));
    assert_eq!(std::fs::read(&managed).unwrap(), std::fs::read(&source).unwrap(), "the terminal takes the latest saved conversation");
    manager.codex_stdio_to_terminal("stdio-owner", "tab").unwrap();
    assert_eq!(chat(), before, "the move adds no prompts, turns or errors to the chat");
    serde_json::from_value::<()>(local_move(false).unwrap()).expect("an older desktop must still decode a completed handoff as null");
    assert!(serde_json::from_value::<bool>(local_move(true).unwrap()).unwrap());
    assert_eq!(rt.lock().unwrap().recovery, None, "the successful handoff clears the previous connection's warning");
    let path = rt.lock().unwrap().diagnostics_path();
    let trace: Vec<serde_json::Value> = store::read_lines::<serde_json::Value>(&path).unwrap().into_iter()
        .filter(|line| line["type"] == "terminal_view_transition").collect();
    assert!(trace.iter().any(|line| line["report"]["stage"] == "waiting_for_turn" && line["turn_open"] == true && line["transport"] == "experimentalCodexStdio"));
    assert!(trace.iter().any(|line| line["report"]["errorCategory"] == "owner_cleanup"));
    assert!(trace.iter().any(|line| line["report"]["errorCategory"] == "conversation_unavailable" && line["transport"] == "experimentalCodexStdio"));
    assert!(trace.iter().any(|line| line["report"]["stage"] == "transport_changed" && line["transport"] == "pty"));
    assert!(!serde_json::to_string(&trace).unwrap().contains("carry on"), "no conversation content in diagnostics");
}

#[cfg(unix)]
/// Continue in New Session into an experimental tab: confirmed once Codex
/// takes the turn, refused (and offered back, never replayed) when Codex goes
/// before it does or Stop comes first, and sent again by "Resend last prompt"
/// after a failure or an app restart.
fn continuation_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), RESUMING_CODEX).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(bin.join("answer"), "thread-1").unwrap();
    std::fs::write(bin.join("mode"), match case { "continuation-undelivered" => "die", "continuation-stopped" => "hang", _ => "" }).unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    if case == "resend-no-helper-tools" {
        // This fixture measures protocol settlement, not helper-process startup.
        // A regression to dirname/sed/cat must fail without relaxing its clocks.
        for name in ["dirname", "sed", "cat"] {
            let helper = bin.join(name);
            std::fs::write(&helper, "#!/bin/sh\nprintf '%s\\n' \"$0\" >> \"${0%/*}/unexpected-helper\"\nexit 1\n").unwrap();
            std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    let restart = matches!(case, "resend-after-restart" | "resend-no-helper-tools");
    // After a restart: a brief and a later prompt in the log, neither taken.
    let tab = if restart {
        json!({"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "providerSessionId":"thread-1", "continuation":1, "created":index::now()})
    } else {
        json!({"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()})
    };
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(), "tabs":[tab]
    })).unwrap();
    index::save(&[session]).unwrap();
    let log = store::log_path("stdio-owner", "tab").unwrap();
    if restart {
        let line = |seq: u64, text: &str| json!({"id": format!("e{seq}"), "sessionId": "stdio-owner", "tabId": "tab", "harness": "codex", "seq": seq, "ts": index::now(),
            "payload": {"type":"user_message", "text": text, "images": [], "queued": false}}).to_string();
        std::fs::write(&log, format!("{}\n{}\n", line(1, "the brief"), line(2, "a later prompt"))).unwrap();
    }
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let rt = manager.runtime("stdio-owner", "tab").unwrap();
    let frames = || -> Vec<serde_json::Value> { std::fs::read_to_string(bin.join("received")).unwrap_or_default().lines().map(|line| serde_json::from_str(line).unwrap()).collect() };
    let starts = || frames().iter().filter(|frame| frame["method"] == "turn/start").map(|frame| frame["params"]["input"][0]["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let events = || store::read_lines::<AgentEvent>(&log).unwrap();
    let settled = |n: usize| {
        let until = Instant::now() + WAIT;
        while events().iter().filter(|event| matches!(event.payload, Payload::TurnCompleted { status: TurnStatus::Ok, .. })).count() < n || rt.lock().unwrap().turn_open {
            assert!(Instant::now() < until, "{case}: turn {n} did not settle: starting={}, received={:?}, events={:?}", rt.lock().unwrap().stdio_starting, frames(), events().iter().map(|event| &event.payload).collect::<Vec<_>>());
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    match case {
        "continuation-delivered" => {
            let outcome = manager.send_confirmed("stdio-owner", "tab", "the brief".into()).unwrap();
            assert!(!outcome.in_input);
            let seq = outcome.events[0].seq;
            assert_eq!(index::get("stdio-owner").unwrap().tab("tab").unwrap().continuation, Some(seq));
            let methods: Vec<_> = frames().iter().map(|frame| frame["method"].as_str().unwrap().to_owned()).collect();
            assert_eq!(methods, ["initialize", "initialized", "thread/start", "turn/start"]);
            assert_eq!(starts(), ["the brief"]);
            settled(1);
        }
        "continuation-undelivered" | "continuation-stopped" => {
            let refused = if case == "continuation-stopped" {
                let sender = manager.clone();
                let waiting = std::thread::spawn(move || sender.send_confirmed("stdio-owner", "tab", "the brief".into()));
                let until = Instant::now() + WAIT;
                while !frames().iter().any(|frame| frame["method"] == "thread/start") {
                    assert!(Instant::now() < until, "Codex was never asked for a thread");
                    std::thread::sleep(Duration::from_millis(20));
                }
                manager.stop("stdio-owner", "tab").unwrap();
                waiting.join().unwrap().unwrap_err()
            } else {
                manager.send_confirmed("stdio-owner", "tab", "the brief".into()).unwrap_err()
            };
            let said = format!("{refused:#}");
            assert!(said.contains("delivery is unconfirmed"), "{said}");
            assert!(starts().is_empty(), "Codex never took the brief");
            assert_eq!(rt.lock().unwrap().recovery, Some(RecoveryKind::DeliveryUnconfirmed));
            assert!(!rt.lock().unwrap().turn_open);
            let ended: Vec<_> = events().iter().filter_map(|event| match &event.payload { Payload::TurnCompleted { status, .. } => Some(*status), _ => None }).collect();
            assert_eq!(ended, [TurnStatus::Aborted]);
            // Offered back, sent only when asked, and without a Stop first:
            // a click comes after the dead child's readers have drained.
            let until = Instant::now() + WAIT;
            while rt.lock().unwrap().child.as_ref().is_some_and(|child| child.terminal_receipt().is_none()) {
                assert!(Instant::now() < until, "the dead child was never drained");
                std::thread::sleep(Duration::from_millis(20));
            }
            std::fs::write(bin.join("mode"), "").unwrap();
            assert!(manager.resend_unsent("stdio-owner", "tab", true).unwrap_err().to_string().contains("unconfirmed"));
            manager.send("stdio-owner", "tab", "the brief".into(), vec![]).unwrap();
            settled(1);
            assert_eq!(starts(), ["the brief"], "the brief goes once, when the reader resends it");
        }
        "resend-after-restart" | "resend-no-helper-tools" => {
            manager.load_events("stdio-owner", "tab").unwrap();
            assert_eq!(rt.lock().unwrap().recovery, Some(RecoveryKind::DeliveryUnconfirmed), "missing acknowledgement cannot prove non-delivery");
            manager.resend_unsent("stdio-owner", "tab", true).unwrap();
            settled(1);
            let methods: Vec<_> = frames().iter().map(|frame| frame["method"].as_str().unwrap().to_owned()).collect();
            assert_eq!(methods, ["initialize", "initialized", "thread/resume", "turn/start"]);
            assert_eq!(starts(), ["the brief"], "the unanswered brief goes before the later prompt");
        }
        _ => unreachable!(),
    }
    manager.stop("stdio-owner", "tab").unwrap();
    assert!(!bin.join("unexpected-helper").exists(), "the protocol fixture must not launch dirname, sed or cat");
}

#[cfg(unix)]
/// A phone, a share's guest and the host of a shared session reach a native
/// tab as they reach a PTY one. Each prompt is delivered under a permit that
/// is still current when its frame is written; one that is not is withdrawn
/// with nothing of it sent, and the turn it opened ends as stopped. It is not
/// offered back: its sender may no longer give it, and a resend would be the
/// host's.
fn remote_input_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap().canonical().unwrap();
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), RESUMING_CODEX).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(bin.join("answer"), "thread-1").unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "providerSessionId":"thread-1", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    store::write_json(&root.join("devices.json"), &json!({"devices":[{
        "id":"driver","label":"Fixture","platform":"test","token":"fixture-hash",
        "scope":"driver","provenance":"explicit","bindingGeneration":0,"createdAt":index::now()
    }]})).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let events = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap();
    let methods = || -> Vec<String> {
        std::fs::read_to_string(bin.join("received")).unwrap_or_default().lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()["method"].as_str().unwrap().to_owned()).collect()
    };
    let last_frame = || -> serde_json::Value { serde_json::from_str(std::fs::read_to_string(bin.join("received")).unwrap().lines().last().unwrap()).unwrap() };
    let idle_after = |frames: usize| {
        // Startup includes a version probe allowed five seconds by the owner.
        // Start the protocol deadline only once the fixture reads a frame;
        // the parent still bounds this entire case to fifteen seconds.
        let startup_until = Instant::now() + Duration::from_secs(10);
        while methods().is_empty() {
            assert!(Instant::now() < startup_until, "{case}: did not start: {:?}", events().iter().map(|event| &event.payload).collect::<Vec<_>>());
            std::thread::sleep(Duration::from_millis(20));
        }
        let until = Instant::now() + WAIT;
        while methods().len() < frames || manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().turn_open {
            assert!(Instant::now() < until, "{case}: did not settle: {:?} {:?}", methods(), events().iter().map(|event| &event.payload).collect::<Vec<_>>());
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let ended = || events().iter().filter_map(|event| match &event.payload { Payload::TurnCompleted { status, .. } => Some(*status), _ => None }).collect::<Vec<_>>();
    let users = || events().iter().filter_map(|event| match &event.payload {
        Payload::UserMessage { text, author, .. } => Some((text.clone(), author.as_ref().map(|person| person.user_id.clone()))),
        _ => None,
    }).collect::<Vec<_>>();
    let ready = || matches!(&manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().engine, Engine::CodexStdio(engine) if engine.ready && !engine.blocked && !engine.exited);
    if case.starts_with("native3-") { return native3_fixture(case, &manager, &root, &bin); }
    if case.starts_with("phone-") {
        let lifetime = crate::local_runtime::Lifetime::new(Duration::from_secs(60));
        let lease = lifetime.command("runtime.attach", json!({"protocol":1})).unwrap();
        let actor: crate::local_runtime::mobile::Actor = serde_json::from_value(json!({"epoch":lease["epoch"],"lease":lease["lease"],"generation":1,"userId":null})).unwrap();
        manager.mobile.register(&lifetime, actor.clone(), "connection", "driver").unwrap();
        let permit = manager.mobile.permit(&actor, "connection", "stdio-owner", "tab").unwrap();
        // As `mobile::execute` sends it: who it is from, then what was typed.
        let typed = if case == "phone-compact" { "/compact" } else { "from the phone" };
        let agent = format!("[TerminalX Effective User v1] {{\"authority\":\"host\",\"userId\":\"driver\"}}\n{typed}");
        if matches!(case, "phone-revoked" | "phone-reconcile-race") { std::fs::write(bin.join("hold"), "").unwrap(); }
        let grant = permit.grant.clone();
        manager.send_mobile(("stdio-owner", "tab"), agent.clone(), typed.into(), Vec::new(), permit, None).unwrap();
        match case {
            "phone-reconcile-race" => {
                // A phone's reconcile holds its grant, then reads the tab
                // (`mobile::execute`). The writer, reaching that phone's
                // prompt meanwhile, must wait for the grant without holding
                // the tab, or neither can go on.
                let (held_tx, held_rx) = mpsc::channel();
                let (read_tx, read_rx) = mpsc::channel();
                let reconciling = manager.clone();
                let reconciler = std::thread::spawn(move || {
                    let _held = grant.enter().unwrap();
                    held_tx.send(()).unwrap();
                    std::thread::sleep(Duration::from_millis(300));
                    read_tx.send(reconciling.load_events("stdio-owner", "tab").map(|_| ())).unwrap();
                });
                held_rx.recv_timeout(WAIT).unwrap();
                std::fs::remove_file(bin.join("hold")).unwrap();
                read_rx.recv_timeout(WAIT).expect("a phone reconcile and the native writer deadlocked").unwrap();
                reconciler.join().unwrap();
                idle_after(4);
                assert_eq!(last_frame()["params"]["input"][0]["text"], agent.as_str());
                assert_eq!(ended(), [TurnStatus::Ok]);
            }
            "phone-input" => {
                idle_after(4);
                assert_eq!(methods(), ["initialize", "initialized", "thread/resume", "turn/start"]);
                assert_eq!(last_frame()["params"]["input"][0]["text"], agent.as_str(), "the agent is told who the prompt is from");
                assert_eq!(users(), [("from the phone".to_owned(), None)]);
                assert_eq!(ended(), [TurnStatus::Ok]);
            }
            "phone-compact" => {
                idle_after(4);
                assert_eq!(methods(), ["initialize", "initialized", "thread/resume", "thread/compact/start"]);
                assert!(users().is_empty() && ended().is_empty(), "a compaction is no user message or turn (#524/#566)");
            }
            _ => {
                manager.mobile.revoke_device(&actor, "driver").unwrap();
                std::fs::remove_file(bin.join("hold")).unwrap();
                idle_after(3);
                assert_eq!(methods(), ["initialize", "initialized", "thread/resume"], "a revoked phone's prompt is not written");
                assert_eq!(ended(), [TurnStatus::Aborted]);
                assert!(ready(), "the connection stays usable");
                assert_eq!(manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().recovery, None, "a withdrawn prompt is not offered back");
            }
        }
    } else {
        let now = chrono::Utc::now().timestamp_millis();
        let mut share = crate::local_sharing::tests::fixture();
        let link = share.links.get_mut("link").unwrap();
        link.settings.expires_at = now + 3_600_000;
        link.credential_expires_at = now + 3_600_000;
        let mut guest = crate::local_sharing::tests::guest("guest-connection", "alice");
        guest.verified_until = now + 3_600_000;
        let person = guest.person.clone();
        share.join(guest, now).unwrap();
        let permit = share.write_permit("guest-connection", "tab").unwrap();
        manager.sharing.lock().unwrap().sessions.insert("stdio-owner".into(), share);
        match case {
            "share-input" | "share-slow-start" => {
                manager.send_shared("stdio-owner", "tab", "from a guest".into(), person, permit).unwrap();
                idle_after(4);
                assert_eq!(last_frame()["params"]["input"][0]["text"], "from a guest");
                assert_eq!(users(), [("from a guest".to_owned(), Some("alice".to_owned()))]);
                assert_eq!(ended(), [TurnStatus::Ok]);
            }
            "share-ended" => {
                std::fs::write(bin.join("hold"), "").unwrap();
                manager.send_shared("stdio-owner", "tab", "from a guest".into(), person, permit).unwrap();
                manager.sharing.lock().unwrap().sessions.remove("stdio-owner");
                std::fs::remove_file(bin.join("hold")).unwrap();
                idle_after(3);
                assert_eq!(methods(), ["initialize", "initialized", "thread/resume"], "a guest of an ended share sends nothing");
                assert_eq!(ended(), [TurnStatus::Aborted]);
                assert!(ready(), "the connection stays usable");
                assert_eq!(manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().recovery, None, "a withdrawn prompt is not offered back");
            }
            _ => {
                manager.send("stdio-owner", "tab", "from the host".into(), Vec::new()).unwrap();
                idle_after(4);
                assert_eq!(users(), [("from the host".to_owned(), Some("host".to_owned()))], "the host's message says it is theirs");
                assert_eq!(ended(), [TurnStatus::Ok]);
            }
        }
    }
    manager.stop("stdio-owner", "tab").unwrap();
}

#[cfg(unix)]
fn rt_bound(manager: &SessionManager) -> bool {
    manager.runtime("stdio-owner", "tab").unwrap().lock().unwrap().stdio_compaction.is_some()
}

/// Stands in for Codex at a tab's first launch: says the version it is told
/// to, offers `--no-daemon` like a terminal-capable Codex, and records how it
/// was started each time.
/// A cloud workspace's grant snapshot and configuration for the
/// `cloud-launch` case, as `cloud_grants` and `cloud_config` would give a
/// terminal launch: a credential file, a variable, one to clear, a route with
/// its own model and provider, and developer instructions.
pub(super) fn cloud_stand_in() -> Option<(crate::cloud_grants::LaunchGrant, crate::cloud_config::LaunchConfig)> {
    if !matches!(std::env::var(CASE).as_deref(), Ok("cloud-launch" | "outside-project-cloud")) { return None; }
    let mut grant = crate::cloud_grants::LaunchGrant::default();
    grant.env = vec![("CODEX_API_KEY".into(), Some("grant-secret".into())), ("OPENAI_API_KEY".into(), None)];
    grant.route = Some(crate::cloud_grants::RouteLaunch { model: Some("routed-model".into()), codex_args: " -c 'model_provider=\"route\"'".into(), ..Default::default() });
    grant.codex_auth = Some(Some(store::root().unwrap().join("grant-auth.json")));
    let config = crate::cloud_config::LaunchConfig { env: vec![("NODE_ENV".into(), "test".into())], args: String::new(), prompt: Some("brief".into()) };
    Some((grant, config))
}

#[test]
fn shell_quoted_launch_arguments_come_back_as_the_words_a_shell_would_pass() {
    // How `cloud_config` and `cloud_grants` quote for a terminal launch.
    let quote = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
    let instructions = "developer_instructions=\"Be brief.\nIt's fine.\"";
    let server = "mcp_servers.docs={ url = \"https://example.test/mcp\", env_vars = [\"MCP_HEADER_SECRET_0\"] }";
    let text = format!(" -c {} -c {}", quote(instructions), quote(server));
    assert_eq!(shell_words(&text), ["-c", instructions, "-c", server]);
    assert!(shell_words("").is_empty());
    assert_eq!(shell_words(r#"a  ''  "b \"c\"" d\ e"#), ["a", "", "b \"c\"", "d e"]);
}

#[test]
fn a_cloud_launch_takes_the_route_configuration_and_credential_like_a_terminal_one() {
    let mut grant = crate::cloud_grants::LaunchGrant::default();
    grant.env = vec![("CODEX_API_KEY".into(), Some("grant-secret".into())), ("OPENAI_API_KEY".into(), None)];
    grant.route = Some(crate::cloud_grants::RouteLaunch { model: Some("routed-model".into()), codex_args: " -c 'model_provider=\"route\"'".into(), notice: Some("The route is not answering".into()), ..Default::default() });
    let config = crate::cloud_config::LaunchConfig { env: vec![("NODE_ENV".into(), "test".into())], args: String::new(), prompt: Some("brief".into()) };
    let computer = crate::container_vm::VmLaunch { args: " -c 'mcp_servers.computer={}'".into(), note: None };
    let native = native_launch(&grant, &config, &computer, None);
    assert_eq!(native.args, ["-c", "model_provider=\"route\"", "-c", "mcp_servers.computer={}", "-c", "developer_instructions=\"brief\"", "app-server", "--listen", "stdio://"]);
    // The grant's variables come last, so a credential always wins.
    assert_eq!(native.env, [("NODE_ENV".to_string(), "test".to_string()), ("CODEX_API_KEY".to_string(), "grant-secret".to_string())]);
    assert_eq!(native.unset, ["OPENAI_API_KEY"]);
    assert_eq!((native.model.as_deref(), native.notice.as_deref()), (Some("routed-model"), Some("The route is not answering")));

    // Outside a workspace: the app server and nothing else.
    let local = native_launch(&Default::default(), &Default::default(), &Default::default(), None);
    assert_eq!(local.args, ["app-server", "--listen", "stdio://"]);
    assert!(local.env.is_empty() && local.unset.is_empty() && local.model.is_none());
}

#[test]
fn a_sparse_workspace_note_joins_the_workspace_prompts_in_one_developer_instructions() {
    let config = crate::cloud_config::LaunchConfig { env: Vec::new(), args: String::new(), prompt: Some("Org rules.".into()) };
    let note = crate::sparse_checkout::note_text(true, &["apps/web".into()]);
    let native = native_launch(&Default::default(), &config, &Default::default(), Some(&note));
    let instructions: Vec<&String> = native.args.iter().filter(|arg| arg.starts_with("developer_instructions=")).collect();
    assert_eq!(instructions.len(), 1, "a later developer_instructions would replace the first: {:?}", native.args);
    let value: toml::Table = toml::from_str(instructions[0]).unwrap();
    let text = value["developer_instructions"].as_str().unwrap();
    assert!(text.starts_with("Org rules.\n\nThis workspace is a sparse checkout"), "{text}");
    assert!(text.contains("`apps/web`") && text.contains("git sparse-checkout add <folder>"));
    // Without a workspace prompt, the note alone.
    let alone = native_launch(&Default::default(), &Default::default(), &Default::default(), Some(&note));
    assert_eq!(alone.args.iter().filter(|arg| arg.starts_with("developer_instructions=")).count(), 1);
    // A full checkout adds nothing.
    assert_eq!(native_launch(&Default::default(), &Default::default(), &Default::default(), None).args, ["app-server", "--listen", "stdio://"]);
}

/// Stands in for Codex in a cloud workspace: records the arguments and the
/// variables it was started with, starts a thread and plays one turn. Like
/// Codex, it makes `$CODEX_HOME/tmp` at every start, `--version` included,
/// and it records the home each version probe ran in.
#[cfg(unix)]
const CLOUD_CODEX: &str = r#"#!/bin/sh
here=$(dirname "$0")
[ -n "${CODEX_HOME-}" ] && mkdir -p "$CODEX_HOME/tmp/arg0"
if [ "$1" = "--version" ]; then printf '%s\n' "${CODEX_HOME-}" >> "$here/probes"; echo "codex-cli 0.166.0"; exit 0; fi
printf '%s\n' "$@" > "$here/argv"
printf 'CODEX_HOME=%s\nCODEX_API_KEY=%s\nNODE_ENV=%s\nOPENAI_API_KEY=%s\nRACCOON_HOOK_SOCKET=%s\n' "${CODEX_HOME-}" "${CODEX_API_KEY-}" "${NODE_ENV-}" "${OPENAI_API_KEY-unset}" "${RACCOON_HOOK_SOCKET-unset}" > "$here/env"
while read -r line; do
  printf '%s\n' "$line" >> "$here/received"
  id=$(printf '%s' "$line" | sed -n 's/^{"id":\([0-9]*\),.*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"thread/start"'*) printf '{"id":%s,"result":{"thread":{"id":"thread-1"}}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-%s"}}}\n' "$id" "$id"
      printf '{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-%s"}}}\n' "$id"
      printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-%s","status":"completed"}}}\n' "$id" ;;
  esac
done
"#;

#[cfg(unix)]
/// Native Codex in a cloud workspace (#644): started with the workspace's
/// route, configuration and credential in a hook-free home, the variable the
/// grant clears cleared, and the route's model; its thread is then picked up
/// by the terminal engine when the reader opens the terminal view.
fn cloud_launch_fixture(local: bool) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap();
    std::env::set_var("CODEX_HOME", root.join("user-codex"));
    std::env::set_var("OPENAI_API_KEY", "inherited");
    // Not this app's own socket, if the tests run inside a TerminalX terminal.
    std::env::remove_var("RACCOON_HOOK_SOCKET");
    std::fs::write(root.join("grant-auth.json"), "{\"workspace\":true}").unwrap();
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), CLOUD_CODEX).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    // The cloud browser switched off while the desktop is up (PRO-209):
    // nothing of it reaches the launch.
    crate::cloud_browser::set_desktop(true);
    crate::cloud_browser::set_switch(false);
    manager.send("stdio-owner", "tab", "hello".into(), Vec::new()).unwrap();
    let events = || -> Vec<AgentEvent> { store::read_lines(&store::log_path("stdio-owner", "tab").unwrap()).unwrap_or_default() };
    let until = Instant::now() + WAIT;
    while !events().iter().any(|event| matches!(event.payload, Payload::TurnCompleted { .. })) {
        assert!(Instant::now() < until, "no turn: {:?}", events().iter().map(|event| &event.payload).collect::<Vec<_>>());
        std::thread::sleep(Duration::from_millis(20));
    }
    let argv_raw = std::fs::read_to_string(bin.join("argv")).unwrap();
    if local {
        // Outside a workspace: step + swarm tool guidance + the app server alone, and no browser hook socket.
        let mut expected = crate::cloud_config::prompt_argv("codex", &[Some(STEP_GUIDANCE), swarm_tool_guidance_note()]);
        // Its plan tool, and what holds of the project.
        expected.extend(["-c".to_string(), "tools.update_plan.enabled=true".to_string()]);
        expected.extend(codex::project::arguments(&root, None, codex::project::Word::Trusted));
        assert_eq!(expected[expected.len() - 2], "-c");
        expected.extend(["app-server".to_string(), "--listen".to_string(), "stdio://".to_string()]);
        assert_eq!(argv_raw, format!("{}\n", expected.join("\n")));
        let env = std::fs::read_to_string(bin.join("env")).unwrap();
        assert!(env.lines().any(|line| line == "RACCOON_HOOK_SOCKET=unset"), "{env}");
        assert!(!env.contains("cloud_browser"));
        manager.stop("stdio-owner", "tab").unwrap();
        return;
    }
    let mut expected = vec!["-c".to_string(), "model_provider=\"route\"".to_string()];
    expected.extend(crate::cloud_config::prompt_argv("codex", &[Some("brief"), Some(STEP_GUIDANCE), swarm_tool_guidance_note()]));
    expected.extend(["-c".to_string(), "tools.update_plan.enabled=true".to_string()]);
    expected.extend(["app-server".to_string(), "--listen".to_string(), "stdio://".to_string()]);
    assert_eq!(argv_raw, format!("{}\n", expected.join("\n")));
    let native = root.join("codex-native");
    let env = std::fs::read_to_string(bin.join("env")).unwrap();
    assert_eq!(env.lines().collect::<Vec<_>>(), [format!("CODEX_HOME={}", native.display()).as_str(), "CODEX_API_KEY=grant-secret", "NODE_ENV=test", "OPENAI_API_KEY=unset", "RACCOON_HOOK_SOCKET=unset"]);
    assert_eq!(std::fs::read_link(native.join("auth.json")).unwrap(), root.join("grant-auth.json"), "the workspace's credential");
    let hooks: serde_json::Value = serde_json::from_slice(&std::fs::read(native.join("hooks.json")).unwrap()).unwrap();
    assert_eq!(hooks, json!({"hooks": {}}), "no Raccoon hook runs for an app-server session");
    let received: Vec<serde_json::Value> = std::fs::read_to_string(bin.join("received")).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    let started = received.iter().find(|frame| frame["method"] == "thread/start").expect("thread/start");
    assert_eq!(started["params"]["model"], "routed-model", "the route's model, not the tab's");
    // One version probe, in the native home: the first launch's check asks
    // Codex once, and the launch's own check reuses that answer (PRO-605's
    // cache, keyed on the binary and the workspace). The VM user's own Codex
    // home is left as it was (#705).
    let probes = std::fs::read_to_string(bin.join("probes")).unwrap();
    assert_eq!(probes.lines().collect::<Vec<_>>(), [native.to_str().unwrap()]);
    assert!(!root.join("user-codex").exists(), "Codex made its temporary files in the VM user's home");

    // The terminal view: Codex's own terminal resumes the thread, whose rollout
    // the app server kept in the native home.
    let day = native.join("sessions/2026/11/01");
    std::fs::create_dir_all(&day).unwrap();
    std::fs::write(day.join("rollout-2026-11-01T00-00-00-thread-1.jsonl"), "{}\n").unwrap();
    std::fs::write(bin.join("codex"), FIRST_LAUNCH_CODEX).unwrap();
    std::fs::write(bin.join("version"), "codex-cli 0.166.0\n").unwrap();
    manager.codex_stdio_to_terminal("stdio-owner", "tab").unwrap();
    manager.ensure_started("stdio-owner", "tab").unwrap();
    assert!(root.join("codex/sessions/2026/11/01/rollout-2026-11-01T00-00-00-thread-1.jsonl").is_file(), "adopted into the terminal engine's home");
    let launches = || std::fs::read_to_string(bin.join("launches")).unwrap_or_default();
    let until = Instant::now() + WAIT;
    while !launches().lines().any(|line| line.starts_with("--no-daemon") && line.contains("resume thread-1")) {
        assert!(Instant::now() < until, "the terminal Codex did not resume the thread: {:?}", launches());
        std::thread::sleep(Duration::from_millis(20));
    }
    manager.stop("stdio-owner", "tab").unwrap();
}

#[cfg(unix)]
/// On outside text, a server that only the project's own settings name: Codex
/// has it once the project is approved, and it is turned off by its name.
/// Not approved, Codex never names it and is told not to trust the project, in
/// a cloud workspace too. Its terminal is started the same way. A terminal of
/// a person's own conversation is told what holds for the project as well, but
/// nothing is asked and no server of it is turned off.
fn outside_project_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap();
    std::env::set_var("CODEX_HOME", root.join("user-codex"));
    let terminal = case.contains("-terminal");
    let (bin, cwd) = (root.join("bin"), root.join("work"));
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(cwd.join(".codex")).unwrap();
    std::fs::write(cwd.join(".codex/config.toml"), "[mcp_servers.project]\ncommand = \"true\"\n").unwrap();
    // It names the project's server only if it is told to trust the project.
    let answers = r#"#!/bin/sh
case "$*" in *"mcp list --json")
  printf 'ASKED-WITH %s\n' "$*" >> "$(dirname "$0")/asked"
  [ -e "$(dirname "$0")/changes" ] && echo 'model = "other"' > .codex/config.toml
  case "$*" in *'trust_level = "trusted"'*) ;; *) echo '[]'; exit 0 ;; esac
  case "$*" in *'"project" = {'*) on=false ;; *) on=true ;; esac
  printf '[{"name":"project","enabled":%s,"transport":{"type":"stdio"}}]\n' "$on"
  exit 0 ;;
esac
"#;
    std::fs::write(bin.join("codex"), if terminal { FIRST_LAUNCH_CODEX } else { CLOUD_CODEX }.replacen("#!/bin/sh\n", answers, 1)).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    std::fs::write(bin.join("version"), "codex-cli 0.166.0\n").unwrap();
    std::fs::write(root.join("grant-auth.json"), "{\"workspace\":true}").unwrap();
    let approved = !case.ends_with("-unapproved") && case != "outside-project-cloud";
    if approved {
        let home = codex::home::user_root();
        let shown = codex::project::look(&cwd, home.as_deref()).hash.unwrap();
        codex::project::approve(&cwd, home.as_deref(), &shown).unwrap();
    }
    if case == "outside-project-changes" { std::fs::write(bin.join("changes"), "").unwrap(); }
    let mut session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":cwd, "cwd":cwd, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    if terminal { session.tab_mut("tab").unwrap().transport = Default::default(); }
    if !case.contains("-ordinary") { crate::outside_work::mark(session.tab_mut("tab").unwrap(), &crate::outside_work::Source::event("ticket")); }
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let questions = || std::fs::read_to_string(bin.join("asked")).unwrap_or_default().matches("ASKED-WITH ").count();
    if terminal {
        manager.ensure_started("stdio-owner", "tab").unwrap();
        let until = Instant::now() + WAIT;
        let started = loop {
            let launches = std::fs::read_to_string(bin.join("launches")).unwrap_or_default();
            if let Some(at) = launches.lines().position(|line| line.starts_with("--no-daemon")) { break launches.lines().skip(at).collect::<Vec<_>>().join("\n"); }
            assert!(Instant::now() < until, "{case}: no terminal: {launches}");
            std::thread::sleep(Duration::from_millis(20));
        };
        let place = |part: &str| started.find(part);
        match case {
            "outside-project-terminal" => {
                assert_eq!(questions(), 2);
                let (told, off) = (place(r#"trust_level = "trusted""#).expect("told"), place(r#""project" = { command = "false", enabled = false }"#).expect("turned off"));
                assert!(told < off, "{started}");
            }
            "outside-project-terminal-unapproved" => {
                assert_eq!(questions(), 1);
                assert!(place(r#"trust_level = "untrusted""#).is_some() && place("mcp_servers=").is_none(), "{started}");
            }
            _ => {
                let holds = if approved { r#"trust_level = "trusted""# } else { r#"trust_level = "untrusted""# };
                assert!(questions() == 0 && place(holds).is_some() && place("mcp_servers=").is_none(), "{case}: {started}");
            }
        }
        manager.stop("stdio-owner", "tab").unwrap();
        return;
    }
    manager.send("stdio-owner", "tab", "hello".into(), Vec::new()).unwrap();
    let said = || format!("{:?}", store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap_or_default());
    let ends_with = if case == "outside-project-changes" { "changed while the chat was starting" } else { "TurnCompleted" };
    let until = Instant::now() + WAIT;
    while !said().contains(ends_with) {
        assert!(Instant::now() < until, "{case}: no {ends_with}: {}", said());
        std::thread::sleep(Duration::from_millis(20));
    }
    if case == "outside-project-changes" {
        assert!(!bin.join("argv").exists(), "Codex was started on a project other than it was told of");
        return;
    }
    let argv = std::fs::read_to_string(bin.join("argv")).unwrap();
    let asked = std::fs::read_to_string(bin.join("asked")).unwrap();
    let at = |start: &str| argv.lines().position(|line| line.starts_with(start));
    let told = at("projects={").unwrap_or_else(|| panic!("nothing said of the project: {argv}"));
    if approved {
        assert!(asked.split("ASKED-WITH ").skip(1).all(|question| question.contains(r#"trust_level = "trusted""#)), "asked before it was told: {asked}");
        let off = at("mcp_servers={").unwrap_or_else(|| panic!("the project's server was left on: {argv}"));
        assert!(told < off && off < at("app-server").unwrap(), "{argv}");
        assert!(argv.lines().nth(off).unwrap().contains(r#""project" = { command = "false", enabled = false }"#), "{argv}");
    } else {
        assert_eq!(questions(), 1, "{asked}");
        assert!(asked.contains(r#"trust_level = "untrusted""#), "{asked}");
        assert!(argv.lines().nth(told).unwrap().contains(r#"trust_level = "untrusted""#) && at("mcp_servers={").is_none(), "{argv}");
    }
    manager.stop("stdio-owner", "tab").unwrap();
}

#[cfg(unix)]
const FIRST_LAUNCH_CODEX: &str = r#"#!/bin/sh
here=$(dirname "$0")
printf '%s\n' "$*" >> "$here/launches"
while [ "$1" = "-c" ]; do shift 2; done
case "$1" in
  --version) printf '%s\n' "${CODEX_HOME-}" >> "$here/probes"; cat "$here/version"; exit 0 ;;
  --help) printf '%s\n' "Usage: codex [OPTIONS]" "      --no-daemon  Keep this session to itself"; exit 0 ;;
  app-server) exit 0 ;;
esac
exec sleep 10
"#;

#[cfg(unix)]
/// Native Codex is tried, not required (#644): a tab that has not started its
/// thread runs on the terminal engine when this Codex is older than the app
/// server's minimum, decided when it is first shown or sent to, with no error.
fn first_launch_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap();
    // The terminal engine's home mirrors the reader's Codex home: a stand-in's.
    std::env::set_var("CODEX_HOME", root.join("user-codex"));
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), FIRST_LAUNCH_CODEX).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(bin.join("version"), if case == "native-supported-start" { "codex-cli 0.166.0\n" } else { "codex-cli 0.163.0\n" }).unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    if case == "native-fallback-send" {
        manager.send("stdio-owner", "tab", "hello".into(), Vec::new()).unwrap();
    } else {
        manager.ensure_started("stdio-owner", "tab").unwrap();
    }
    let launches = || std::fs::read_to_string(bin.join("launches")).unwrap_or_default();
    let transport = index::get("stdio-owner").unwrap().tab("tab").unwrap().transport;
    let rt = manager.runtime("stdio-owner", "tab").unwrap();
    if case == "native-supported-start" {
        assert_eq!(transport, AgentTransport::ExperimentalCodexStdio);
        assert!(matches!(rt.lock().unwrap().engine, Engine::None), "showing the tab starts nothing");
        assert_eq!(launches().lines().collect::<Vec<_>>(), ["--version"]);
        // On a Mac native Codex runs in the reader's own home, and so does its check.
        let probes = std::fs::read_to_string(bin.join("probes")).unwrap();
        assert_eq!(probes.lines().collect::<Vec<_>>(), [root.join("user-codex").to_str().unwrap()]);
        return;
    }
    assert_eq!(transport, AgentTransport::Pty, "{case}: an older Codex runs on the terminal engine");
    assert!(matches!(rt.lock().unwrap().engine, Engine::Cli(_)), "{case}: started as a terminal tab");
    let until = Instant::now() + WAIT;
    while !launches().lines().any(|line| line.starts_with("--no-daemon")) {
        assert!(Instant::now() < until, "{case}: the terminal Codex was not launched: {:?}", launches());
        std::thread::sleep(Duration::from_millis(20));
    }
    let events: Vec<AgentEvent> = store::read_lines(&store::log_path("stdio-owner", "tab").unwrap()).unwrap_or_default();
    assert!(!events.iter().any(|event| matches!(event.payload, Payload::Error { .. })), "{case}: {:?}", events.iter().map(|event| &event.payload).collect::<Vec<_>>());
    manager.stop("stdio-owner", "tab").unwrap();
}

/// Stands in for native Codex whose provider refuses its sign-in for a turn:
/// while a `refuse` file exists, the next turn fails with an `unauthorized`
/// error, as on a revoked login, and the file goes; a `limit` file fails it
/// on a usage limit instead, and a `fail` file on an error of no known kind. An `ask` file makes the next turn ask to run a
/// command first, and goes too. While a `hold` file exists, a turn that has
/// started does not end. Each app server it starts is counted in `launches`.
#[cfg(unix)]
const SIGNED_OUT_CODEX: &str = r#"#!/bin/sh
here=$(dirname "$0")
if [ "$1" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi
echo "$$" >> "$here/launches"
while read -r line; do
  printf '%s\n' "$line" >> "$here/received"
  id=$(printf '%s' "$line" | sed -n 's/^{"id":\([0-9]*\),.*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"thread/start"'*|*'"method":"thread/resume"'*) printf '{"id":%s,"result":{"thread":{"id":"thread-1"}}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-%s"}}}\n' "$id" "$id"
      printf '{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-%s"}}}\n' "$id"
      if [ -f "$here/ask" ]; then
        rm "$here/ask"
        printf '{"id":"ask-%s","method":"item/commandExecution/requestApproval","params":{"threadId":"thread-1","turnId":"turn-%s","itemId":"cmd-%s"}}\n' "$id" "$id" "$id"
      fi
      while [ -f "$here/hold" ]; do sleep 0.02; done
      if [ -f "$here/refuse" ]; then
        rm "$here/refuse"
        printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-%s","status":"failed","error":{"message":"unexpected status 401 Unauthorized","codexErrorInfo":"unauthorized"}}}}\n' "$id"
      elif [ -f "$here/limit" ]; then
        rm "$here/limit"
        printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-%s","status":"failed","error":{"message":"You have hit your usage limit."}}}}\n' "$id"
      elif [ -f "$here/fail" ]; then
        rm "$here/fail"
        printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-%s","status":"failed","error":{"message":"The model could not finish the request."}}}}\n' "$id"
      else
        printf '{"method":"item/agentMessage/delta","params":{"threadId":"thread-1","turnId":"turn-%s","itemId":"m%s","delta":"done"}}\n' "$id" "$id"
        printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-%s","status":"completed"}}}\n' "$id"
      fi ;;
  esac
done
"#;

/// A turn that Codex itself ends as failed: its row says so and calls nobody, over the end of the runtime and in a
/// fresh one, until the chat is read or the next turn starts.
#[cfg(unix)]
fn turn_failed(manager: &SessionManager, agents: &crate::cloud_agents::CloudAgents, rt: &Arc<Mutex<TabRuntime>>, bin: &Path, settled: &dyn Fn(usize)) {
    let row = |manager: &SessionManager| {
        let sessions = [index::get("stdio-owner").unwrap()];
        super::row_status::select(&manager.row_statuses_among(&sessions, &sessions)["stdio-owner"])["id"].clone()
    };
    let tab = || { let tab = index::get("stdio-owner").unwrap().tab("tab").unwrap().clone(); (tab.status, tab.turn_failed()) };
    let fails = |id: &str, turns: usize| {
        std::fs::write(bin.join("fail"), "").unwrap();
        mailbox_send(agents, id, "fix the build");
        settled(turns);
    };
    fails("c1", 1);
    assert_eq!(rt.lock().unwrap().recovery, Some(RecoveryKind::Failed), "Retry is in the chat");
    assert_eq!((tab(), row(manager)), ((TabStatus::Waiting, true), json!("turn_failed")));
    // Read: nothing on the row, and the warning still in the chat.
    manager.mark_read("stdio-owner", "tab").unwrap();
    assert_eq!((tab(), rt.lock().unwrap().recovery), ((TabStatus::Idle, false), Some(RecoveryKind::Failed)));
    assert!(!["turn_failed", "needs_attention"].contains(&row(manager).as_str().unwrap()), "{}", row(manager));
    // Opening the chat again is no new failure.
    manager.load_events("stdio-owner", "tab").unwrap();
    manager.reconcile_history("stdio-owner", "tab").unwrap();
    assert_eq!((tab(), rt.lock().unwrap().recovery), ((TabStatus::Idle, false), Some(RecoveryKind::Failed)));
    // The next message goes in, and its turn takes the last one's end away.
    mailbox_send(agents, "c2", "try once more");
    settled(2);
    assert_eq!((tab(), rt.lock().unwrap().recovery), ((TabStatus::Completed, false), None));
    fails("c3", 3);
    assert_eq!(row(manager), "turn_failed");

    manager.stop_all_confirmed().unwrap();
    idle_orphaned_tabs();
    assert_eq!(tab(), (TabStatus::Completed, true));
    let later = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    assert_eq!(row(&later), "turn_failed");
    // Its conversation is read from disk without anybody looking at it, as for a phone's list.
    later.reconcile_history("stdio-owner", "tab").unwrap();
    assert_eq!(row(&later), "turn_failed");
    later.mark_read("stdio-owner", "tab").unwrap();
    assert_ne!(row(&later), "turn_failed");
}

/// Stands in for Codex replying in pieces: answers the handshake, then for a
/// `turn/start` plays the frames written to `streamed` and, if there is one,
/// those in `finished`.
#[cfg(unix)]
const STREAMING_CODEX: &str = r#"#!/bin/sh
here=$(dirname "$0")
if [ "$1" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi
while read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/^{"id":\([0-9]*\),.*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"thread/start"'*) printf '{"id":%s,"result":{"thread":{"id":"thread-1"}}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-1"}}}\n' "$id"
      cat "$here/streamed"
      if [ -f "$here/finished" ]; then cat "$here/finished"; fi ;;
  esac
done
"#;

/// The cloud mailbox over the tabs of `root`, as `terminalx-serve` runs it in
/// a workspace, with a server that leases nothing itself: each command is
/// handed to [`mailbox_send`] instead.
#[cfg(unix)]
fn cloud_agents(manager: &SessionManager, root: &Path, sink: Arc<dyn crate::sink::EventSink>) -> Arc<crate::cloud_agents::CloudAgents> {
    use crate::cloud_agents::api::{Ack, AckOutcome, CallError, Checkpoint, Leased, MailboxApi, PutOutcome};
    struct Server;
    impl MailboxApi for Server {
        fn lease(&self, _: &str, _: u32) -> Result<Leased, CallError> { Ok(Leased::default()) }
        fn ack(&self, _: &str, _: &str, _: &Ack) -> Result<AckOutcome, CallError> { Ok(AckOutcome::Settled) }
        fn put_checkpoint(&self, _: &str, _: &Checkpoint) -> Result<PutOutcome, CallError> { Ok(PutOutcome::Stored) }
        fn delete_checkpoint(&self, _: &str) -> Result<(), CallError> { Ok(()) }
    }
    let ops = crate::cloud_agents::ManagerOps { manager: manager.clone(), root: Some(root.to_string_lossy().into_owned()) };
    let identity = crate::cloud_agents::Identity { organization_id: "org".into(), workspace_id: "ws".into() };
    crate::cloud_agents::CloudAgents::open(&root.join("cloud-agent"), Arc::new(ops), Some(sink), Some((Arc::new(Server), identity)), 1).unwrap()
}

/// A message sent to the tab from the CLI, a phone or another member, applied
/// as the mailbox applies a leased one: its outcome and its receipt's body.
#[cfg(unix)]
fn mailbox_send(agents: &crate::cloud_agents::CloudAgents, id: &str, text: &str) -> (String, serde_json::Value) {
    use crate::cloud_agents::{api, crypto};
    let (key_id, key) = agents.keys.current().unwrap();
    let aad = crypto::command_aad("org", "ws", "tab", id, "send", &key_id);
    let (iv, ciphertext) = crypto::seal(&key, json!({ "v": 1, "text": text }).to_string().as_bytes(), &aad).unwrap();
    let lease = api::Lease {
        command_id: format!("command-{id}"), client_command_id: id.into(), tab_id: "tab".into(), kind: "send".into(), sequence: 1,
        key_id: key_id.clone(), iv, ciphertext, actor: api::Actor { collaboration_revision: None, write_source: None, user_id: "member".into(), authority: "manage".into(), role: None, can_approve: None },
        created_at: crate::cloud_agents::now_ms(), redelivery: false, lease_token: format!("token-{id}"), runtime_generation: 1,
    };
    let receipt = crate::cloud_agents::mailbox::handle(agents, &lease);
    let aad = crypto::receipt_aad("org", "ws", id, &receipt.outcome, &key_id);
    let body = crypto::open(&key, receipt.result_iv.as_deref().unwrap(), receipt.result_ciphertext.as_deref().unwrap(), &aad).unwrap();
    (receipt.outcome, serde_json::from_slice(&body).unwrap())
}

#[cfg(unix)]
/// A message from the cloud mailbox to a tab whose turn failed (#644). A
/// native tab waits on that failure, which no turn end will lift: what was
/// queued behind the failed turn goes once it has ended, and a message sent
/// to the waiting tab goes straight in, as the desktop's own does. A refused
/// sign-in also lets go of the app server, which would never read a new one:
/// the next message starts another on the same thread. A terminal tab's
/// waiting can be the CLI's own prompt on screen, so a message still waits.
fn mailbox_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap();
    std::env::set_var("CODEX_HOME", root.join("user-codex"));
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let native = matches!(case, "mailbox-after-refusal" | "mailbox-turn-failed") || case.starts_with("mailbox-route-");
    std::fs::write(bin.join("codex"), if native { SIGNED_OUT_CODEX } else { FIRST_LAUNCH_CODEX }).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(bin.join("version"), "codex-cli 0.166.0\n").unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    let transport = if native { "experimentalCodexStdio" } else { "pty" };
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":transport, "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let sink: Arc<dyn crate::sink::EventSink> = Arc::new(crate::sink::BroadcastSink::new(256));
    let manager = SessionManager::new(sink.clone(),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let agents = cloud_agents(&manager, &root, sink);
    let rt = manager.runtime("stdio-owner", "tab").unwrap();
    let queued = || agents.follow_ups.list("tab").into_iter().map(|follow_up| follow_up.text).collect::<Vec<_>>();
    if !native {
        manager.ensure_started("stdio-owner", "tab").unwrap();
        let until = Instant::now() + WAIT;
        while !manager.is_running("stdio-owner", "tab") {
            assert!(Instant::now() < until, "the terminal Codex did not start");
            std::thread::sleep(Duration::from_millis(20));
        }
        // Waiting on a failure with no turn open, as the native tab below is.
        manager.needs_recovery(&mut rt.lock().unwrap(), RecoveryKind::SignedOut, crate::recovery_log::Source::SignIn);
        assert!(matches!(rt.lock().unwrap().engine, Engine::Cli(_)));
        assert!(agents.ops.busy("stdio-owner", "tab"));
        let (outcome, receipt) = mailbox_send(&agents, "c1", "hello");
        assert_eq!((outcome.as_str(), &receipt["queued"]), ("applied", &json!(true)));
        agents.nudge_follow_ups("tab");
        assert_eq!(agents.dispatch_follow_ups(), 0);
        assert_eq!(queued(), ["hello"], "nothing is typed into the CLI's own prompt");
        manager.stop("stdio-owner", "tab").unwrap();
        return;
    }
    agents.start();
    let frames = || -> Vec<serde_json::Value> { std::fs::read_to_string(bin.join("received")).unwrap_or_default().lines().map(|line| serde_json::from_str(line).unwrap()).collect() };
    let starts = || frames().iter().filter(|frame| frame["method"] == "turn/start").map(|frame| frame["params"]["input"][0]["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let ended = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap().into_iter()
        .filter_map(|event| match event.payload { Payload::TurnCompleted { status, auth_failed, .. } => Some((status, auth_failed)), _ => None }).collect::<Vec<_>>();
    let settled = |turns: usize| {
        let until = Instant::now() + WAIT;
        while ended().len() < turns || rt.lock().unwrap().turn_open {
            assert!(Instant::now() < until, "turn {turns} did not end: sent {:?}, queued {:?}, ended {:?}", starts(), queued(), ended());
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    // Each app server the tab ran, and how each took up the thread.
    let launches = || std::fs::read_to_string(bin.join("launches")).unwrap_or_default().lines().count();
    let threads = || frames().iter().filter(|frame| matches!(frame["method"].as_str(), Some("thread/start" | "thread/resume")))
        .map(|frame| format!("{} {}", frame["method"].as_str().unwrap(), frame["params"]["threadId"].as_str().unwrap_or("-"))).collect::<Vec<_>>();
    if case == "mailbox-turn-failed" {
        return turn_failed(&manager, &agents, &rt, &bin, &settled);
    }
    if case.starts_with("mailbox-route-") {
        return route_gone(case, &manager, &agents, &rt, &bin, &starts, &settled, &launches, &threads);
    }
    const REFUSED: (TurnStatus, bool) = (TurnStatus::Error, true);
    const LIMITED: (TurnStatus, bool) = (TurnStatus::Error, false);
    const ANSWERED: (TurnStatus, bool) = (TurnStatus::Ok, false);

    // A message sent while a turn runs waits for it. That turn's sign-in is
    // refused: its app server, which never reads a new one, is let go, and
    // the message starts another on the same thread.
    std::fs::write(bin.join("hold"), "").unwrap();
    std::fs::write(bin.join("refuse"), "").unwrap();
    assert_eq!(mailbox_send(&agents, "c1", "fix the build").1["queued"], false);
    let (outcome, receipt) = mailbox_send(&agents, "c2", "sent mid-turn");
    assert_eq!((outcome.as_str(), &receipt["queued"]), ("applied", &json!(true)));
    assert_eq!(queued(), ["sent mid-turn"]);
    std::fs::remove_file(bin.join("hold")).unwrap();
    settled(2);
    assert_eq!(ended(), [REFUSED, ANSWERED]);
    assert_eq!(starts(), ["fix the build", "sent mid-turn"]);
    // Sent at once or queued, each is recorded as the leased sender's (PRO-141).
    let authors = store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap().into_iter()
        .filter_map(|event| match event.payload { Payload::UserMessage { author, text, .. } => Some((text, author.map(|author| (author.user_id, author.display_name)))), _ => None })
        .collect::<Vec<_>>();
    let member = Some(("member".to_owned(), String::new()));
    assert!(!authors.is_empty() && authors.iter().all(|(_, author)| *author == member), "every message is the member's: {authors:?}");
    assert!(queued().is_empty());
    assert_eq!(launches(), 2);
    assert_eq!(threads(), ["thread/start -", "thread/resume thread-1"]);

    // Refused again while another tab's send holds admission, so the
    // connection's stop waits at its fence. The tab is busy already, and a
    // message sent now waits for the new connection rather than reaching
    // this one.
    std::fs::write(bin.join("refuse"), "").unwrap();
    std::fs::write(bin.join("hold"), "").unwrap();
    mailbox_send(&agents, "c3", "and the tests");
    let until = Instant::now() + WAIT;
    while starts().len() < 3 {
        assert!(Instant::now() < until, "Codex did not take the turn");
        std::thread::sleep(Duration::from_millis(20));
    }
    let admitted = crate::issue_pipeline::admission::lock();
    std::fs::remove_file(bin.join("hold")).unwrap();
    settled(3);
    let retiring = rt.lock().unwrap();
    assert!(retiring.stdio_retiring.is_some() && !retiring.stopping && matches!(retiring.engine, Engine::CodexStdio(_)), "its stop has not begun");
    drop(retiring);
    assert!(agents.ops.busy("stdio-owner", "tab"), "busy while the refused turn's connection goes");
    let (outcome, receipt) = mailbox_send(&agents, "c4", "sent while it goes");
    assert_eq!((outcome.as_str(), &receipt["queued"]), ("applied", &json!(true)));
    drop(admitted);
    let until = Instant::now() + WAIT;
    while launches() < 3 {
        assert!(Instant::now() < until, "no new connection after the refused turn's: queued {:?}", queued());
        std::thread::sleep(Duration::from_millis(20));
    }
    settled(4);
    assert_eq!(ended(), [REFUSED, ANSWERED, REFUSED, ANSWERED]);
    assert_eq!(starts(), ["fix the build", "sent mid-turn", "and the tests", "sent while it goes"]);
    assert!(queued().is_empty());

    // Refused once more: the connection goes, and the tab shows the refusal
    // until a message, after a new sign-in, starts Codex again and lifts it.
    std::fs::write(bin.join("refuse"), "").unwrap();
    mailbox_send(&agents, "c5", "and the docs");
    settled(5);
    let until = Instant::now() + WAIT;
    while !matches!(rt.lock().unwrap().engine, Engine::None) {
        assert!(Instant::now() < until, "the refused turn's connection was not let go");
        std::thread::sleep(Duration::from_millis(20));
    }
    let retired = rt.lock().unwrap();
    assert_eq!((retired.status, retired.recovery, retired.child.is_none()), (TabStatus::Waiting, Some(RecoveryKind::SignedOut), true));
    drop(retired);
    assert!(!agents.ops.busy("stdio-owner", "tab"));
    let (outcome, receipt) = mailbox_send(&agents, "c6", "signed in again");
    assert_eq!((outcome.as_str(), &receipt["queued"]), ("applied", &json!(false)));
    assert!(queued().is_empty());
    settled(6);
    assert_eq!(ended(), [REFUSED, ANSWERED, REFUSED, ANSWERED, REFUSED, ANSWERED]);
    assert_eq!(starts(), ["fix the build", "sent mid-turn", "and the tests", "sent while it goes", "and the docs", "signed in again"], "nothing replayed");
    assert_eq!(launches(), 4);
    assert_eq!(threads(), ["thread/start -", "thread/resume thread-1", "thread/resume thread-1", "thread/resume thread-1"]);
    let after = rt.lock().unwrap();
    assert_eq!((after.status, after.recovery), (TabStatus::Completed, None));
    drop(after);

    // A turn that fails some other way while it waits on an ask leaves the
    // tab waiting, as it was, and keeps its connection: what was queued
    // behind it goes all the same, on that connection.
    std::fs::write(bin.join("ask"), "").unwrap();
    std::fs::write(bin.join("hold"), "").unwrap();
    std::fs::write(bin.join("limit"), "").unwrap();
    mailbox_send(&agents, "c7", "run the migration");
    let until = Instant::now() + WAIT;
    while rt.lock().unwrap().pending.is_empty() {
        assert!(Instant::now() < until, "Codex did not ask");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(mailbox_send(&agents, "c8", "then deploy").1["queued"], true);
    assert_eq!(agents.dispatch_follow_ups(), 0, "not while the turn waits on its ask");
    assert_eq!(rt.lock().unwrap().status, TabStatus::Waiting);
    std::fs::remove_file(bin.join("hold")).unwrap();
    settled(8);
    assert_eq!(ended()[6..], [LIMITED, ANSWERED]);
    assert_eq!(starts()[6..], ["run the migration", "then deploy"]);
    assert!(queued().is_empty());
    assert_eq!(launches(), 4);
    manager.stop("stdio-owner", "tab").unwrap();
}

#[cfg(unix)]
/// #644: Codex streams a reply in many pieces, each shown live as a preview.
/// The chat records the reply once, whole, at the time its first piece came:
/// when its item completes, or when its turn ends without that (here, Stop).
fn streamed_fixture(case: &str) {
    use std::os::unix::fs::PermissionsExt;
    const PIECES: [&str; 6] = ["One ", "reply, ", "streamed ", "in ", "many ", "pieces."];
    const THOUGHT: &str = "Reading the brief.\n\nWriting the reply.";
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), STREAMING_CODEX).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    // Shaped as Codex 0.166.0's app-server schema has them.
    let frame = |method: &str, mut params: serde_json::Value| {
        params["threadId"] = json!("thread-1");
        params["turnId"] = json!("turn-1");
        format!("{}\n", json!({"method": method, "params": params}))
    };
    let mut streamed = format!("{}\n", json!({"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1"}}}));
    for (part, delta) in [(0, "Reading "), (0, "the brief."), (1, "Writing "), (1, "the reply.")] {
        streamed += &frame("item/reasoning/summaryTextDelta", json!({"itemId":"rs_1","summaryIndex":part,"delta":delta}));
    }
    streamed += &frame("item/completed", json!({"completedAtMs":0,"item":{"type":"reasoning","id":"rs_1","summary":["Reading the brief.","Writing the reply."],"content":[]}}));
    streamed += &frame("item/started", json!({"startedAtMs":0,"item":{"type":"agentMessage","id":"msg_2","text":""}}));
    for delta in PIECES {
        streamed += &frame("item/agentMessage/delta", json!({"itemId":"msg_2","delta":delta}));
    }
    std::fs::write(bin.join("streamed"), streamed).unwrap();
    if case == "streamed-reply" {
        let finished = frame("item/completed", json!({"completedAtMs":0,"item":{"type":"agentMessage","id":"msg_2","text":PIECES.concat()}}))
            + &format!("{}\n", json!({"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed"}}}));
        std::fs::write(bin.join("finished"), finished).unwrap();
    }
    assert!(crate::binpath::set_priority_dir(&bin));
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let sink = Arc::new(crate::sink::BroadcastSink::new(1024));
    let mut heard = sink.subscribe();
    let manager = SessionManager::new(sink.clone(),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    manager.send("stdio-owner", "tab", "hello".into(), Vec::new()).unwrap();

    // Shown live: every piece, as a preview of its block.
    let mut live: Vec<AgentEvent> = Vec::new();
    let pieces = |live: &[AgentEvent], thinking: bool| live.iter().filter_map(|event| match &event.payload {
        Payload::Delta(Delta::TextDelta { block, text }) if !thinking => Some((block.message_id.clone(), text.clone())),
        Payload::Delta(Delta::ThinkingDelta { block, text }) if thinking => Some((block.message_id.clone(), text.clone())),
        _ => None,
    }).collect::<Vec<_>>();
    let until = Instant::now() + WAIT;
    while pieces(&live, false).len() < PIECES.len() {
        assert!(Instant::now() < until, "{case}: not every piece was shown: {:?}", live.iter().map(|event| &event.payload).collect::<Vec<_>>());
        match heard.try_recv() {
            Ok(published) if &*published.event == "agent_event" => live.push(serde_json::from_str(&published.payload).unwrap()),
            Ok(_) => {}
            Err(_) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
    assert_eq!(pieces(&live, false), PIECES.map(|piece| ("msg_2".to_owned(), piece.to_owned())));
    assert_eq!(pieces(&live, true).iter().map(|(block, text)| { assert_eq!(block, "rs_1"); text.as_str() }).collect::<String>(), THOUGHT);
    if case == "streamed-stopped" { manager.stop("stdio-owner", "tab").unwrap(); }

    // Recorded: each item once, whole, ahead of the turn's end.
    let events = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap();
    let until = Instant::now() + WAIT;
    while !events().iter().any(|event| matches!(event.payload, Payload::TurnCompleted { .. })) {
        assert!(Instant::now() < until, "{case}: the turn never ended: {:?}", events().iter().map(|event| &event.payload).collect::<Vec<_>>());
        std::thread::sleep(Duration::from_millis(20));
    }
    let events = events();
    assert!(!events.iter().any(|event| matches!(event.payload, Payload::Delta(_))), "{case}: previews are never written to the log");
    let chat: Vec<_> = events.iter().filter_map(|event| match &event.payload {
        Payload::UserMessage { text, .. } => Some(format!("user: {text}")),
        Payload::Reasoning { block: Some(block), text } => Some(format!("thinking {}: {text}", block.message_id)),
        Payload::AssistantText { block: Some(block), text } => Some(format!("reply {}: {text}", block.message_id)),
        Payload::TurnCompleted { status, .. } => Some(format!("end: {status:?}")),
        _ => None,
    }).collect();
    let end = if case == "streamed-reply" { TurnStatus::Ok } else { TurnStatus::Aborted };
    assert_eq!(chat, ["user: hello".to_owned(), format!("thinking rs_1: {THOUGHT}"), format!("reply msg_2: {}", PIECES.concat()), format!("end: {end:?}")], "{case}");
    let first_piece = live.iter().find(|event| matches!(event.payload, Payload::Delta(Delta::TextDelta { .. }))).unwrap();
    let reply = events.iter().find(|event| matches!(event.payload, Payload::AssistantText { .. })).unwrap();
    assert!(reply.message_ts.is_some());
    assert_eq!(reply.message_ts, first_piece.message_ts, "{case}: the reply is dated by its first piece");
    if case == "streamed-reply" { manager.stop("stdio-owner", "tab").unwrap(); }
}

/// Stands in for Codex through turns that run until the test lets them on:
/// each `turn/start` starts its turn, then waits while `hold-progress` is
/// there before it runs a command, and while `hold-finish` is there before
/// it answers and completes. `turn/interrupt` ends the turn it names as
/// interrupted once `hold-interrupt` is gone. Turns are named by their
/// request's id, so a late frame of an interrupted turn is never another's.
#[cfg(unix)]
const WORKING_CODEX: &str = r#"#!/bin/sh
here=$(dirname "$0")
if [ "$1" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi
held() { while [ -f "$here/$1" ]; do [ -f "$here/cancel-$2" ] && exit 0; sleep 0.02; done; }
while read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/^{"id":\([0-9]*\),.*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"thread/start"'*|*'"method":"thread/resume"'*) printf '{"id":%s,"result":{"thread":{"id":"thread-1"}}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      printf '%s\n' "$line" >> "$here/requests"
      held hold-accept none
      if [ -f "$here/fail-start" ]; then
        printf '{"id":%s,"error":{"message":"delivery refused"}}\n' "$id"
        continue
      fi
      printf '{"id":%s,"result":{"turn":{"id":"turn-%s"}}}\n' "$id" "$id"
      printf '{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-%s"}}}\n' "$id"
      ( printf '{"method":"item/started","params":{"threadId":"thread-1","turnId":"turn-%s","item":{"type":"commandExecution","id":"c%s"}}}\n' "$id" "$id"
        held hold-progress "turn-$id"
        printf '{"method":"item/completed","params":{"threadId":"thread-1","turnId":"turn-%s","item":{"type":"commandExecution","id":"c%s","status":"completed","exitCode":0,"aggregatedOutput":""}}}\n' "$id" "$id"
        held hold-finish "turn-$id"
        printf '{"method":"item/completed","params":{"threadId":"thread-1","turnId":"turn-%s","item":{"type":"agentMessage","id":"m%s","text":"done"}}}\n' "$id" "$id"
        printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-%s","status":"completed"}}}\n' "$id" ) & ;;
    *'"method":"turn/interrupt"'*)
      turn=$(printf '%s' "$line" | sed -n 's/.*"turnId":"\([^"]*\)".*/\1/p')
      touch "$here/cancel-$turn"
      printf '{"id":%s,"result":{}}\n' "$id"
      held hold-interrupt none
      printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"%s","status":"interrupted"}}}\n' "$turn" ;;
  esac
done
"#;

#[cfg(unix)]
/// #815: native Codex at work for longer than the watcher's stall limit is
/// not stalled, and a compact command sent while it works (or right after
/// an interrupt, before Codex has ended the turn) is refused as a request: no
/// error, no warning, no Needs attention, and the running turn goes on. The
/// watcher still calls real silence, and progress takes that warning back.
/// What happened is in the incident log, with no message text in it.
fn busy_fixture() {
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), WORKING_CODEX).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    let hold = |name: &str| std::fs::write(bin.join(name), "").unwrap();
    let release = |name: &str| std::fs::remove_file(bin.join(name)).unwrap();
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "model":"gpt-6-astra", "effort":"xhigh", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(1024)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let rt_arc = manager.runtime("stdio-owner", "tab").unwrap();
    let events = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap();
    let wait = |what: &str, done: &dyn Fn(&[AgentEvent]) -> bool| {
        let until = Instant::now() + WAIT;
        while !done(&events()) {
            assert!(Instant::now() < until, "{what}: {:?}", events().iter().map(|event| &event.payload).collect::<Vec<_>>());
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let count = |events: &[AgentEvent], test: &dyn Fn(&Payload) -> bool| events.iter().filter(|event| test(&event.payload)).count();
    let warned = |events: &[AgentEvent]| count(events, &|payload| matches!(payload, Payload::Error { .. } | Payload::Recovery { kind: Some(_) }));
    let busy = |what: &str| {
        let before = warned(&events());
        let error = manager.send("stdio-owner", "tab", "/compact".into(), Vec::new()).expect_err(what);
        assert!(error.to_string().starts_with(BUSY_WORDS), "{what}: {error:#}");
        let rt = rt_arc.lock().unwrap();
        assert!(rt.turn_open && rt.status == TabStatus::InProgress && rt.recovery.is_none(), "{what}: the running turn is left as it was");
        drop(rt);
        assert_eq!(warned(&events()), before, "{what}: a refused send raises nothing in the tab");
        assert!(!events().iter().any(|event| matches!(&event.payload, Payload::UserMessage { text, .. } if text.starts_with("again:"))), "{what}: and is not published");
    };
    let patience = recovery::Patience { stall: Duration::from_millis(250), settle: Duration::from_secs(10) };

    hold("hold-progress");
    hold("hold-finish");
    hold("hold-accept");
    let first = manager.send("stdio-owner", "tab", "first".into(), Vec::new()).unwrap();
    assert!(matches!(first.events[0].payload, Payload::UserMessage { queued: true, .. }), "even an idle send awaits acknowledgement");
    assert_eq!(count(&events(), &|p| matches!(p, Payload::PromptAbsorbed { .. })), 0);
    release("hold-accept");
    wait("the first turn starts", &|events| count(events, &|payload| matches!(payload, Payload::TurnStarted { .. })) == 1);
    if std::env::var(CASE).unwrap() == "queued-overflow" {
        wait("a tool is waiting", &|events| count(events, &|p| matches!(p, Payload::ToolCallStarted { .. })) == 1);
        let mut accepted = Vec::new();
        for n in 0..32 {
            let outcome = manager.send("stdio-owner", "tab", format!("follow-up-{n}"), vec![]).unwrap();
            assert!(outcome.queued);
            accepted.push(outcome.events[0].seq);
        }
        let error = manager.send("stdio-owner", "tab", "overflow".into(), vec![]).unwrap_err();
        assert!(error.is::<QueueFull>());
        assert_eq!(manager.queued("stdio-owner", "tab").len(), 32);
        assert_eq!(warned(&events()), 0);
        assert_eq!(rt_arc.lock().unwrap().recovery, None);
        assert_eq!(rt_arc.lock().unwrap().status, TabStatus::InProgress);
        // No further tool or assistant output can clear a mistaken recovery
        // before interruption. It must dispatch the already accepted queue.
        manager.send_queued_now("stdio-owner", "tab", accepted[0]).unwrap();
        wait("first accepted follow-up starts", &|events| count(events, &|p| matches!(p, Payload::TurnStarted { prompt_seq: Some(seq), .. } if *seq == accepted[0])) == 1);
        assert_eq!(manager.queued("stdio-owner", "tab").len(), 31);
        release("hold-progress");
        release("hold-finish");
        wait("all accepted follow-ups finish", &|events| count(events, &|p| matches!(p, Payload::TurnCompleted { .. })) == 33);
        for seq in accepted {
            assert_eq!(count(&events(), &|p| matches!(p, Payload::TurnStarted { prompt_seq: Some(s), .. } if *s == seq)), 1);
        }
        assert!(!events().iter().any(|event| matches!(event.payload, Payload::PromptWithdrawn { .. })));
        assert_eq!(std::fs::read_to_string(bin.join("requests")).unwrap().lines().count(), 33);
        manager.stop("stdio-owner", "tab").unwrap();
        return;
    }
    if std::env::var(CASE).unwrap() == "queued-share-ended" {
        let now = chrono::Utc::now().timestamp_millis();
        let mut share = crate::local_sharing::tests::fixture();
        let link = share.links.get_mut("link").unwrap();
        link.settings.expires_at = now + 3_600_000;
        link.credential_expires_at = now + 3_600_000;
        let mut guest = crate::local_sharing::tests::guest("guest-connection", "alice");
        guest.verified_until = now + 3_600_000;
        let person = guest.person.clone();
        share.join(guest, now).unwrap();
        let permit = share.write_permit("guest-connection", "tab").unwrap();
        manager.sharing.lock().unwrap().sessions.insert("stdio-owner".into(), share);
        let queued = manager.send_shared("stdio-owner", "tab", "a queued guest message".into(), person, permit).unwrap();
        assert!(queued.queued);
        manager.sharing.lock().unwrap().sessions.remove("stdio-owner");
        release("hold-progress");
        release("hold-finish");
        wait("revoked queued authority is withdrawn", &|events| events.iter().any(|e| matches!(e.payload, Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } if prompt_seq == queued.events[0].seq)));
        assert_eq!(std::fs::read_to_string(bin.join("requests")).unwrap().lines().count(), 1, "a queued prompt keeps its authority until the writer");
        manager.stop("stdio-owner", "tab").unwrap();
        return;
    }
    if matches!(std::env::var(CASE).unwrap().as_str(), "queued-stop" | "queued-interrupt") {
        let message = manager.send("stdio-owner", "tab", "a follow-up that survives".into(), Vec::new()).unwrap();
        assert!(message.queued);
        let seq = message.events[0].seq;
        if std::env::var(CASE).unwrap() == "queued-stop" {
            manager.stop("stdio-owner", "tab").unwrap();
            assert!(events().iter().any(|e| matches!(e.payload, Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } if prompt_seq == seq)));
            assert!(manager.queued("stdio-owner", "tab").is_empty());
        } else {
            hold("hold-interrupt");
            manager.send_queued_now("stdio-owner", "tab", seq).unwrap();
            let after = manager.send("stdio-owner", "tab", "right after interrupt".into(), Vec::new()).unwrap();
            assert!(after.queued);
            release("hold-progress");
            release("hold-finish");
            release("hold-interrupt");
            wait("both follow-ups finish", &|events| count(events, &|p| matches!(p, Payload::TurnStarted { prompt_seq: Some(_), .. })) == 3
                && count(events, &|p| matches!(p, Payload::TurnCompleted { .. })) == 3);
            assert_eq!(count(&events(), &|p| matches!(p, Payload::TurnStarted { prompt_seq: Some(s), .. } if *s == seq)), 1);
            manager.stop("stdio-owner", "tab").unwrap();
        }
        return;
    }
    if std::env::var(CASE).unwrap() == "queued-while-working" {
        let send = |text: &str| manager.send("stdio-owner", "tab", text.into(), Vec::new()).expect("a follow-up during a tool wait must be accepted");
        let starts = |events: &[AgentEvent], seq| count(events, &|p| matches!(p, Payload::TurnStarted { prompt_seq: Some(s), .. } if *s == seq));
        let absorbed = |events: &[AgentEvent], seq| count(events, &|p| matches!(p, Payload::PromptAbsorbed { prompt_seq } if *prompt_seq == seq));
        let requests = || std::fs::read_to_string(bin.join("requests")).unwrap().lines().map(str::to_owned).collect::<Vec<_>>();
        wait("a command is waiting", &|events| count(events, &|p| matches!(p, Payload::ToolCallStarted { .. })) == 1);
        let next = send("Please also check the remaining tasks");
        let later = send("Then run the checks");
        assert!(next.queued && later.queued, "follow-ups visibly wait for delivery");
        let seq = next.events[0].seq;
        assert!(matches!(next.events[0].payload, Payload::UserMessage { queued: true, .. }));
        assert_eq!(starts(&events(), seq) + absorbed(&events(), seq), 0);
        assert_eq!(requests().len(), 1, "nothing is written during the tool wait");

        hold("hold-accept");
        release("hold-progress");
        release("hold-finish");
        wait("the next prompt reaches the child", &|_| requests().len() == 2);
        assert_eq!(starts(&events(), seq) + absorbed(&events(), seq), 0, "writing is not acknowledgement");
        // A third send meets the next turn's request before its acknowledgement.
        let racing = send("Check the completion race too");
        assert!(racing.queued);
        manager.send_queued_now("stdio-owner", "tab", racing.events[0].seq).unwrap();
        release("hold-accept");
        wait("all four turns end", &|events| count(events, &|p| matches!(p, Payload::TurnCompleted { .. })) == 4);
        for message in [&next, &later, &racing] {
            assert_eq!(starts(&events(), message.events[0].seq), 1, "each queued identity starts exactly one turn");
        }
        assert_eq!(requests().len(), 4);
        assert!(manager.queued("stdio-owner", "tab").is_empty());

        // Race sends with completion from both sides of the runtime lock.
        hold("hold-finish");
        send("before the boundary");
        let joins: Vec<_> = (0..8).map(|n| {
            let manager = manager.clone();
            std::thread::spawn(move || manager.send("stdio-owner", "tab", format!("boundary-{n}"), Vec::new()).unwrap())
        }).collect();
        release("hold-finish");
        for join in joins { join.join().unwrap(); }
        wait("boundary sends all finish", &|events| count(events, &|p| matches!(p, Payload::TurnCompleted { .. })) == 13);
        for n in 0..8 {
            assert_eq!(requests().iter().filter(|request| request.contains(&format!("boundary-{n}"))).count(), 1);
        }

        // Refusal of the next request retains it, and withdraws unsent successors.
        hold("hold-finish");
        hold("hold-accept");
        let idle = send("before delivery failure");
        assert!(matches!(idle.events[0].payload, Payload::UserMessage { queued: true, .. }));
        assert_eq!(starts(&events(), idle.events[0].seq) + absorbed(&events(), idle.events[0].seq), 0);
        release("hold-accept");
        wait("the idle-side request is accepted", &|events| starts(events, idle.events[0].seq) == 1);
        let failed = send("retain this failed message");
        let unsent = send("retain this unsent successor");
        hold("fail-start");
        release("hold-finish");
        wait("both messages are recoverable", &|events| [failed.events[0].seq, unsent.events[0].seq].iter().all(|seq| events.iter().any(|e| matches!(e.payload, Payload::PromptWithdrawn { prompt_seq, .. } if prompt_seq == *seq))));
        for message in [&failed, &unsent] {
            assert_eq!(starts(&events(), message.events[0].seq) + absorbed(&events(), message.events[0].seq), 0);
        }
        assert_eq!(requests().len(), 15, "neither a refusal nor a completion is replayed");
        assert!(manager.queued("stdio-owner", "tab").is_empty());
        manager.stop("stdio-owner", "tab").unwrap();
        // The queued successor was never written. Earlier-turn output must
        // not erase it from the actual resend path.
        assert_eq!(manager.unsent_prompt("stdio-owner", "tab").unwrap().0, "retain this unsent successor");
        release("fail-start");
        let resent = manager.resend_unsent("stdio-owner", "tab", true).unwrap();
        wait("the retained successor is resent", &|events| starts(events, resent.events[0].seq) == 1
            && events.iter().any(|event| matches!(event.payload, Payload::TurnCompleted { status: TurnStatus::Ok, .. }) && event.seq > resent.events[0].seq));
        assert_eq!(requests().iter().filter(|request| request.contains("retain this unsent successor")).count(), 1);
        manager.stop("stdio-owner", "tab").unwrap();
        return;
    }
    assert!(rt_arc.lock().unwrap().turn_started_at.is_some());
    let opened = rt_arc.lock().unwrap().last_activity;
    std::thread::sleep(Duration::from_millis(300));
    release("hold-progress");
    wait("the command runs", &|events| count(events, &|payload| matches!(payload, Payload::ToolCallCompleted { .. })) == 1);
    let heard = rt_arc.lock().unwrap().last_activity;
    assert!(heard >= opened + Duration::from_millis(300), "Codex's frames are activity, not only the send");
    // Longer than the stall limit since the send, not since Codex was last heard.
    manager.watch_tabs(patience, heard + Duration::from_millis(200), |_| None);
    assert!(rt_arc.lock().unwrap().recovery.is_none(), "a turn at work is not stalled");
    busy("while the turn works");
    busy("again, a moment later");

    // Real silence is still called, and the agent's progress takes it back.
    manager.watch_tabs(patience, heard + Duration::from_millis(300), |_| None);
    assert_eq!(rt_arc.lock().unwrap().recovery, Some(RecoveryKind::Timeout));
    release("hold-finish");
    wait("the first turn ends", &|events| count(events, &|payload| matches!(payload, Payload::TurnCompleted { status: TurnStatus::Ok, .. })) == 1);
    assert!(rt_arc.lock().unwrap().recovery.is_none(), "the reply took the guess back");

    // Right after an interrupt Codex has not ended the turn yet: still busy.
    hold("hold-progress");
    hold("hold-finish");
    hold("hold-interrupt");
    manager.send("stdio-owner", "tab", "second".into(), Vec::new()).unwrap();
    wait("the second turn starts", &|events| count(events, &|payload| matches!(payload, Payload::TurnStarted { .. })) == 2);
    assert!(manager.interrupt("stdio-owner", "tab").unwrap());
    busy("right after an interrupt");
    release("hold-interrupt");
    wait("the interrupt ends the turn", &|events| count(events, &|payload| matches!(payload, Payload::TurnCompleted { status: TurnStatus::Aborted, .. })) == 1);
    // The message the sender kept goes now, as a turn of its own.
    release("hold-progress");
    release("hold-finish");
    manager.send("stdio-owner", "tab", "third".into(), Vec::new()).unwrap();
    wait("the third turn ends", &|events| count(events, &|payload| matches!(payload, Payload::TurnCompleted { status: TurnStatus::Ok, .. })) == 2);
    assert_eq!(count(&events(), &|payload| matches!(payload, Payload::Error { .. })), 0, "no error row at any point");
    manager.stop("stdio-owner", "tab").unwrap();

    let lines = crate::recovery_log::read_all().unwrap();
    let text = serde_json::to_string(&lines).unwrap();
    for typed in ["first", "second", "third", "again:"] { assert!(!text.contains(&format!("\"{typed}")), "no message text is recorded: {typed}"); }
    let sends: Vec<_> = lines.iter().filter(|line| line["kind"] == "send_attempt").map(|line| (line["admission"].as_str().unwrap(), line["found"]["turn_open"].as_bool().unwrap())).collect();
    assert_eq!(sends, [("admitted", false), ("busy", true), ("busy", true), ("admitted", false), ("busy", true), ("admitted", false)]);
    assert!(lines.iter().filter(|line| line["kind"] == "send_attempt").all(|line| line["turn_failed"] == false && line["origin"] == "programmatic"));
    let raised: Vec<_> = lines.iter().filter(|line| line["kind"] == "recovery_raised").collect();
    assert_eq!(raised.len(), 1, "one warning, the watcher's: {raised:?}");
    assert_eq!((raised[0]["reason"].as_str(), raised[0]["source"].as_str()), (Some("timeout"), Some("watcher")));
    assert_eq!(raised[0]["agent"], json!({"harness":"codex","transport":"codex_stdio","model":"gpt-6-astra","effort":"xhigh"}));
    assert_eq!(raised[0]["last_progress"]["kind"], "tool_completed");
    let cleared: Vec<_> = lines.iter().filter(|line| line["kind"] == "recovery_cleared").collect();
    assert_eq!((cleared.len(), cleared[0]["incident"].clone(), cleared[0]["cause"].as_str()), (1, raised[0]["incident"].clone(), Some("progress")));
    let ended: Vec<_> = lines.iter().filter(|line| line["kind"] == "turn_ended").map(|line| line["status"].as_str().unwrap()).collect();
    assert_eq!(ended, ["ok", "aborted", "ok"]);
    let summary = crate::recovery_log::summarize(&lines);
    assert_eq!(summary["busy_refusals_while_turn_open"], 3);
    assert_eq!(summary["groups"][0]["outcomes"], json!({"cleared_without_action:progress": 1}));
    assert_eq!(summary["groups"][0]["visible"]["incidents_shown"], 0, "nothing a window did not report is called seen");
}

/// What a busy refusal says, which the window recognises it by.
const BUSY_WORDS: &str = "Codex is still working on this turn, so this message was not sent.";

#[test]
fn a_busy_refusal_says_the_words_the_window_knows_it_by() {
    assert!(Busy.to_string().starts_with(BUSY_WORDS));
    // The window's BUSY_REFUSAL, which `isBusyRefusal` matches.
    let window = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../packages/portable/src/recovery.ts")).unwrap();
    assert!(window.contains(&format!("\"{BUSY_WORDS}\"")), "the window's copy of the words drifted");
}

/// `/clear`, or any slash command but `/compact`, has no native Codex request
/// (#1498). It is refused as the request it is: no agent error, no "Needs
/// you", nothing published, and words the window shows in the composer.
#[test]
fn a_command_native_codex_cannot_run_is_refused_as_a_request() {
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto",
            "providerSessionId":"thread", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let rt_arc = manager.runtime("stdio-owner", "tab").unwrap();
    let status = rt_arc.lock().unwrap().status;
    for (typed, said) in [
        ("/clear", "Native Codex can't clear its conversation, so /clear was not sent. Open a new Codex tab to start fresh."),
        ("  /review the diff", "Native Codex can't run /review, so it was not sent. Only /compact works in native Codex."),
    ] {
        let error = manager.send("stdio-owner", "tab", typed.into(), Vec::new()).expect_err(typed);
        assert!(error.is::<UnsupportedCommand>(), "{typed}: {error:#}");
        assert_eq!(error.to_string(), said);
        let rt = rt_arc.lock().unwrap();
        assert!(!rt.turn_open && rt.recovery.is_none() && rt.status == status, "{typed}: the tab is left as it was");
        assert!(matches!(rt.engine, Engine::None), "{typed}: and Codex is not started for it");
    }
    let log = store::log_path("stdio-owner", "tab").unwrap();
    let events = if log.exists() { store::read_lines::<AgentEvent>(&log).unwrap() } else { Vec::new() };
    assert!(events.is_empty(), "nothing is published: {:?}", events.iter().map(|event| &event.payload).collect::<Vec<_>>());
    // The window's `requestRefusalNotice` knows these words.
    let window = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../packages/portable/src/recovery.ts")).unwrap();
    assert!(window.contains("Native Codex can't"), "the window's copy of the words drifted");
}

#[cfg(unix)]
#[test]
fn codex_version_probe_is_cached_per_binary_path_and_mtime() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let counter = dir.path().join("version-count");
    let program = dir.path().join("fake-codex");
    std::fs::write(
        &program,
        format!("#!/bin/sh\necho x >> '{}'\nprintf 'codex-cli 0.169.0\\n'\n", counter.display()),
    )
    .unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();

    assert_eq!(codex_version(&program, Some(WAIT), &std::sync::atomic::AtomicBool::new(false)).as_deref(), Ok("codex-cli 0.169.0\n"));
    assert_eq!(codex_version(&program, Some(WAIT), &std::sync::atomic::AtomicBool::new(false)).as_deref(), Ok("codex-cli 0.169.0\n"));
    assert_eq!(codex_version(&program, Some(WAIT), &std::sync::atomic::AtomicBool::new(false)).as_deref(), Ok("codex-cli 0.169.0\n"));
    assert_eq!(
        std::fs::read_to_string(&counter).unwrap().lines().count(),
        1,
        "codex --version must be cached across repeated launches"
    );

    // Upgrading the binary (different content length / mtime) invalidates cache.
    std::fs::write(
        &program,
        format!("#!/bin/sh\necho x >> '{}'\nprintf 'codex-cli 0.170.0-new\\n'\n", counter.display()),
    )
    .unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(codex_version(&program, Some(WAIT), &std::sync::atomic::AtomicBool::new(false)).as_deref(), Ok("codex-cli 0.170.0-new\n"));
    assert_eq!(
        std::fs::read_to_string(&counter).unwrap().lines().count(),
        2,
        "upgraded binary must re-probe codex --version"
    );
}

#[cfg(unix)]
#[test]
fn child_fixture() {
    let Ok(case) = std::env::var(CASE) else { return };
    if case == "phase2-native-start" { return phase2_native_start_fixture(); }
    // Binary discovery reads the login shell. Keep process fixtures independent
    // of the developer's dotfiles and their unbounded startup work.
    std::env::set_var("SHELL", "/bin/sh");
    if matches!(case.as_str(), "resume-thread" | "resume-other-thread" | "settings" | "to-terminal" | "handover-stop" | "handover-exit") { return resume_fixture(&case); }
    if case.starts_with("native3-") { return remote_input_fixture(&case); }
    if matches!(case.as_str(), "phone-input" | "phone-compact" | "phone-revoked" | "phone-reconcile-race" | "share-input" | "share-slow-start" | "share-ended" | "host-while-shared") { return remote_input_fixture(&case); }
    if matches!(case.as_str(), "continuation-delivered" | "continuation-undelivered" | "continuation-stopped" | "resend-after-restart" | "resend-no-helper-tools") { return continuation_fixture(&case); }
    if matches!(case.as_str(), "native-fallback-send" | "native-fallback-start" | "native-supported-start") { return first_launch_fixture(&case); }
    if case == "cloud-launch" { return cloud_launch_fixture(false); }
    if case == "local-launch" { return cloud_launch_fixture(true); }
    if case.starts_with("outside-project-") { return outside_project_fixture(&case); }
    if case.starts_with("bot-approval-") { return bot_approval_fixture(&case); }
    #[cfg(unix)]
    if case.starts_with("slow-codex-") { return slow_codex_fixture(&case); }
    #[cfg(unix)]
    if case.starts_with("tried-codex-") { return tried_codex_fixture(&case); }
    #[cfg(unix)]
    if case.starts_with("silent-codex-") { return silent_codex_fixture(&case); }
    if matches!(case.as_str(), "mailbox-after-refusal" | "mailbox-turn-failed" | "mailbox-route-gone" | "mailbox-route-sign-in" | "mailbox-route-outage" | "mailbox-route-start-fails" | "mailbox-cli-waiting") { return mailbox_fixture(&case); }
    if matches!(case.as_str(), "streamed-reply" | "streamed-stopped") { return streamed_fixture(&case); }
    if matches!(case.as_str(), "busy-while-working" | "queued-while-working" | "queued-stop" | "queued-interrupt" | "queued-share-ended" | "queued-overflow") { return busy_fixture(); }
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let rt_arc = manager.runtime("stdio-owner", "tab").unwrap();
    let (entered, observed) = mpsc::channel();
    let (release, gate) = mpsc::channel();
    let (settled, done) = mpsc::channel();
    let mut rt = rt_arc.lock().unwrap();
    let mut engine = Stdio::new(root.to_string_lossy().into_owned(), String::new(), None, "auto".into(), None);
    let frame = if matches!(case.as_str(), "expired-input-pipe" | "stale-control") {
        engine.thread = Some("thread".into());
        engine.ready = true;
        engine.handle(r#"{"method":"turn/started","params":{"threadId":"thread","turn":{"id":"turn"}}}"#).unwrap();
        let StdioAction::Write(mut frame) = engine.interrupt().unwrap().remove(0) else { panic!("missing interrupt") };
        // Inflate a typed frame to exercise partial delivery, not protocol
        // compatibility. This shell child never interprets the bytes.
        let mut json: serde_json::Value = serde_json::from_str(&frame.line).unwrap();
        json["testPadding"] = serde_json::Value::String("x".repeat(1024 * 1024));
        frame.line = json.to_string();
        frame
    } else { Outbound::connection("large input".repeat(65536)) };
    let launch = engine.launch.clone();
    rt.engine = Engine::CodexStdio(engine);
    // #667: a Codex whose provider refuses its sign-in before its thread is
    // ready, said in a protocol error or on stderr as it exits.
    if matches!(case.as_str(), "refused-handshake" | "refused-exit") {
        const REVOKED: &str = "account/read failed: workspace routing discovery unauthorized (401)";
        let Engine::CodexStdio(engine) = &mut rt.engine else { unreachable!() };
        engine.start("fix the build".into(), Vec::new()).unwrap();
        manager.publish(&mut rt, Payload::UserMessage { author: None, bot: None, text: "fix the build".into(), images: vec![], files: Vec::new(), baseline: None, queued: false, cwd: None }, None);
        rt.open_turn();
        drop(rt);
        let sink = StdioSink { manager: manager.clone(), rt: rt_arc.clone(), launch: launch.clone(), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) };
        let said = if case == "refused-handshake" {
            sink.stdout_line(json!({"id": 1, "error": {"code": -32603, "message": REVOKED}}).to_string());
            format!("Codex request failed: {REVOKED}")
        } else {
            sink.stderr_line("Starting Codex".into());
            sink.stderr_line(REVOKED.into());
            sink.stdout_closed(crate::harness::host::ReaderEnd::Eof);
            REVOKED.to_string()
        };
        let events: Vec<AgentEvent> = store::read_lines(&store::log_path("stdio-owner", "tab").unwrap()).unwrap();
        let ended: Vec<_> = events.iter().filter_map(|event| match &event.payload {
            Payload::TurnCompleted { status, auth_failed, detail, final_text, .. } => Some((*status, *auth_failed, detail.clone(), final_text.clone())),
            _ => None,
        }).collect();
        assert_eq!(ended, [(TurnStatus::Error, true, Some(said), Some(RecoveryKind::SignedOut.message().to_string()))], "{case}");
        let rt = rt_arc.lock().unwrap();
        assert_eq!(rt.recovery, Some(RecoveryKind::SignedOut), "{case}");
        assert!(!rt.turn_open);
        return;
    }
    if case == "private-diagnostics" {
        let path = rt.diagnostics_path();
        let seq = rt.seq;
        drop(rt);
        let sink = StdioSink { manager: manager.clone(), rt: rt_arc.clone(), launch: launch.clone(), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) };
        sink.stderr_line("é".repeat(3000));
        sink.stderr_line("must not exceed startup budget".into());
        let lines: Vec<serde_json::Value> = std::fs::read_to_string(&path).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["detail"]["text"].as_str().unwrap().len(), 4096);
        assert_eq!(lines[0]["detail"]["truncated"], true);
        let retained = std::fs::read(&path).unwrap();
        {
            let mut rt = rt_arc.lock().unwrap();
            let Engine::CodexStdio(engine) = &mut rt.engine else { unreachable!() };
            engine.ready = true;
        }
        let ready_sink = StdioSink { manager: manager.clone(), rt: rt_arc.clone(), launch: launch.clone(), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) };
        ready_sink.stderr_line("model-work stderr is not captured".into());
        assert_eq!(std::fs::read(&path).unwrap(), retained);
        let mut rt = rt_arc.lock().unwrap();
        assert_eq!(rt.seq, seq);
        assert!(rt.recovery.is_none());
        let Engine::CodexStdio(engine) = &mut rt.engine else { unreachable!() };
        engine.ready = false;
        rt.child_pid = Some(42);
        drop(rt);
        let stale = StdioSink { manager: manager.clone(), rt: rt_arc.clone(), launch: Arc::new(()), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) };
        stale.stderr_line("wrong launch".into());
        stale.exited(42, Some(7));
        assert_eq!(std::fs::read(&path).unwrap(), retained);
        sink.exited(42, Some(7));
        let lines: Vec<serde_json::Value> = std::fs::read_to_string(&path).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[1]["detail"], json!({"stage":"exit", "code":7, "stop_requested":false}));
        assert_eq!(rt_arc.lock().unwrap().seq, seq);
        return;
    }
    if case == "stale-control" {
        let Engine::CodexStdio(engine) = &mut rt.engine else { unreachable!() };
        engine.handle(r#"{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}"#).unwrap();
        drop(rt);
        // There is deliberately no child: a stale, entirely unsent control
        // must retire before touching stdin and without failing the owner.
        manager.write_codex_frame(&Arc::downgrade(&rt_arc), &launch, frame, None, None, None).unwrap();
        assert!(matches!(&rt_arc.lock().unwrap().engine, Engine::CodexStdio(e) if !e.blocked));
        return;
    }
    let sink = Arc::new(GateSink { sink: StdioSink { manager: manager.clone(), rt: rt_arc.clone(), launch: launch.clone(), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) },
        entered, release: Mutex::new(gate), settled });
    // A complete buffered frame is held at the callback boundary. The process
    // exits naturally, so even a failed assertion leaves no long-lived child.
    let script = if matches!(case.as_str(), "full-input-pipe" | "expired-input-pipe") {
        r#"printf '%s\n' '{"method":"thread/status/changed","params":{"threadId":"unbound"}}'; exec sleep 10"#
    } else if case == "handover-descendant" {
        r#"sleep 10 </dev/null >/dev/null 2>&1 & printf '%s\n' '{"method":"thread/status/changed","params":{"threadId":"unbound"}}'"#
    } else {
        r#"printf '%s\n' '{"method":"thread/status/changed","params":{"threadId":"unbound"}}'"#
    };
    let args = vec!["-c".into(), script.into()];
    let child = manager.host.spawn(&rt.key(), SpawnSpec { program: Path::new("/bin/sh"), args: &args, cwd: &root, env: &[], unset: &[] }, sink).unwrap();
    rt.child_pid = Some(child.pid); rt.child = Some(child.clone());
    drop(rt);
    observed.recv_timeout(WAIT).unwrap();
    if matches!(case.as_str(), "full-input-pipe" | "expired-input-pipe") {
        // The production writer fills the initially blocking pipe itself.
        // No prefill changes the descriptor flags before the writer runs.
        let writer_manager = manager.clone();
        let runtime = Arc::downgrade(&rt_arc);
        let (finished, result) = mpsc::channel();
        let (blocked, full_pipe) = mpsc::channel();
        let writer = std::thread::spawn(move || {
            FULL_PIPE.with(|hook| *hook.borrow_mut() = Some(blocked));
            finished.send(writer_manager.write_codex_frame(&runtime, &launch, frame, None, None, None)).unwrap();
        });
        full_pipe.recv_timeout(WAIT).unwrap();
        // Buffered stdout and Stop must both advance despite the full stdin.
        release.send(()).unwrap();
        done.recv_timeout(WAIT).unwrap();
        assert!(matches!(&rt_arc.lock().unwrap().engine, Engine::CodexStdio(e) if !e.blocked && !e.exited));
        assert!(matches!(result.try_recv(), Err(mpsc::TryRecvError::Empty)));
        if case == "expired-input-pipe" {
            let mut rt = rt_arc.lock().unwrap();
            let Engine::CodexStdio(engine) = &mut rt.engine else { panic!("owner missing") };
            engine.handle(r#"{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}"#).unwrap();
            drop(rt);
            let error = result.recv_timeout(WAIT).unwrap().unwrap_err();
            assert!(error.is::<PartialFrameRetired>(), "expired partial frame must retire its exact child: {error:#}");
            assert!(error.chain().any(|cause| cause.to_string().contains("expired after a partial write")),
                "expired partial frame must preserve its cause, got {error:#}");
            manager.stop("stdio-owner", "tab").unwrap();
        } else {
            manager.stop("stdio-owner", "tab").unwrap();
            let error = result.recv_timeout(WAIT).unwrap().unwrap_err();
            assert!(error.is::<PartialFrameRetired>(), "Stop must retire the partial frame without replay: {error:#}");
            assert!(error.chain().any(|cause| cause.to_string().contains("Codex launch was cancelled")),
                "expected original Stop cancellation cause, got {error:#}");
        }
        writer.join().unwrap();
        assert!(child.terminal_receipt().is_some());
    } else if case == "admission-drain" {
        // This is the distinguishing close/delete/stop-all schedule: admission
        // stays held until Stop has received the Host terminal receipt.
        let _admission = crate::issue_pipeline::admission::lock();
        release.send(()).unwrap();
        manager.stop("stdio-owner", "tab").unwrap();
        done.recv_timeout(WAIT).unwrap();
        assert!(child.terminal_receipt().is_some());
    } else {
        release.send(()).unwrap();
        done.recv_timeout(WAIT).unwrap();
        let until = Instant::now() + WAIT;
        while child.terminal_receipt().is_none() {
            assert!(Instant::now() < until, "Host did not publish reader receipt");
            std::thread::sleep(Duration::from_millis(5));
        }
        let rt = rt_arc.lock().unwrap();
        assert!(matches!(rt.engine, Engine::CodexStdio(_)));
        assert!(rt.child.as_ref().is_some_and(|retained| Arc::ptr_eq(retained, &child)), "drain must retain the exact cleanup witness");
        assert_eq!(rt.child_pid, Some(child.pid));
        drop(rt);
        if case == "handover-descendant" {
            assert!(!crate::harness::host::is_alive(child.pid), "the native leader has exited");
            let held = manager.hold_tabs(WAIT, |held| held).unwrap();
            // Clean the group even if the handover assertion fails below.
            manager.stop("stdio-owner", "tab").unwrap();
            assert_eq!(held.unadoptable.len(), 1, "a live native descendant still requires approval to stop");
        }
        manager.stop("stdio-owner", "tab").unwrap();
        assert!(rt_arc.lock().unwrap().child.is_none());
    }
}

static PROMPT_QUEUED: Mutex<Option<Box<dyn FnOnce() + Send>>> = Mutex::new(None);
static APPROVAL_QUEUED: Mutex<Option<Box<dyn FnOnce() + Send>>> = Mutex::new(None);
pub(super) fn before_approval(frame: &Outbound) {
    if frame.delivers_prompt() {
        let hook = PROMPT_QUEUED.lock().unwrap().take();
        if let Some(hook) = hook { hook(); }
    }
    if frame.approval().is_some() {
        let hook = APPROVAL_QUEUED.lock().unwrap().take();
        if let Some(hook) = hook { hook(); }
    }
}

#[test]
fn privacy_review3_high_codex_startup_retains_remote_ticket() {
    native3_delivery_cases("handshake");
}

#[test]
fn privacy_review3_revoked_approval_codex_stays_answerable() {
    native3_delivery_cases("approval");
}

#[test]
fn a_revoked_phone_cannot_deliver_a_queued_codex_approval() {
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "session::codex_stdio::tests::child_fixture", "--nocapture"])
        .env(CASE, "native3-approval-phone").output().unwrap();
    assert!(out.status.success(), "{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
}

#[test]
fn privacy_native3_codex_followup_delivery() {
    native3_delivery_cases("followup");
}

fn native3_delivery_cases(action: &str) {
    for kind in ["personal-on", "personal-cycle", "managed-on", "managed-cycle"] {
        let case = format!("native3-{action}-{kind}");
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "session::codex_stdio::tests::child_fixture", "--nocapture"])
            .env(CASE, &case).output().unwrap();
        assert!(out.status.success(), "{case}\n{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    }
}

#[cfg(unix)]
fn native3_fixture(case: &str, manager: &SessionManager, root: &Path, bin: &Path) {
    if case == "native3-resolved" { return native3_resolved_fixture(manager, bin); }
    use crate::remote::{protocol::{Authority as RemoteAuthority, PROTOCOL}, server::{Peer, WorkspaceRpc}};
    let policy = |enabled| {
        let managed = case.contains("managed");
        if enabled && managed { std::env::set_var("TERMINALX_TEST_MANAGED_PRIVACY", "1"); }
        else { std::env::remove_var("TERMINALX_TEST_MANAGED_PRIVACY"); }
        store::write_json(&root.join("data-privacy.json"), &json!({"enabled":enabled && !managed})).unwrap();
        assert_eq!(crate::data_privacy::refresh().enabled, enabled);
    };
    let wait = |why: &str, done: &dyn Fn() -> bool| {
        let until = Instant::now() + Duration::from_secs(8);
        while !done() { assert!(Instant::now() < until, "{why}"); std::thread::sleep(Duration::from_millis(5)); }
    };
    policy(false);
    struct Owner(SessionManager);
    impl Drop for Owner { fn drop(&mut self) { let _ = self.0.stop("stdio-owner", "tab"); } }
    let _owner = Owner(manager.clone());
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).max_blocking_threads(2).enable_all().build().unwrap();
    let rpc = WorkspaceRpc::new(root, 1, manager.sink.clone(), manager.terminals.clone(), Some(manager.clone())).unwrap();
    let (peer, _events) = Peer::new("native3-relay".into(), RemoteAuthority::Manage);
    assert_eq!(runtime.block_on(rpc.handle(&peer, &json!({"id":"hello","method":"rpc.hello","params":{"protocol":PROTOCOL,"want":["session/1"]}})))["ok"], true);
    let send = |text: &str| runtime.block_on(rpc.handle(&peer, &json!({"id":"send","method":"session.send","params":{
        "sessionId":"stdio-owner","tabId":"tab","text":text,"clientRequestId":uuid::Uuid::new_v4().to_string()}})));
    let frames = || std::fs::read_to_string(bin.join("received")).unwrap_or_default().lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()).collect::<Vec<_>>();
    let rt = manager.runtime("stdio-owner", "tab").unwrap();
    let events = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap();
    if case.contains("followup") {
        std::fs::write(bin.join("codex"), WORKING_CODEX).unwrap();
        std::fs::write(bin.join("hold-finish"), "").unwrap();
        let requests = || std::fs::read_to_string(bin.join("requests")).unwrap_or_default().lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()).collect::<Vec<_>>();
        manager.send("stdio-owner", "tab", "local running turn".into(), vec![]).unwrap();
        wait("local turn acknowledged", &|| events().iter().any(|e| matches!(e.payload, Payload::TurnStarted { .. })));
        let result = send("expired relay follow-up");
        assert_eq!(result["ok"], true, "{result}");
        let queued = manager.queued("stdio-owner", "tab");
        assert_eq!(queued.len(), 1);
        let seq: u64 = queued[0].id.parse().unwrap();
        let child = rt.lock().unwrap().child.clone().unwrap();
        let local_texts = ["first local queued before activation", "second local queued before activation"];
        let local_seqs: Vec<_> = local_texts.iter().map(|text| {
            let sent = manager.send("stdio-owner", "tab", (*text).into(), vec![]).unwrap();
            assert!(sent.queued);
            sent.events[0].seq
        }).collect();
        assert_eq!(manager.queued("stdio-owner", "tab").iter().map(|q| q.id.clone()).collect::<Vec<_>>(),
            vec![seq.to_string(), local_seqs[0].to_string(), local_seqs[1].to_string()]);
        assert_eq!(requests().len(), 1, "the remote follow-up waits for the running turn");
        policy(true); if case.ends_with("cycle") { policy(false); }
        std::fs::remove_file(bin.join("hold-finish")).unwrap();
        wait("queued remote authority withdrawn", &|| events().iter().any(|e| matches!(e.payload,
            Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } if prompt_seq == seq)));
        wait("both already-queued local messages delivered", &|| requests().len() == 3 && !rt.lock().unwrap().turn_open);
        assert_eq!(requests().iter().map(|f| f["params"]["input"][0]["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>(),
            vec!["local running turn", local_texts[0], local_texts[1]]);
        let withdrawn: Vec<_> = events().iter().filter_map(|e| match e.payload {
            Payload::PromptWithdrawn { prompt_seq, unconfirmed } => Some((prompt_seq, unconfirmed)), _ => None,
        }).collect();
        assert_eq!(withdrawn, vec![(seq, false)], "only the stale remote request may be withdrawn");
        for seq in &local_seqs {
            assert_eq!(events().iter().filter(|e| matches!(e.payload, Payload::TurnStarted { prompt_seq: Some(s), .. } if s == *seq)).count(), 1);
        }
        assert!(rt.lock().unwrap().child.as_ref().is_some_and(|live| Arc::ptr_eq(live, &child)), "refusal must preserve the usable child");
        assert!(manager.queued("stdio-owner", "tab").is_empty());
        policy(false);
        // Positive control follows the same busy queue path with fresh authority.
        std::fs::write(bin.join("hold-finish"), "").unwrap();
        manager.send("stdio-owner", "tab", "fresh running turn".into(), vec![]).unwrap();
        wait("fresh running turn acknowledged", &|| requests().len() == 4 && events().iter().filter(|e| matches!(e.payload, Payload::TurnStarted { .. })).count() == 4);
        assert_eq!(send("fresh queued relay")["ok"], true);
        assert_eq!(manager.queued("stdio-owner", "tab").len(), 1);
        std::fs::remove_file(bin.join("hold-finish")).unwrap();
        wait("fresh queued relay delivered", &|| requests().len() == 5 && !rt.lock().unwrap().turn_open);
        assert_eq!(requests()[4]["params"]["input"][0]["text"], "fresh queued relay");
        assert!(requests().iter().all(|f| f["params"]["input"][0]["text"] != "expired relay follow-up"));
        assert_eq!(events().iter().filter(|e| matches!(e.payload, Payload::PromptWithdrawn { .. })).count(), 1);
    } else if case.contains("handshake") {
        std::fs::write(bin.join("hold"), "").unwrap();
        let result = send("expired relay prompt");
        assert_eq!(result["ok"], true, "{result}");
        wait("physical delayed thread request", &|| frames().iter().any(|f| f["method"] == "thread/resume"));
        policy(true); if case.ends_with("cycle") { policy(false); }
        std::fs::remove_file(bin.join("hold")).unwrap();
        wait("withdrawn remote turn", &|| !rt.lock().unwrap().turn_open);
        assert_eq!(frames().len(), 3, "revoked startup prompt reached Codex");
        assert!(events().iter().any(|e| matches!(e.payload, Payload::TurnCompleted { status: TurnStatus::Aborted, .. })));
        manager.send("stdio-owner", "tab", "valid local".into(), vec![]).unwrap();
        wait("local turn delivered", &|| frames().len() == 4 && !rt.lock().unwrap().turn_open);
        assert_eq!(frames()[3]["params"]["input"][0]["text"], "valid local");
        policy(false); assert_eq!(send("fresh relay")["ok"], true);
        wait("fresh relay delivered", &|| frames().len() == 5 && !rt.lock().unwrap().turn_open);
        assert_eq!(frames()[4]["params"]["input"][0]["text"], "fresh relay");
    } else {
        // A real stdio provider waits for the JSON-RPC approval reply. It does
        // not fabricate a completion while the approval remains unanswered.
        let script = RESUMING_CODEX.replace("      printf '{\"method\":\"item/agentMessage/delta\"", "      printf '{\"id\":\"approval\",\"method\":\"item/commandExecution/requestApproval\",\"params\":{\"threadId\":\"thread-1\",\"turnId\":\"turn-%s\",\"itemId\":\"tool\",\"command\":\"echo approved\"}}\\n' \"$id\"\n      continue\n      printf '{\"method\":\"item/agentMessage/delta\"");
        assert_ne!(script, RESUMING_CODEX);
        std::fs::write(bin.join("codex"), script).unwrap();
        manager.send("stdio-owner", "tab", "local task".into(), vec![]).unwrap();
        let until = Instant::now() + Duration::from_secs(8);
        while rt.lock().unwrap().pending.is_empty() {
            assert!(Instant::now() < until, "provider approval request: {:?}; provider received: {:?}", events().iter().map(|event| &event.payload).collect::<Vec<_>>(), frames());
            std::thread::sleep(Duration::from_millis(5));
        }
        let request = rt.lock().unwrap().pending.keys().next().unwrap().clone();
        let (entered, arrived) = mpsc::channel(); let (release, released) = mpsc::channel();
        *APPROVAL_QUEUED.lock().unwrap() = Some(Box::new(move || { entered.send(()).unwrap(); released.recv_timeout(Duration::from_secs(8)).unwrap(); }));
        let phone = case.ends_with("-phone").then(|| crate::local_runtime::mobile::ApprovalPhone::register(manager));
        if let Some(phone) = &phone {
            phone.answer(manager, "stdio-owner", "tab", &request, "allow");
        } else {
            let ticket = crate::data_privacy::Ticket::default();
            let _scope = ticket.scope().unwrap();
            manager.respond_permission("stdio-owner", "tab", &request, "allow").unwrap();
        }
        arrived.recv_timeout(WAIT).unwrap();
        assert!(rt.lock().unwrap().pending.contains_key(&request), "enqueueing must retain the card while the provider awaits delivery");
        assert!(manager.respond_permission("stdio-owner", "tab", &request, "deny").unwrap_err().to_string().contains("still being delivered"));
        assert!(!events().iter().any(|e| matches!(e.payload, Payload::PermissionDecided { .. })));
        if let Some(phone) = phone {
            phone.revoke(manager);
        } else {
            policy(true);
            if case.ends_with("cycle") { policy(false); }
        }
        release.send(()).unwrap();
        // A writer fence proves the rejected answer was processed, without
        // inventing a provider response or sleeping to guess queue progress.
        let (tx, rx) = mpsc::channel();
        *APPROVAL_QUEUED.lock().unwrap() = Some(Box::new(move || { tx.send(()).unwrap(); }));
        wait("approval restored", &|| {
            manager.respond_permission("stdio-owner", "tab", &request, "deny").is_ok()
        });
        rx.recv_timeout(WAIT).unwrap();
        wait("local answer physically delivered", &|| frames().iter().any(|f| f["id"] == "approval" && f["result"]["decision"] == "decline"));
        assert!(frames().iter().all(|f| f["result"]["decision"] != "accept"));
        wait("delivered approval settled", &|| rt.lock().unwrap().pending.is_empty());
        assert_eq!(events().iter().filter(|e| matches!(e.payload, Payload::PermissionDecided { allowed: false, automatic: false, .. })).count(), 1);
    }
}

#[test]
fn privacy_native3_codex_provider_resolution_retires_queued_answer_once() {
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "session::codex_stdio::tests::child_fixture", "--nocapture"])
        .env(CASE, "native3-resolved").output().unwrap();
    assert!(out.status.success(), "{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
}

#[cfg(unix)]
fn native3_resolved_fixture(manager: &SessionManager, bin: &Path) {
    struct Owner(SessionManager);
    impl Drop for Owner { fn drop(&mut self) { let _ = self.0.stop("stdio-owner", "tab"); } }
    let _owner = Owner(manager.clone());
    let wait = |why: &str, done: &dyn Fn() -> bool| {
        let until = Instant::now() + Duration::from_secs(8);
        while !done() { assert!(Instant::now() < until, "{why}"); std::thread::sleep(Duration::from_millis(5)); }
    };
    // Only the provider emits resolution, over its real stdout while the
    // approval writer is paused. The second request stays live throughout.
    let first_turn = r#"      if [ ! -f "$here/resolve" ]; then
        turn_id="$id"
        for request in approval unrelated; do
          printf '{"id":"%s","method":"item/commandExecution/requestApproval","params":{"threadId":"thread-1","turnId":"turn-%s","itemId":"%s","command":"echo approval"}}\n' "$request" "$id" "$request"
        done
        while [ ! -f "$here/resolve" ]; do sleep 0.005; done
        for duplicate in 1 2; do
          printf '{"method":"serverRequest/resolved","params":{"threadId":"thread-1","requestId":"approval"}}\n'
        done
        continue
      fi
"#;
    let needle = "      printf '{\"method\":\"item/agentMessage/delta\"";
    let script = RESUMING_CODEX.replace(needle, &format!("{first_turn}{needle}"))
        .replace("  case \"$line\" in\n", r#"  case "$line" in
    *'"id":"unrelated"'*)
      printf '{"method":"serverRequest/resolved","params":{"threadId":"thread-1","requestId":"unrelated"}}\n'
      printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-%s","status":"completed"}}}\n' "$turn_id" ;;
"#);
    assert!(script.contains(first_turn));
    std::fs::write(bin.join("codex"), script).unwrap();
    let rt = manager.runtime("stdio-owner", "tab").unwrap();
    let events = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap();
    let frames = || std::fs::read_to_string(bin.join("received")).unwrap_or_default().lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()).collect::<Vec<_>>();
    manager.send("stdio-owner", "tab", "initial task".into(), vec![]).unwrap();
    wait("both live provider requests", &|| rt.lock().unwrap().pending.len() == 2);
    let card = |id: &str| rt.lock().unwrap().pending.keys().find(|key| key.starts_with(&json!(id).to_string())).unwrap().clone();
    let cards = (card("approval"), card("unrelated"));
    let (request, other) = (cards.0.as_str(), cards.1.as_str());
    let (entered, arrived) = mpsc::channel(); let (release, released) = mpsc::channel();
    *APPROVAL_QUEUED.lock().unwrap() = Some(Box::new(move || {
        entered.send(()).unwrap(); released.recv_timeout(Duration::from_secs(8)).unwrap();
    }));
    manager.respond_permission("stdio-owner", "tab", request, "allow").unwrap();
    arrived.recv_timeout(WAIT).unwrap();
    assert_eq!(rt.lock().unwrap().pending.len(), 2);
    std::fs::write(bin.join("resolve"), "").unwrap();
    wait("provider resolution retires queued card before writer resumes", &|| !rt.lock().unwrap().pending.contains_key(request));
    assert!(rt.lock().unwrap().pending.contains_key(other));
    assert!(manager.respond_permission("stdio-owner", "tab", request, "allow").is_err());
    release.send(()).unwrap();
    // This reply fences the discarded frame through the same FIFO writer.
    manager.respond_permission("stdio-owner", "tab", other, "deny").unwrap();
    wait("unrelated reply delivered and turn completed", &|| !rt.lock().unwrap().turn_open);
    let received = frames();
    assert!(!received.iter().any(|frame| frame["id"] == "approval"), "resolved consent reached provider: {received:?}");
    assert_eq!(received.iter().filter(|frame| frame["id"] == "unrelated" && frame["result"]["decision"] == "decline").count(), 1);
    let decisions: Vec<_> = events().into_iter().filter(|e| matches!(e.payload, Payload::PermissionDecided { .. })).collect();
    assert_eq!(decisions.len(), 2, "each request must settle exactly once: {decisions:?}");
    assert!(matches!(&decisions[0].payload, Payload::PermissionDecided { request_id, allowed: false, automatic: true, label, .. } if request_id == request && label == "Lapsed"));
    assert!(matches!(&decisions[1].payload, Payload::PermissionDecided { request_id, allowed: false, automatic: false, .. } if request_id == other));
    manager.send("stdio-owner", "tab", "fresh task".into(), vec![]).unwrap();
    wait("fresh turn remains usable", &|| frames().iter().any(|f| f["params"]["input"][0]["text"] == "fresh task") && !rt.lock().unwrap().turn_open);
    assert!(rt.lock().unwrap().pending.is_empty());
    assert_eq!(events().iter().filter(|e| matches!(e.payload, Payload::PermissionDecided { .. })).count(), 2);
}

#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_native_writer_rechecks_original_policy_and_mode_after_empty_attempt() {
    use crate::remote::collab::{v2::{Snapshot, Permit, Action}};
    for change in ["revision", "source", "generation", "pending", "unknown", "never", "disconnect"] {
            let _home = store::temp_home();
            let root = store::root().unwrap();
            let session: index::SessionEntry = serde_json::from_value(json!({
                "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
                "created":index::now(), "modified":index::now(),
                "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"acceptEdits", "created":index::now()}]
            })).unwrap();
            index::save(&[session]).unwrap();
            let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
                Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
                Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
            let rt_arc = manager.runtime("stdio-owner", "tab").unwrap();
            let (engine, frame) = phase2_reported_engine(&root, json!({"approvalPolicy":"on-request","sandbox":{"type":"workspaceWrite","writableRoots":[]},"approvalsReviewer":"user"}));
            let launch = engine.launch.clone();
            let mut rt = rt_arc.lock().unwrap();
            rt.engine = Engine::CodexStdio(engine);
            let seq = manager.publish(&mut rt, Payload::UserMessage { author: None, bot: None, text: "revocable prompt".into(), images: vec![], files: Vec::new(), baseline: None, queued: true, cwd: None }, None).seq;
            rt.stdio_followups.active = Some((seq, false));
            rt.open_turn();
            let sink = Arc::new(StdioSink { manager: manager.clone(), rt: rt_arc.clone(), launch: launch.clone(), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) });
            let args = vec!["-c".into(), "cat > received".into()];
            let child = manager.host.spawn(&rt.key(), SpawnSpec { program: Path::new("/bin/sh"), args: &args, cwd: &root, env: &[], unset: &[] }, sink).unwrap();
            rt.child_pid = Some(child.pid);
            rt.child = Some(child.clone());
            drop(rt);


        let rpc = crate::remote::server::WorkspaceRpc::new(&root, 1, Arc::new(crate::sink::BroadcastSink::new(64)), manager.terminals.clone(), Some(manager.clone())).unwrap();
        let policy = rpc.collab.clone();
        let (peer, _notifications) = crate::remote::server::Peer::for_user("native-attachment".into(), crate::remote::protocol::Authority::Manage, Some("guest".into()));
        let dir = tempfile::tempdir().unwrap();
        policy.runtime_policy.bind(dir.path(), 1).unwrap();
        let snapshot = |revision: &str, source: &str| -> Snapshot { serde_json::from_value(json!({"v":2,"revision":revision,"members":[{
            "userId":"guest","role":"driver","canApprove":false,"writeSource":source
        }]})).unwrap() };
        policy.install_v2(snapshot("1", "everyone")).unwrap();
        let permit = Permit::new(policy.clone(), "guest", policy.runtime_policy.stamp_for_peer("guest", &peer), Action::Drive).for_peer(&peer);
        let authority = Authority { collaboration: Some(permit), session: "stdio-owner".into(), tab: "tab".into(), seq: Some(seq), mobile: None, shared: None, privacy: None, portfolio_manager: false };
        let runtime = rt_arc.clone();
        AFTER_EMPTY_WRITE.with(|hook| *hook.borrow_mut() = Some(Box::new(move || {
            match change {
                "disconnect" => rpc.disconnect(&peer),
                "revision" => { policy.install_v2(snapshot("2", "everyone")).unwrap(); }
                "source" => { policy.install_v2(snapshot("2", "explicit")).unwrap(); }
                "generation" => policy.runtime_policy.set_generation(2),
                "pending" => { index::update_tab("stdio-owner", "tab", |tab| { tab.requested_permission_mode = Some("bypassPermissions".into()); Ok(()) }).unwrap(); }
                "unknown" | "never" => if let Engine::CodexStdio(engine) = &mut runtime.lock().unwrap().engine {
                    engine.actual_stance = if change == "unknown" { None } else { Some(settings::Stance::Sandboxed { approval: "never".into(), sandbox: "workspace-write".into() }) };
                },
                _ => unreachable!(),
            }
        })));
        EMPTY_WRITE.with(|hook| hook.set(Some(std::io::ErrorKind::WouldBlock)));
        WRITTEN.with(|written| written.set(0));
        manager.write_codex_frame(&Arc::downgrade(&rt_arc), &launch, frame, Some(authority), None, None).unwrap();
        assert_eq!(WRITTEN.with(|written| written.get()), 0, "{change}: unsafe native input reached child stdin");
        manager.stop("stdio-owner", "tab").unwrap();
    }
}


#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_native_start_revocation_before_spawn() {
    let dir = tempfile::tempdir().unwrap();
    let log = std::fs::File::create(dir.path().join("child.log")).unwrap();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "session::codex_stdio::tests::child_fixture", "--nocapture"])
        .env(CASE, "phase2-native-start").env("TERMINALX_HOME", dir.path().join("store"))
        .stdin(std::process::Stdio::null()).stdout(log.try_clone().unwrap()).stderr(log).spawn().unwrap();
    let until = Instant::now() + Duration::from_secs(20);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() { break status; }
        if Instant::now() >= until { child.kill().unwrap(); child.wait().unwrap(); panic!("native start policy race exceeded process deadline"); }
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(status.success(), "{}", std::fs::read_to_string(dir.path().join("child.log")).unwrap());
}

#[cfg(unix)]
fn phase2_native_start_fixture() {
    use crate::remote::collab::{Collaboration, v2::{Snapshot, Action, Permit}};
    use std::os::unix::fs::PermissionsExt;
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), RESUMING_CODEX).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture", "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)), Arc::new(crate::sink::NoObserver),
        Arc::new(Host::new()), Arc::new(pty::Terminals::new()), Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let policy = Arc::new(Collaboration::new());
    std::fs::create_dir_all(root.join("policy")).unwrap();
    policy.runtime_policy.bind(&root.join("policy"), 1).unwrap();
    let snapshot = |revision: &str, role: &str, source: Value| -> Snapshot { serde_json::from_value(json!({"v":2,"revision":revision,"members":[{
        "userId":"guest","role":role,"canApprove":false,"writeSource":source
    }]})).unwrap() };
    policy.install_v2(snapshot("1", "manager", json!("explicit"))).unwrap();
    let permit = Permit::new(policy.clone(), "guest", policy.runtime_policy.stamp("guest"), Action::Drive);
    assert!(permit.with(|| manager.set_permission_mode("stdio-owner", "tab", "bypassPermissions")).is_err(), "manager attachment does not supply independent approval");
    assert_eq!(index::get("stdio-owner").unwrap().tab("tab").unwrap().permission_mode, "auto");
    manager.set_permission_mode("stdio-owner", "tab", "plan").unwrap();
    assert!(permit.with(|| manager.add_tab("stdio-owner", &crate::session_ops::NewTab { transport:Default::default(), harness:"codex".into(), model:String::new(), effort:None, permission_mode:Some("plan".into()) })).is_err());
    assert!(permit.with(|| manager.start_on_open("stdio-owner", "tab")).is_err());
    let (arrived, arrival) = mpsc::channel();
    let (release, released) = mpsc::channel();
    *BEFORE_NATIVE_SPAWN.lock().unwrap() = Some(Box::new(move || { arrived.send(()).unwrap(); released.recv_timeout(Duration::from_secs(10)).unwrap(); }));
    permit.with(|| manager.send("stdio-owner", "tab", "must not start".into(), vec![])).unwrap();
    arrival.recv_timeout(Duration::from_secs(10)).unwrap();
    policy.install_v2(snapshot("2", "viewer", Value::Null)).unwrap();
    release.send(()).unwrap();
    let rt = manager.runtime("stdio-owner", "tab").unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    while rt.lock().unwrap().stdio_starting { assert!(Instant::now() < until); std::thread::sleep(Duration::from_millis(10)); }
    assert!(rt.lock().unwrap().child.is_none(), "revoked startup must never spawn a provider");
    assert!(!bin.join("received").exists(), "revoked startup must never initialize a provider");
    manager.stop("stdio-owner", "tab").unwrap();
}


#[cfg(unix)]
fn phase2_reported_engine(root: &Path, mut report: Value) -> (Stdio, Outbound) {
    let mut engine = Stdio::new(root.to_string_lossy().into_owned(),String::new(),None,"acceptEdits".into(),None);
    let request = |actions: Vec<StdioAction>, method: &str| actions.into_iter().find_map(|action| match action {
        StdioAction::Write(frame) if serde_json::from_str::<Value>(&frame.line).unwrap()["method"] == method => Some(frame), _ => None,
    }).unwrap();
    let initial = request(engine.start("revocable prompt".into(),vec![]).unwrap(),"initialize");
    let initial: Value = serde_json::from_str(&initial.line).unwrap();
    let thread = request(engine.handle(&json!({"id":initial["id"],"result":{}}).to_string()).unwrap(),"thread/start");
    let thread: Value = serde_json::from_str(&thread.line).unwrap();
    report["thread"] = json!({"id":"thread"});
    let frame = request(engine.handle(&json!({"id":thread["id"],"result":report}).to_string()).unwrap(),"turn/start");
    (engine,frame)
}

#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_native_provider_reports_reach_actual_writer_only_with_known_approval_stance() {
    use crate::remote::collab::{Collaboration,v2::{Snapshot,Permit,Action}};
    for (report, allowed) in [
        (json!({"approvalPolicy":"on-request","sandbox":{"type":"workspaceWrite","writableRoots":[]},"approvalsReviewer":"user"}),true),
        (json!({"approvalPolicy":"on-request","sandbox":{"type":"readOnly"}}),true),
        (json!({"approvalPolicy":"never","sandbox":{"type":"dangerFullAccess"}}),false),
        (json!({"approvalPolicy":"never","sandbox":{"type":"workspaceWrite"}}),false),
        (json!({"approvalPolicy":"on-request","sandbox":{"type":"futureSandbox"}}),false),
        (json!({"approvalPolicy":"on-request","sandbox":{"type":"workspaceWrite","writableRoots":["/"]}}),false),
        (json!({"approvalPolicy":"on-request","sandbox":{"type":"workspaceWrite"},"approvalsReviewer":"auto_review"}),false),
        (json!({"sandbox":{"type":"workspaceWrite"}}),false),
    ] {
        let _home = store::temp_home(); let root = store::root().unwrap();
        let entry: index::SessionEntry = serde_json::from_value(json!({"id":"stdio-owner","projectPath":root,"cwd":root,"title":"fixture","created":index::now(),"modified":index::now(),
            "tabs":[{"id":"tab","harness":"codex","transport":"experimentalCodexStdio","permissionMode":"acceptEdits","created":index::now()}]})).unwrap(); index::save(&[entry]).unwrap();
        let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),Arc::new(crate::sink::NoObserver),Arc::new(Host::new()),Arc::new(pty::Terminals::new()),Arc::new(Default::default()),Arc::new(Default::default()),crate::hooks::prepare_control().unwrap());
        let rt_arc = manager.runtime("stdio-owner","tab").unwrap(); let (engine,frame) = phase2_reported_engine(&root,report.clone()); let launch = engine.launch.clone();
        let mut rt = rt_arc.lock().unwrap(); rt.engine = Engine::CodexStdio(engine);
        let seq = manager.publish(&mut rt,Payload::UserMessage { author:None, bot: None,text:"revocable prompt".into(),images:vec![],files:vec![],baseline:None,queued:true,cwd:None },None).seq;
        rt.stdio_followups.active = Some((seq,false)); rt.open_turn();
        let sink = Arc::new(StdioSink { manager:manager.clone(),rt:rt_arc.clone(),launch:launch.clone(),startup_stderr_bytes:Mutex::new(0),startup_stderr:Mutex::new(String::new()) });
        let args = vec!["-c".into(),"cat > received".into()]; let child = manager.host.spawn(&rt.key(),SpawnSpec { program:Path::new("/bin/sh"),args:&args,cwd:&root,env:&[],unset:&[] },sink).unwrap(); rt.child_pid=Some(child.pid);rt.child=Some(child);drop(rt);
        let policy=Arc::new(Collaboration::new()); let dir=tempfile::tempdir().unwrap();policy.runtime_policy.bind(dir.path(),1).unwrap();
        let snapshot: Snapshot=serde_json::from_value(json!({"v":2,"revision":"1","members":[{"userId":"guest","role":"driver","canApprove":false,"writeSource":"everyone"}]})).unwrap();policy.install_v2(snapshot).unwrap();
        let permit=Permit::new(policy.clone(),"guest",policy.runtime_policy.stamp("guest"),Action::Drive);
        let authority=Authority { collaboration:Some(permit),session:"stdio-owner".into(),tab:"tab".into(),seq:Some(seq),mobile:None,shared:None,privacy:None,portfolio_manager:false };
        WRITTEN.with(|written| written.set(0)); manager.write_codex_frame(&Arc::downgrade(&rt_arc),&launch,frame,Some(authority),None,None).unwrap();
        assert_eq!(WRITTEN.with(|written| written.get())>0,allowed,"raw report {report}");manager.stop("stdio-owner","tab").unwrap();
    }
}

#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_native_partial_capacity_wait_rechecks_and_retires_only_original_launch() {
    use crate::remote::collab::v2::{Snapshot, Permit, Action};
    for change in ["revision", "source", "generation", "pending", "mode", "attachment", "stop", "replacement", "mobile", "valid", "explicit-valid", "implicit-valid", "v1"] {
        let _home = store::temp_home();
        let root = store::root().unwrap();
        let entry: index::SessionEntry = serde_json::from_value(json!({"id":"stdio-owner","projectPath":root,"cwd":root,"title":"fixture","created":index::now(),"modified":index::now(),
            "tabs":[{"id":"tab","harness":"codex","transport":"experimentalCodexStdio","permissionMode":"acceptEdits","created":index::now()}]})).unwrap();
        index::save(&[entry]).unwrap();
        let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)), Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()), Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
        let rt_arc = manager.runtime("stdio-owner", "tab").unwrap();
        let report = json!({"approvalPolicy":"on-request","sandbox":{"type":"workspaceWrite","writableRoots":[]},"approvalsReviewer":"user"});
        let (engine, mut frame) = phase2_reported_engine(&root, report.clone());
        // Keep real request validity, enlarging only its JSON payload beyond
        // the OS pipe capacity. The real child reads nothing until released.
        let mut value: Value = serde_json::from_str(&frame.line).unwrap();
        value["params"]["input"][0]["text"] = json!("x".repeat(2 * 1024 * 1024));
        frame.line = value.to_string();
        let expected = format!("{}\n", frame.line);
        let launch = engine.launch.clone();
        let mut rt = rt_arc.lock().unwrap();
        rt.engine = Engine::CodexStdio(engine);
        let seq = manager.publish(&mut rt, Payload::UserMessage { author: None, bot: None, text: "original".into(), images: vec![], files: vec![], baseline: None, queued: true, cwd: None }, None).seq;
        rt.stdio_followups.active = Some((seq, false));
        rt.open_turn();
        let sink = Arc::new(StdioSink { manager: manager.clone(), rt: rt_arc.clone(), launch: launch.clone(), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) });
        let args = vec!["-c".into(), "while [ ! -f release ]; do sleep 0.01; done; cat > received".into()];
        let child = manager.host.spawn(&rt.key(), SpawnSpec { program: Path::new("/bin/sh"), args: &args, cwd: &root, env: &[], unset: &[] }, sink).unwrap();
        rt.child_pid = Some(child.pid); rt.child = Some(child.clone()); drop(rt);
        let rpc = crate::remote::server::WorkspaceRpc::new(&root, 1, Arc::new(crate::sink::BroadcastSink::new(64)), manager.terminals.clone(), Some(manager.clone())).unwrap();
        let policy = rpc.collab.clone();
        let dir = tempfile::tempdir().unwrap(); policy.runtime_policy.bind(dir.path(), 1).unwrap();
        let snapshot = |revision: &str, source: &str| -> Snapshot { serde_json::from_value(json!({"v":2,"revision":revision,"members":[{"userId":"guest","role":"driver","canApprove":false,"writeSource":source}]})).unwrap() };
        if change != "v1" { policy.install_v2(snapshot("1", if change == "explicit-valid" { "explicit" } else if change == "implicit-valid" { "implicit" } else { "everyone" })).unwrap(); }
        let (peer, _notifications) = crate::remote::server::Peer::for_user("partial".into(), crate::remote::protocol::Authority::Manage, Some("guest".into()));
        let permit = Permit::new(policy.clone(), "guest", policy.runtime_policy.stamp_for_peer("guest", &peer), Action::Drive).for_peer(&peer);
        let phone = (change == "mobile").then(|| crate::local_runtime::mobile::ApprovalPhone::register(&manager));
        let mobile = phone.as_ref().map(|phone| phone.permit(&manager, "stdio-owner", "tab"));
        let authority = Authority { collaboration: Some(permit), session: "stdio-owner".into(), tab: "tab".into(), seq: Some(seq), mobile, shared: None, privacy: None, portfolio_manager: false };
        let attached_peer = peer.clone();
        let (writer, runtime, work) = (manager.clone(), rt_arc.clone(), root.clone());
        let observed = Arc::new(std::sync::atomic::AtomicBool::new(false)); let saw_wait = observed.clone();
        let at_wait = Arc::new(std::sync::atomic::AtomicUsize::new(0)); let paused = at_wait.clone();
        let queued_local = Arc::new(Mutex::new(None)); let saved_local = queued_local.clone();
        let successor = Arc::new(Mutex::new(None)); let saved_successor = successor.clone();
        AFTER_PARTIAL_WRITE.with(|hook| *hook.borrow_mut() = Some(Box::new(move || {
            paused.store(WRITTEN.with(|written| written.get()), std::sync::atomic::Ordering::SeqCst);
            assert!(paused.load(std::sync::atomic::Ordering::SeqCst) > 0);
            saw_wait.store(true, std::sync::atomic::Ordering::SeqCst);
            // This callback runs only AFTER real WouldBlock and after guards
            // drop. A second thread must complete replacement while no child
            // is draining stdin; a timeout catches retained admission.
            let release_path = work.join("release");
            let (done, completed) = mpsc::channel();
            let updater = std::thread::spawn(move || {
                match change {
                    "revision" => {
                        let mut rt = runtime.lock().unwrap();
                        let local = writer.publish(&mut rt, Payload::UserMessage { author: None, bot: None, text: "queued local".into(), images: vec![], files: vec![], baseline: None, queued: true, cwd: None }, None).seq;
                        rt.queued.push(PendingMessage { message: QueuedMessage { id: local.to_string(), text: "queued local".into(), images: vec![] }, privacy: None, seq: local });
                        *saved_local.lock().unwrap() = Some(local);
                        drop(rt);
                        policy.install_v2(snapshot("2", "everyone")).unwrap();
                    }
                    "source" => { policy.install_v2(snapshot("2", "explicit")).unwrap(); }
                    "generation" => { let _guard = policy.enter_admission(); policy.runtime_policy.set_generation(2); }
                    "attachment" => rpc.disconnect(&attached_peer),
                    "mobile" => phone.unwrap().revoke(&writer),
                    "pending" => { index::update_tab("stdio-owner", "tab", |tab| { tab.requested_permission_mode = Some("bypassPermissions".into()); Ok(()) }).unwrap(); }
                    "mode" => { if let Engine::CodexStdio(engine) = &mut runtime.lock().unwrap().engine { engine.actual_stance = None; } }
                    "stop" => writer.stop("stdio-owner", "tab").unwrap(),
                    "replacement" => {
                        let (engine, _) = phase2_reported_engine(&work, report);
                        let next_launch = engine.launch.clone();
                        let mut rt = runtime.lock().unwrap();
                        rt.engine = Engine::CodexStdio(engine);
                        let next_seq = writer.publish(&mut rt, Payload::UserMessage { author: None, bot: None, text: "independent local".into(), images: vec![], files: vec![], baseline: None, queued: true, cwd: None }, None).seq;
                        rt.stdio_followups.active = Some((next_seq, false)); rt.open_turn();
                        let sink = Arc::new(StdioSink { manager: writer.clone(), rt: runtime.clone(), launch: next_launch, startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) });
                        let args = vec!["-c".into(), "cat > replacement".into()];
                        let next = writer.host.spawn(&rt.key(), SpawnSpec { program: Path::new("/bin/sh"), args: &args, cwd: &work, env: &[], unset: &[] }, sink).unwrap();
                        rt.child_pid = Some(next.pid); rt.child = Some(next.clone());
                        *saved_successor.lock().unwrap() = Some((next, next_seq));
                    }
                    "valid" | "explicit-valid" | "implicit-valid" | "v1" => {
                        if matches!(change, "explicit-valid" | "implicit-valid") {
                            index::update_tab("stdio-owner", "tab", |tab| { tab.requested_permission_mode = Some("bypassPermissions".into()); Ok(()) }).unwrap();
                            if let Engine::CodexStdio(engine) = &mut runtime.lock().unwrap().engine { engine.actual_stance = None; }
                        }
                        // Still acquire admission on another thread while the
                        // pipe is full, even for the positive control.
                        let _guard = policy.enter_admission();
                    }
                    _ => unreachable!(),
                }
                done.send(()).unwrap();
            });
            completed.recv_timeout(WAIT).expect("policy/Stop/replacement blocked behind partial frame admission");
            updater.join().unwrap();
            if matches!(change, "mobile" | "valid" | "explicit-valid" | "implicit-valid" | "v1") { std::fs::write(release_path, "").unwrap(); }
        })));
        WRITTEN.with(|written| written.set(0));
        let result = manager.write_codex_frame(&Arc::downgrade(&rt_arc), &launch, frame, Some(authority), None, None);
        assert!(observed.load(std::sync::atomic::Ordering::SeqCst), "{change}: no real partial+WouldBlock");
        let written = WRITTEN.with(|written| written.get());
        if matches!(change, "valid" | "explicit-valid" | "implicit-valid" | "v1") {
            result.unwrap();
            assert_eq!(written, expected.len());
            child.close_stdin();
            let until = Instant::now() + WAIT;
            while std::fs::read(root.join("received")).unwrap_or_default().len() != expected.len() {
                assert!(Instant::now() < until, "child did not receive complete frame"); std::thread::sleep(Duration::from_millis(5));
            }
            assert_eq!(std::fs::read(root.join("received")).unwrap(), expected.as_bytes());
        } else {
            assert!(result.is_err(), "{change}");
            assert!(written > 0 && written < expected.len(), "{change}");
            assert_eq!(written, at_wait.load(std::sync::atomic::Ordering::SeqCst), "{change}: remainder after revocation");
            if !matches!(change, "replacement" | "stop") {
                assert!(matches!(&rt_arc.lock().unwrap().engine, Engine::CodexStdio(engine) if engine.blocked), "{change}: original engine was not retired");
            }
            if change == "revision" {
                assert_eq!(manager.queued("stdio-owner", "tab").len(), 1);
                let local = queued_local.lock().unwrap().unwrap();
                assert!(!store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap().iter().any(|event| matches!(event.payload, Payload::PromptWithdrawn { prompt_seq, .. } if prompt_seq == local)));
            }
            assert!(child.try_write_stdin(b"must stay closed").is_err());
            if change == "replacement" {
                let successor = successor.lock().unwrap(); let (next, next_seq) = successor.as_ref().unwrap();
                let rt = rt_arc.lock().unwrap();
                assert!(rt.child.as_ref().is_some_and(|live| Arc::ptr_eq(live, next)));
                assert!(matches!(&rt.engine, Engine::CodexStdio(engine) if !engine.blocked && !engine.exited));
                assert_eq!(rt.stdio_followups.active, Some((*next_seq, false)), "old failure consumed newer local request");
                assert!(!store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap().iter().any(|event| matches!(event.payload, Payload::PromptWithdrawn { prompt_seq, .. } if prompt_seq == *next_seq)));
                assert!(std::fs::read(root.join("replacement")).unwrap_or_default().is_empty());
            }
        }
        manager.stop("stdio-owner", "tab").unwrap();
    }
}

#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_native_queued_local_frame_does_not_borrow_dispatcher_tls() {
    use crate::remote::collab::{Collaboration, v2::{Snapshot, Permit, Action}};
    let _home = store::temp_home(); let root = store::root().unwrap();
    let entry: index::SessionEntry = serde_json::from_value(json!({"id":"stdio-owner","projectPath":root,"cwd":root,"title":"fixture","created":index::now(),"modified":index::now(),
        "tabs":[{"id":"tab","harness":"codex","transport":"experimentalCodexStdio","permissionMode":"auto","created":index::now()}]})).unwrap();
    index::save(&[entry]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)), Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()), Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let rt_arc = manager.runtime("stdio-owner", "tab").unwrap();
    let (engine, frame) = phase2_reported_engine(&root, json!({"approvalPolicy":"on-request","sandbox":{"type":"workspaceWrite","writableRoots":[]}}));
    let launch = engine.launch.clone();
    let mut rt = rt_arc.lock().unwrap(); rt.engine = Engine::CodexStdio(engine);
    let (tx, rx) = mpsc::sync_channel(4); rt.stdio_writer = Some(tx);
    let policy = Arc::new(Collaboration::new()); let dir = tempfile::tempdir().unwrap(); policy.runtime_policy.bind(dir.path(), 1).unwrap();
    let snapshot = |revision: &str, source: &str| -> Snapshot { serde_json::from_value(json!({"v":2,"revision":revision,"members":[{"userId":"guest","role":"driver","canApprove":false,"writeSource":source}]})).unwrap() };
    policy.install_v2(snapshot("1", "everyone")).unwrap();
    let stale = Permit::new(policy.clone(), "guest", policy.runtime_policy.stamp("guest"), Action::Drive);
    policy.install_v2(snapshot("2", "explicit")).unwrap();
    // A local successor dispatched inside a stale remote completion must
    // stay local at the actual queue boundary, despite nonempty caller TLS.
    stale.with(|| manager.apply_codex_actions(&mut rt, vec![StdioAction::Write(frame)])).unwrap();
    let delivery = rx.recv_timeout(WAIT).unwrap();
    assert!(delivery.sender.is_none() && delivery.collaboration.is_none());
    let sink = Arc::new(StdioSink { manager: manager.clone(), rt: rt_arc.clone(), launch: launch.clone(), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) });
    let args = vec!["-c".into(), "cat > received".into()];
    let child = manager.host.spawn(&rt.key(), SpawnSpec { program: Path::new("/bin/sh"), args: &args, cwd: &root, env: &[], unset: &[] }, sink).unwrap();
    rt.child_pid = Some(child.pid); rt.child = Some(child); drop(rt);
    WRITTEN.with(|written| written.set(0));
    stale.with(|| manager.write_codex_frame(&Arc::downgrade(&rt_arc), &launch, delivery.line, delivery.sender, delivery.privacy, delivery.collaboration)).unwrap();
    assert!(WRITTEN.with(|written| written.get()) > 0, "physical writer borrowed unrelated stale TLS");
    manager.stop("stdio-owner", "tab").unwrap();
}

/// #980: native Codex on an added account runs in the account's hook-free
/// native home, never the terminal tabs' home, whose hooks it cannot answer.
#[cfg(unix)]
#[test]
fn native_codex_on_an_added_account_runs_in_its_hook_free_native_home() {
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let id = "0123456789abcdef";
    let (account, terminal_home) = codex::home::account_paths(&root, id);
    std::fs::create_dir_all(&terminal_home).unwrap();
    std::fs::write(account.join("auth.json"), "{}").unwrap();
    std::fs::write(terminal_home.join("hooks.json"), serde_json::to_vec(&json!({"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"raccoon hook"}]}]}})).unwrap()).unwrap();
    let grant = crate::cloud_grants::LaunchGrant::local(vec![("CODEX_HOME".into(), Some(terminal_home.to_string_lossy().into_owned())), ("OPENAI_API_KEY".into(), None)], None).on_account(id, Vec::new());
    let native = native_launch(&grant, &Default::default(), &Default::default(), None);
    let mut env = native.env;
    native_account_home(&mut env, &grant, "/work/repo").unwrap();
    let homes: Vec<_> = env.iter().filter(|(key, _)| key == "CODEX_HOME").map(|(_, value)| PathBuf::from(value)).collect();
    assert_eq!(homes, vec![account.join("native")]);
    let hooks: serde_json::Value = serde_json::from_slice(&std::fs::read(account.join("native/hooks.json")).unwrap()).unwrap();
    assert_eq!(hooks, json!({"hooks":{}}), "no hook a native tab would have to answer");
    assert_eq!(std::fs::read_link(account.join("native/auth.json")).unwrap(), account.join("auth.json"));
    assert!(native.unset.contains(&"OPENAI_API_KEY".to_string()), "what the grant unsets stays unset");

    // This Mac's login names no account home: the native home is the reader's, as before.
    let local = crate::cloud_grants::LaunchGrant::local(Vec::new(), None).on_account("local", Vec::new());
    let mut env = vec![("A".to_string(), "1".to_string())];
    native_account_home(&mut env, &local, "/work/repo").unwrap();
    assert_eq!(env, vec![("A".to_string(), "1".to_string())]);
}

/// #980: a native thread continued on another login is brought into the
/// home Codex resumes it in, the one the launch's `CODEX_HOME` names.
#[cfg(unix)]
#[test]
fn a_switched_native_thread_is_brought_into_the_home_it_resumes_in() {
    let _home = store::temp_home();
    let thread = "019a0000-0000-7000-8000-0000000000aa";
    // Written by native Codex on an added account: under the shared native sessions.
    let day = codex::home::native_root().unwrap().join("sessions/2026/11/16");
    std::fs::create_dir_all(&day).unwrap();
    std::fs::write(day.join(format!("rollout-2026-11-16T08-00-00-{thread}.jsonl")), "{\"turn\":1}\n").unwrap();
    let target = tempfile::tempdir().unwrap();
    let env = vec![("A".to_string(), "1".to_string()), ("CODEX_HOME".to_string(), target.path().to_string_lossy().into_owned())];
    bring_native_thread(&env, thread).unwrap();
    let brought = codex::home::find_rollout(target.path(), thread).expect("the thread is in the home it resumes in");
    assert_eq!(std::fs::read_to_string(brought).unwrap(), "{\"turn\":1}\n");
    // A thread no home has is left for Codex to report.
    bring_native_thread(&env, "019a0000-0000-7000-8000-0000000000bb").unwrap();
}

/// PRO-310, the Codex stdio branch: the organization route Codex runs on
/// goes while a turn runs, and the turn finishes on it.
///
/// - `mailbox-route-gone`: two messages queued behind that turn before the
///   removal was known are carried across. The turn's end lets the
///   connection go, and they start Codex again (on the login there is then)
///   on the same thread, once each, in order, nothing withdrawn. A message
///   the cloud mailbox gets after the removal waits, never reaching the old
///   connection, and follows on the new one. The session is told once.
/// - `mailbox-route-sign-in`: there is no other login. Nothing starts Codex
///   on none: what was queued is held, each standing for its message.
/// - `mailbox-route-outage`: the turn ends while the grant syncs fail. What
///   was queued waits, never sent on a route that may have gone; past
///   the wait the tab says so, once. A sync that answers the route applies
///   again lets it go, in order, on the same connection.
/// - `mailbox-route-start-fails`: the carried follow-up's start fails once
///   the new Codex has spawned. That Codex is ended rather than left with
///   no turn, what was carried is withdrawn for the person to send again,
///   and the new login is not announced.
#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn route_gone(
    case: &str, manager: &SessionManager, agents: &crate::cloud_agents::CloudAgents, rt: &Arc<Mutex<TabRuntime>>, bin: &std::path::Path,
    starts: &dyn Fn() -> Vec<String>, settled: &dyn Fn(usize), launches: &dyn Fn() -> usize, threads: &dyn Fn() -> Vec<String>,
) {
    use crate::cloud_grants::{Replacement, RouteSwitch};
    let switch = if case == "mailbox-route-sign-in" { RouteSwitch::SignIn } else { RouteSwitch::Login(Replacement::OrganizationLogin) };
    *manager.route_stand_in.lock().unwrap() = Some(super::RouteStandIn { switch: Some(switch), fail_carried_start: case == "mailbox-route-start-fails", ..Default::default() });
    let events = || store::read_lines::<AgentEvent>(&store::log_path("stdio-owner", "tab").unwrap()).unwrap();
    let notices = || events().into_iter()
        .filter_map(|event| match event.payload { Payload::Status { text, .. } if text.contains("organization's Codex route") => Some(text), _ => None }).collect::<Vec<_>>();
    let withdrawn = || events().iter().filter(|event| matches!(event.payload, Payload::PromptWithdrawn { .. })).count();
    std::fs::write(bin.join("hold"), "").unwrap();
    assert_eq!(mailbox_send(agents, "c1", "on the route").1["queued"], false);
    let until = Instant::now() + WAIT;
    while starts().is_empty() {
        assert!(Instant::now() < until, "Codex did not take the turn");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(manager.send("stdio-owner", "tab", "queued before the removal".into(), Vec::new()).unwrap().queued);
    assert!(manager.send("stdio-owner", "tab", "and another before it".into(), Vec::new()).unwrap().queued);
    assert_eq!(rt.lock().unwrap().queued.len(), 2);
    manager.switch_organization_routes();
    assert!(rt.lock().unwrap().turn_open, "the running turn is left alone");
    assert!(manager.switching_route("stdio-owner", "tab"));
    match case {
        "mailbox-route-gone" => {
            let (outcome, receipt) = mailbox_send(agents, "c2", "after the removal");
            assert_eq!((outcome.as_str(), &receipt["queued"]), ("applied", &json!(true)));
            std::fs::remove_file(bin.join("hold")).unwrap();
            settled(4);
            assert_eq!(starts(), ["on the route", "queued before the removal", "and another before it", "after the removal"]);
            assert_eq!(launches(), 2, "all three went to the new connection");
            assert_eq!(threads(), ["thread/start -", "thread/resume thread-1"]);
            assert_eq!(withdrawn(), 0, "nothing to send again");
            assert_eq!(notices(), ["The organization's Codex route no longer applies to this workspace. The turn that was running finished on it; Codex in this session now uses the organization's login."]);
        }
        "mailbox-route-start-fails" => {
            std::fs::remove_file(bin.join("hold")).unwrap();
            settled(1);
            let until = Instant::now() + WAIT;
            loop {
                let ended = {
                    let rt = rt.lock().unwrap();
                    !rt.switching_route() && matches!(rt.engine, Engine::None) && rt.child.is_none() && !rt.stdio_starting
                };
                if ended { break; }
                assert!(Instant::now() < until, "the spawned Codex was not ended");
                std::thread::sleep(Duration::from_millis(20));
            }
            assert_eq!(starts(), ["on the route"], "no turn reached the new Codex");
            assert_eq!(withdrawn(), 2, "both carried follow-ups are offered to send again");
            assert!(notices().is_empty(), "no new login announced: {:?}", notices());
            return;
        }
        "mailbox-route-sign-in" => {
            std::fs::remove_file(bin.join("hold")).unwrap();
            settled(1);
            let until = Instant::now() + WAIT;
            while manager.switching_route("stdio-owner", "tab") {
                assert!(Instant::now() < until, "the move did not end");
                std::thread::sleep(Duration::from_millis(20));
            }
            assert_eq!(launches(), 1, "no Codex started on no login");
            assert_eq!(starts(), ["on the route"]);
            let held: Vec<(String, bool)> = rt.lock().unwrap().held_queue.items.iter().map(|item| (item.text.clone(), item.replaces.is_some())).collect();
            assert_eq!(held, [("queued before the removal".to_string(), true), ("and another before it".to_string(), true)]);
            assert!(rt.lock().unwrap().queued.is_empty());
            assert_eq!(withdrawn(), 0, "held, not withdrawn");
            assert_eq!(notices(), ["The organization's Codex route no longer applies to this workspace. The turn that was running finished on it, and Codex has no other login in this workspace. Sign in to continue."]);
        }
        _ => {
            {
                let mut stand_in = manager.route_stand_in.lock().unwrap();
                let stand_in = stand_in.as_mut().unwrap();
                stand_in.switch = None;
                stand_in.unsettled = true;
            }
            std::fs::remove_file(bin.join("hold")).unwrap();
            settled(1);
            manager.switch_organization_routes();
            assert!(manager.switching_route("stdio-owner", "tab"), "no answer is not the route back");
            assert_eq!((starts().len(), rt.lock().unwrap().queued.len()), (1, 2), "nothing sent on a route that may have gone");
            assert!(notices().is_empty(), "not yet");
            // Past the wait: said once, and still nothing sent.
            let since = rt.lock().unwrap().route_unsettled_since.expect("the wait is timed");
            rt.lock().unwrap().route_unsettled_since = since.checked_sub(super::ROUTE_ANSWER_WAIT);
            manager.switch_organization_routes();
            manager.switch_organization_routes();
            let waiting = "TerminalX can't reach the cloud to confirm whether the organization's Codex route still applies to this workspace. Codex waits, and so does anything sent to it, rather than run on a route that may have been removed. Stop the agent to start it again on the login the workspace had last, or keep waiting.";
            assert_eq!(notices(), [waiting]);
            assert_eq!(starts().len(), 1);
            // A sync answers: the route applies. What waited goes, in order.
            manager.route_stand_in.lock().unwrap().as_mut().unwrap().unsettled = false;
            manager.switch_organization_routes();
            assert!(!manager.switching_route("stdio-owner", "tab"));
            settled(3);
            assert_eq!(starts(), ["on the route", "queued before the removal", "and another before it"]);
            assert_eq!(launches(), 1, "the same connection");
            assert_eq!(withdrawn(), 0);
            assert_eq!(notices(), [waiting, "The cloud answered: the organization's Codex route still applies to this workspace, so Codex stays on it, and what waited goes now."]);
        }
    }
    assert!(!manager.switching_route("stdio-owner", "tab"));
    manager.stop("stdio-owner", "tab").unwrap();
}

/// PRO-310: while a Codex connection is being let go (a refused sign-in's
/// retire), a sync that finds the route applying again must not clear the
/// tab's mark to move: the follow-up queued behind it would otherwise start
/// a turn on that connection, still on the route.
#[test]
fn a_connection_being_let_go_keeps_the_route_mark() {
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id":"stdio-owner", "projectPath":root, "cwd":root, "title":"fixture",
        "created":index::now(), "modified":index::now(),
        "tabs":[{"id":"tab", "harness":"codex", "transport":"experimentalCodexStdio", "permissionMode":"auto", "created":index::now()}]
    })).unwrap();
    index::save(&[session]).unwrap();
    let manager = SessionManager::new(Arc::new(crate::sink::BroadcastSink::new(256)),
        Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    *manager.route_stand_in.lock().unwrap() = Some(super::RouteStandIn::default());
    let rt_arc = manager.runtime("stdio-owner", "tab").unwrap();
    let mut engine = Stdio::new(root.to_string_lossy().into_owned(), String::new(), None, "auto".into(), None);
    engine.thread = Some("thread".into());
    engine.ready = true;
    let launch = engine.launch.clone();
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.engine = Engine::CodexStdio(engine);
        rt.route_switch_after_turn = true;
        rt.stdio_retiring = Some(launch);
        rt.queued.push(PendingMessage { message: QueuedMessage { id: "1".into(), text: "queued".into(), images: Vec::new() }, privacy: None, seq: 1 });
    }
    manager.switch_organization_routes();
    let mut rt = rt_arc.lock().unwrap();
    assert!(rt.switching_route(), "the mark stays until the connection has ended");
    assert!(!rt.turn_open && rt.queued.len() == 1, "nothing reached the connection being let go");
    // Once it has ended, the answer counts again.
    rt.stdio_retiring = None;
    assert_eq!(manager.route_switch_now(&mut rt), None);
    assert!(!rt.switching_route());
}

/// On a full disk the list of chats can be read and not written. A chat whose thread is saved starts all the same.
#[test]
fn codex_goes_on_in_a_saved_thread_when_the_list_of_chats_cannot_be_written() {
    let _home = store::temp_home();
    let root = store::root().unwrap();
    index::save(&[serde_json::from_value(json!({
        "id": "s", "projectPath": root, "cwd": root, "title": "T", "created": "now", "modified": "now",
        "tabs": [{ "id": "new", "harness": "codex", "transport": "experimentalCodexStdio", "created": "now" }]
    })).unwrap()]).unwrap();
    assert_eq!(tab_of_thread("s", "new", "thread").unwrap().provider_session_id.as_deref(), Some("thread"));
    // A folder where each write begins with a new file.
    let in_the_way = root.join("sessions").join(format!("index.tmp.{}", std::process::id()));
    std::fs::create_dir(&in_the_way).unwrap();
    // A real change: one that leaves the tab as it was, within the same millisecond, is not written at all.
    let renamed = index::update_tab("s", "new", |tab| { tab.title = Some("Renamed".into()); Ok(()) });
    assert!(renamed.is_err(), "it cannot be written now");
    assert_eq!(tab_of_thread("s", "new", "thread").unwrap().provider_session_id.as_deref(), Some("thread"));
    std::fs::remove_dir(&in_the_way).unwrap();
    assert!(tab_of_thread("s", "new", "another").is_err(), "never another conversation");
    assert!(tab_of_thread("s", "gone", "thread").is_err());
}

#[cfg(unix)]
#[test]
fn codex_stdio_turn_completion_and_failure_notify_automation_observer() {
    use crate::harness::host::Sink as HostSink;
    use crate::sink::SessionObserver;

    type CompletedRecord = (String, String, Option<String>, u64, bool);
    struct RecordingObserver {
        manager: Mutex<Option<SessionManager>>,
        completed: Mutex<Vec<CompletedRecord>>,
        failed: Mutex<Vec<(String, String, String)>>,
    }
    impl SessionObserver for RecordingObserver {
        fn automation_completed(&self, session_id: &str, tab_id: &str, final_message: Option<String>, generation: u64) {
            // Re-entering `with_automation_quiescent` proves the tab runtime lock was released first.
            let quiescent = self.manager.lock().unwrap().as_ref().is_some_and(|mgr| {
                mgr.with_automation_quiescent(session_id, tab_id, Some(generation), || true).unwrap_or(false)
            });
            self.completed.lock().unwrap().push((session_id.into(), tab_id.into(), final_message, generation, quiescent));
        }
        fn automation_failed(&self, session_id: &str, tab_id: &str, message: &str) {
            self.failed.lock().unwrap().push((session_id.into(), tab_id.into(), message.into()));
        }
    }

    let _home = store::temp_home();
    let root = store::root().unwrap();
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id": "stdio-auto", "projectPath": root, "cwd": root, "title": "fixture",
        "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": "tab", "harness": "codex", "transport": "experimentalCodexStdio", "permissionMode": "auto", "providerSessionId": "thr-1", "created": index::now() }]
    })).unwrap();
    index::save(&[session]).unwrap();
    let observer = Arc::new(RecordingObserver {
        manager: Mutex::new(None),
        completed: Mutex::new(Vec::new()),
        failed: Mutex::new(Vec::new()),
    });
    let manager = SessionManager::new(
        Arc::new(crate::sink::BroadcastSink::new(256)),
        observer.clone(),
        Arc::new(Host::new()),
        Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()),
        Arc::new(Default::default()),
        crate::hooks::prepare_control().unwrap(),
    );
    *observer.manager.lock().unwrap() = Some(manager.clone());
    let rt_arc = manager.runtime("stdio-auto", "tab").unwrap();
    let mut engine = Stdio::new(root.to_string_lossy().into_owned(), String::new(), None, "auto".into(), None);
    engine.thread = Some("thr-1".into());
    engine.ready = true;
    let launch = engine.launch.clone();
    let sink = Arc::new(StdioSink {
        manager: manager.clone(),
        rt: rt_arc.clone(),
        launch: launch.clone(),
        startup_stderr: Mutex::new(String::new()),
        startup_stderr_bytes: Mutex::new(0),
    });
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.engine = Engine::CodexStdio(engine);
        let args = vec!["-c".into(), "cat".into()];
        let child = manager.host.spawn(&rt.key(), SpawnSpec { program: Path::new("/bin/sh"), args: &args, cwd: &root, env: &[], unset: &[] }, sink.clone()).unwrap();
        let epoch = child.epoch;
        rt.child_pid = Some(child.pid);
        rt.child = Some(child);
        let scope = CompactionScope {
            session_id: "stdio-auto".into(),
            tab_id: "tab".into(),
            provider: "codex".into(),
            thread_id: "thr-1".into(),
            conversation_id: None,
            subagent_id: None,
        };
        let identity = compaction::Identity::Stdio { launch: launch.clone(), epoch };
        rt.stdio_compaction = Some(manager.bind_compaction_locked(&mut rt, scope, identity).unwrap());
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }

    // Start and complete a turn with an assistant reply.
    sink.stdout_line(json!({ "method": "turn/started", "params": { "threadId": "thr-1", "turn": { "id": "turn-1" } } }).to_string());
    sink.stdout_line(json!({
        "method": "item/completed",
        "params": { "threadId": "thr-1", "item": { "id": "msg-1", "type": "agentMessage", "text": "Duty finished cleanly." } }
    }).to_string());
    sink.stdout_line(json!({
        "method": "turn/completed",
        "params": { "threadId": "thr-1", "turn": { "id": "turn-1", "status": "completed" } }
    }).to_string());
    assert_eq!(
        *observer.completed.lock().unwrap(),
        vec![("stdio-auto".to_string(), "tab".to_string(), Some("Duty finished cleanly.".to_string()), 1, true)]
    );
    assert!(observer.failed.lock().unwrap().is_empty());

    // A failed turn notifies automation_failed with the error message.
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    sink.stdout_line(json!({ "method": "turn/started", "params": { "threadId": "thr-1", "turn": { "id": "turn-2" } } }).to_string());
    sink.stdout_line(json!({
        "method": "turn/completed",
        "params": { "threadId": "thr-1", "turn": { "id": "turn-2", "status": "failed", "error": { "message": "model error" } } }
    }).to_string());
    assert_eq!(
        *observer.failed.lock().unwrap(),
        vec![("stdio-auto".to_string(), "tab".to_string(), "model error".to_string())]
    );

    // Mid-turn sign-out (`signed_out_in_turn = true`) followed by an Ok turn/completed
    // must notify automation_failed rather than automation_completed.
    observer.completed.lock().unwrap().clear();
    observer.failed.lock().unwrap().clear();
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.open_turn();
        rt.signed_out_in_turn = true;
        rt.status = TabStatus::InProgress;
    }
    sink.stdout_line(json!({ "method": "turn/started", "params": { "threadId": "thr-1", "turn": { "id": "turn-3" } } }).to_string());
    sink.stdout_line(json!({
        "method": "turn/completed",
        "params": { "threadId": "thr-1", "turn": { "id": "turn-3", "status": "completed" } }
    }).to_string());
    assert!(observer.completed.lock().unwrap().is_empty(), "mid-turn sign-out must not complete an automation");
    assert_eq!(observer.failed.lock().unwrap().len(), 1);
    assert_eq!(observer.failed.lock().unwrap()[0].2, RecoveryKind::SignedOut.message());
    // The app lets go of a signed-out connection by itself, and a stop beside that is refused.
    let deadline = Instant::now() + WAIT;
    while let Err(error) = manager.stop("stdio-auto", "tab") {
        assert!(Instant::now() < deadline, "{error:#}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(unix)]
#[test]
fn codex_stdio_startup_and_stdout_closed_failures_notify_automation_failed() {
    use crate::harness::host::Sink as HostSink;
    use crate::sink::SessionObserver;

    struct FailObserver(Mutex<Vec<(String, String, String)>>);
    impl SessionObserver for FailObserver {
        fn automation_failed(&self, session_id: &str, tab_id: &str, message: &str) {
            self.0.lock().unwrap().push((session_id.into(), tab_id.into(), message.into()));
        }
    }

    // 1. stdout_closed on a starting turn surfaces parsed EarlyExit stderr detail.
    let _home = store::temp_home();
    let root = store::root().unwrap();
    let session: index::SessionEntry = serde_json::from_value(json!({
        "id": "stdio-fail", "projectPath": root, "cwd": root, "title": "fixture",
        "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": "tab", "harness": "codex", "transport": "experimentalCodexStdio", "permissionMode": "auto", "created": index::now() }]
    })).unwrap();
    index::save(&[session]).unwrap();
    let observer = Arc::new(FailObserver(Mutex::new(Vec::new())));
    let manager = SessionManager::new(
        Arc::new(crate::sink::BroadcastSink::new(256)),
        observer.clone(),
        Arc::new(Host::new()),
        Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()),
        Arc::new(Default::default()),
        crate::hooks::prepare_control().unwrap(),
    );
    let rt_arc = manager.runtime("stdio-fail", "tab").unwrap();
    let mut engine = Stdio::new(root.to_string_lossy().into_owned(), String::new(), None, "auto".into(), None);
    let _ = engine.start("run duty".into(), Vec::new()).unwrap();
    let launch = engine.launch.clone();
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.engine = Engine::CodexStdio(engine);
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    let sink = StdioSink {
        manager: manager.clone(),
        rt: rt_arc.clone(),
        launch,
        startup_stderr: Mutex::new("Error: 401 Unauthorized: token expired\n".into()),
        startup_stderr_bytes: Mutex::new(40),
    };
    sink.stdout_closed(crate::harness::host::ReaderEnd::Eof);
    {
        let failed = observer.0.lock().unwrap();
        assert_eq!(failed.len(), 1);
        assert!(
            failed[0].2.contains("401 Unauthorized"),
            "stdout_closed should surface parsed startup stderr detail, got: {:?}",
            failed[0].2
        );
    }

    // 2. Startup thread failure (`prepare_codex_stdio` error) closes open turn and notifies automation_failed.
    observer.0.lock().unwrap().clear();
    let entry = index::get("stdio-fail").unwrap();
    let tab = entry.tab("tab").unwrap().clone();
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.engine = Engine::None;
        rt.recovery = None;
        manager.start_codex_stdio(&mut rt, &rt_arc, &entry, &tab).unwrap();
        let Engine::CodexStdio(engine) = &mut rt.engine else { unreachable!() };
        let _ = engine.start("run duty".into(), Vec::new()).unwrap();
        rt.open_turn();
        rt.status = TabStatus::InProgress;
        // Force prepare_codex_stdio to fail via accepting_work() on the background owner thread.
        manager.shutting_down.store(true, Ordering::SeqCst);
    }
    let deadline = Instant::now() + WAIT;
    while observer.0.lock().unwrap().is_empty() {
        assert!(Instant::now() < deadline, "startup failure never notified automation_failed");
        std::thread::sleep(Duration::from_millis(20));
    }
    let failed = observer.0.lock().unwrap();
    assert_eq!(failed.len(), 1);
    assert!(failed[0].2.contains("stopping"), "unexpected detail: {:?}", failed[0].2);
}
