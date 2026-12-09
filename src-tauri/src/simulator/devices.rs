//! Native iOS Simulator (`xcrun simctl`) and Android Emulator (`adb` + `emulator`)
//! discovery, lifecycle, actions, screenshot capture, and input injection.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::{Platform, SimulatorDevice, SimulatorError, SimulatorPlatformStatus, SimulatorResult};

/// Cached Android physical display sizes (`serial -> (width, height)`).
fn screen_size_cache() -> &'static Mutex<HashMap<String, (u32, u32)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (u32, u32)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Clone)]
pub struct AndroidSdkPaths {
    pub root: Option<PathBuf>,
    pub adb: Option<PathBuf>,
    pub emulator: Option<PathBuf>,
}

fn is_executable_file(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.is_file() && path.metadata().map(|m| m.permissions().mode() & 0o111 != 0).unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

pub fn discover_android_sdk() -> AndroidSdkPaths {
    let adb_name = if cfg!(windows) { "adb.exe" } else { "adb" };
    let emu_name = if cfg!(windows) { "emulator.exe" } else { "emulator" };

    let mut roots: Vec<PathBuf> = Vec::new();
    for env_key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Some(val) = std::env::var_os(env_key).filter(|v| !v.is_empty()) {
            roots.push(PathBuf::from(val));
        }
    }
    if let Some(home) = dirs::home_dir() {
        roots.push(home.join("Library/Android/sdk"));
        roots.push(home.join("Android/Sdk"));
        roots.push(home.join("AppData/Local/Android/Sdk"));
    }

    let mut chosen_root: Option<PathBuf> = None;
    let mut adb: Option<PathBuf> = None;
    let mut emulator: Option<PathBuf> = None;

    for root in roots {
        let cand_adb = root.join("platform-tools").join(adb_name);
        let cand_emu = root.join("emulator").join(emu_name);
        let has_adb = is_executable_file(&cand_adb);
        let has_emu = is_executable_file(&cand_emu);
        if has_adb || has_emu {
            chosen_root = Some(root);
            if has_adb {
                adb = Some(cand_adb);
            }
            if has_emu {
                emulator = Some(cand_emu);
            }
            break;
        }
    }

    if adb.is_none() {
        adb = crate::binpath::resolve("adb");
    }
    if emulator.is_none() {
        emulator = crate::binpath::resolve("emulator");
    }

    AndroidSdkPaths {
        root: chosen_root,
        adb,
        emulator,
    }
}

pub fn ios_platform_status() -> SimulatorPlatformStatus {
    if !cfg!(target_os = "macos") {
        return SimulatorPlatformStatus {
            platform: Platform::Ios,
            available: false,
            reason: Some("iOS Simulators require macOS with Xcode.".into()),
            tool_path: None,
            input_driver: "unavailable".into(),
        };
    }
    let xcrun = crate::binpath::resolve("xcrun").or_else(|| {
        let p = PathBuf::from("/usr/bin/xcrun");
        p.exists().then_some(p)
    });
    let Some(xcrun_path) = xcrun else {
        return SimulatorPlatformStatus {
            platform: Platform::Ios,
            available: false,
            reason: Some("Xcode command line tools (xcrun) were not found.".into()),
            tool_path: None,
            input_driver: "unavailable".into(),
        };
    };
    let input_driver = if super::ios_native::is_available() {
        "native-hid"
    } else if crate::binpath::resolve("axe").is_some() {
        "axe"
    } else if crate::binpath::resolve("idb").is_some() && crate::binpath::resolve("idb_companion").is_some() {
        "idb"
    } else {
        "macos-simulator"
    };
    SimulatorPlatformStatus {
        platform: Platform::Ios,
        available: true,
        reason: None,
        tool_path: Some(xcrun_path.to_string_lossy().into_owned()),
        input_driver: input_driver.into(),
    }
}

pub fn android_platform_status() -> SimulatorPlatformStatus {
    let sdk = discover_android_sdk();
    let Some(adb) = sdk.adb else {
        return SimulatorPlatformStatus {
            platform: Platform::Android,
            available: false,
            reason: Some(
                "Android SDK Platform-Tools (adb) were not found. Install Android Studio or set ANDROID_HOME."
                    .into(),
            ),
            tool_path: None,
            input_driver: "unavailable".into(),
        };
    };
    SimulatorPlatformStatus {
        platform: Platform::Android,
        available: true,
        reason: if sdk.emulator.is_none() {
            Some("Android Emulator binary not found; physical USB/wireless adb devices remain supported.".into())
        } else {
            None
        },
        tool_path: Some(adb.to_string_lossy().into_owned()),
        input_driver: "adb".into(),
    }
}

fn run_cmd(program: &Path, args: &[&str], timeout: Duration) -> SimulatorResult<(i32, Vec<u8>, String)> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| SimulatorError::new("simulator_exec_failed", format!("Failed to run {}: {e}", program.display())))?;

    // Drain stdout and stderr concurrently so large outputs (e.g. multi-megabyte
    // PNG frames from `adb exec-out screencap -p`) never fill the OS pipe buffer
    // and deadlock while we wait for the child to exit.
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let stdout_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    return Err(SimulatorError::new(
                        "simulator_timeout",
                        format!("{} timed out after {}s.", program.display(), timeout.as_secs()),
                    ));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                return Err(SimulatorError::new("simulator_exec_failed", format!("Wait error: {e}")));
            }
        }
    };

    let stdout = stdout_thread.join().unwrap_or_default();
    let stderr_bytes = stderr_thread.join().unwrap_or_default();
    let code = status.code().unwrap_or(-1);
    let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
    Ok((code, stdout, stderr))
}

fn xcrun_path() -> SimulatorResult<PathBuf> {
    if !cfg!(target_os = "macos") {
        return Err(SimulatorError::new("simulator_unavailable", "iOS Simulators require macOS."));
    }
    crate::binpath::resolve("xcrun")
        .or_else(|| {
            let p = PathBuf::from("/usr/bin/xcrun");
            p.exists().then_some(p)
        })
        .ok_or_else(|| SimulatorError::new("simulator_unavailable", "Xcode command line tools (xcrun) not found."))
}

fn adb_path() -> SimulatorResult<PathBuf> {
    discover_android_sdk().adb.ok_or_else(|| {
        SimulatorError::new(
            "simulator_unavailable",
            "Android Platform-Tools (adb) not found. Set ANDROID_HOME or install Android SDK.",
        )
    })
}

fn emulator_path() -> SimulatorResult<PathBuf> {
    discover_android_sdk().emulator.ok_or_else(|| {
        SimulatorError::new(
            "simulator_unavailable",
            "Android Emulator binary not found under ANDROID_HOME/emulator.",
        )
    })
}

/// Parse runtime identifier like `com.apple.CoreSimulator.SimRuntime.iOS-26-5` -> `iOS 26.5`.
fn parse_ios_runtime(runtime_key: &str) -> Option<String> {
    let tail = runtime_key.rsplit('.').next()?;
    let rest = tail.strip_prefix("iOS-")?;
    let version = rest.replace('-', ".");
    Some(format!("iOS {version}"))
}

fn list_ios_devices() -> Vec<SimulatorDevice> {
    let Ok(xcrun) = xcrun_path() else {
        return Vec::new();
    };
    let Ok((0, stdout, _)) = run_cmd(&xcrun, &["simctl", "list", "devices", "available", "-j"], Duration::from_secs(10)) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_slice::<Value>(&stdout) else {
        return Vec::new();
    };
    let Some(map) = parsed.get("devices").and_then(Value::as_object) else {
        return Vec::new();
    };

    let mut devices = Vec::new();
    for (runtime_key, list) in map {
        let Some(os_version) = parse_ios_runtime(runtime_key) else {
            continue;
        };
        let Some(arr) = list.as_array() else {
            continue;
        };
        for item in arr {
            if item.get("isAvailable").and_then(Value::as_bool) == Some(false) {
                continue;
            }
            let Some(udid) = item.get("udid").and_then(Value::as_str) else {
                continue;
            };
            let name = item.get("name").and_then(Value::as_str).unwrap_or("iPhone").to_string();
            let raw_state = item.get("state").and_then(Value::as_str).unwrap_or("Shutdown");
            let booted = raw_state.eq_ignore_ascii_case("booted");
            let device_type = item
                .get("deviceTypeIdentifier")
                .and_then(Value::as_str)
                .map(|s| s.rsplit('.').next().unwrap_or(s).replace('-', " "));
            devices.push(SimulatorDevice {
                id: udid.to_string(),
                platform: Platform::Ios,
                name,
                os_version: os_version.clone(),
                state: if booted { "booted".into() } else { "shutdown".into() },
                booted,
                physical: false,
                avd_name: None,
                adb_serial: None,
                device_type,
            });
        }
    }
    devices
}

/// Discover AVD names via `emulator -list-avds` plus `~/.android/avd/*.ini` fallback
/// (never relies on `avdmanager`, which is frequently absent when cmdline-tools aren't installed).
fn list_android_avd_names() -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    if let Ok(emu) = emulator_path() {
        if let Ok((0, stdout, _)) = run_cmd(&emu, &["-list-avds"], Duration::from_secs(6)) {
            for line in String::from_utf8_lossy(&stdout).lines() {
                let trimmed = line.trim();
                if !trimmed.is_empty() && !trimmed.starts_with("INFO") && !trimmed.starts_with("WARNING") && seen.insert(trimmed.to_string()) {
                    names.push(trimmed.to_string());
                }
            }
        }
    }

    if let Some(home) = dirs::home_dir() {
        let avd_dir = home.join(".android/avd");
        if let Ok(entries) = std::fs::read_dir(&avd_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) == Some("ini") {
                    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                        if seen.insert(stem.to_string()) {
                            names.push(stem.to_string());
                        }
                    }
                }
            }
        }
    }

    names
}

fn list_android_devices() -> Vec<SimulatorDevice> {
    let sdk = discover_android_sdk();
    let mut devices = Vec::new();
    let mut running_avds: HashSet<String> = HashSet::new();

    if let Some(adb) = sdk.adb.as_ref() {
        if let Ok((0, stdout, _)) = run_cmd(adb, &["devices", "-l"], Duration::from_secs(6)) {
            for line in String::from_utf8_lossy(&stdout).lines().skip(1) {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let mut parts = trimmed.split_whitespace();
                let Some(serial) = parts.next() else { continue };
                let Some(status) = parts.next() else { continue };
                if status != "device" {
                    continue;
                }
                let is_emulator = serial.starts_with("emulator-");
                let mut model_name: Option<String> = None;
                for token in parts {
                    if let Some(m) = token.strip_prefix("model:") {
                        model_name = Some(m.replace('_', " "));
                    }
                }
                let avd_name = if is_emulator {
                    run_cmd(adb, &["-s", serial, "emu", "avd", "name"], Duration::from_secs(3))
                        .ok()
                        .and_then(|(code, out, _)| {
                            if code != 0 {
                                return None;
                            }
                            String::from_utf8_lossy(&out)
                                .lines()
                                .map(str::trim)
                                .find(|l| !l.is_empty() && *l != "OK")
                                .map(String::from)
                        })
                } else {
                    None
                };
                if let Some(avd) = &avd_name {
                    running_avds.insert(avd.clone());
                }
                let android_ver = run_cmd(
                    adb,
                    &["-s", serial, "shell", "getprop", "ro.build.version.release"],
                    Duration::from_secs(3),
                )
                .ok()
                .and_then(|(code, out, _)| {
                    if code != 0 {
                        return None;
                    }
                    let v = String::from_utf8_lossy(&out).trim().to_string();
                    (!v.is_empty()).then(|| format!("Android {v}"))
                })
                .unwrap_or_else(|| "Android".into());

                let display_name = avd_name
                    .clone()
                    .or(model_name)
                    .unwrap_or_else(|| serial.to_string());

                devices.push(SimulatorDevice {
                    id: serial.to_string(),
                    platform: Platform::Android,
                    name: display_name,
                    os_version: android_ver,
                    state: "booted".into(),
                    booted: true,
                    physical: !is_emulator,
                    avd_name,
                    adb_serial: Some(serial.to_string()),
                    device_type: Some(if is_emulator { "Android Emulator".into() } else { "Physical Device".into() }),
                });
            }
        }
    }

    for avd in list_android_avd_names() {
        if running_avds.contains(&avd) {
            continue;
        }
        devices.push(SimulatorDevice {
            id: avd.clone(),
            platform: Platform::Android,
            name: avd.replace('_', " "),
            os_version: "Android Emulator".into(),
            state: "shutdown".into(),
            booted: false,
            physical: false,
            avd_name: Some(avd),
            adb_serial: None,
            device_type: Some("AVD".into()),
        });
    }

    devices
}

/// List all available iOS Simulators and Android Emulators/Devices, booted first.
pub fn list_devices(filter: Option<Platform>) -> Vec<SimulatorDevice> {
    let mut all = Vec::new();
    match filter {
        Some(Platform::Ios) => all.extend(list_ios_devices()),
        Some(Platform::Android) => all.extend(list_android_devices()),
        None => {
            let ios_handle = std::thread::spawn(list_ios_devices);
            let android = list_android_devices();
            let ios = ios_handle.join().unwrap_or_default();
            all.extend(ios);
            all.extend(android);
        }
    }
    all.sort_by(|a, b| {
        b.booted
            .cmp(&a.booted)
            .then_with(|| a.platform.as_str().cmp(b.platform.as_str()))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    all
}

/// Resolve a device selector (exact id, AVD name, adb serial, or case-insensitive name substring).
pub fn resolve_device(selector: Option<&str>, platform: Option<Platform>) -> SimulatorResult<SimulatorDevice> {
    let devices = list_devices(platform);
    if devices.is_empty() {
        return Err(SimulatorError::new(
            "simulator_not_found",
            "No iOS Simulators or Android Emulators were found on this machine.",
        ));
    }
    let Some(sel) = selector.map(str::trim).filter(|s| !s.is_empty()) else {
        // Default to first booted device, else first available device.
        return Ok(devices
            .iter()
            .find(|d| d.booted)
            .cloned()
            .unwrap_or_else(|| devices[0].clone()));
    };
    let lower = sel.to_ascii_lowercase();
    if let Some(exact) = devices.iter().find(|d| {
        d.id.eq_ignore_ascii_case(sel)
            || d.adb_serial.as_deref().is_some_and(|s| s.eq_ignore_ascii_case(sel))
            || d.avd_name.as_deref().is_some_and(|s| s.eq_ignore_ascii_case(sel))
            || d.name.eq_ignore_ascii_case(sel)
    }) {
        return Ok(exact.clone());
    }
    let partial: Vec<&SimulatorDevice> = devices
        .iter()
        .filter(|d| {
            d.name.to_ascii_lowercase().contains(&lower)
                || d.id.to_ascii_lowercase().starts_with(&lower)
                || d.avd_name.as_deref().is_some_and(|a| a.to_ascii_lowercase().contains(&lower))
        })
        .collect();
    if let Some(first) = partial.iter().find(|d| d.booted).or(partial.first()) {
        return Ok((*first).clone());
    }
    Err(SimulatorError::new(
        "simulator_not_found",
        format!("No simulator or emulator matches '{sel}'."),
    ))
}

/// Boot a simulator or emulator (idempotent if already booted).
/// Android emulators boot headless (`-no-window -no-audio -no-boot-anim -gpu auto`) to save CPU/RAM.
pub fn boot_device(platform: Platform, device_id: &str) -> SimulatorResult<SimulatorDevice> {
    match platform {
        Platform::Ios => {
            let xcrun = xcrun_path()?;
            let (code, _, stderr) = run_cmd(&xcrun, &["simctl", "boot", device_id], Duration::from_secs(30))?;
            if code != 0 && !stderr.contains("Unable to boot device in current state: Booted") {
                return Err(SimulatorError::new(
                    "simulator_boot_failed",
                    if stderr.is_empty() { format!("simctl boot exited with {code}") } else { stderr },
                ));
            }
            // Wait up to 35s for bootstatus to report ready.
            let _ = run_cmd(&xcrun, &["simctl", "bootstatus", device_id, "-b"], Duration::from_secs(35));
            resolve_device(Some(device_id), Some(Platform::Ios))
        }
        Platform::Android => {
            let existing = list_android_devices();
            if let Some(running) = existing.iter().find(|d| {
                d.booted
                    && (d.id.eq_ignore_ascii_case(device_id)
                        || d.adb_serial.as_deref().is_some_and(|s| s.eq_ignore_ascii_case(device_id))
                        || d.avd_name.as_deref().is_some_and(|a| a.eq_ignore_ascii_case(device_id)))
            }) {
                return Ok(running.clone());
            }

            let emu = emulator_path()?;
            let adb = adb_path()?;
            let before_serials: HashSet<String> = existing
                .iter()
                .filter_map(|d| d.adb_serial.clone())
                .collect();

            // Headless low-overhead boot: no duplicate Qt window, no audio daemon, no boot animation.
            let mut cmd = Command::new(&emu);
            cmd.args([
                "-avd",
                device_id,
                "-no-window",
                "-no-audio",
                "-no-boot-anim",
                "-no-snapshot-save",
                "-gpu",
                "auto",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
            cmd.spawn().map_err(|e| {
                SimulatorError::new("simulator_boot_failed", format!("Failed to start Android emulator '{device_id}': {e}"))
            })?;

            let deadline = Instant::now() + Duration::from_secs(60);
            while Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(800));
                let now = list_android_devices();
                if let Some(found) = now.into_iter().find(|d| {
                    d.booted
                        && (d.avd_name.as_deref().is_some_and(|a| a.eq_ignore_ascii_case(device_id))
                            || d.adb_serial.as_deref().is_some_and(|s| !before_serials.contains(s)))
                }) {
                    if let Some(serial) = found.adb_serial.as_deref() {
                        let completed = run_cmd(
                            &adb,
                            &["-s", serial, "shell", "getprop", "sys.boot_completed"],
                            Duration::from_secs(3),
                        )
                        .ok()
                        .map(|(_, out, _)| String::from_utf8_lossy(&out).trim() == "1")
                        .unwrap_or(false);
                        if completed {
                            return Ok(found);
                        }
                    }
                }
            }

            // Return the running device even if boot_completed took longer than 60s.
            resolve_device(Some(device_id), Some(Platform::Android))
        }
    }
}

pub fn shutdown_device(platform: Platform, device_id: &str) -> SimulatorResult<()> {
    match platform {
        Platform::Ios => {
            super::ios_native::invalidate(device_id);
            let xcrun = xcrun_path()?;
            let (code, _, stderr) = run_cmd(&xcrun, &["simctl", "shutdown", device_id], Duration::from_secs(20))?;
            if code != 0 && !stderr.contains("current state: Shutdown") {
                return Err(SimulatorError::new(
                    "simulator_shutdown_failed",
                    if stderr.is_empty() { format!("simctl shutdown exited with {code}") } else { stderr },
                ));
            }
            Ok(())
        }
        Platform::Android => {
            let adb = adb_path()?;
            let serial = resolve_android_serial(device_id)?;
            drop_android_shell(&serial);
            let (code, _, stderr) = run_cmd(&adb, &["-s", &serial, "emu", "kill"], Duration::from_secs(15))?;
            if code != 0 {
                return Err(SimulatorError::new(
                    "simulator_shutdown_failed",
                    if stderr.is_empty() { format!("adb emu kill exited with {code}") } else { stderr },
                ));
            }
            screen_size_cache().lock().unwrap_or_else(|e| e.into_inner()).remove(&serial);
            Ok(())
        }
    }
}

pub fn resolve_android_serial(device_id: &str) -> SimulatorResult<String> {
    if device_id.starts_with("emulator-") {
        return Ok(device_id.to_string());
    }
    let devices = list_android_devices();
    if let Some(d) = devices.into_iter().find(|d| {
        d.booted
            && (d.id.eq_ignore_ascii_case(device_id)
                || d.adb_serial.as_deref().is_some_and(|s| s.eq_ignore_ascii_case(device_id))
                || d.avd_name.as_deref().is_some_and(|a| a.eq_ignore_ascii_case(device_id)))
    }) {
        if let Some(serial) = d.adb_serial {
            return Ok(serial);
        }
    }
    Err(SimulatorError::new(
        "simulator_not_booted",
        format!("Android device '{device_id}' is not currently running."),
    ))
}

/// Per-device capture mutexes so concurrent screenshots never contend inside Android SurfaceFlinger or simctl.
fn capture_lock(platform: Platform, device_id: &str) -> std::sync::Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, std::sync::Arc<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(format!("{}:{device_id}", platform.as_str()))
        .or_insert_with(|| std::sync::Arc::new(Mutex::new(())))
        .clone()
}

/// Fast sampled FNV-1a hash over raw RGBA bytes so static Android frames skip GPU JPEG encoding.
fn fnv1a_rgba_sampled(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    let step = if bytes.len() > 1_000_000 { 64 } else { 16 };
    let mut i = 0;
    while i < bytes.len() {
        hash ^= bytes[i] as u64;
        hash = hash.wrapping_mul(0x100000001b3);
        i += step;
    }
    hash ^ (bytes.len() as u64)
}

fn adb_tcp_send(stream: &mut TcpStream, msg: &str) -> std::io::Result<()> {
    let header = format!("{:04x}{msg}", msg.len());
    stream.write_all(header.as_bytes())?;
    let mut status = [0u8; 4];
    stream.read_exact(&mut status)?;
    if &status != b"OKAY" {
        return Err(std::io::Error::other("ADB protocol rejected request"));
    }
    Ok(())
}

/// Read the raw RGBA8888 framebuffer directly from the local ADB daemon (`127.0.0.1:5037`)
/// via the `framebuffer:` service — zero `adb` subprocess forks and zero Android PNG encoding.
fn adb_framebuffer_tcp(serial: &str) -> Option<(u32, u32, Vec<u8>)> {
    let mut stream = TcpStream::connect("127.0.0.1:5037").ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    adb_tcp_send(&mut stream, &format!("host:transport:{serial}")).ok()?;
    adb_tcp_send(&mut stream, "framebuffer:").ok()?;

    let mut head4 = [0u8; 4];
    stream.read_exact(&mut head4).ok()?;
    let version = u32::from_le_bytes(head4);
    let (bpp, size, w, h) = match version {
        2 => {
            // Remaining 48 bytes of 52-byte v2 header:
            // bpp, color_space, size, width, height, red_off, red_len, blue_off, blue_len, green_off, green_len, alpha_off, alpha_len
            let mut rest = [0u8; 48];
            stream.read_exact(&mut rest).ok()?;
            let bpp = u32::from_le_bytes(rest[0..4].try_into().ok()?);
            let size = u32::from_le_bytes(rest[8..12].try_into().ok()?);
            let w = u32::from_le_bytes(rest[12..16].try_into().ok()?);
            let h = u32::from_le_bytes(rest[16..20].try_into().ok()?);
            (bpp, size, w, h)
        }
        1 => {
            let mut rest = [0u8; 44];
            stream.read_exact(&mut rest).ok()?;
            let bpp = u32::from_le_bytes(rest[0..4].try_into().ok()?);
            let size = u32::from_le_bytes(rest[4..8].try_into().ok()?);
            let w = u32::from_le_bytes(rest[8..12].try_into().ok()?);
            let h = u32::from_le_bytes(rest[12..16].try_into().ok()?);
            (bpp, size, w, h)
        }
        _ => return None,
    };
    if bpp != 32 || w == 0 || h == 0 {
        return None;
    }
    let expected = (w as usize).checked_mul(h as usize)?.checked_mul(4)?;
    if (size as usize) < expected || expected > 48 * 1024 * 1024 {
        return None;
    }
    let mut buf = vec![0u8; size as usize];
    stream.read_exact(&mut buf).ok()?;
    buf.truncate(expected);
    Some((w, h, buf))
}

/// High-speed Android live stream frame capture:
/// 1. Reads raw RGBA via direct ADB TCP `framebuffer:` (zero process spawns, zero PNG CPU cost).
/// 2. Compares sampled FNV-1a hash BEFORE encoding -> returns `Ok(None)` in ~0.05ms when static.
/// 3. Downscales & JPEG-encodes on GPU via `ios_native::rgba_to_jpeg` (~2.5ms, ~28 KB vs 1.3 MB PNG).
/// 4. Falls back to `capture_frame` (`adb exec-out screencap -p`) on non-macOS or if TCP fails.
pub type StreamFrameBytes = (&'static str, Vec<u8>, u32, u32);

pub fn capture_android_stream_frame(
    device_id: &str,
    last_raw_hash: &mut Option<u64>,
) -> SimulatorResult<Option<StreamFrameBytes>> {
    let serial = resolve_android_serial(device_id)?;
    let lock = capture_lock(Platform::Android, device_id);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    if let Some((w, h, rgba)) = adb_framebuffer_tcp(&serial) {
        screen_size_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(serial.clone(), (w, h));
        let raw_hash = fnv1a_rgba_sampled(&rgba);
        if *last_raw_hash == Some(raw_hash) {
            return Ok(None);
        }
        if let Some(jpeg) = super::ios_native::rgba_to_jpeg(&rgba, w, h, 540, 0.82) {
            *last_raw_hash = Some(raw_hash);
            return Ok(Some(("image/jpeg", jpeg, w, h)));
        }
    }
    drop(_guard);
    let tmp = std::env::temp_dir().join("terminalx-sim-unused.jpg");
    let frame = capture_frame(Platform::Android, device_id, &tmp)?;
    Ok(Some(frame))
}

struct PersistentAdbShell {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl PersistentAdbShell {
    fn spawn(adb: &Path, serial: &str) -> SimulatorResult<Self> {
        let mut child = Command::new(adb)
            .args(["-s", serial, "shell"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| SimulatorError::new("simulator_exec_failed", format!("Failed to start adb shell: {e}")))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| SimulatorError::new("simulator_exec_failed", "adb shell missing stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| SimulatorError::new("simulator_exec_failed", "adb shell missing stdout"))?;
        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
        })
    }

    fn exec(&mut self, cmd_line: &str) -> std::io::Result<i32> {
        let marker = "__TX_SIM_DONE__:";
        let full = format!("{cmd_line}; echo {marker}$?\n");
        self.stdin.write_all(full.as_bytes())?;
        self.stdin.flush()?;
        let mut line = String::new();
        loop {
            line.clear();
            let n = self.stdout.read_line(&mut line)?;
            if n == 0 {
                return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "adb shell closed"));
            }
            if let Some(rest) = line.trim().strip_prefix(marker) {
                return Ok(rest.trim().parse::<i32>().unwrap_or(0));
            }
        }
    }
}

impl Drop for PersistentAdbShell {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn android_shell_pool() -> &'static Mutex<HashMap<String, PersistentAdbShell>> {
    static POOL: OnceLock<Mutex<HashMap<String, PersistentAdbShell>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn drop_android_shell(serial: &str) {
    android_shell_pool()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(serial);
}

/// Run an Android shell input command over a persistent `adb -s <serial> shell` pipe
/// (~11–18ms per tap/swipe instead of ~250ms per `adb` process spawn).
fn android_shell_fast(serial: &str, cmd_line: &str) -> SimulatorResult<()> {
    let adb = adb_path()?;
    let mut pool = android_shell_pool().lock().unwrap_or_else(|e| e.into_inner());
    for attempt in 0..2 {
        if !pool.contains_key(serial) {
            if let Ok(sh) = PersistentAdbShell::spawn(&adb, serial) {
                pool.insert(serial.to_string(), sh);
            }
        }
        if let Some(sh) = pool.get_mut(serial) {
            match sh.exec(cmd_line) {
                Ok(0) => return Ok(()),
                Ok(code) => {
                    return Err(SimulatorError::new(
                        "simulator_input_failed",
                        format!("Android input exited with code {code}"),
                    ));
                }
                Err(_) if attempt == 0 => {
                    pool.remove(serial);
                    continue;
                }
                Err(_) => {
                    pool.remove(serial);
                    break;
                }
            }
        }
    }
    drop(pool);
    // Fallback to one-shot `adb shell` if persistent pipe failed.
    let (code, _, stderr) = run_cmd(&adb, &["-s", serial, "shell", cmd_line], Duration::from_secs(6))?;
    if code != 0 {
        return Err(SimulatorError::new("simulator_input_failed", stderr));
    }
    Ok(())
}

/// Capture raw image bytes (`mime`, `bytes`, `width`, `height`) for streaming or screenshot saving.
pub fn capture_frame(
    platform: Platform,
    device_id: &str,
    ios_temp_path: &Path,
) -> SimulatorResult<(&'static str, Vec<u8>, u32, u32)> {
    let lock = capture_lock(platform, device_id);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    match platform {
        Platform::Ios => {
            let xcrun = xcrun_path()?;
            let path_str = ios_temp_path.to_string_lossy().into_owned();
            let (code, _, stderr) = run_cmd(
                &xcrun,
                &["simctl", "io", device_id, "screenshot", "--type=jpeg", "--mask=ignored", &path_str],
                Duration::from_secs(8),
            )?;
            if code != 0 {
                return Err(SimulatorError::new(
                    "simulator_capture_failed",
                    if stderr.is_empty() { format!("simctl screenshot failed ({code})") } else { stderr },
                ));
            }
            let bytes = std::fs::read(ios_temp_path).map_err(|e| {
                SimulatorError::new("simulator_capture_failed", format!("Failed to read screenshot: {e}"))
            })?;
            let (w, h) = parse_jpeg_dimensions(&bytes).unwrap_or((390, 844));
            Ok(("image/jpeg", bytes, w, h))
        }
        Platform::Android => {
            let adb = adb_path()?;
            let serial = resolve_android_serial(device_id)?;
            let (code, bytes, stderr) = run_cmd(
                &adb,
                &["-s", &serial, "exec-out", "screencap", "-p"],
                Duration::from_secs(8),
            )?;
            if code != 0 || bytes.len() < 24 {
                return Err(SimulatorError::new(
                    "simulator_capture_failed",
                    if stderr.is_empty() { format!("adb screencap failed ({code})") } else { stderr },
                ));
            }
            let (w, h) = parse_png_dimensions(&bytes).unwrap_or((1080, 2400));
            screen_size_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(serial, (w, h));
            Ok(("image/png", bytes, w, h))
        }
    }
}

/// Capture a screenshot and save it to disk, returning `(saved_path, width, height)`.
pub fn save_screenshot(
    platform: Platform,
    device_id: &str,
    out_path: Option<&Path>,
) -> SimulatorResult<(PathBuf, u32, u32)> {
    let ext = match platform {
        Platform::Ios => "jpg",
        Platform::Android => "png",
    };
    let dest = match out_path {
        Some(p) => p.to_path_buf(),
        None => {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            std::env::temp_dir().join(format!("terminalx-sim-{}-{ts}.{ext}", platform.as_str()))
        }
    };
    if let Some(parent) = dest.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp_ios = std::env::temp_dir().join(format!("terminalx-sim-shot-{}.jpg", sanitize_filename(device_id)));
    let (_mime, bytes, w, h) = capture_frame(platform, device_id, &tmp_ios)?;
    let _ = std::fs::remove_file(&tmp_ios);
    std::fs::write(&dest, &bytes)
        .map_err(|e| SimulatorError::new("simulator_io_error", format!("Failed to write {}: {e}", dest.display())))?;
    Ok((dest, w, h))
}

pub fn android_screen_size(serial: &str) -> (u32, u32) {
    if let Some(&cached) = screen_size_cache().lock().unwrap_or_else(|e| e.into_inner()).get(serial) {
        return cached;
    }
    if let Ok(adb) = adb_path() {
        if let Ok((0, out, _)) = run_cmd(&adb, &["-s", serial, "shell", "wm", "size"], Duration::from_secs(4)) {
            for line in String::from_utf8_lossy(&out).lines().rev() {
                if let Some(dims) = line.split(':').nth(1) {
                    let mut parts = dims.trim().split('x');
                    if let (Some(w), Some(h)) = (
                        parts.next().and_then(|s| s.parse::<u32>().ok()),
                        parts.next().and_then(|s| s.parse::<u32>().ok()),
                    ) {
                        screen_size_cache()
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(serial.to_string(), (w, h));
                        return (w, h);
                    }
                }
            }
        }
    }
    (1080, 2400)
}

/// Convert normalized `0.0..=1.0` or absolute pixel coordinates to target pixels.
fn resolve_coord(val: f64, extent: u32) -> i32 {
    if (0.0..=1.0).contains(&val) {
        ((val * extent as f64).round() as i32).clamp(0, extent as i32)
    } else {
        (val.round() as i32).clamp(0, extent as i32)
    }
}

pub fn tap(platform: Platform, device_id: &str, x: f64, y: f64) -> SimulatorResult<()> {
    match platform {
        Platform::Android => {
            let serial = resolve_android_serial(device_id)?;
            let (w, h) = android_screen_size(&serial);
            let px = resolve_coord(x, w);
            let py = resolve_coord(y, h);
            android_shell_fast(&serial, &format!("input tap {px} {py}"))
        }
        Platform::Ios => ios_tap(device_id, x, y),
    }
}

pub fn swipe(
    platform: Platform,
    device_id: &str,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    duration_ms: u32,
) -> SimulatorResult<()> {
    match platform {
        Platform::Android => {
            let serial = resolve_android_serial(device_id)?;
            let (w, h) = android_screen_size(&serial);
            let sx1 = resolve_coord(x1, w);
            let sy1 = resolve_coord(y1, h);
            let sx2 = resolve_coord(x2, w);
            let sy2 = resolve_coord(y2, h);
            let dur = duration_ms.clamp(50, 3000);
            android_shell_fast(&serial, &format!("input swipe {sx1} {sy1} {sx2} {sy2} {dur}"))
        }
        Platform::Ios => ios_swipe(device_id, x1, y1, x2, y2, duration_ms),
    }
}

pub fn type_text(platform: Platform, device_id: &str, text: &str) -> SimulatorResult<()> {
    if text.is_empty() {
        return Ok(());
    }
    match platform {
        Platform::Android => {
            let serial = resolve_android_serial(device_id)?;
            // `adb shell input text` encodes spaces as `%s` and requires escaping shell metacharacters.
            let mut escaped = String::with_capacity(text.len() * 2);
            for ch in text.chars() {
                match ch {
                    ' ' => escaped.push_str("%s"),
                    '\'' | '"' | '\\' | '(' | ')' | '&' | '|' | ';' | '<' | '>' | '$' | '`' | '*' | '?' | '[' | ']' | '#' | '~' | '!' => {
                        escaped.push('\\');
                        escaped.push(ch);
                    }
                    '\n' => {}
                    c => escaped.push(c),
                }
            }
            android_shell_fast(&serial, &format!("input text {escaped}"))
        }
        Platform::Ios => ios_type_text(device_id, text),
    }
}

pub fn press_button(platform: Platform, device_id: &str, button: &str) -> SimulatorResult<()> {
    let normalized = button.trim().to_ascii_lowercase();
    match platform {
        Platform::Android => {
            let serial = resolve_android_serial(device_id)?;
            let keycode = match normalized.as_str() {
                "home" => "KEYCODE_HOME",
                "back" => "KEYCODE_BACK",
                "recents" | "overview" | "app_switch" => "KEYCODE_APP_SWITCH",
                "lock" | "power" => "KEYCODE_POWER",
                "enter" | "return" => "KEYCODE_ENTER",
                "backspace" | "delete" => "KEYCODE_DEL",
                "volume_up" => "KEYCODE_VOLUME_UP",
                "volume_down" => "KEYCODE_VOLUME_DOWN",
                other => {
                    return Err(SimulatorError::new(
                        "invalid_arguments",
                        format!("Unsupported Android button '{other}'."),
                    ));
                }
            };
            android_shell_fast(&serial, &format!("input keyevent {keycode}"))
        }
        Platform::Ios => ios_press_button(device_id, &normalized),
    }
}

pub fn rotate(platform: Platform, device_id: &str, orientation: Option<&str>) -> SimulatorResult<()> {
    match platform {
        Platform::Android => {
            let adb = adb_path()?;
            let serial = resolve_android_serial(device_id)?;
            let next_rot = match orientation.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
                Some("portrait") => "0",
                Some("landscape" | "landscape_left") => "1",
                Some("portrait_upside_down") => "2",
                Some("landscape_right") => "3",
                _ => {
                    let current = run_cmd(
                        &adb,
                        &["-s", &serial, "shell", "settings", "get", "system", "user_rotation"],
                        Duration::from_secs(4),
                    )
                    .ok()
                    .and_then(|(_, out, _)| String::from_utf8_lossy(&out).trim().parse::<u8>().ok())
                    .unwrap_or(0);
                    match (current + 1) % 4 {
                        0 => "0",
                        1 => "1",
                        2 => "2",
                        _ => "3",
                    }
                }
            };
            let _ = run_cmd(&adb, &["-s", &serial, "shell", "settings", "put", "system", "accelerometer_rotation", "0"], Duration::from_secs(4));
            let (code, _, stderr) = run_cmd(&adb, &["-s", &serial, "shell", "settings", "put", "system", "user_rotation", next_rot], Duration::from_secs(4))?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            screen_size_cache().lock().unwrap_or_else(|e| e.into_inner()).remove(&serial);
            Ok(())
        }
        Platform::Ios => ios_press_button(device_id, "rotate_right"),
    }
}

pub fn open_url(platform: Platform, device_id: &str, url: &str) -> SimulatorResult<()> {
    let url = url.trim();
    if url.is_empty() {
        return Err(SimulatorError::new("invalid_arguments", "url is required."));
    }
    match platform {
        Platform::Ios => {
            let xcrun = xcrun_path()?;
            let (code, _, stderr) = run_cmd(&xcrun, &["simctl", "openurl", device_id, url], Duration::from_secs(12))?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(())
        }
        Platform::Android => {
            let adb = adb_path()?;
            let serial = resolve_android_serial(device_id)?;
            let (code, _, stderr) = run_cmd(
                &adb,
                &["-s", &serial, "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url],
                Duration::from_secs(12),
            )?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(())
        }
    }
}

pub fn install_app(platform: Platform, device_id: &str, app_path: &str) -> SimulatorResult<()> {
    let app_path = app_path.trim();
    if app_path.is_empty() || !Path::new(app_path).exists() {
        return Err(SimulatorError::new("invalid_arguments", format!("App bundle/APK not found at '{app_path}'.")));
    }
    match platform {
        Platform::Ios => {
            let xcrun = xcrun_path()?;
            let (code, _, stderr) = run_cmd(&xcrun, &["simctl", "install", device_id, app_path], Duration::from_secs(60))?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(())
        }
        Platform::Android => {
            let adb = adb_path()?;
            let serial = resolve_android_serial(device_id)?;
            let (code, _, stderr) = run_cmd(&adb, &["-s", &serial, "install", "-r", app_path], Duration::from_secs(60))?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(())
        }
    }
}

pub fn launch_app(platform: Platform, device_id: &str, app_id: &str) -> SimulatorResult<()> {
    let app_id = app_id.trim();
    if app_id.is_empty() {
        return Err(SimulatorError::new("invalid_arguments", "app bundle/package id is required."));
    }
    match platform {
        Platform::Ios => {
            let xcrun = xcrun_path()?;
            let (code, _, stderr) = run_cmd(&xcrun, &["simctl", "launch", device_id, app_id], Duration::from_secs(15))?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(())
        }
        Platform::Android => {
            let adb = adb_path()?;
            let serial = resolve_android_serial(device_id)?;
            let (code, _, stderr) = run_cmd(
                &adb,
                &["-s", &serial, "shell", "monkey", "-p", app_id, "-c", "android.intent.category.LAUNCHER", "1"],
                Duration::from_secs(15),
            )?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(())
        }
    }
}

pub fn terminate_app(platform: Platform, device_id: &str, app_id: &str) -> SimulatorResult<()> {
    let app_id = app_id.trim();
    if app_id.is_empty() {
        return Err(SimulatorError::new("invalid_arguments", "app bundle/package id is required."));
    }
    match platform {
        Platform::Ios => {
            let xcrun = xcrun_path()?;
            let (code, _, stderr) = run_cmd(&xcrun, &["simctl", "terminate", device_id, app_id], Duration::from_secs(12))?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(())
        }
        Platform::Android => {
            let adb = adb_path()?;
            let serial = resolve_android_serial(device_id)?;
            let (code, _, stderr) = run_cmd(&adb, &["-s", &serial, "shell", "am", "force-stop", app_id], Duration::from_secs(12))?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(())
        }
    }
}

pub fn set_appearance(platform: Platform, device_id: &str, mode: &str) -> SimulatorResult<()> {
    let dark = match mode.trim().to_ascii_lowercase().as_str() {
        "dark" => true,
        "light" => false,
        other => {
            return Err(SimulatorError::new(
                "invalid_arguments",
                format!("appearance must be 'dark' or 'light', got '{other}'."),
            ));
        }
    };
    match platform {
        Platform::Ios => {
            let xcrun = xcrun_path()?;
            let val = if dark { "dark" } else { "light" };
            let (code, _, stderr) = run_cmd(&xcrun, &["simctl", "ui", device_id, "appearance", val], Duration::from_secs(8))?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(())
        }
        Platform::Android => {
            let adb = adb_path()?;
            let serial = resolve_android_serial(device_id)?;
            let val = if dark { "yes" } else { "no" };
            let (code, _, stderr) = run_cmd(&adb, &["-s", &serial, "shell", "cmd", "uimode", "night", val], Duration::from_secs(8))?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(())
        }
    }
}

pub fn read_logs(platform: Platform, device_id: &str, lines: usize) -> SimulatorResult<String> {
    let lines = lines.clamp(10, 500);
    match platform {
        Platform::Ios => {
            let xcrun = xcrun_path()?;
            let (_, stdout, _) = run_cmd(
                &xcrun,
                &["simctl", "spawn", device_id, "log", "show", "--last", "30s", "--style", "compact"],
                Duration::from_secs(10),
            )?;
            let text = String::from_utf8_lossy(&stdout);
            let all: Vec<&str> = text.lines().collect();
            let start = all.len().saturating_sub(lines);
            Ok(all[start..].join("\n"))
        }
        Platform::Android => {
            let adb = adb_path()?;
            let serial = resolve_android_serial(device_id)?;
            let count = lines.to_string();
            let (code, stdout, stderr) = run_cmd(&adb, &["-s", &serial, "logcat", "-d", "-t", &count], Duration::from_secs(10))?;
            if code != 0 {
                return Err(SimulatorError::new("simulator_action_failed", stderr));
            }
            Ok(String::from_utf8_lossy(&stdout).into_owned())
        }
    }
}

// ---------------------------------------------------------------------------
// iOS interactive input helpers (axe -> idb -> macOS Simulator fallback)
// ---------------------------------------------------------------------------

fn ios_point_dimensions(device_id: &str) -> (u32, u32) {
    // Logical iOS points (3x/2x scale); `axe` and `idb` operate in points, typically ~390x844..440x956.
    let tmp = std::env::temp_dir().join(format!("terminalx-sim-dim-{}.jpg", sanitize_filename(device_id)));
    let dims = capture_frame(Platform::Ios, device_id, &tmp)
        .map(|(_, _, w, h)| {
            let scale = if w >= 1000 { 3 } else if w >= 700 { 2 } else { 1 };
            (w / scale, h / scale)
        })
        .unwrap_or((393, 852));
    let _ = std::fs::remove_file(&tmp);
    dims
}

fn ios_normalize_pair(device_id: &str, x: f64, y: f64) -> (f64, f64) {
    if (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y) {
        return (x, y);
    }
    let (pw, ph) = ios_point_dimensions(device_id);
    let nx = if (0.0..=1.0).contains(&x) { x } else { (x / pw.max(1) as f64).clamp(0.0, 1.0) };
    let ny = if (0.0..=1.0).contains(&y) { y } else { (y / ph.max(1) as f64).clamp(0.0, 1.0) };
    (nx, ny)
}

fn ios_tap(device_id: &str, x: f64, y: f64) -> SimulatorResult<()> {
    // 1. Native SimulatorKit IndigoHID (<1ms latency, zero Accessibility permissions).
    let (nx, ny) = ios_normalize_pair(device_id, x, y);
    if super::ios_native::tap_ios(device_id, nx, ny) {
        return Ok(());
    }
    if let Some(axe) = crate::binpath::resolve("axe") {
        let (pw, ph) = ios_point_dimensions(device_id);
        let sx = resolve_coord(x, pw).to_string();
        let sy = resolve_coord(y, ph).to_string();
        let (code, _, stderr) = run_cmd(&axe, &["tap", "-x", &sx, "-y", &sy, "--udid", device_id], Duration::from_secs(8))?;
        if code == 0 {
            return Ok(());
        }
        if !stderr.is_empty() {
            return Err(SimulatorError::new("simulator_input_failed", stderr));
        }
    }
    if let (Some(idb), Some(_)) = (crate::binpath::resolve("idb"), crate::binpath::resolve("idb_companion")) {
        let (pw, ph) = ios_point_dimensions(device_id);
        let sx = resolve_coord(x, pw).to_string();
        let sy = resolve_coord(y, ph).to_string();
        let (code, _, _) = run_cmd(&idb, &["ui", "tap", "--udid", device_id, &sx, &sy], Duration::from_secs(8))?;
        if code == 0 {
            return Ok(());
        }
    }
    #[cfg(target_os = "macos")]
    {
        ios_macos_window_tap(device_id, x, y)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(SimulatorError::new("simulator_unavailable", "iOS touch input requires macOS."))
    }
}

fn ios_swipe(device_id: &str, x1: f64, y1: f64, x2: f64, y2: f64, duration_ms: u32) -> SimulatorResult<()> {
    // 1. Native SimulatorKit IndigoHID (<1ms latency, zero Accessibility permissions).
    let (nx1, ny1) = ios_normalize_pair(device_id, x1, y1);
    let (nx2, ny2) = ios_normalize_pair(device_id, x2, y2);
    if super::ios_native::swipe_ios(device_id, nx1, ny1, nx2, ny2, duration_ms) {
        return Ok(());
    }
    if let Some(axe) = crate::binpath::resolve("axe") {
        let (pw, ph) = ios_point_dimensions(device_id);
        let sx1 = resolve_coord(x1, pw).to_string();
        let sy1 = resolve_coord(y1, ph).to_string();
        let sx2 = resolve_coord(x2, pw).to_string();
        let sy2 = resolve_coord(y2, ph).to_string();
        let dur = format!("{:.2}", (duration_ms.clamp(80, 2000) as f64) / 1000.0);
        let (code, _, stderr) = run_cmd(
            &axe,
            &[
                "swipe",
                "--start-x",
                &sx1,
                "--start-y",
                &sy1,
                "--end-x",
                &sx2,
                "--end-y",
                &sy2,
                "--duration",
                &dur,
                "--udid",
                device_id,
            ],
            Duration::from_secs(10),
        )?;
        if code == 0 {
            return Ok(());
        }
        if !stderr.is_empty() {
            return Err(SimulatorError::new("simulator_input_failed", stderr));
        }
    }
    if let (Some(idb), Some(_)) = (crate::binpath::resolve("idb"), crate::binpath::resolve("idb_companion")) {
        let (pw, ph) = ios_point_dimensions(device_id);
        let sx1 = resolve_coord(x1, pw).to_string();
        let sy1 = resolve_coord(y1, ph).to_string();
        let sx2 = resolve_coord(x2, pw).to_string();
        let sy2 = resolve_coord(y2, ph).to_string();
        let (code, _, _) = run_cmd(&idb, &["ui", "swipe", "--udid", device_id, &sx1, &sy1, &sx2, &sy2], Duration::from_secs(10))?;
        if code == 0 {
            return Ok(());
        }
    }
    #[cfg(target_os = "macos")]
    {
        ios_macos_window_swipe(device_id, x1, y1, x2, y2, duration_ms)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(SimulatorError::new("simulator_unavailable", "iOS swipe input requires macOS."))
    }
}

fn ios_type_text(device_id: &str, text: &str) -> SimulatorResult<()> {
    // 1. Native SimulatorKit IndigoHID keyboard injection (instant, zero Accessibility permissions).
    if super::ios_native::type_text_ios(device_id, text) {
        return Ok(());
    }
    if let Some(axe) = crate::binpath::resolve("axe") {
        let (code, _, _) = run_cmd(&axe, &["type", text, "--udid", device_id], Duration::from_secs(8))?;
        if code == 0 {
            return Ok(());
        }
    }
    if let (Some(idb), Some(_)) = (crate::binpath::resolve("idb"), crate::binpath::resolve("idb_companion")) {
        let (code, _, _) = run_cmd(&idb, &["ui", "text", "--udid", device_id, text], Duration::from_secs(8))?;
        if code == 0 {
            return Ok(());
        }
    }
    // Reliable built-in Xcode fallback: copy text into the simulator's pasteboard and paste via Simulator.app.
    let xcrun = xcrun_path()?;
    let mut child = Command::new(&xcrun)
        .args(["simctl", "pbcopy", device_id])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| SimulatorError::new("simulator_input_failed", format!("pbcopy failed: {e}")))?;
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = stdin.write_all(text.as_bytes());
    }
    let _ = child.wait();
    #[cfg(target_os = "macos")]
    {
        let script = r#"tell application "System Events" to tell process "Simulator" to keystroke "v" using command down"#;
        let _ = run_cmd(Path::new("/usr/bin/osascript"), &["-e", script], Duration::from_secs(4));
    }
    Ok(())
}

fn ios_press_button(device_id: &str, button: &str) -> SimulatorResult<()> {
    // 1. Native SimulatorKit IndigoHID hardware button / gesture injection.
    if super::ios_native::button_ios(device_id, button) {
        return Ok(());
    }
    if let Some(axe) = crate::binpath::resolve("axe") {
        let mapped = match button {
            "home" => Some("home"),
            "lock" | "power" => Some("lock"),
            "siri" => Some("siri"),
            _ => None,
        };
        if let Some(btn) = mapped {
            let (code, _, _) = run_cmd(&axe, &["button", btn, "--udid", device_id], Duration::from_secs(6))?;
            if code == 0 {
                return Ok(());
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = ensure_ios_simulator_app(device_id);
        let script = match button {
            "home" => r#"tell application "System Events" to tell process "Simulator" to click menu item "Home" of menu "Device" of menu bar 1"#,
            "lock" | "power" => r#"tell application "System Events" to tell process "Simulator" to click menu item "Lock" of menu "Device" of menu bar 1"#,
            "rotate_left" => r#"tell application "System Events" to tell process "Simulator" to click menu item "Rotate Left" of menu "Device" of menu bar 1"#,
            "rotate_right" | "rotate" => r#"tell application "System Events" to tell process "Simulator" to click menu item "Rotate Right" of menu "Device" of menu bar 1"#,
            "enter" | "return" => r#"tell application "System Events" to tell process "Simulator" to key code 36"#,
            "backspace" | "delete" => r#"tell application "System Events" to tell process "Simulator" to key code 51"#,
            other => {
                return Err(SimulatorError::new("invalid_arguments", format!("Unsupported iOS button '{other}'.")));
            }
        };
        let (code, _, stderr) = run_cmd(Path::new("/usr/bin/osascript"), &["-e", script], Duration::from_secs(5))?;
        if code != 0 {
            return Err(SimulatorError::new(
                "simulator_input_failed",
                if stderr.is_empty() {
                    "Simulator button action failed. Install `axe` (`brew install cameroncooke/axe/axe`) or allow Accessibility for Simulator."
                        .into()
                } else {
                    stderr
                },
            ));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (device_id, button);
        Err(SimulatorError::new("simulator_unavailable", "iOS Simulators require macOS."))
    }
}

#[cfg(target_os = "macos")]
fn ensure_ios_simulator_app(device_id: &str) -> SimulatorResult<()> {
    // Launch Simulator.app in background (-g) only if it is not already running.
    let running = run_cmd(Path::new("/usr/bin/pgrep"), &["-x", "Simulator"], Duration::from_secs(2))
        .map(|(code, _, _)| code == 0)
        .unwrap_or(false);
    if !running {
        let _ = run_cmd(
            Path::new("/usr/bin/open"),
            &["-g", "-a", "Simulator", "--args", "-CurrentDeviceUDID", device_id],
            Duration::from_secs(6),
        );
        std::thread::sleep(Duration::from_millis(600));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn ios_macos_window_bounds(device_id: &str) -> SimulatorResult<(f64, f64, f64, f64)> {
    ensure_ios_simulator_app(device_id)?;
    let device_name = resolve_device(Some(device_id), Some(Platform::Ios))
        .map(|d| d.name)
        .unwrap_or_default();
    let escaped = device_name.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!(
        r#"tell application "System Events"
            tell process "Simulator"
                set targetWin to missing value
                repeat with w in windows
                    if name of w contains "{escaped}" then
                        set targetWin to w
                        exit repeat
                    end if
                end repeat
                if targetWin is missing value and (count of windows) > 0 then
                    set targetWin to window 1
                end if
                if targetWin is missing value then error "No Simulator window open"
                set p to position of targetWin
                set s to size of targetWin
                return (item 1 of p as text) & "," & (item 2 of p as text) & "," & (item 1 of s as text) & "," & (item 2 of s as text)
            end tell
        end tell"#
    );
    let (code, stdout, stderr) = run_cmd(Path::new("/usr/bin/osascript"), &["-e", &script], Duration::from_secs(5))?;
    if code != 0 {
        return Err(SimulatorError::new(
            "simulator_input_failed",
            if stderr.is_empty() {
                "Could not locate Simulator window. Install `axe` for headless iOS touch input, or grant Accessibility permission."
                    .into()
            } else {
                stderr
            },
        ));
    }
    let text = String::from_utf8_lossy(&stdout);
    let nums: Vec<f64> = text.trim().split(',').filter_map(|p| p.trim().parse::<f64>().ok()).collect();
    if nums.len() != 4 {
        return Err(SimulatorError::new("simulator_input_failed", "Unexpected Simulator window geometry."));
    }
    // Trim standard macOS title bar (~28px) from the top of the Simulator window.
    let title_bar = 28.0_f64;
    Ok((nums[0], nums[1] + title_bar, nums[2], (nums[3] - title_bar).max(1.0)))
}

#[cfg(target_os = "macos")]
fn ios_macos_window_tap(device_id: &str, x: f64, y: f64) -> SimulatorResult<()> {
    let (wx, wy, ww, wh) = ios_macos_window_bounds(device_id)?;
    let nx = if (0.0..=1.0).contains(&x) { x } else { 0.5 };
    let ny = if (0.0..=1.0).contains(&y) { y } else { 0.5 };
    let tx = wx + nx * ww;
    let ty = wy + ny * wh;
    post_macos_mouse_click(tx, ty)
}

#[cfg(target_os = "macos")]
fn ios_macos_window_swipe(device_id: &str, x1: f64, y1: f64, x2: f64, y2: f64, duration_ms: u32) -> SimulatorResult<()> {
    let (wx, wy, ww, wh) = ios_macos_window_bounds(device_id)?;
    let sx1 = wx + x1.clamp(0.0, 1.0) * ww;
    let sy1 = wy + y1.clamp(0.0, 1.0) * wh;
    let sx2 = wx + x2.clamp(0.0, 1.0) * ww;
    let sy2 = wy + y2.clamp(0.0, 1.0) * wh;
    post_macos_mouse_drag(sx1, sy1, sx2, sy2, duration_ms)
}

#[cfg(target_os = "macos")]
fn post_macos_mouse_click(x: f64, y: f64) -> SimulatorResult<()> {
    // Use CoreGraphics via swift/python-free FFI already linked by Tauri on macOS.
    let script = format!(
        r#"ObjC.import('CoreGraphics');
const pt = {{x: {x:.1}, y: {y:.1}}};
const down = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft);
const up = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft);
$.CGEventPost($.kCGHIDEventTap, down);
$.CGEventPost($.kCGHIDEventTap, up);"#
    );
    let (code, _, stderr) = run_cmd(Path::new("/usr/bin/osascript"), &["-l", "JavaScript", "-e", &script], Duration::from_secs(5))?;
    if code != 0 {
        return Err(SimulatorError::new("simulator_input_failed", stderr));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn post_macos_mouse_drag(x1: f64, y1: f64, x2: f64, y2: f64, duration_ms: u32) -> SimulatorResult<()> {
    let steps = (duration_ms / 25).clamp(4, 24);
    let sleep_s = (duration_ms as f64 / 1000.0) / (steps as f64);
    let script = format!(
        r#"ObjC.import('CoreGraphics');
ObjC.import('Foundation');
const steps = {steps};
const p0 = {{x: {x1:.1}, y: {y1:.1}}};
const p1 = {{x: {x2:.1}, y: {y2:.1}}};
$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, p0, $.kCGMouseButtonLeft));
for (let i = 1; i <= steps; i++) {{
  $.NSThread.sleepForTimeInterval({sleep_s:.4});
  const t = i / steps;
  const pt = {{x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t}};
  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDragged, pt, $.kCGMouseButtonLeft));
}}
$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, p1, $.kCGMouseButtonLeft));"#
    );
    let (code, _, stderr) = run_cmd(Path::new("/usr/bin/osascript"), &["-l", "JavaScript", "-e", &script], Duration::from_secs(8))?;
    if code != 0 {
        return Err(SimulatorError::new("simulator_input_failed", stderr));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Fast header-only JPEG & PNG dimension parsers (zero image-crate overhead)
// ---------------------------------------------------------------------------

pub fn parse_png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    (w > 0 && h > 0).then_some((w, h))
}

pub fn parse_jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut i = 2;
    while i + 9 < bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if len < 2 || i + len > bytes.len() {
            break;
        }
        if matches!(marker, 0xC0 | 0xC1 | 0xC2 | 0xC3 | 0xC5 | 0xC6 | 0xC7 | 0xC9 | 0xCA | 0xCB) && i + 7 < bytes.len() {
            let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
            let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            return (w > 0 && h > 0).then_some((w, h));
        }
        i += len;
    }
    None
}

pub fn sanitize_filename(raw: &str) -> String {
    raw.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ios_runtime_labels() {
        assert_eq!(
            parse_ios_runtime("com.apple.CoreSimulator.SimRuntime.iOS-26-5"),
            Some("iOS 26.5".into())
        );
        assert_eq!(parse_ios_runtime("com.apple.CoreSimulator.SimRuntime.watchOS-11-0"), None);
    }

    #[test]
    fn parses_png_header_dimensions() {
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&[0, 0, 0, 13, b'I', b'H', b'D', b'R']);
        png.extend_from_slice(&1080u32.to_be_bytes());
        png.extend_from_slice(&2400u32.to_be_bytes());
        assert_eq!(parse_png_dimensions(&png), Some((1080, 2400)));
    }

    #[test]
    fn resolves_normalized_and_pixel_coords() {
        assert_eq!(resolve_coord(0.5, 1080), 540);
        assert_eq!(resolve_coord(0.0, 1080), 0);
        assert_eq!(resolve_coord(1.0, 1080), 1080);
        assert_eq!(resolve_coord(320.0, 1080), 320);
        assert_eq!(resolve_coord(9999.0, 1080), 1080);
    }

    #[cfg(unix)]
    #[test]
    fn run_cmd_drains_large_stdout_without_pipe_deadlock() {
        // Produce 256 KiB (> 64 KiB macOS pipe buffer) and confirm run_cmd finishes fast.
        let (code, stdout, _stderr) = run_cmd(
            Path::new("/bin/dd"),
            &["if=/dev/zero", "bs=1024", "count=256"],
            Duration::from_secs(5),
        )
        .expect("dd should complete without pipe deadlock");
        assert_eq!(code, 0);
        assert_eq!(stdout.len(), 256 * 1024);
    }
}
