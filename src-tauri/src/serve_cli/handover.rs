//! Put a newly installed runtime in place of the running one without stopping
//! anything it runs: `update` and a second run of the installer use this
//! instead of restarting the service, which would end every agent and terminal
//! (the unit's whole control group).
//!
//! It is the desktop's own update path (#765, `local_runtime::handover`): the
//! new binary is copied into the runtime's home as an installed runtime (a
//! private folder named for its digest), the runtime is asked what it could
//! not carry over (`runtime.handover.plan`), and then hands itself over in its
//! own process (`runtime.handover`). The pid stays, so the service manager
//! sees the same service, and the agents stay its children.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result};
use serde_json::{json, Value};

use crate::local_runtime::client::Client;
use crate::remote::machine_update::Blocker;

/// Checking a binary new to this machine may take a while (macOS checks it).
const PLAN_WITHIN: Duration = Duration::from_secs(45);
const HANDOVER_WITHIN: Duration = Duration::from_secs(90);
/// How long of that the runtime is given to find a quiet moment for it; one
/// from before it picked its own moment answers within its own limits.
const HANDOVER_PATIENCE: Duration = Duration::from_secs(60);
/// How long a handover whose reply was lost may take to show its new epoch.
const LOST_REPLY_WITHIN: Duration = Duration::from_secs(15);

/// What happened to the running runtime.
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// No runtime runs for this data directory: the next start runs the new one.
    NotRunning,
    /// It already runs this version.
    Current,
    /// It runs a newer version than this one, and goes on running it.
    Newer(String),
    /// It now runs the new binary; nothing was stopped.
    HandedOver,
    /// It runs work a handover cannot carry (named here), so it was left as
    /// it is.
    Busy(Vec<String>),
}

/// Hand the runtime of `data` over to `binary` (version `version`).
pub fn hand_over(data: &Path, binary: &Path, version: &str) -> Result<Outcome> {
    let Ok(client) = Client::connect(data) else { return Ok(Outcome::NotRunning) };
    let running = client.build().version.clone();
    if running.as_ref().map(ToString::to_string).as_deref() == Some(version) {
        return Ok(Outcome::Current);
    }
    // Never down a version, whoever asks.
    if let Some(running) = running.filter(|running| semver::Version::parse(version).is_ok_and(|version| version < *running)) {
        return Ok(Outcome::Newer(running.to_string()));
    }
    let installed = crate::local_runtime::launch::installed(binary, data).context("install the new runtime in the data directory")?;
    let epoch = client.epoch().to_string();
    let plan: Value = client
        .call_within("runtime.handover.plan", json!({ "epoch": epoch, "binary": installed }), PLAN_WITHIN)
        .context("ask the running runtime whether it can be handed over")?;
    let unadoptable = plan["unadoptable"].as_array().cloned().unwrap_or_default();
    if !unadoptable.is_empty() {
        let named = unadoptable
            .iter()
            .map(|work| work["title"].as_str().or(work["kind"].as_str()).unwrap_or("a piece of work").to_string())
            .collect();
        return Ok(Outcome::Busy(named));
    }
    let _: Value = client
        .call_within("runtime.handover", json!({ "epoch": epoch, "binary": installed, "stop": [], "patienceMs": HANDOVER_PATIENCE.as_millis() as u64 }), HANDOVER_WITHIN)
        .context("hand the running runtime over")?;
    crate::local_runtime::launch::taken_over(data, &epoch, HANDOVER_WITHIN)?;
    Ok(Outcome::HandedOver)
}

/// How [`begin`] left the running runtime (PRO-354).
#[derive(Debug, PartialEq, Eq)]
pub enum Handed {
    /// Work began since the update was decided, and nobody asked for it now.
    Waits,
    /// No runtime runs for this data directory.
    NotRunning,
    /// It refused, or runs work nobody agreed to stop: it runs on as it
    /// was, and nothing was stopped. Says why.
    Refused(String),
    /// It began the handover: the process of runtime `epoch` now execs the
    /// new binary. Whether it came up is the caller's to check.
    Exec { epoch: String },
}

/// Whether something goes on in the runtime of `data` that an update nobody
/// asked for waits for. A runtime that cannot say so counts as busy; none
/// running is not.
pub fn goes_on(data: &Path) -> bool {
    let Ok(client) = Client::connect(data) else { return false };
    let plan: Result<Value> = client.call_within("runtime.handover.plan", json!({ "epoch": client.epoch(), "unasked": true }), PLAN_WITHIN);
    plan.map_or(true, |plan| plan["unadoptable"].as_array().is_none_or(|work| !work.is_empty()))
}

/// Hand the runtime of `data` over to `binary`, stopping only the work
/// whose blocker ids (`remote::machine_update::Blocker::of`) are in `stop`:
/// `machine.update`'s handover, whatever the version the runtime says.
///
/// `unasked`: the runtime updates itself. Then what a handover would carry,
/// an agent's turn or a question to its reader, keeps it from beginning too.
pub fn begin(data: &Path, binary: &Path, stop: &[String], unasked: bool) -> Result<Handed> {
    let Ok(client) = Client::connect(data) else { return Ok(Handed::NotRunning) };
    let installed = crate::local_runtime::launch::installed(binary, data).context("install the new runtime in the data directory")?;
    let epoch = client.epoch().to_string();
    let plan: Value = match client.call_within("runtime.handover.plan", json!({ "epoch": epoch, "binary": installed, "unasked": unasked }), PLAN_WITHIN) {
        Ok(plan) => plan,
        Err(error) => return Ok(Handed::Refused(format!("The running runtime cannot be handed over: {error:#}"))),
    };
    let unadoptable = plan["unadoptable"].as_array().cloned().unwrap_or_default();
    let (agreed, unagreed): (Vec<Value>, Vec<Value>) = unadoptable.into_iter().partition(|work| stop.contains(&Blocker::of(work).id));
    if unasked && !unagreed.is_empty() {
        return Ok(Handed::Waits);
    }
    if !unagreed.is_empty() {
        let named: Vec<String> = unagreed.iter().map(|work| Blocker::of(work).title).collect();
        return Ok(Handed::Refused(format!("The running runtime runs work an update cannot carry over, which nobody agreed to stop ({}); nothing was stopped", named.join("; "))));
    }
    match client.call_within::<Value>("runtime.handover", json!({ "epoch": epoch, "binary": installed, "stop": agreed, "patienceMs": HANDOVER_PATIENCE.as_millis() as u64 }), HANDOVER_WITHIN) {
        Ok(_) => Ok(Handed::Exec { epoch }),
        // The reply may be lost to the exec itself: a runtime under a new
        // epoch says it began.
        Err(error) => match crate::local_runtime::launch::taken_over(data, &epoch, LOST_REPLY_WITHIN) {
            Ok(()) => Ok(Handed::Exec { epoch }),
            Err(_) => Ok(Handed::Refused(format!("The running runtime was not handed over: {error:#}"))),
        },
    }
}

/// Say what [`hand_over`] did, for a person who just installed `version`.
/// Whether the running runtime now runs it (or none runs).
pub fn report(outcome: &Outcome, version: &str) -> bool {
    match outcome {
        Outcome::NotRunning => {
            println!("The runtime is not running; it starts as terminalx-serve {version}.");
            true
        }
        Outcome::Current => {
            println!("The running runtime is terminalx-serve {version}.");
            true
        }
        Outcome::Newer(running) => {
            println!("The running runtime is terminalx-serve {running}, which is newer than {version}; it was left as it is.");
            false
        }
        Outcome::HandedOver => {
            println!("The running runtime now is terminalx-serve {version}; its agents and terminals kept running.");
            true
        }
        Outcome::Busy(named) => {
            eprintln!("The running runtime keeps its old version for now: it runs work an update cannot carry over without stopping it:");
            for work in named {
                eprintln!("  - {work}");
            }
            eprintln!("Run `terminalx-serve update` again when that work is done; terminalx-serve {version} is installed and starts with the service.");
            false
        }
    }
}
