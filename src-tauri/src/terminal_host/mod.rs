//! PRO-613: Rust Terminal Host — `alacritty_terminal` grid emulator,
//! Unix `SCM_RIGHTS` PTY file-descriptor handover, and AES-256-GCM
//! double-buffered encrypted terminal snapshots.
//!
//! All core submodules (`emulator`, `fd_handover`, `snapshots`) compile cleanly
//! in both the full desktop build (`desktop` feature) and the headless
//! `terminalx-serve` workspace build (`--no-default-features`).

pub mod emulator;
pub mod fd_handover;
pub mod snapshots;

#[cfg(feature = "desktop")]
pub mod commands;

#[cfg(test)]
mod pty_wiring_tests;
