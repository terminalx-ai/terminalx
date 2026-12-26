//! Watching files for changes, and not for being read.
//!
//! On Linux `notify` reports every opening of a watched file as well. A
//! watcher that reads the file at each event then wakes itself, for as long as
//! it runs: one read of the settings kept two processors of a server busy.
//! macOS and Windows say nothing of a read, so it does not show there.

use std::path::Path;

use notify::event::{AccessKind, AccessMode};
use notify::{Config, Event, EventHandler, EventKind, RecommendedWatcher, RecursiveMode, Result, Watcher, WatcherKind};

/// The system's watcher, silent about files that were only opened or read.
/// Every watch in TerminalX is one of these.
pub(crate) struct Changes(RecommendedWatcher);

/// Whether something may have changed. A file closed after writing counts.
fn is_change(event: &Event) -> bool {
    event.need_rescan() || !matches!(event.kind, EventKind::Access(kind) if kind != AccessKind::Close(AccessMode::Write))
}

/// Watch with `handler`, which hears of changes alone.
pub(crate) fn watcher(handler: impl EventHandler) -> Result<Changes> {
    Changes::new(handler, Config::default())
}

impl Watcher for Changes {
    fn new<F: EventHandler>(mut handler: F, config: Config) -> Result<Self> {
        let changes = move |event: Result<Event>| {
            if event.as_ref().map_or(true, is_change) {
                handler.handle_event(event);
            }
        };
        RecommendedWatcher::new(changes, config).map(Self)
    }

    fn watch(&mut self, path: &Path, mode: RecursiveMode) -> Result<()> {
        self.0.watch(path, mode)
    }

    fn unwatch(&mut self, path: &Path) -> Result<()> {
        self.0.unwatch(path)
    }

    fn configure(&mut self, option: Config) -> Result<bool> {
        self.0.configure(option)
    }

    fn kind() -> WatcherKind {
        RecommendedWatcher::kind()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, Flag, ModifyKind, RemoveKind};
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn a_file_that_was_read_has_not_changed() {
        for read in [AccessKind::Any, AccessKind::Read, AccessKind::Open(AccessMode::Any), AccessKind::Close(AccessMode::Read), AccessKind::Other] {
            assert!(!is_change(&Event::new(EventKind::Access(read))), "{read:?}");
        }
        for changed in [EventKind::Any, EventKind::Create(CreateKind::Any), EventKind::Modify(ModifyKind::Any), EventKind::Remove(RemoveKind::Any), EventKind::Other, EventKind::Access(AccessKind::Close(AccessMode::Write))] {
            assert!(is_change(&Event::new(changed)), "{changed:?}");
        }
        assert!(is_change(&Event::new(EventKind::Access(AccessKind::Any)).set_flag(Flag::Rescan)), "events were lost: anything may have changed");
    }

    /// One made past this module would hear of reads again.
    #[test]
    fn every_watch_is_made_here() {
        fn look(dir: &Path, elsewhere: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    look(&path, elsewhere);
                } else if path.extension().is_some_and(|extension| extension == "rs") && !path.ends_with("file_changes.rs") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    if ["recommended_watcher(", "RecommendedWatcher", "new_debouncer("].iter().any(|made| text.contains(made)) {
                        elsewhere.push(path.display().to_string());
                    }
                }
            }
        }
        let mut elsewhere = Vec::new();
        look(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut elsewhere);
        assert!(elsewhere.is_empty(), "use file_changes::watcher or file_changes::Changes: {elsewhere:?}");
    }

    #[test]
    fn a_watch_hears_of_a_change_and_not_of_reads() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        std::fs::write(&file, "one").unwrap();
        let (tx, heard) = mpsc::channel();
        let mut watcher = watcher(tx).unwrap();
        watcher.watch(dir.path(), RecursiveMode::Recursive).unwrap();
        // What was written before the watch began may still arrive (macOS).
        while heard.recv_timeout(Duration::from_millis(500)).is_ok() {}
        for _ in 0..50 {
            std::fs::read(&file).unwrap();
            std::fs::read_dir(dir.path()).unwrap().count();
        }
        let after_reads = heard.recv_timeout(Duration::from_millis(500));
        assert!(after_reads.is_err(), "{after_reads:?}");
        let changed = |how: &str, change: &dyn Fn()| {
            change();
            heard.recv_timeout(Duration::from_secs(10)).unwrap_or_else(|_| panic!("{how} is heard")).unwrap();
            while heard.recv_timeout(Duration::from_millis(500)).is_ok() {}
        };
        changed("a file written in place", &|| std::fs::write(&file, "two").unwrap());
        // As TerminalX and most editors save.
        let new = dir.path().join("new");
        changed("a new file beside it", &|| std::fs::write(&new, "three").unwrap());
        changed("a file replaced by a new one", &|| std::fs::rename(&new, &file).unwrap());
        changed("a file that is gone", &|| std::fs::remove_file(&file).unwrap());
    }
}
