//! Dictation: the microphone into text, out as events. The microphone is
//! read through `cpal` (so the reader can pick a device) and its 16 kHz mono
//! frames go to whichever engine is selected: Apple's speech recogniser,
//! on-device where it can be, with partial results as they arrive; or a
//! local model from the catalog. A local model that can stream gets the audio
//! as it arrives and its words come back as partials too (#754); one that
//! cannot is transcribed in one go when the reader stops (see
//! `transcription::live`).
//!
//! Apple's objects are created and torn down on the main thread; the frame
//! pump feeds the recogniser from its own thread, which the framework allows.
//!
//! Observed on macOS 26.3.1 (25D771280a), en-US, with Apple's on-device
//! recogniser and the built-in microphone: after one phrase and six seconds
//! of actual output silence, capture and the listening UI remained active but
//! a second phrase produced no callback. A delivered final has task state
//! `Completed` (4), so its request is spent; continuing dictation requires a
//! new request and task rather than more buffers on the old request.

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter};
#[cfg(target_os = "macos")]
use tauri::Manager;

#[cfg(target_os = "macos")]
pub const OTHER_WINDOW_ACTIVE_ERROR: &str = "Dictation is already active in another window.";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationEvent {
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Untransformed recognition for stream revision matching; never logged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// The System Settings privacy pane that can resolve this error.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<&'static str>,
    /// Stable within one Apple transcription segment and incremented at a
    /// timestamp boundary. A local model's dictation is one utterance, 0
    /// throughout, whose final replaces everything it streamed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment: Option<u64>,
    /// On `listening`: whether words will appear while the reader speaks, or
    /// only once they stop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live: Option<bool>,
    /// Originating window label (`"main"`, `"floating"`, `"chat-..."`) for multi-window isolation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<String>,
}

/// Every event, into the log before it goes out. Dictation goes wrong in the
/// field — a recogniser that stops sending, a segment in a shape nobody
/// expected — and the only way to tell that from a composer that mishandled it
/// is a record of what was actually emitted. Run the binary with `RUST_LOG=debug`
/// to see it, next to the webview's own line for the same event.
fn trace(kind: &str, text: Option<&str>, message: Option<&str>, segment: Option<u64>, window: Option<&str>) {
    let segment = segment.map_or_else(String::new, |index| format!(" segment={index}"));
    let window = window.map_or_else(String::new, |label| format!(" window={label}"));
    let detail = match (text, message) {
        (Some(t), _) => {
            format!(" len={}", t.chars().count())
        }
        (None, Some(m)) => format!(" {m}"),
        (None, None) => String::new(),
    };
    log::debug!("dictation emit {kind}{window}{segment}{detail}");
}

#[cfg(target_os = "macos")]
fn resolve_owner_window(app: &AppHandle, requested: Option<&str>) -> Option<String> {
    if let Some(label) = requested.filter(|s| !s.is_empty()) {
        return Some(label.to_string());
    }
    app.webview_windows()
        .into_iter()
        .find(|(_, win)| win.is_focused().unwrap_or(false))
        .map(|(label, _)| label)
}

fn emit(app: &AppHandle, window: Option<&str>, kind: &'static str, text: Option<String>, message: Option<String>) {
    emit_segment(app, window, kind, text, message, None);
}

// Only macOS dictation requests access through the system privacy services.
#[cfg(target_os = "macos")]
fn emit_privacy_error(app: &AppHandle, window: Option<&str>, message: String, settings: &'static str) {
    emit_event(
        app,
        DictationEvent {
            kind: "error",
            text: None,
            raw: None,
            message: Some(message),
            settings: Some(settings),
            segment: None,
            live: None,
            window: window.map(str::to_string),
        },
    );
}

/// The microphone is open and the engine is ready to hear it.
// The listening engines are currently implemented only by macOS dictation.
#[cfg(target_os = "macos")]
fn emit_listening(app: &AppHandle, window: Option<&str>, live: bool) {
    emit_event(
        app,
        DictationEvent {
            kind: "listening",
            text: None,
            raw: None,
            message: None,
            settings: None,
            segment: None,
            live: Some(live),
            window: window.map(str::to_string),
        },
    );
}

fn emit_segment(app: &AppHandle, window: Option<&str>, kind: &'static str, text: Option<String>, message: Option<String>, segment: Option<u64>) {
    emit_recognition(app, window, kind, text, None, message, segment);
}

fn emit_recognition(app: &AppHandle, window: Option<&str>, kind: &'static str, text: Option<String>, raw: Option<String>, message: Option<String>, segment: Option<u64>) {
    emit_event(
        app,
        DictationEvent {
            kind,
            text,
            raw,
            message,
            settings: None,
            segment,
            live: None,
            window: window.map(str::to_string),
        },
    );
}

fn emit_event(app: &AppHandle, event: DictationEvent) {
    trace(event.kind, event.text.as_deref(), event.message.as_deref(), event.segment, event.window.as_deref());
    let _ = app.emit("dictation", event);
}

/// System output muting via native CoreAudio (`kAudioDevicePropertyMute`),
/// avoiding blocking `osascript` subprocesses on the macOS main thread (P-35).
/// Falls back to an off-main-thread serialized `osascript` worker only when
/// the active output device does not expose a settable CoreAudio mute property.
#[cfg(target_os = "macos")]
mod volume {
    use std::ffi::c_void;
    use std::process::Command;
    use std::sync::{mpsc, Arc, Mutex, OnceLock};

    #[repr(C)]
    struct AudioObjectPropertyAddress {
        m_selector: u32,
        m_scope: u32,
        m_element: u32,
    }

    const AUDIO_OBJECT_SYSTEM: u32 = 1;
    const PROP_DEFAULT_OUTPUT_DEVICE: u32 = u32::from_be_bytes(*b"dOut");
    const PROP_MUTE: u32 = u32::from_be_bytes(*b"mute");
    const SCOPE_GLOBAL: u32 = u32::from_be_bytes(*b"glob");
    const SCOPE_OUTPUT: u32 = u32::from_be_bytes(*b"outp");
    const ELEMENT_MAIN: u32 = 0;

    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioObjectHasProperty(
            in_object_id: u32,
            in_address: *const AudioObjectPropertyAddress,
        ) -> u8;
        fn AudioObjectIsPropertySettable(
            in_object_id: u32,
            in_address: *const AudioObjectPropertyAddress,
            out_is_settable: *mut u8,
        ) -> i32;
        fn AudioObjectGetPropertyData(
            in_object_id: u32,
            in_address: *const AudioObjectPropertyAddress,
            in_qualifier_data_size: u32,
            in_qualifier_data: *const c_void,
            io_data_size: *mut u32,
            out_data: *mut c_void,
        ) -> i32;
        fn AudioObjectSetPropertyData(
            in_object_id: u32,
            in_address: *const AudioObjectPropertyAddress,
            in_qualifier_data_size: u32,
            in_qualifier_data: *const c_void,
            in_data_size: u32,
            in_data: *const c_void,
        ) -> i32;
    }

    pub enum Restore {
        CoreAudio { device: u32, element: u32, was_muted: u32 },
        Osascript(Arc<Mutex<Option<u8>>>),
    }

    enum WorkerOp {
        Mute(Arc<Mutex<Option<u8>>>),
        Restore(Arc<Mutex<Option<u8>>>),
    }

    fn worker() -> &'static Mutex<mpsc::Sender<WorkerOp>> {
        static WORKER: OnceLock<Mutex<mpsc::Sender<WorkerOp>>> = OnceLock::new();
        WORKER.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<WorkerOp>();
            let _ = std::thread::Builder::new()
                .name("dictation-volume".into())
                .spawn(move || {
                    for op in rx {
                        match op {
                            WorkerOp::Mute(slot) => {
                                let level = Command::new("osascript")
                                    .args(["-e", "output volume of (get volume settings)"])
                                    .output()
                                    .ok()
                                    .and_then(|out| {
                                        String::from_utf8_lossy(&out.stdout).trim().parse::<u8>().ok()
                                    });
                                if let Some(l) = level {
                                    let _ = Command::new("osascript")
                                        .args(["-e", "set volume output volume 0"])
                                        .output();
                                    *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(l);
                                }
                            }
                            WorkerOp::Restore(slot) => {
                                let level = slot.lock().unwrap_or_else(|e| e.into_inner()).take();
                                if let Some(l) = level {
                                    let _ = Command::new("osascript")
                                        .args(["-e", &format!("set volume output volume {l}")])
                                        .output();
                                }
                            }
                        }
                    }
                });
            Mutex::new(tx)
        })
    }

    fn default_output_device() -> Option<u32> {
        let addr = AudioObjectPropertyAddress {
            m_selector: PROP_DEFAULT_OUTPUT_DEVICE,
            m_scope: SCOPE_GLOBAL,
            m_element: ELEMENT_MAIN,
        };
        let mut device: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        // SAFETY: `addr`, `size`, and `device` point to valid aligned stack memory.
        let status = unsafe {
            AudioObjectGetPropertyData(
                AUDIO_OBJECT_SYSTEM,
                &addr,
                0,
                std::ptr::null(),
                &mut size,
                (&mut device as *mut u32).cast(),
            )
        };
        (status == 0 && device != 0).then_some(device)
    }

    fn try_coreaudio_mute() -> Option<Option<Restore>> {
        let device = default_output_device()?;
        for element in [ELEMENT_MAIN, 1] {
            let addr = AudioObjectPropertyAddress {
                m_selector: PROP_MUTE,
                m_scope: SCOPE_OUTPUT,
                m_element: element,
            };
            // SAFETY: Valid address struct and device ID returned by CoreAudio.
            if unsafe { AudioObjectHasProperty(device, &addr) } == 0 {
                continue;
            }
            let mut settable: u8 = 0;
            // SAFETY: Valid pointers for out_is_settable.
            if unsafe { AudioObjectIsPropertySettable(device, &addr, &mut settable) } != 0
                || settable == 0
            {
                continue;
            }
            let mut muted: u32 = 0;
            let mut size = std::mem::size_of::<u32>() as u32;
            // SAFETY: Valid pointers for reading u32 mute state.
            if unsafe {
                AudioObjectGetPropertyData(
                    device,
                    &addr,
                    0,
                    std::ptr::null(),
                    &mut size,
                    (&mut muted as *mut u32).cast(),
                )
            } != 0
            {
                continue;
            }
            if muted != 0 {
                // Already muted: nothing to change or restore.
                return Some(None);
            }
            let one: u32 = 1;
            // SAFETY: Valid pointers for writing u32 mute state.
            if unsafe {
                AudioObjectSetPropertyData(
                    device,
                    &addr,
                    0,
                    std::ptr::null(),
                    std::mem::size_of::<u32>() as u32,
                    (&one as *const u32).cast(),
                )
            } == 0
            {
                return Some(Some(Restore::CoreAudio {
                    device,
                    element,
                    was_muted: muted,
                }));
            }
        }
        None
    }

    pub fn mute() -> Option<Restore> {
        if let Some(handled) = try_coreaudio_mute() {
            return handled;
        }
        // Fallback: dispatch off the main thread so UI/IPC never blocks on osascript.
        let slot = Arc::new(Mutex::new(None));
        if let Ok(tx) = worker().lock() {
            let _ = tx.send(WorkerOp::Mute(Arc::clone(&slot)));
        }
        Some(Restore::Osascript(slot))
    }

    pub fn restore(target: Restore) {
        match target {
            Restore::CoreAudio {
                device,
                element,
                was_muted,
            } => {
                let addr = AudioObjectPropertyAddress {
                    m_selector: PROP_MUTE,
                    m_scope: SCOPE_OUTPUT,
                    m_element: element,
                };
                // SAFETY: Valid pointers for restoring u32 mute state on the same device.
                let _ = unsafe {
                    AudioObjectSetPropertyData(
                        device,
                        &addr,
                        0,
                        std::ptr::null(),
                        std::mem::size_of::<u32>() as u32,
                        (&was_muted as *const u32).cast(),
                    )
                };
            }
            Restore::Osascript(slot) => {
                if let Ok(tx) = worker().lock() {
                    let _ = tx.send(WorkerOp::Restore(slot));
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::transcription::{audio, engine::TARGET_RATE, live, Transcription, APPLE};
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::AllocAnyThread;
    use objc2_avf_audio::{AVAudioFormat, AVAudioPCMBuffer};
    use objc2_foundation::{NSArray, NSError, NSLocale, NSString};
    use objc2_speech::{SFSpeechAudioBufferRecognitionRequest, SFSpeechRecognitionResult, SFSpeechRecognitionTask, SFSpeechRecognizer, SFTranscription};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::mpsc::Receiver;
    use std::sync::Arc;
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    const RESTART_INTERVAL: Duration = Duration::from_secs(2);
    const MAX_RESTARTS: u32 = 30;
    const RESTART_LIMIT: &str = "Dictation stopped because speech recognition repeatedly ended. Start dictation again to continue.";
    const NO_SPEECH_DOMAIN: &str = "kAFAssistantErrorDomain";
    const NO_SPEECH_CODE: isize = 1110;

    #[derive(Debug, PartialEq, Eq)]
    enum RestartDecision {
        Ignore,
        Finish,
        Restart,
        Fail,
    }

    fn restart_decision(
        is_final: bool,
        stopping: bool,
        generation_matches: bool,
        capture_present: bool,
        restart_count: u32,
        elapsed_since_restart: Duration,
    ) -> RestartDecision {
        if !is_final {
            return RestartDecision::Ignore;
        }
        if stopping {
            return RestartDecision::Finish;
        }
        if !generation_matches || !capture_present {
            return RestartDecision::Ignore;
        }
        if restart_count >= MAX_RESTARTS || elapsed_since_restart < RESTART_INTERVAL {
            return RestartDecision::Fail;
        }
        RestartDecision::Restart
    }

    fn is_no_speech_error(domain: &str, code: isize) -> bool {
        domain == NO_SPEECH_DOMAIN && code == NO_SPEECH_CODE
    }

    /// Shown when the microphone was open but delivered nothing: no frames at
    /// all, or nothing but zeroes. That is what an unpermitted or muted input
    /// looks like from here, and it must never pass as a successful dictation.
    const NO_AUDIO: &str = "The microphone delivered no audio. Check the input under Settings → Transcription and that TerminalX is allowed to use the microphone.";
    /// Shown when a local model heard real sound and still made no words of it.
    const NOT_RECOGNISED: &str = "Nothing was recognised. Try again, speak closer to the microphone, or pick another model under Settings → Transcription.";
    /// Shown when macOS will not let this app near the microphone at all.
    /// The row's title ("Microphone access is off for TerminalX") is the
    /// frontend's, as is the key: it puts the dictation shortcut, which the
    /// reader can rebind, in place of "the dictation shortcut".
    const MIC_DENIED: &str = "Dictation needs it. Turn TerminalX on in System Settings › Privacy & Security › Microphone, then press the dictation shortcut again.";
    /// Shown when the system recogniser cannot be used, with a route to the
    /// privacy pane that can change the decision.
    const SPEECH_DENIED: &str = "Speech recognition is not allowed. Enable it for TerminalX under System Settings → Privacy & Security → Speech Recognition, or pick a local model in Settings → Transcription.";
    /// Timestamp movement smaller than this can be a recogniser correction,
    /// not a new spoken segment.
    const SEGMENT_TIMESTAMP_TOLERANCE: f64 = 0.05;

    #[derive(Debug, Clone, Copy)]
    struct SettledSegment {
        index: u64,
        end: f64,
    }

    /// Turns Apple's results into a stable utterance identity that the
    /// frontend can trust while the words inside the utterance are revised.
    ///
    /// Observed on macOS 26.3.1 with the on-device recogniser: every partial
    /// carries placeholder timestamps (`0.00+0.00` on every word), and about
    /// two seconds after the speaker stops, the same utterance comes back once
    /// more with real timestamps — its settled form, sometimes with a word
    /// corrected. Anything spoken after that arrives as placeholder partials
    /// again, and stands alone: the settled words are not in it. Hesitations
    /// shorter than that settling window are absorbed into one cumulative
    /// utterance instead.
    ///
    /// So an utterance is open from its first placeholder partial until it
    /// settles, and a placeholder partial with no utterance open starts the
    /// next one. Timestamps are only compared between settled results, where
    /// they are real: a settled result that starts inside the previous settled
    /// range is that utterance corrected again, not a new one.
    #[derive(Debug, Default)]
    struct AppleSegmentTracker {
        next: u64,
        /// The utterance still being revised, known only by placeholder partials.
        live: Option<u64>,
        /// The last utterance that came back with real timestamps.
        settled: Option<SettledSegment>,
    }

    impl AppleSegmentTracker {
        fn observe(&mut self, bounds: Option<(f64, f64)>, is_final: bool) -> Option<u64> {
            let Some((start, end)) = bounds.filter(|(start, end)| start.is_finite() && end.is_finite() && *start >= 0.0 && *end >= *start) else {
                if is_final {
                    self.live = None;
                }
                return None;
            };
            let placeholder = end <= 0.0;
            // Real timestamps inside the last settled range are that utterance
            // corrected again, whether or not a newer one is open.
            let corrects_settled = !placeholder && self.settled.is_some_and(|settled| start + SEGMENT_TIMESTAMP_TOLERANCE < settled.end);
            let index = match (self.live, corrects_settled) {
                (_, true) => self.settled.map(|settled| settled.index).unwrap_or_else(|| self.fresh()),
                (Some(live), false) => live,
                (None, false) => self.fresh(),
            };
            if is_final {
                self.live = None;
            } else if placeholder {
                self.live = Some(index);
            } else if self.live == Some(index) {
                self.live = None;
            }
            if !placeholder {
                let settled_end = match self.settled {
                    Some(settled) if settled.index == index => settled.end.max(end),
                    _ => end,
                };
                self.settled = Some(SettledSegment { index, end: settled_end });
            }
            Some(index)
        }

        fn fresh(&mut self) -> u64 {
            let index = self.next;
            self.next += 1;
            index
        }

        /// A fresh Apple request restarts its timestamps at zero. Close any
        /// open utterance and forget the settled range without resetting
        /// `next`, so its results cannot look like revisions of the request
        /// that just ended.
        fn restart_request(&mut self) {
            self.live = None;
            self.settled = None;
        }
    }

    fn apple_segment_bounds(transcription: &SFTranscription) -> Option<(f64, f64)> {
        unsafe {
            let segments = transcription.segments();
            let first = segments.firstObject()?;
            let last = segments.lastObject()?;
            Some((first.timestamp(), last.timestamp() + last.duration()))
        }
    }

    /// Whether a captured buffer is worth handing to an engine. Anything under
    /// a quarter second cannot hold a word, and a buffer of exact zeroes is
    /// what a microphone the app may not open delivers.
    fn is_silent(samples: &[f32]) -> bool {
        samples.len() < TARGET_RATE as usize / 4 || samples.iter().all(|s| *s == 0.0)
    }

    /// How a local dictation's words settle once Stop has them all: `raw` is
    /// the model's own transcript (the stream's last word, or the whole
    /// recording's), `process` the personalisation and noise guard every
    /// final goes through. The final names segment 0, as every partial did,
    /// so the composer replaces what streamed with it; when the noise guard
    /// heard no speech its text is empty while `raw` still holds the words,
    /// which is how the composer knows to take back words it showed.
    fn settle(raw: &str, noise: &crate::transcription::noise::NoiseResult, process: impl FnOnce(&str) -> String) -> DictationEvent {
        let text = process(raw);
        if raw.trim().is_empty() && noise.status != crate::transcription::noise::NoiseStatus::NoSpeech {
            return DictationEvent { kind: "error", text: None, raw: None, message: Some(NOT_RECOGNISED.into()), settings: None, segment: None, live: None, window: None };
        }
        DictationEvent { kind: "final", text: Some(text), raw: Some(raw.to_string()), message: None, settings: None, segment: Some(0), live: None, window: None }
    }

    /// The two privacy services dictation can need. The gateway makes the
    /// boundary injectable: passive app paths can be tested without touching
    /// TCC, and a deliberate start can request both services in one flow.
    mod permission {
        use block2::RcBlock;
        use objc2::runtime::Bool;
        use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaType, AVMediaTypeAudio};
        use objc2_speech::{SFSpeechRecognizer, SFSpeechRecognizerAuthorizationStatus};
        use std::sync::{Arc, Mutex};

        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum Status {
            Granted,
            Denied,
            /// Never asked; a prompt will be raised.
            Ask,
        }

        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum Kind {
            Microphone,
            SpeechRecognition,
        }

        type PermissionCallback = Box<dyn Fn(bool) + Send + 'static>;
        type Completion = Box<dyn FnOnce(Result<(), Kind>) + Send + 'static>;

        pub trait Gateway: Send + Sync {
            fn microphone_status(&self) -> Status;
            fn speech_status(&self) -> Status;
            fn request_microphone(&self, then: PermissionCallback);
            fn request_speech(&self, then: PermissionCallback);
        }

        pub struct SystemGateway;

        /// The audio media type constant, or `None` if AVFoundation did not
        /// load — in which case there is nothing to ask and nothing to refuse.
        fn audio() -> Option<&'static AVMediaType> {
            unsafe { AVMediaTypeAudio }
        }

        fn microphone_status() -> Status {
            let Some(media) = audio() else { return Status::Granted };
            match unsafe { AVCaptureDevice::authorizationStatusForMediaType(media) } {
                AVAuthorizationStatus::Authorized => Status::Granted,
                AVAuthorizationStatus::NotDetermined => Status::Ask,
                _ => Status::Denied,
            }
        }

        fn request_microphone(then: PermissionCallback) {
            let Some(media) = audio() else {
                then(true);
                return;
            };
            let block = RcBlock::new(move |granted: Bool| then(granted.as_bool()));
            unsafe { AVCaptureDevice::requestAccessForMediaType_completionHandler(media, &block) };
        }

        fn speech_status() -> Status {
            match unsafe { SFSpeechRecognizer::authorizationStatus() } {
                SFSpeechRecognizerAuthorizationStatus::Authorized => Status::Granted,
                SFSpeechRecognizerAuthorizationStatus::NotDetermined => Status::Ask,
                _ => Status::Denied,
            }
        }

        fn request_speech(then: PermissionCallback) {
            let block = RcBlock::new(move |status: SFSpeechRecognizerAuthorizationStatus| {
                then(status == SFSpeechRecognizerAuthorizationStatus::Authorized);
            });
            unsafe { SFSpeechRecognizer::requestAuthorization(&block) };
        }

        impl Gateway for SystemGateway {
            fn microphone_status(&self) -> Status {
                microphone_status()
            }

            fn speech_status(&self) -> Status {
                speech_status()
            }

            fn request_microphone(&self, then: PermissionCallback) {
                request_microphone(then);
            }

            fn request_speech(&self, then: PermissionCallback) {
                request_speech(then);
            }
        }

        pub enum Start {
            Ready,
            Denied(Kind),
            Pending,
        }

        struct Pending {
            microphone: Option<bool>,
            speech: Option<bool>,
            complete: Option<Completion>,
        }

        fn record(pending: &Arc<Mutex<Pending>>, kind: Kind, granted: bool) {
            let completion = {
                let mut state = pending.lock().unwrap();
                match kind {
                    Kind::Microphone => state.microphone = Some(granted),
                    Kind::SpeechRecognition => state.speech = Some(granted),
                }
                let result = if state.microphone == Some(false) {
                    Some(Err(Kind::Microphone))
                } else if state.speech == Some(false) {
                    Some(Err(Kind::SpeechRecognition))
                } else if state.microphone == Some(true) && state.speech == Some(true) {
                    Some(Ok(()))
                } else {
                    None
                };
                if let Some(result) = result {
                    state.complete.take().map(|complete| (complete, result))
                } else {
                    None
                }
            };
            if let Some((complete, result)) = completion {
                complete(result);
            }
        }

        /// Check both services only in response to a dictation start. When both
        /// are undecided their prompts are initiated together; the recogniser
        /// starts only after both callbacks have granted access.
        pub fn begin(
            gateway: Arc<dyn Gateway>,
            needs_speech: bool,
            complete: impl FnOnce(Result<(), Kind>) + Send + 'static,
        ) -> Start {
            let microphone = gateway.microphone_status();
            let speech = if needs_speech { gateway.speech_status() } else { Status::Granted };
            if microphone == Status::Denied {
                return Start::Denied(Kind::Microphone);
            }
            if speech == Status::Denied {
                return Start::Denied(Kind::SpeechRecognition);
            }
            if microphone == Status::Granted && speech == Status::Granted {
                return Start::Ready;
            }

            let pending = Arc::new(Mutex::new(Pending {
                microphone: (microphone == Status::Granted).then_some(true),
                speech: (speech == Status::Granted).then_some(true),
                complete: Some(Box::new(complete)),
            }));
            if microphone == Status::Ask {
                let state = pending.clone();
                gateway.request_microphone(Box::new(move |granted| record(&state, Kind::Microphone, granted)));
            }
            if speech == Status::Ask {
                let state = pending.clone();
                gateway.request_speech(Box::new(move |granted| record(&state, Kind::SpeechRecognition, granted)));
            }
            Start::Pending
        }
    }

    fn emit_permission_denied(app: &AppHandle, window: Option<&str>, kind: permission::Kind) -> String {
        let (message, settings) = match kind {
            permission::Kind::Microphone => (MIC_DENIED, "microphone"),
            permission::Kind::SpeechRecognition => (SPEECH_DENIED, "speechRecognition"),
        };
        emit_privacy_error(app, window, message.into(), settings);
        message.into()
    }

    /// A recogniser request handed to the pump thread. The framework accepts
    /// buffers from any thread; only creation and teardown stay on main.
    struct RequestHandle(Retained<SFSpeechAudioBufferRecognitionRequest>);
    unsafe impl Send for RequestHandle {}

    type SharedRequest = Arc<Mutex<RequestHandle>>;

    enum Route {
        Apple {
            request: SharedRequest,
            task: Retained<SFSpeechRecognitionTask>,
            _recognizer: Retained<SFSpeechRecognizer>,
            _handler: RcBlock<dyn Fn(*mut SFSpeechRecognitionResult, *mut NSError)>,
        },
        /// A local model. Its worker owns everything else: it reads the
        /// microphone until Stop closes it, then finishes the dictation.
        Local,
    }

    /// The microphone, its frame stream, how opening it went, and the volume
    /// to put back afterwards.
    struct Opened {
        capture: audio::Capture,
        frames: Receiver<Vec<f32>>,
        opening: audio::Opening,
        restore_volume: Option<volume::Restore>,
    }

    pub struct Active {
        capture: Option<audio::Capture>,
        route: Route,
        restore_volume: Option<volume::Restore>,
    }
    // Apple's handles are only touched on the main thread; the mutex in
    // `Dictation` just moves the bundle between commands.
    unsafe impl Send for Active {}

    pub struct Dictation {
        active: Mutex<Option<Active>>,
        /// Serializes starts with exit, including delayed permission callbacks.
        shutting_down: Mutex<bool>,
        permissions: Arc<dyn permission::Gateway>,
        /// Bumped per start; a result handler from an older run is ignored.
        generation: Arc<AtomicU64>,
        /// True from `start()` until capture becomes active or start aborts/fails,
        /// so `stop()` during a pending permission prompt or main-thread hop cancels cleanly.
        pending_start: AtomicBool,
        stopping: Arc<AtomicBool>,
        /// Set once the capture delivers a sample that is not exactly zero.
        /// The Apple route has no buffer to inspect afterwards, so the pump
        /// answers the same question the local route asks of its samples.
        heard: Arc<AtomicBool>,
        /// Set once the recogniser hands back a transcript with words in it.
        produced: Arc<AtomicBool>,
        /// Stable Apple segment identities for the current dictation.
        segments: Arc<Mutex<AppleSegmentTracker>>,
        /// Number of recognition tasks rotated into this dictation session.
        restarts: AtomicU32,
        /// A recogniser that immediately completes every new task must not spin.
        last_restart: Mutex<Instant>,
        personalization: Mutex<crate::transcription::context::RunContext>,
        /// The last local dictation's worker. The next one waits for it, so
        /// two never hold one model's stream at once.
        local_worker: Mutex<Option<JoinHandle<()>>>,
        /// Originating window label for the active or pending dictation.
        owner_window: Mutex<Option<String>>,
    }

    impl Default for Dictation {
        fn default() -> Self {
            Self::with_permissions(Arc::new(permission::SystemGateway))
        }
    }

    impl Dictation {
        fn with_permissions(permissions: Arc<dyn permission::Gateway>) -> Self {
            let now = Instant::now();
            Self {
                active: Mutex::new(None),
                shutting_down: Mutex::new(false),
                permissions,
                generation: Arc::new(AtomicU64::new(0)),
                pending_start: AtomicBool::new(false),
                stopping: Arc::new(AtomicBool::new(false)),
                heard: Arc::new(AtomicBool::new(false)),
                produced: Arc::new(AtomicBool::new(false)),
                segments: Arc::new(Mutex::new(AppleSegmentTracker::default())),
                restarts: AtomicU32::new(0),
                last_restart: Mutex::new(now.checked_sub(RESTART_INTERVAL).unwrap_or(now)),
                personalization: Mutex::new(crate::transcription::context::RunContext::default()),
                local_worker: Mutex::new(None),
                owner_window: Mutex::new(None),
            }
        }
    }

    const MIC_USAGE_KEY: &str = "NSMicrophoneUsageDescription";
    const SPEECH_USAGE_KEY: &str = "NSSpeechRecognitionUsageDescription";

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum TccPreflightError {
        UnbundledBinary { model_is_apple: bool },
        MissingUsageKey { key: &'static str },
    }

    impl TccPreflightError {
        fn user_message(&self) -> String {
            match self {
                Self::UnbundledBinary { model_is_apple: true } => {
                    "Apple Speech dictation requires running TerminalX from a .app bundle (macOS blocks speech and microphone permissions for bare debug binaries). Launch the bundled .app or switch Dictation model to Whisper in Settings → Transcription.".into()
                }
                Self::UnbundledBinary { model_is_apple: false } => {
                    "Microphone dictation requires running TerminalX from a .app bundle (macOS blocks microphone permission requests for bare debug binaries). Launch the bundled .app and try again.".into()
                }
                Self::MissingUsageKey { key } => {
                    format!("This build has no {key} in its Info.plist, so macOS would refuse the request. Rebuild the app bundle and try again.")
                }
            }
        }
    }

    fn required_usage_keys(model_is_apple: bool) -> &'static [&'static str] {
        if model_is_apple {
            &[MIC_USAGE_KEY, SPEECH_USAGE_KEY]
        } else {
            &[MIC_USAGE_KEY]
        }
    }

    fn non_empty_ns_string(value: &objc2::runtime::AnyObject) -> bool {
        value
            .downcast_ref::<NSString>()
            .is_some_and(|text| !text.to_string().trim().is_empty())
    }

    /// Whether the main bundle declares a non-empty privacy usage string.
    fn usage_string_present(key: &str) -> bool {
        let bundle = objc2_foundation::NSBundle::mainBundle();
        bundle
            .objectForInfoDictionaryKey(&NSString::from_str(key))
            .is_some_and(|value| non_empty_ns_string(&value))
    }

    /// Reads an on-disk `Info.plist` (XML or binary) via Foundation and checks
    /// that `key` maps to a non-empty string value.
    fn plist_usage_string_present(plist_path: &Path, key: &str) -> bool {
        let Some(path_str) = plist_path.to_str() else {
            return false;
        };
        let url = objc2_foundation::NSURL::fileURLWithPath(&NSString::from_str(path_str));
        // SAFETY: Reading a plist dictionary with `NSString` keys and untyped
        // `AnyObject` values is sound; values are checked via `downcast_ref::<NSString>()`
        // before dereferencing.
        let Ok(dict) = (unsafe {
            objc2_foundation::NSDictionary::<NSString, objc2::runtime::AnyObject>::dictionaryWithContentsOfURL_error(&url)
        }) else {
            return false;
        };
        dict.objectForKey(&NSString::from_str(key))
            .is_some_and(|value| non_empty_ns_string(&value))
    }

    /// Returns `Contents/Info.plist` when `bundle_path` is a real `.app` bundle
    /// on disk. Bare Mach-O binaries such as `target/debug/raccoon` may embed
    /// `Info.plist` in `__TEXT,__info_plist` so `NSBundle.mainBundle` reports
    /// the keys, yet macOS `tccd` still aborts them with `SIGABRT` on privacy
    /// requests because no `.app` bundle exists on disk.
    fn app_bundle_info_plist(bundle_path: &Path) -> Option<std::path::PathBuf> {
        let is_app = bundle_path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"));
        if !is_app {
            return None;
        }
        let plist_path = bundle_path.join("Contents").join("Info.plist");
        plist_path.is_file().then_some(plist_path)
    }

    fn verify_tcc_readiness(
        bundle_path: &Path,
        has_bundle_identifier: bool,
        in_memory_has_key: impl Fn(&str) -> bool,
        model_is_apple: bool,
    ) -> Result<(), TccPreflightError> {
        let Some(plist_path) = app_bundle_info_plist(bundle_path).filter(|_| has_bundle_identifier) else {
            return Err(TccPreflightError::UnbundledBinary { model_is_apple });
        };
        for &key in required_usage_keys(model_is_apple) {
            if !in_memory_has_key(key) || !plist_usage_string_present(&plist_path, key) {
                return Err(TccPreflightError::MissingUsageKey { key });
            }
        }
        Ok(())
    }

    fn check_macos_tcc_readiness(model_is_apple: bool) -> Result<(), TccPreflightError> {
        let bundle = objc2_foundation::NSBundle::mainBundle();
        let bundle_path = std::path::PathBuf::from(bundle.bundlePath().to_string());
        let has_bundle_id = bundle.bundleIdentifier().is_some();
        verify_tcc_readiness(&bundle_path, has_bundle_id, usage_string_present, model_is_apple)
    }

    impl Dictation {
        pub fn available() -> bool {
            true
        }

        pub fn is_active(&self) -> bool {
            self.active.lock().unwrap().is_some()
        }

        pub fn owner_window(&self) -> Option<String> {
            self.owner_window.lock().unwrap().clone()
        }

        fn check_window_conflict(&self, requested: Option<&str>) -> Result<(), String> {
            let current = self.owner_window.lock().unwrap();
            if let (Some(active), Some(req)) = (current.as_deref(), requested) {
                if active != req {
                    return Err(OTHER_WINDOW_ACTIVE_ERROR.into());
                }
            }
            Ok(())
        }

        #[allow(dead_code)]
        pub fn start_for_window(
            self: &Arc<Self>,
            window: &tauri::Window,
            app: AppHandle,
            transcription: Arc<Transcription>,
            mut context: crate::transcription::context::RunContext,
        ) -> Result<(), String> {
            context.window = Some(window.label().to_string());
            self.start(app, transcription, context)
        }

        fn is_start_cancelled(&self, start_gen: u64) -> bool {
            self.stopping.load(Ordering::SeqCst) || self.generation.load(Ordering::SeqCst) != start_gen
        }

        pub fn start(self: &Arc<Self>, app: AppHandle, transcription: Arc<Transcription>, mut context: crate::transcription::context::RunContext) -> Result<(), String> {
            let owner = resolve_owner_window(&app, context.window.as_deref());
            context.window = owner.clone();
            if self.is_active() || self.pending_start.swap(true, Ordering::SeqCst) {
                return self.check_window_conflict(owner.as_deref());
            }
            *self.owner_window.lock().unwrap() = owner.clone();
            let model = transcription.effective_model();
            // macOS `tccd` terminates a process with SIGABRT if it requests
            // microphone or speech access without a real `.app` bundle on disk
            // whose `Contents/Info.plist` declares the matching usage strings.
            // Bare debug binaries (`target/debug/raccoon`) embed Info.plist in
            // `__TEXT,__info_plist` (fooling `NSBundle.mainBundle`), so verify
            // both the on-disk `.app` bundle plist and `NSBundle.mainBundle`
            // before touching `AVCaptureDevice` or `SFSpeechRecognizer`.
            if let Err(err) = check_macos_tcc_readiness(model == APPLE) {
                self.pending_start.store(false, Ordering::SeqCst);
                *self.owner_window.lock().unwrap() = None;
                let msg = err.user_message();
                emit(&app, owner.as_deref(), "error", None, Some(msg.clone()));
                return Err(msg);
            }
            {
                let closing = self.shutting_down.lock().unwrap();
                if *closing {
                    self.pending_start.store(false, Ordering::SeqCst);
                    *self.owner_window.lock().unwrap() = None;
                    return Err("Dictation is shutting down.".into());
                }
                *self.personalization.lock().unwrap() = context;
            }
            self.stopping.store(false, Ordering::SeqCst);
            let start_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
            // Under the hardened runtime a microphone refusal is silent —
            // zeroes rather than an error — so settle every privacy service
            // this engine needs before opening the capture.
            let needs_speech = model == APPLE;
            let me = self.clone();
            let continuation_app = app.clone();
            let continuation_model = model.clone();
            let continuation_transcription = transcription.clone();
            let continuation_owner = owner.clone();
            let continue_after_prompt = move |result: Result<(), permission::Kind>| {
                if me.is_start_cancelled(start_gen) {
                    if me.pending_start.swap(false, Ordering::SeqCst) {
                        me.clear_personalization();
                        *me.owner_window.lock().unwrap() = None;
                        emit(&continuation_app, continuation_owner.as_deref(), "stopped", None, None);
                    }
                    return;
                }
                match result {
                    Ok(()) => {
                        if let Err(error) = me.begin(continuation_app.clone(), continuation_transcription, &continuation_model, start_gen) {
                            me.pending_start.store(false, Ordering::SeqCst);
                            me.clear_personalization();
                            *me.owner_window.lock().unwrap() = None;
                            emit(&continuation_app, continuation_owner.as_deref(), "error", None, Some(error));
                        }
                    }
                    Err(kind) => {
                        me.pending_start.store(false, Ordering::SeqCst);
                        me.clear_personalization();
                        *me.owner_window.lock().unwrap() = None;
                        emit_permission_denied(&continuation_app, continuation_owner.as_deref(), kind);
                    }
                }
            };
            match permission::begin(self.permissions.clone(), needs_speech, continue_after_prompt) {
                permission::Start::Ready => self.begin(app, transcription, &model, start_gen).inspect_err(|_| {
                    self.pending_start.store(false, Ordering::SeqCst);
                    self.clear_personalization();
                    *self.owner_window.lock().unwrap() = None;
                }),
                permission::Start::Denied(kind) => {
                    self.pending_start.store(false, Ordering::SeqCst);
                    self.clear_personalization();
                    *self.owner_window.lock().unwrap() = None;
                    let message = emit_permission_denied(&app, owner.as_deref(), kind);
                    Err(message)
                }
                permission::Start::Pending => Ok(()),
            }
        }

        fn clear_personalization(&self) {
            let mut context = self.personalization.lock().unwrap();
            context.cancel();
            *context = crate::transcription::context::RunContext::default();
        }

        fn begin(self: &Arc<Self>, app: AppHandle, transcription: Arc<Transcription>, model: &str, start_gen: u64) -> Result<(), String> {
            if model == APPLE {
                self.start_apple(app, start_gen)
            } else {
                self.start_local(app, transcription, model, start_gen)
            }
        }

        fn open_capture(&self) -> Result<Opened, String> {
            let settings = crate::store::settings::load();
            let restore = if settings.transcription_mute {
                volume::mute()
            } else {
                None
            };
            let (tx, rx) = std::sync::mpsc::channel::<Vec<f32>>();
            match audio::Capture::start(settings.transcription_input_device.clone(), tx) {
                Ok((capture, opening)) => Ok(Opened { capture, frames: rx, opening, restore_volume: restore }),
                Err(e) => {
                    if let Some(target) = restore {
                        volume::restore(target);
                    }
                    Err(format!("{e:#}"))
                }
            }
        }

        /// The microphone opens on its own thread, so the failure — a denied
        /// permission, an unplugged device — arrives after the command that
        /// asked for it has returned. Wait for it here and, if it is bad news,
        /// tell the reader and put everything back.
        fn watch_capture(self: &Arc<Self>, app: AppHandle, opening: audio::Opening) {
            let me = self.clone();
            let owner = self.owner_window();
            let spawned = std::thread::Builder::new().name("mic-opening".into()).spawn(move || {
                let outcome = opening.recv().unwrap_or_else(|_| Err("The microphone stopped before it started.".into()));
                if let Err(message) = outcome {
                    emit(&app, owner.as_deref(), "error", None, Some(message));
                    me.finish(&app);
                }
            });
            if let Err(e) = spawned {
                log::warn!("could not watch the microphone opening: {e}");
            }
        }

        // ---- local models

        fn start_local(self: &Arc<Self>, app: AppHandle, transcription: Arc<Transcription>, id: &str, start_gen: u64) -> Result<(), String> {
            let closing = self.shutting_down.lock().unwrap();
            if *closing { return Err("Dictation is shutting down.".into()); }
            let owner = self.owner_window();
            if self.is_start_cancelled(start_gen) {
                if self.pending_start.swap(false, Ordering::SeqCst) {
                    self.clear_personalization();
                    *self.owner_window.lock().unwrap() = None;
                    emit(&app, owner.as_deref(), "stopped", None, None);
                }
                return Ok(());
            }
            let spec = crate::transcription::catalog::find(id).ok_or_else(|| format!("unknown model {id}"))?;
            let path = crate::transcription::download::model_path(spec).map_err(|e| e.to_string())?;
            // Reject symlinks or non-regular files early before opening the mic;
            // full O_NOFOLLOW + pinned SHA-256 verification runs on the worker thread (S-34).
            match std::fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() && meta.len() == spec.size_bytes => {}
                Ok(_) => return Err("The speech model file is invalid. Re-download it under Settings → Transcription.".into()),
                Err(err) => return Err(format!("The speech model could not be read: {err}")),
            }
            // Open first: what is said while the model loads is kept in the
            // frame channel and fed to it as soon as it is ready.
            let Opened { capture, frames, opening, restore_volume } = self.open_capture()?;
            let context = self.personalization.lock().unwrap().clone();
            {
                let mut active = self.active.lock().unwrap();
                if self.is_start_cancelled(start_gen) {
                    drop(active);
                    drop(capture);
                    if let Some(target) = restore_volume {
                        volume::restore(target);
                    }
                    if self.pending_start.swap(false, Ordering::SeqCst) {
                        self.clear_personalization();
                        *self.owner_window.lock().unwrap() = None;
                        emit(&app, owner.as_deref(), "stopped", None, None);
                    }
                    return Ok(());
                }
                *active = Some(Active { capture: Some(capture), route: Route::Local, restore_volume });
                self.pending_start.store(false, Ordering::SeqCst);
            }
            // Keep the old worker joinable even if spawning its successor fails.
            let previous = Arc::new(Mutex::new(self.local_worker.lock().unwrap().take()));
            let worker_previous = previous.clone();
            let me = self.clone();
            let worker_app = app.clone();
            let id = id.to_string();
            let spawned = std::thread::Builder::new().name("dictation-local".into()).spawn(move || {
                let previous = worker_previous.lock().unwrap().take();
                if let Some(previous) = previous {
                    let _ = previous.join();
                }
                me.run_local(&worker_app, &transcription, &id, &path, frames, context);
            });
            match spawned {
                Ok(worker) => *self.local_worker.lock().unwrap() = Some(worker),
                Err(error) => {
                    self.finish(&app);
                    if let Some(previous) = previous.lock().unwrap().take() {
                        let _ = previous.join();
                    }
                    return Err(error.to_string());
                }
            }
            // Only once `active` holds the capture, so a failure can undo it.
            self.watch_capture(app, opening);
            Ok(())
        }

        /// One local dictation, start to finish, on its own thread: load the
        /// model, stream the microphone into it where the model can stream,
        /// and once Stop has closed the microphone, settle the words.
        /// `listening` goes out once the model is ready, so the row above the
        /// composer can say from the start whether words will appear live.
        fn run_local(self: &Arc<Self>, app: &AppHandle, transcription: &Transcription, id: &str, path: &Path, frames: Receiver<Vec<f32>>, context: crate::transcription::context::RunContext) {
            let owner = context.window.clone().or_else(|| self.owner_window());
            let mut local = match transcription.engine.open(id, path, &context) {
                Ok(local) => local,
                Err(error) => {
                    if !context.is_cancelled() {
                        emit(app, owner.as_deref(), "error", None, Some(format!("{error:#}")));
                        self.finish(app);
                    }
                    return;
                }
            };
            if context.is_cancelled() {
                return;
            }
            let streams = local.streams();
            let mut stream = live::begin(id, streams, || local.stream());
            if !self.stopping.load(Ordering::SeqCst) {
                emit_listening(app, owner.as_deref(), stream.is_some());
            }
            let heard = live::listen(
                frames,
                stream.as_mut().map(|s| s as &mut dyn live::LiveStream),
                &context.cancelled,
                |raw| {
                    let text = context.process(raw, app, id, false);
                    emit_recognition(app, owner.as_deref(), "partial", Some(text), Some(raw.to_string()), None, Some(0));
                },
                |reason| {
                    log::warn!("dictation: live words from {id} stopped ({reason}); the whole recording is transcribed at stop instead");
                    if !self.stopping.load(Ordering::SeqCst) {
                        emit_listening(app, owner.as_deref(), false);
                    }
                },
            );
            // The stream borrows the session; the whole recording may need it.
            drop(stream);
            let Some(heard) = heard else { return };
            let samples = heard.samples;
            if is_silent(&samples) {
                let status = if context.data.options.noise_guard { crate::transcription::noise::NoiseStatus::NoAudio }
                    else { crate::transcription::noise::NoiseStatus::Disabled };
                context.process_with_noise("", app, id, true, &crate::transcription::noise::NoiseResult::new(status));
                emit(app, owner.as_deref(), "error", None, Some(NO_AUDIO.into()));
            } else {
                let result = match heard.ending {
                    live::Ending::Streamed(text) => Ok(text),
                    live::Ending::Recorded(_) => local.transcribe(&samples),
                };
                if context.is_cancelled() { return; }
                match result {
                    Ok(raw) => {
                        let detector_path = if context.data.options.noise_guard {
                            crate::transcription::download::model_path(&crate::transcription::catalog::DETECTOR).ok()
                        } else { None };
                        let noise = transcription.engine.noise.evaluate(context.data.options.noise_guard,
                            detector_path.as_deref(), &samples, &context.cancelled);
                        if context.is_cancelled() { return; }
                        let mut event = settle(&raw, &noise, |raw| context.process_with_noise(raw, app, id, true, &noise));
                        event.window = owner.clone();
                        emit_event(app, event);
                    }
                    Err(e) => emit(app, owner.as_deref(), "error", None, Some(format!("{e:#}"))),
                }
            }
            if !context.is_cancelled() { self.finish(app); }
        }

        // ---- Apple

        fn start_apple(self: &Arc<Self>, app: AppHandle, start_gen: u64) -> Result<(), String> {
            let me = self.clone();
            let app_on_main = app.clone();
            let owner = self.owner_window();
            app.run_on_main_thread(move || {
                if let Err(error) = me.begin_apple_on_main(app_on_main.clone(), start_gen) {
                    me.pending_start.store(false, Ordering::SeqCst);
                    me.clear_personalization();
                    *me.owner_window.lock().unwrap() = None;
                    emit(&app_on_main, owner.as_deref(), "error", None, Some(error));
                }
            })
            .map_err(|error| error.to_string())?;
            Ok(())
        }

        unsafe fn configured_apple_request(&self, _recognizer: &SFSpeechRecognizer) -> Retained<SFSpeechAudioBufferRecognitionRequest> {
            let request = SFSpeechAudioBufferRecognitionRequest::new();
            request.setShouldReportPartialResults(true);
            // Never let personalization or audio fall back to Apple servers.
            request.setRequiresOnDeviceRecognition(true);
            let context = self.personalization.lock().unwrap();
            let strings: Vec<_> = context.bias.iter().map(|s| NSString::from_str(s)).collect();
            request.setContextualStrings(&NSArray::from_retained_slice(&strings));
            request.setAddsPunctuation(true);
            request
        }

        unsafe fn apple_result_handler(
            self: &Arc<Self>,
            app: AppHandle,
            generation: u64,
        ) -> RcBlock<dyn Fn(*mut SFSpeechRecognitionResult, *mut NSError)> {
            let gen_ref = self.generation.clone();
            let stopping = self.stopping.clone();
            let produced = self.produced.clone();
            let segments = self.segments.clone();
            let me = self.clone();
            let owner = self.owner_window();
            RcBlock::new(move |result: *mut SFSpeechRecognitionResult, error: *mut NSError| {
                if gen_ref.load(Ordering::SeqCst) != generation {
                    return;
                }
                let mut handled_final = false;
                if !result.is_null() {
                    let result = &*result;
                    let transcription = result.bestTranscription();
                    let raw = transcription.formattedString().to_string();
                    let is_final = result.isFinal();
                    let text = me.personalization.lock().unwrap().process(&raw, &app, "apple", is_final);
                    let segment = segments.lock().unwrap().observe(apple_segment_bounds(&transcription), is_final);
                    if !text.trim().is_empty() {
                        produced.store(true, Ordering::SeqCst);
                    }
                    if is_final {
                        handled_final = true;
                        let is_stopping = stopping.load(Ordering::SeqCst);
                        let task_state = me.active.lock().unwrap().as_ref().and_then(|active| match &active.route {
                            Route::Apple { task, .. } => Some(task.state()),
                            Route::Local => None,
                        });
                        log::debug!("dictation Apple final stopping={is_stopping} generation={generation} task_state={task_state:?}");
                        emit_recognition(&app, owner.as_deref(), "final", Some(text), Some(raw), None, segment);
                        if is_stopping {
                            me.finish(&app);
                        } else {
                            me.schedule_apple_restart(app.clone(), generation);
                        }
                    } else {
                        emit_recognition(&app, owner.as_deref(), "partial", Some(text), Some(raw), None, segment);
                    }
                }
                if !error.is_null() && !handled_final {
                    let err = &*error;
                    let domain = err.domain().to_string();
                    let code = err.code();
                    let is_stopping = stopping.load(Ordering::SeqCst);
                    log::debug!("dictation Apple error stopping={is_stopping} generation={generation} domain={domain:?} code={code}");
                    if is_stopping {
                        me.finish(&app);
                    } else if is_no_speech_error(&domain, code) {
                        me.schedule_apple_restart(app.clone(), generation);
                    } else {
                        emit(&app, owner.as_deref(), "error", None, Some(err.localizedDescription().to_string()));
                        me.finish(&app);
                    }
                }
            })
        }

        fn schedule_apple_restart(self: &Arc<Self>, app: AppHandle, generation: u64) {
            let me = self.clone();
            let app_h = app.clone();
            let fallback = self.clone();
            let fallback_app = app.clone();
            let owner = self.owner_window();
            if let Err(error) = app.run_on_main_thread(move || unsafe { me.restart_apple_on_main(app_h, generation) }) {
                emit(&fallback_app, owner.as_deref(), "error", None, Some(format!("Speech recognition could not continue: {error}")));
                fallback.finish(&fallback_app);
            }
        }

        unsafe fn restart_apple_on_main(self: &Arc<Self>, app: AppHandle, generation: u64) {
            let generation_matches = self.generation.load(Ordering::SeqCst) == generation;
            let owner = self.owner_window();
            let (capture_present, recognizer) = {
                let active = self.active.lock().unwrap();
                match active.as_ref() {
                    Some(Active { capture, route: Route::Apple { _recognizer, .. }, .. }) => {
                        (capture.is_some(), Some(_recognizer.clone()))
                    }
                    _ => (false, None),
                }
            };
            let decision = restart_decision(
                true,
                self.stopping.load(Ordering::SeqCst),
                generation_matches,
                capture_present,
                self.restarts.load(Ordering::SeqCst),
                self.last_restart.lock().unwrap().elapsed(),
            );
            match decision {
                RestartDecision::Ignore => return,
                RestartDecision::Finish => {
                    self.finish(&app);
                    return;
                }
                RestartDecision::Fail => {
                    emit(&app, owner.as_deref(), "error", None, Some(RESTART_LIMIT.into()));
                    self.finish(&app);
                    return;
                }
                RestartDecision::Restart => {}
            }

            let Some(recognizer) = recognizer else { return };
            self.restarts.fetch_add(1, Ordering::SeqCst);
            *self.last_restart.lock().unwrap() = Instant::now();
            self.segments.lock().unwrap().restart_request();
            let request = self.configured_apple_request(&recognizer);
            let handler = self.apple_result_handler(app.clone(), generation);
            let task = recognizer.recognitionTaskWithRequest_resultHandler(&request, &handler);

            let mut guard = self.active.lock().unwrap();
            if self.generation.load(Ordering::SeqCst) != generation || self.stopping.load(Ordering::SeqCst) {
                task.cancel();
                return;
            }
            let Some(active) = guard.as_mut() else {
                task.cancel();
                return;
            };
            if active.capture.is_none() {
                task.cancel();
                return;
            }
            let Route::Apple { request: current_request, task: current_task, _handler: current_handler, .. } = &mut active.route else {
                task.cancel();
                return;
            };
            let old_request = std::mem::replace(&mut current_request.lock().unwrap().0, request);
            let old_task = std::mem::replace(current_task, task);
            let old_handler = std::mem::replace(current_handler, handler);
            let restart = self.restarts.load(Ordering::SeqCst);
            drop(guard);
            drop((old_request, old_task, old_handler));
            log::debug!("dictation Apple recognition restarted generation={generation} restart={restart}");
        }

        fn begin_apple_on_main(self: &Arc<Self>, app: AppHandle, start_gen: u64) -> Result<(), String> {
            let closing = self.shutting_down.lock().unwrap();
            if *closing { return Err("Dictation is shutting down.".into()); }
            let owner = self.owner_window();
            if self.is_start_cancelled(start_gen) {
                if self.pending_start.swap(false, Ordering::SeqCst) {
                    self.clear_personalization();
                    *self.owner_window.lock().unwrap() = None;
                    emit(&app, owner.as_deref(), "stopped", None, None);
                }
                return Ok(());
            }
            unsafe {
                let language = self.personalization.lock().unwrap().data.options.language.clone();
                let recognizer = if let Some(language) = language {
                    let locale = NSLocale::initWithLocaleIdentifier(NSLocale::alloc(), &NSString::from_str(&language));
                    SFSpeechRecognizer::initWithLocale(SFSpeechRecognizer::alloc(), &locale)
                        .ok_or("Speech recognition does not support this language.")?
                } else { SFSpeechRecognizer::new() };
                if !recognizer.supportsOnDeviceRecognition() {
                    return Err("On-device speech recognition is unavailable for this language. Choose a downloaded model in Settings → Transcription.".into());
                }
                if !recognizer.isAvailable() {
                    return Err("Speech recognition is not available for your language right now.".into());
                }
                let request = self.configured_apple_request(&recognizer);
                let shared_request = Arc::new(Mutex::new(RequestHandle(request.clone())));

                let Opened { capture, frames, opening, restore_volume } = self.open_capture()?;
                if self.is_start_cancelled(start_gen) {
                    drop(capture);
                    if let Some(target) = restore_volume {
                        volume::restore(target);
                    }
                    if self.pending_start.swap(false, Ordering::SeqCst) {
                        self.clear_personalization();
                        *self.owner_window.lock().unwrap() = None;
                        emit(&app, owner.as_deref(), "stopped", None, None);
                    }
                    return Ok(());
                }

                // Frames arrive on the capture thread; wrap them as PCM buffers
                // in the recogniser's standard 16 kHz mono float layout.
                let pump_request = shared_request.clone();
                self.heard.store(false, Ordering::SeqCst);
                self.produced.store(false, Ordering::SeqCst);
                let heard = self.heard.clone();
                std::thread::Builder::new()
                    .name("dictation-pump".into())
                    .spawn(move || {
                        let format = AVAudioFormat::initStandardFormatWithSampleRate_channels(AVAudioFormat::alloc(), TARGET_RATE as f64, 1);
                        let Some(format) = format else { return };
                        for chunk in frames {
                            if chunk.is_empty() {
                                continue;
                            }
                            if !heard.load(Ordering::Relaxed) && chunk.iter().any(|s| *s != 0.0) {
                                heard.store(true, Ordering::Relaxed);
                            }
                            let Some(buffer) = AVAudioPCMBuffer::initWithPCMFormat_frameCapacity(AVAudioPCMBuffer::alloc(), &format, chunk.len() as u32) else { continue };
                            let channels = buffer.floatChannelData();
                            if channels.is_null() {
                                continue;
                            }
                            let ch0 = (*channels).as_ptr();
                            std::ptr::copy_nonoverlapping(chunk.as_ptr(), ch0, chunk.len());
                            buffer.setFrameLength(chunk.len() as u32);
                            pump_request.lock().unwrap().0.appendAudioPCMBuffer(&buffer);
                        }
                    })
                    .map_err(|e| e.to_string())?;

                *self.segments.lock().unwrap() = AppleSegmentTracker::default();
                self.restarts.store(0, Ordering::SeqCst);
                let now = Instant::now();
                *self.last_restart.lock().unwrap() = now.checked_sub(RESTART_INTERVAL).unwrap_or(now);
                let handler = self.apple_result_handler(app.clone(), start_gen);
                let task = recognizer.recognitionTaskWithRequest_resultHandler(&request, &handler);
                {
                    let mut active = self.active.lock().unwrap();
                    if self.is_start_cancelled(start_gen) {
                        drop(active);
                        drop(capture);
                        request.endAudio();
                        task.cancel();
                        if let Some(target) = restore_volume {
                            volume::restore(target);
                        }
                        if self.pending_start.swap(false, Ordering::SeqCst) {
                            self.clear_personalization();
                            *self.owner_window.lock().unwrap() = None;
                            emit(&app, owner.as_deref(), "stopped", None, None);
                        }
                        return Ok(());
                    }
                    *active = Some(Active {
                        capture: Some(capture),
                        route: Route::Apple { request: shared_request, task, _recognizer: recognizer, _handler: handler },
                        restore_volume,
                    });
                    self.pending_start.store(false, Ordering::SeqCst);
                }
                emit_listening(&app, owner.as_deref(), true);
                // Only once `active` holds the capture, so a failure can undo it.
                self.watch_capture(app, opening);
                Ok(())
            }
        }

        /// Called on the main thread during RunEvent::Exit, for quit and restart.
        /// No model-owning worker may survive into ggml's static destructors.
        pub fn shutdown(&self, engine: &crate::transcription::engine::Engine) {
            let mut closing = self.shutting_down.lock().unwrap();
            *closing = true;
            self.pending_start.store(false, Ordering::SeqCst);
            self.stopping.store(true, Ordering::SeqCst);
            self.generation.fetch_add(1, Ordering::SeqCst);
            self.clear_personalization();
            *self.owner_window.lock().unwrap() = None;
            let active = self.active.lock().unwrap().take();
            if let Some(mut active) = active {
                // Close the frame channel before joining a worker blocked on it.
                active.capture = None;
                if let Route::Apple { request, task, .. } = &active.route {
                    unsafe {
                        request.lock().unwrap().0.endAudio();
                        task.cancel();
                    }
                }
                if let Some(target) = active.restore_volume.take() {
                    volume::restore(target);
                }
                drop(active);
            }
            let worker = self.local_worker.lock().unwrap().take();
            if let Some(worker) = worker {
                if worker.join().is_err() {
                    log::warn!("dictation worker panicked during shutdown");
                }
            }
            engine.unload();
            engine.noise.unload();
        }

        /// Stop the microphone; the engine then finishes the last phrase.
        pub fn stop(self: &Arc<Self>, app: AppHandle) -> Result<(), String> {
            self.stopping.store(true, Ordering::SeqCst);
            if !self.is_active() {
                let owner = if self.pending_start.swap(false, Ordering::SeqCst) {
                    self.generation.fetch_add(1, Ordering::SeqCst);
                    self.clear_personalization();
                    self.owner_window.lock().unwrap().take()
                } else {
                    self.owner_window()
                };
                emit(&app, owner.as_deref(), "stopped", None, None);
                return Ok(());
            }
            let owner = self.owner_window();
            // Closing the capture ends the frame channel: the Apple pump ends,
            // and a local worker moves on to the words' end.
            let local = {
                let mut guard = self.active.lock().unwrap();
                let Some(a) = guard.as_mut() else { return Ok(()) };
                a.capture = None;
                matches!(a.route, Route::Local)
            };
            if local {
                emit(&app, owner.as_deref(), "transcribing", None, None);
                return Ok(());
            }
            let me = self.clone();
            let app2 = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(a) = me.active.lock().unwrap().as_ref() {
                    if let Route::Apple { request, .. } = &a.route {
                        unsafe { request.lock().unwrap().0.endAudio() };
                    }
                }
                // The final result normally lands within a moment; if the
                // recogniser stays silent, close out anyway.
                let me2 = me.clone();
                let app3 = app2.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(2500));
                    if me2.is_active() {
                        me2.finish(&app3);
                    }
                });
            });
            Ok(())
        }

        /// Release everything, put the volume back, and tell the UI. Safe to
        /// call twice.
        fn finish(&self, app: &AppHandle) {
            // Close capture while holding the same lock exit uses. Otherwise
            // finish could park its sender in a main-thread callback while exit
            // joins the worker waiting for that channel to close.
            let taken = {
                let mut guard = self.active.lock().unwrap();
                if let Some(active) = guard.as_mut() { active.capture = None; }
                guard.take()
            };
            if let Some(mut a) = taken {
                let owner = self.owner_window.lock().unwrap().take();
                self.clear_personalization();
                if let Some(target) = a.restore_volume.take() {
                    volume::restore(target);
                }
                // A recogniser that finishes a stopped dictation with no words,
                // over audio that never held a single non-zero sample, was
                // reading a microphone that was never really open. The local
                // route says so from its buffer; this is the same answer.
                if matches!(a.route, Route::Apple { .. })
                    && self.stopping.load(Ordering::SeqCst)
                    && !self.produced.load(Ordering::SeqCst)
                    && !self.heard.load(Ordering::SeqCst)
                {
                    emit(app, owner.as_deref(), "error", None, Some(NO_AUDIO.into()));
                }
                let app = app.clone();
                let _ = app.clone().run_on_main_thread(move || {
                    if let Route::Apple { task, .. } = &a.route {
                        unsafe { task.cancel() };
                    }
                    drop(a);
                    emit(&app, owner.as_deref(), "stopped", None, None);
                });
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::{
            is_no_speech_error, is_silent, permission, restart_decision, settle, AppleSegmentTracker,
            Dictation, RestartDecision, MAX_RESTARTS, MIC_DENIED, NOT_RECOGNISED, NO_SPEECH_CODE, NO_SPEECH_DOMAIN,
            RESTART_INTERVAL, TARGET_RATE,
        };
        use crate::transcription::noise::{NoiseResult, NoiseStatus};
        use std::sync::{Arc, Mutex};
        use std::time::Duration;

        const SECOND: usize = TARGET_RATE as usize;

        #[test]
        fn shutdown_cancels_and_joins_even_without_an_active_capture() {
            use std::sync::atomic::{AtomicBool, Ordering};
            let dictation = Dictation::default();
            let engine = crate::transcription::engine::Engine::default();
            let context = dictation.personalization.lock().unwrap().clone();
            let completed = Arc::new(AtomicBool::new(false));
            let worker_completed = completed.clone();
            // A preceding dictation can still own a model when the next worker
            // starts. Joining the newest worker must drain that chain too.
            let previous = std::thread::spawn(move || {
                while !context.is_cancelled() { std::thread::yield_now(); }
                worker_completed.store(true, Ordering::SeqCst);
            });
            *dictation.local_worker.lock().unwrap() = Some(std::thread::spawn(move || {
                previous.join().unwrap();
            }));
            dictation.shutdown(&engine);
            assert!(completed.load(Ordering::SeqCst));
            assert!(dictation.local_worker.lock().unwrap().is_none());
            assert!(*dictation.shutting_down.lock().unwrap());
            dictation.shutdown(&engine);
        }

        /// A subprocess actually runs ggml's static destructors. Leaking the
        /// app-owned Arcs mirrors Tauri's process exit: shutdown must explicitly
        /// free the model even though the surrounding app state is still alive.
        #[test]
        #[ignore = "requires model weights in TX_DICTATION_MODELS"]
        fn metal_shutdown_exits_cleanly() {
            use crate::transcription::{catalog, context::RunContext, engine::Engine, live::LiveStream};
            const CHILD: &str = "TX_METAL_EXIT_CHILD";
            if let Ok(case) = std::env::var(CHILD) {
                let (mode, code) = case.split_once(':').unwrap();
                let code: i32 = code.parse().unwrap();
                let root = std::path::PathBuf::from(std::env::var("TX_DICTATION_MODELS").unwrap());
                let (spec, path) = catalog::MODELS.iter().find_map(|spec| {
                    let path = root.join(spec.id).join(spec.filename);
                    path.is_file().then_some((spec, path))
                }).expect("a catalog model in TX_DICTATION_MODELS");
                let engine = Arc::new(Engine::default());
                let dictation = Arc::new(Dictation::default());
                let context = RunContext::default();
                *dictation.personalization.lock().unwrap() = context.clone();
                if mode == "idle" {
                    drop(engine.open(spec.id, &path, &context).unwrap());
                } else {
                    let worker_engine = engine.clone();
                    let loading = mode == "loading";
                    let (ready, started) = std::sync::mpsc::channel();
                    *dictation.local_worker.lock().unwrap() = Some(std::thread::spawn(move || {
                        if loading { ready.send(()).unwrap(); }
                        let mut local = worker_engine.open(spec.id, &path, &context).unwrap();
                        let mut stream = if local.streams() { Some(local.stream().unwrap()) } else { None };
                        if let Some(stream) = stream.as_mut() {
                            stream.feed(&vec![0.0; TARGET_RATE as usize / 10]).unwrap();
                        }
                        if !loading { ready.send(()).unwrap(); }
                        while !context.is_cancelled() { std::thread::yield_now(); }
                        drop(stream);
                        drop(local);
                    }));
                    started.recv().unwrap();
                }
                dictation.shutdown(&engine);
                std::mem::forget(dictation);
                std::mem::forget(engine);
                std::process::exit(code);
            }
            for code in [0, tauri::RESTART_EXIT_CODE] {
                for mode in ["idle", "worker", "loading"] {
                    let output = std::process::Command::new(std::env::current_exe().unwrap())
                        .args(["--exact", "dictation::mac::tests::metal_shutdown_exits_cleanly",
                            "--ignored", "--nocapture"])
                        .env(CHILD, format!("{mode}:{code}"))
                        .output().unwrap();
                    assert_eq!(output.status.code(), Some(code & 0xff),
                        "{mode}, exit {code}: {}", String::from_utf8_lossy(&output.stderr));
                }
            }
        }


        struct PermissionGateway {
            microphone: permission::Status,
            speech: permission::Status,
            calls: Mutex<Vec<&'static str>>,
        }

        impl PermissionGateway {
            fn asking() -> Self {
                Self {
                    microphone: permission::Status::Ask,
                    speech: permission::Status::Ask,
                    calls: Mutex::new(Vec::new()),
                }
            }

            fn with_statuses(microphone: permission::Status, speech: permission::Status) -> Self {
                Self { microphone, speech, calls: Mutex::new(Vec::new()) }
            }
        }

        impl permission::Gateway for PermissionGateway {
            fn microphone_status(&self) -> permission::Status {
                self.calls.lock().unwrap().push("microphone_status");
                self.microphone
            }

            fn speech_status(&self) -> permission::Status {
                self.calls.lock().unwrap().push("speech_status");
                self.speech
            }

            fn request_microphone(&self, then: Box<dyn Fn(bool) + Send + 'static>) {
                self.calls.lock().unwrap().push("request_microphone");
                then(true);
            }

            fn request_speech(&self, then: Box<dyn Fn(bool) + Send + 'static>) {
                self.calls.lock().unwrap().push("request_speech");
                then(true);
            }
        }

        #[test]
        fn permission_gateway_flows_and_denied_messages() {
            // Creating dictation does not consult the permission gateway.
            let gateway = Arc::new(PermissionGateway::asking());
            let _dictation = Dictation::with_permissions(gateway.clone());
            assert!(gateway.calls.lock().unwrap().is_empty());

            // Apple dictation requests both undecided permissions.
            let gateway = Arc::new(PermissionGateway::asking());
            let result = Arc::new(Mutex::new(None));
            let reported = result.clone();
            let start = permission::begin(gateway.clone(), true, move |outcome| {
                *reported.lock().unwrap() = Some(outcome);
            });
            assert!(matches!(start, permission::Start::Pending));
            assert_eq!(
                gateway.calls.lock().unwrap().as_slice(),
                ["microphone_status", "speech_status", "request_microphone", "request_speech"]
            );
            assert_eq!(*result.lock().unwrap(), Some(Ok(())));

            // Local dictation never consults speech permission.
            let gateway = Arc::new(PermissionGateway::asking());
            let start = permission::begin(gateway.clone(), false, |_| {});
            assert!(matches!(start, permission::Start::Pending));
            assert_eq!(gateway.calls.lock().unwrap().as_slice(), ["microphone_status", "request_microphone"]);

            // The frontend titles the row and puts the reader's own shortcut in place of this phrase.
            assert_eq!(
                MIC_DENIED,
                "Dictation needs it. Turn TerminalX on in System Settings › Privacy & Security › Microphone, then press the dictation shortcut again."
            );
            assert!(MIC_DENIED.contains("the dictation shortcut"));

            // Either denied permission stops Apple dictation before a request.
            for (microphone, speech, expected) in [
                (permission::Status::Denied, permission::Status::Ask, permission::Kind::Microphone),
                (permission::Status::Granted, permission::Status::Denied, permission::Kind::SpeechRecognition),
            ] {
                let gateway = Arc::new(PermissionGateway::with_statuses(microphone, speech));
                let start = permission::begin(gateway.clone(), true, |_| panic!("a denied permission cannot complete successfully"));
                match start {
                    permission::Start::Denied(kind) => assert_eq!(kind, expected),
                    _ => panic!("a denied permission must stop before prompting"),
                }
                assert!(!gateway.calls.lock().unwrap().iter().any(|call| call.starts_with("request_")));
            }
        }

        /// What reaches the composer once a local dictation's words are in,
        /// as JSON, since that is the contract `dictationText.ts` reads.
        fn settled(raw: &str, noise: NoiseStatus, process: impl FnOnce(&str) -> String) -> serde_json::Value {
            serde_json::to_value(settle(raw, &NoiseResult::new(noise), process)).unwrap()
        }

        #[test]
        fn local_settlement_formats_output_noise_and_empty_speech() {
            assert_eq!(
                settled("fix the build", NoiseStatus::Disabled, |raw| format!("{raw}.")),
                serde_json::json!({ "kind": "final", "text": "fix the build.", "raw": "fix the build", "segment": 0 })
            );
            let noise = NoiseResult::new(NoiseStatus::NoSpeech);
            assert_eq!(
                settled("Thank you.", NoiseStatus::NoSpeech, |raw| noise.apply(raw.to_string())),
                serde_json::json!({ "kind": "final", "text": "", "raw": "Thank you.", "segment": 0 })
            );
            for noise in [NoiseStatus::Disabled, NoiseStatus::Speech, NoiseStatus::Unavailable] {
                assert_eq!(
                    settled(" ", noise, |raw| raw.to_string()),
                    serde_json::json!({ "kind": "error", "message": NOT_RECOGNISED })
                );
            }
            assert_eq!(
                settled("", NoiseStatus::NoSpeech, |_| String::new()),
                serde_json::json!({ "kind": "final", "text": "", "raw": "", "segment": 0 })
            );
        }

        #[test]
        fn silence_detection_thresholds() {
            assert!(is_silent(&vec![0.0; SECOND]));
            assert!(is_silent(&[]));
            assert!(is_silent(&vec![0.8; SECOND / 4 - 1]));
            let mut samples = vec![0.0f32; SECOND];
            samples[SECOND / 2] = -0.0001;
            assert!(!is_silent(&samples));
            assert!(!is_silent(&vec![0.2; SECOND / 4]));
        }

        /// What the on-device recogniser hands back: every partial has
        /// placeholder timestamps; the settled form of an utterance follows
        /// with real ones.
        const PLACEHOLDER: Option<(f64, f64)> = Some((0.0, 0.0));

        #[test]
        fn apple_segment_tracker_utterance_and_restart_boundaries() {
            // Placeholder partials share one utterance; a settled result closes it.
            let mut segments = AppleSegmentTracker::default();
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(0));
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(0));
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(0));
            assert_eq!(segments.observe(Some((0.0, 1.26)), false), Some(0));
            // Speech after a settled utterance starts a new one.
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(1));
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(1));
            assert_eq!(segments.observe(Some((3.12, 4.23)), false), Some(1));

            // Burst of utterances told apart without timing.
            let mut segments = AppleSegmentTracker::default();
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(0));
            assert_eq!(segments.observe(Some((0.0, 6.72)), false), Some(0));
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(1));
            assert_eq!(segments.observe(Some((7.14, 8.25)), false), Some(1));
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(2));

            // Settled utterance corrected again keeps its identity, even while the next is open.
            let mut segments = AppleSegmentTracker::default();
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(0));
            assert_eq!(segments.observe(Some((0.20, 1.40)), false), Some(0));
            assert_eq!(segments.observe(Some((0.18, 1.45)), false), Some(0));

            let mut segments = AppleSegmentTracker::default();
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(0));
            assert_eq!(segments.observe(Some((0.0, 1.26)), false), Some(0));
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(1));
            assert_eq!(segments.observe(Some((0.0, 1.30)), false), Some(0));
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(1));
            assert_eq!(segments.observe(Some((3.12, 4.23)), false), Some(1));
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(2));

            // Settled result after the previous range is a new utterance.
            let mut segments = AppleSegmentTracker::default();
            assert_eq!(segments.observe(Some((0.20, 1.40)), false), Some(0));
            assert_eq!(segments.observe(Some((2.95, 3.60)), false), Some(1));

            // Final and empty-final results close the open utterance.
            let mut segments = AppleSegmentTracker::default();
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(0));
            assert_eq!(segments.observe(PLACEHOLDER, true), Some(0));
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(1));

            let mut segments = AppleSegmentTracker::default();
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(0));
            assert_eq!(segments.observe(None, true), None);
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(1));

            // Restarted request continues segment numbering across reset timestamps.
            let mut segments = AppleSegmentTracker::default();
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(0));
            assert_eq!(segments.observe(Some((4.20, 5.10)), false), Some(0));
            segments.restart_request();
            assert_eq!(segments.observe(PLACEHOLDER, false), Some(1));
            assert_eq!(segments.observe(Some((0.10, 0.80)), false), Some(1));
        }

        #[test]
        fn restart_decision_and_no_speech_rules() {
            assert_eq!(restart_decision(true, false, true, true, 0, RESTART_INTERVAL), RestartDecision::Restart);
            assert_eq!(restart_decision(false, false, true, true, 0, RESTART_INTERVAL), RestartDecision::Ignore);
            assert_eq!(restart_decision(true, true, true, true, 0, RESTART_INTERVAL), RestartDecision::Finish);
            assert_eq!(restart_decision(true, false, false, true, 0, RESTART_INTERVAL), RestartDecision::Ignore);
            assert_eq!(restart_decision(true, false, true, false, 0, RESTART_INTERVAL), RestartDecision::Ignore);
            assert_eq!(
                restart_decision(true, false, true, true, 1, RESTART_INTERVAL - Duration::from_millis(1)),
                RestartDecision::Fail
            );
            for completed in 0..MAX_RESTARTS {
                assert_eq!(restart_decision(true, false, true, true, completed, RESTART_INTERVAL), RestartDecision::Restart);
            }
            assert_eq!(restart_decision(true, false, true, true, MAX_RESTARTS, RESTART_INTERVAL), RestartDecision::Fail);

            assert!(is_no_speech_error(NO_SPEECH_DOMAIN, NO_SPEECH_CODE));
            assert!(!is_no_speech_error("NSURLErrorDomain", NO_SPEECH_CODE));
            assert!(!is_no_speech_error(NO_SPEECH_DOMAIN, 1));
        }

        #[test]
        fn pending_start_cancellation_prevents_delayed_capture() {
            use std::sync::atomic::Ordering;
            let dictation = Dictation::default();
            let start_gen = dictation.generation.fetch_add(1, Ordering::SeqCst) + 1;
            dictation.pending_start.store(true, Ordering::SeqCst);
            dictation.stopping.store(false, Ordering::SeqCst);
            assert!(!dictation.is_start_cancelled(start_gen));

            // Stopping while a permission prompt or main-thread hop is still pending marks it cancelled.
            dictation.stopping.store(true, Ordering::SeqCst);
            assert!(dictation.is_start_cancelled(start_gen));

            // A newer start generation also invalidates an older callback even after stopping resets.
            dictation.stopping.store(false, Ordering::SeqCst);
            dictation.generation.fetch_add(1, Ordering::SeqCst);
            assert!(dictation.is_start_cancelled(start_gen));
        }

        fn write_test_bundle(dir: &std::path::Path, entries: &[(&str, &str)]) -> std::path::PathBuf {
            let bundle = dir.join("TerminalX.app");
            let contents = bundle.join("Contents");
            std::fs::create_dir_all(&contents).unwrap();
            let mut body = String::from(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
                 <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
                 <plist version=\"1.0\"><dict>\n",
            );
            for (k, v) in entries {
                body.push_str(&format!("  <key>{k}</key><string>{v}</string>\n"));
            }
            body.push_str("</dict></plist>\n");
            std::fs::write(contents.join("Info.plist"), body).unwrap();
            bundle
        }

        #[test]
        fn tcc_guard_blocks_unbundled_bare_binary_even_with_embedded_plist_keys() {
            use super::{check_macos_tcc_readiness, verify_tcc_readiness, TccPreflightError};

            let dir = tempfile::tempdir().unwrap();
            let bare_debug_dir = dir.path().join("target").join("debug");
            std::fs::create_dir_all(&bare_debug_dir).unwrap();

            // Even when NSBundle.mainBundle reports usage keys from Mach-O
            // __TEXT,__info_plist, bare binaries must be refused for both
            // Apple Speech and local (Whisper) dictation to prevent TCC SIGABRT.
            let apple_err = verify_tcc_readiness(&bare_debug_dir, true, |_| true, true).unwrap_err();
            assert_eq!(apple_err, TccPreflightError::UnbundledBinary { model_is_apple: true });
            assert!(apple_err.user_message().contains(".app bundle"));
            assert!(apple_err.user_message().contains("Whisper"));

            let local_err = verify_tcc_readiness(&bare_debug_dir, true, |_| true, false).unwrap_err();
            assert_eq!(local_err, TccPreflightError::UnbundledBinary { model_is_apple: false });
            assert!(local_err.user_message().contains(".app bundle"));

            // A `.app` folder without Contents/Info.plist or without a bundle identifier is also rejected.
            let empty_app = dir.path().join("Broken.app");
            std::fs::create_dir_all(&empty_app).unwrap();
            assert_eq!(
                verify_tcc_readiness(&empty_app, true, |_| true, true),
                Err(TccPreflightError::UnbundledBinary { model_is_apple: true })
            );

            // The cargo test runner itself is an unbundled bare binary.
            assert_eq!(
                check_macos_tcc_readiness(true),
                Err(TccPreflightError::UnbundledBinary { model_is_apple: true })
            );
            assert_eq!(
                check_macos_tcc_readiness(false),
                Err(TccPreflightError::UnbundledBinary { model_is_apple: false })
            );
        }

        #[test]
        fn tcc_guard_validates_on_disk_app_bundle_info_plist_keys() {
            use super::{verify_tcc_readiness, TccPreflightError, MIC_USAGE_KEY, SPEECH_USAGE_KEY};

            let dir = tempfile::tempdir().unwrap();
            let full_bundle = write_test_bundle(
                dir.path(),
                &[
                    (MIC_USAGE_KEY, "TerminalX listens while you dictate."),
                    (SPEECH_USAGE_KEY, "TerminalX turns dictation into text."),
                ],
            );
            assert_eq!(verify_tcc_readiness(&full_bundle, true, |_| true, true), Ok(()));
            assert_eq!(verify_tcc_readiness(&full_bundle, true, |_| true, false), Ok(()));

            // Missing bundle identifier on an otherwise complete `.app` is rejected.
            assert_eq!(
                verify_tcc_readiness(&full_bundle, false, |_| true, true),
                Err(TccPreflightError::UnbundledBinary { model_is_apple: true })
            );

            // Missing in-memory key is caught even when on-disk plist has it.
            assert_eq!(
                verify_tcc_readiness(&full_bundle, true, |k| k != SPEECH_USAGE_KEY, true),
                Err(TccPreflightError::MissingUsageKey { key: SPEECH_USAGE_KEY })
            );

            // On-disk plist with only NSMicrophoneUsageDescription allows local models but rejects Apple Speech.
            let mic_only_dir = tempfile::tempdir().unwrap();
            let mic_only_bundle = write_test_bundle(
                mic_only_dir.path(),
                &[(MIC_USAGE_KEY, "TerminalX listens while you dictate.")],
            );
            assert_eq!(verify_tcc_readiness(&mic_only_bundle, true, |_| true, false), Ok(()));
            let missing_speech = verify_tcc_readiness(&mic_only_bundle, true, |_| true, true).unwrap_err();
            assert_eq!(missing_speech, TccPreflightError::MissingUsageKey { key: SPEECH_USAGE_KEY });
            assert!(missing_speech.user_message().contains(SPEECH_USAGE_KEY));

            // Blank whitespace usage strings are rejected.
            let blank_dir = tempfile::tempdir().unwrap();
            let blank_bundle = write_test_bundle(
                blank_dir.path(),
                &[(MIC_USAGE_KEY, "   "), (SPEECH_USAGE_KEY, "Valid")],
            );
            assert_eq!(
                verify_tcc_readiness(&blank_bundle, true, |_| true, false),
                Err(TccPreflightError::MissingUsageKey { key: MIC_USAGE_KEY })
            );
        }

        #[test]
        fn multi_window_event_isolation_and_conflict_guard() {
            use super::{Dictation, DictationEvent, OTHER_WINDOW_ACTIVE_ERROR};

            let scoped = DictationEvent {
                kind: "partial",
                text: Some("hello".into()),
                raw: None,
                message: None,
                settings: None,
                segment: Some(0),
                live: None,
                window: Some("floating".into()),
            };
            let json = serde_json::to_value(&scoped).unwrap();
            assert_eq!(json["window"], "floating");

            let unscoped = DictationEvent { window: None, ..scoped };
            assert!(serde_json::to_value(&unscoped).unwrap().get("window").is_none());

            let dictation = Dictation::default();
            *dictation.owner_window.lock().unwrap() = Some("main".into());
            assert_eq!(dictation.owner_window().as_deref(), Some("main"));
            assert_eq!(dictation.check_window_conflict(Some("main")), Ok(()));
            assert_eq!(
                dictation.check_window_conflict(Some("floating")),
                Err(OTHER_WINDOW_ACTIVE_ERROR.into())
            );
            assert_eq!(dictation.check_window_conflict(None), Ok(()));

            let engine = crate::transcription::engine::Engine::default();
            dictation.shutdown(&engine);
            assert_eq!(dictation.owner_window(), None);
            assert_eq!(dictation.check_window_conflict(Some("floating")), Ok(()));
        }

        #[test]
        fn floating_capability_allows_microphone_and_speech_privacy_settings() {
            let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
            let raw = std::fs::read_to_string(manifest_dir.join("capabilities/floating.json")).unwrap();
            assert!(raw.contains("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"));
            assert!(raw.contains("x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition"));
        }
    }
}

#[cfg(target_os = "macos")]
pub use mac::Dictation;

#[cfg(not(target_os = "macos"))]
#[derive(Default)]
pub struct Dictation {
    _unused: Mutex<()>,
}

#[cfg(not(target_os = "macos"))]
impl Dictation {
    pub fn shutdown(&self, engine: &crate::transcription::engine::Engine) {
        engine.unload();
        engine.noise.unload();
    }
    pub fn available() -> bool {
        false
    }
    pub fn is_active(&self) -> bool {
        false
    }
    pub fn start(self: &std::sync::Arc<Self>, app: AppHandle, _t: std::sync::Arc<crate::transcription::Transcription>, context: crate::transcription::context::RunContext) -> Result<(), String> {
        emit(&app, context.window.as_deref(), "error", None, Some("Dictation is only available on macOS.".into()));
        Err("Dictation is only available on macOS.".into())
    }
    pub fn stop(self: &std::sync::Arc<Self>, _app: AppHandle) -> Result<(), String> {
        Ok(())
    }
}
