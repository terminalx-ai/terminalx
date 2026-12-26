//! PRO-608: 1-Click SSH Cloud VM Auto-Deploy, Remote Auth & Multi-Instance Fleet Federation.
//!
//! All core logic compiles cleanly both in the full desktop build (`desktop` feature)
//! and in the headless `terminalx-serve` workspace build (`--no-default-features`).

pub mod autopair;
pub mod deploy;
pub mod environment_driver;
pub mod exe_dev_driver;
pub mod federation;
pub mod host_key;
pub mod remote_auth;
pub mod server_look;
mod server_install;
pub mod ssh_askpass;
pub mod ssh_config;
pub mod tunnel;

#[cfg(feature = "desktop")]
pub mod commands;
