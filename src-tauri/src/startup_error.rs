//! A start that cannot go on says why, in a window of its own, instead of
//! panicking. A release build on Windows has no console, so a panic there
//! was a window that never opened and nothing to say why.

/// What the person is told: which step failed, why, and what to do.
pub fn message(step: &str, error: &str) -> String {
    format!("TerminalX could not {step}.\n\n{error}\n\nFix what this names, then open TerminalX again. If it keeps happening, include this message in a bug report.")
}

/// Log why the start failed, show it, and leave. `error` is written with `{:#}`,
/// so an `anyhow` error carries its whole chain.
pub fn exit(step: &str, error: impl std::fmt::Display) -> ! {
    let text = message(step, &format!("{error:#}"));
    record(&text, log::log_enabled!(log::Level::Error), &mut std::io::stderr());
    if dialog_possible(|name| std::env::var_os(name)) {
        // A dialog that cannot open must not cost the exit: the message is already on stderr or in the log.
        let shown = text.clone();
        let _ = std::panic::catch_unwind(move || {
            rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Error)
                .set_title("TerminalX could not start")
                .set_description(shown)
                .set_buttons(rfd::MessageButtons::Ok)
                .show();
        });
    }
    std::process::exit(1);
}

/// Put `text` where it can be read without a window: the log, which writes
/// stderr and, once the app has set it up, `desktop.log`; or stderr itself
/// when no logger takes error lines yet (or `RUST_LOG` turned them off).
fn record(text: &str, logged: bool, stderr: &mut impl std::io::Write) {
    if logged {
        log::error!("{text}");
    } else {
        let _ = writeln!(stderr, "{text}");
        let _ = stderr.flush();
    }
}

/// Whether a dialog can open: on Linux only with a display to open it on,
/// since a headless session has neither X11 nor Wayland.
fn dialog_possible(env: impl Fn(&str) -> Option<std::ffi::OsString>) -> bool {
    if cfg!(all(unix, not(target_os = "macos"))) {
        env("DISPLAY").is_some_and(|value| !value.is_empty()) || env("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty())
    } else {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_message_names_the_step_and_why_it_failed() {
        let error = anyhow::anyhow!("owned by another account").context("open the store under TERMINALX_HOME");
        let text = message("open its browser stores", &format!("{error:#}"));
        assert!(text.starts_with("TerminalX could not open its browser stores.\n\n"), "{text}");
        assert!(text.contains("open the store under TERMINALX_HOME: owned by another account"), "the whole chain: {text}");
        assert!(text.contains("open TerminalX again"), "{text}");
    }

    #[test]
    fn without_a_logger_the_message_goes_to_stderr() {
        let mut stderr = Vec::new();
        record("TerminalX could not start its window.", false, &mut stderr);
        assert_eq!(String::from_utf8(stderr).unwrap(), "TerminalX could not start its window.\n");
        let mut quiet = Vec::new();
        record("logged instead", true, &mut quiet);
        assert!(quiet.is_empty(), "the logger writes stderr itself, so it is not said twice");
    }

    #[test]
    fn a_dialog_is_not_tried_on_a_linux_session_without_a_display() {
        let none = |_: &str| None;
        let x11 = |name: &str| (name == "DISPLAY").then(|| std::ffi::OsString::from(":0"));
        let wayland = |name: &str| (name == "WAYLAND_DISPLAY").then(|| std::ffi::OsString::from("wayland-0"));
        assert!(dialog_possible(x11));
        assert!(dialog_possible(wayland));
        assert_eq!(dialog_possible(none), !cfg!(all(unix, not(target_os = "macos"))), "headless Linux has no dialog; other systems always do");
    }
}
