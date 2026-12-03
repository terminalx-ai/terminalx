//! Non-blocking asynchronous checkpoint worker queue.
//!
//! Dispatches `checkpoints::observe` off the prompt-send and `TurnCompleted`
//! hot paths so neither keystroke dispatch nor `Mutex<TabRuntime>` ever waits
//! on `git add -A`, `git write-tree`, or the per-workspace checkpoint `flock`.
//!
//! FIFO execution on a dedicated worker thread preserves strict turn-start ->
//! turn-complete ordering for each tab, while running all Git subprocesses in
//! [`crate::git_limiter::GitLane::Checkpoint`] so background captures never
//! starve interactive user Git operations.

use std::sync::mpsc::{self, Sender, SyncSender};
use std::sync::{Mutex, Weak};
use std::thread::JoinHandle;

use crate::checkpoints::Completed;
use crate::events::Payload;
use crate::git_limiter::{self, GitLane};

type CompletionCallback = Box<dyn FnOnce(Completed) + Send + 'static>;

/// A checkpoint boundary to capture asynchronously off the hot path.
pub struct CheckpointJob {
    pub session_id: String,
    pub tab_id: String,
    pub seq: u64,
    pub payload: Payload,
    pub on_completed: Option<CompletionCallback>,
}

enum WorkerMsg {
    Capture(CheckpointJob),
    Flush(SyncSender<()>),
}

/// Non-blocking FIFO worker that executes checkpoint captures off the hot path.
///
/// Dropping the last reference closes the queue channel and joins the worker
/// thread so tests and shutdown never leave orphaned I/O behind.
pub struct CheckpointWorker {
    tx: Mutex<Option<Sender<WorkerMsg>>>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl CheckpointWorker {
    /// Start a new background checkpoint worker thread.
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel::<WorkerMsg>();
        let handle = std::thread::Builder::new()
            .name("checkpoint-worker".into())
            .spawn(move || {
                while let Ok(msg) = rx.recv() {
                    match msg {
                        WorkerMsg::Capture(mut job) => {
                            let result = git_limiter::with_lane(GitLane::Checkpoint, || {
                                crate::checkpoints::observe(
                                    &job.session_id,
                                    &job.tab_id,
                                    job.seq,
                                    &mut job.payload,
                                )
                            });
                            match result {
                                Ok(Some(completed)) => {
                                    if let Some(cb) = job.on_completed {
                                        cb(completed);
                                    }
                                }
                                Ok(None) => {}
                                Err(error) => {
                                    log::warn!(
                                        "async turn checkpoint {}/{} seq {}: {error:#}",
                                        job.session_id,
                                        job.tab_id,
                                        job.seq
                                    );
                                }
                            }
                        }
                        WorkerMsg::Flush(done) => {
                            let _ = done.send(());
                        }
                    }
                }
            })
            .ok();
        Self {
            tx: Mutex::new(if handle.is_some() { Some(tx) } else { None }),
            handle: Mutex::new(handle),
        }
    }

    /// Enqueue a checkpoint boundary for asynchronous capture.
    ///
    /// Never blocks on Git I/O or `flock`. Returns `true` if accepted.
    pub fn enqueue(&self, job: CheckpointJob) -> bool {
        let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().is_some_and(|tx| tx.send(WorkerMsg::Capture(job)).is_ok())
    }

    /// Wait until all previously enqueued checkpoint jobs have finished.
    ///
    /// Used before destructive workspace operations (reset/fork/delete) and in
    /// tests for deterministic verification.
    pub fn flush(&self) {
        let (done_tx, done_rx) = mpsc::sync_channel(1);
        let sent = {
            let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().is_some_and(|tx| tx.send(WorkerMsg::Flush(done_tx)).is_ok())
        };
        if sent {
            let _ = done_rx.recv();
        }
    }

    /// Helper for building a minimal boundary payload suitable for
    /// [`crate::checkpoints::observe`] without cloning full prompt text or
    /// attachments onto the worker queue.
    pub fn boundary_payload(payload: &Payload) -> Option<Payload> {
        match payload {
            Payload::UserMessage { queued: false, .. } => Some(Payload::UserMessage {
                author: None,
                bot: None,
                text: String::new(),
                images: Vec::new(),
                files: Vec::new(),
                baseline: None,
                queued: false,
                cwd: None,
            }),
            Payload::TurnStarted { prompt_seq, started_by, .. } => Some(Payload::TurnStarted {
                model: None,
                provider_session_id: None,
                prompt_seq: *prompt_seq,
                started_by: started_by.clone(),
                initiating_prompt: None,
            }),
            Payload::TurnCompleted { status, auth_failed, .. } => Some(Payload::TurnCompleted {
                status: *status,
                final_text: None,
                usage: None,
                duration_ms: None,
                head: None,
                auth_failed: *auth_failed,
                detail: None,
            }),
            _ => None,
        }
    }
}

impl Default for CheckpointWorker {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for CheckpointWorker {
    fn drop(&mut self) {
        // Close channel first so the worker exits once pending items drain.
        if let Ok(mut tx) = self.tx.lock() {
            tx.take();
        }
        if let Ok(mut handle) = self.handle.lock() {
            if let Some(h) = handle.take() {
                if std::thread::current().id() != h.thread().id() {
                    let _ = h.join();
                }
            }
        }
    }
}

/// Convenience helper for checking whether a `Weak` target is still live.
#[allow(dead_code)]
pub fn is_live<T>(weak: &Weak<T>) -> bool {
    weak.strong_count() > 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::TurnStatus;
    use crate::store;
    use crate::store::index;
    use serde_json::json;
    use std::sync::{Arc, Mutex as StdMutex};

    #[test]
    fn enqueues_and_captures_checkpoints_asynchronously_in_fifo_order() {
        let _home = store::temp_home();
        let cwd = store::root().unwrap().join("async-cp-repo");
        std::fs::create_dir(&cwd).unwrap();
        let run_git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(&cwd)
                .status()
                .expect("run git");
            assert!(status.success(), "git {args:?} failed");
        };
        run_git(&["init", "-b", "main"]);
        run_git(&["config", "user.email", "test@example.com"]);
        run_git(&["config", "user.name", "Test"]);
        std::fs::write(cwd.join("app.txt"), "v1\n").unwrap();
        run_git(&["add", "app.txt"]);
        run_git(&["commit", "-m", "init"]);

        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": "s-async-cp",
            "projectPath": cwd,
            "cwd": cwd,
            "title": "Async CP",
            "created": "now",
            "modified": "now",
            "tabs": [
                { "id": "t1", "harness": "claude", "model": "sonnet", "created": "now" }
            ]
        }))
        .unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();

        let worker = CheckpointWorker::new();
        let start_payload = CheckpointWorker::boundary_payload(&Payload::UserMessage {
            author: None,
            bot: None,
            text: "edit".into(),
            images: Vec::new(),
            files: Vec::new(),
            baseline: None,
            queued: false,
            cwd: Some(cwd.to_string_lossy().into_owned()),
        })
        .expect("start boundary");

        assert!(worker.enqueue(CheckpointJob {
            session_id: "s-async-cp".into(),
            tab_id: "t1".into(),
            seq: 1,
            payload: start_payload,
            on_completed: None,
        }));
        worker.flush();

        // Simulate agent editing the file during the turn.
        std::fs::write(cwd.join("app.txt"), "v2\n").unwrap();

        let captured: Arc<StdMutex<Option<Completed>>> = Arc::new(StdMutex::new(None));
        let captured_clone = captured.clone();
        let end_payload = CheckpointWorker::boundary_payload(&Payload::TurnCompleted {
            status: TurnStatus::Ok,
            final_text: Some("done".into()),
            usage: None,
            duration_ms: Some(5),
            head: None,
            auth_failed: false,
            detail: None,
        })
        .expect("end boundary");

        assert!(worker.enqueue(CheckpointJob {
            session_id: "s-async-cp".into(),
            tab_id: "t1".into(),
            seq: 2,
            payload: end_payload,
            on_completed: Some(Box::new(move |done| {
                *captured_clone.lock().unwrap() = Some(done);
            })),
        }));
        worker.flush();

        let done = captured.lock().unwrap().take().expect("checkpoint completed");
        assert_eq!(done.seq, 1);
        assert_ne!(done.base, done.head);
    }

    #[test]
    fn boundary_payload_ignores_non_boundaries_and_queued_prompts() {
        assert!(CheckpointWorker::boundary_payload(&Payload::UserMessage {
            author: None,
            bot: None,
            text: "queued".into(),
            images: Vec::new(),
            files: Vec::new(),
            baseline: None,
            queued: true,
            cwd: None,
        })
        .is_none());
        assert!(CheckpointWorker::boundary_payload(&Payload::Status {
            text: "hi".into(),
            handoff: None,
        })
        .is_none());
    }
}
