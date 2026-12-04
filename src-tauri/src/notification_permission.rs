//! Whether macOS lets TerminalX show its banners and dock badge.
//! tauri-plugin-notification answers "granted" on every desktop whatever the
//! system says, so the app asks UserNotifications itself. The answer is
//! "granted", "denied", "ask" (never decided) or "unknown": not macOS, a
//! build that is not an app bundle, or no answer in time. The frontend shows
//! its "Notifications are off" card for "denied" only.

// Only kept for unit tests verifying the string mapping.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    Granted,
    Denied,
    Ask,
}

#[cfg(test)]
fn answer(status: Option<Status>) -> &'static str {
    match status {
        Some(Status::Granted) => "granted",
        Some(Status::Denied) => "denied",
        Some(Status::Ask) => "ask",
        None => "unknown",
    }
}

/// Blocks for up to two seconds on the system's answer: call it off the main thread.
pub fn permission() -> &'static str {
    crate::notifications_native::current_permission_status().as_str()
}

#[cfg(test)]
mod tests {
    use super::{answer, Status};

    #[test]
    fn only_a_refusal_reads_as_denied() {
        assert_eq!(answer(Some(Status::Denied)), "denied");
        assert_eq!(answer(Some(Status::Granted)), "granted");
        assert_eq!(answer(Some(Status::Ask)), "ask");
        assert_eq!(answer(None), "unknown");
    }

    #[test]
    fn a_test_binary_is_not_an_app_bundle_and_is_never_called_denied() {
        // cargo test runs a bare binary: the guard must answer before UserNotifications is touched.
        assert_eq!(super::permission(), "unknown");
    }
}
