//! Detect installed external editors, IDEs, terminals and Git clients, cache
//! their icons, and open workspaces or files at a specific line (PRO-247).

#[cfg(target_os = "macos")]
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};

#[cfg(target_os = "macos")]
use base64::Engine as _;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AppCategory {
    Editor,
    Ide,
    Terminal,
    Git,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LaunchKind {
    VsCode,
    Zed,
    Sublime,
    Xcode,
    JetBrains,
    Terminal,
    GitGui,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalApp {
    pub id: String,
    pub name: String,
    pub category: AppCategory,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub supports_line: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchPlan {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
}

pub(crate) struct AppSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub category: AppCategory,
    pub kind: LaunchKind,
    pub bundle_ids: &'static [&'static str],
    pub mac_apps: &'static [&'static str],
    pub mac_bundled_clis: &'static [&'static str],
    pub cli_names: &'static [&'static str],
    pub supports_line: bool,
}

pub(crate) const APP_CATALOG: &[AppSpec] = &[
    AppSpec {
        id: "cursor",
        name: "Cursor",
        category: AppCategory::Editor,
        kind: LaunchKind::VsCode,
        bundle_ids: &["com.todesktop.230313mzl4w4u92"],
        mac_apps: &["/Applications/Cursor.app"],
        mac_bundled_clis: &["Contents/Resources/app/bin/cursor"],
        cli_names: &["cursor"],
        supports_line: true,
    },
    AppSpec {
        id: "vscode",
        name: "VS Code",
        category: AppCategory::Editor,
        kind: LaunchKind::VsCode,
        bundle_ids: &["com.microsoft.VSCode"],
        mac_apps: &["/Applications/Visual Studio Code.app"],
        mac_bundled_clis: &["Contents/Resources/app/bin/code"],
        cli_names: &["code"],
        supports_line: true,
    },
    AppSpec {
        id: "vscode-insiders",
        name: "VS Code - Insiders",
        category: AppCategory::Editor,
        kind: LaunchKind::VsCode,
        bundle_ids: &["com.microsoft.VSCodeInsiders"],
        mac_apps: &["/Applications/Visual Studio Code - Insiders.app"],
        mac_bundled_clis: &["Contents/Resources/app/bin/code-insiders"],
        cli_names: &["code-insiders"],
        supports_line: true,
    },
    AppSpec {
        id: "windsurf",
        name: "Windsurf",
        category: AppCategory::Editor,
        kind: LaunchKind::VsCode,
        bundle_ids: &["com.exafunction.windsurf"],
        mac_apps: &["/Applications/Windsurf.app"],
        mac_bundled_clis: &["Contents/Resources/app/bin/windsurf"],
        cli_names: &["windsurf"],
        supports_line: true,
    },
    AppSpec {
        id: "zed",
        name: "Zed",
        category: AppCategory::Editor,
        kind: LaunchKind::Zed,
        bundle_ids: &["dev.zed.Zed"],
        mac_apps: &["/Applications/Zed.app"],
        mac_bundled_clis: &["Contents/MacOS/cli"],
        cli_names: &["zed"],
        supports_line: true,
    },
    AppSpec {
        id: "sublime",
        name: "Sublime Text",
        category: AppCategory::Editor,
        kind: LaunchKind::Sublime,
        bundle_ids: &["com.sublimetext.4", "com.sublimetext.3"],
        mac_apps: &["/Applications/Sublime Text.app"],
        mac_bundled_clis: &["Contents/SharedSupport/bin/subl"],
        cli_names: &["subl"],
        supports_line: true,
    },
    AppSpec {
        id: "xcode",
        name: "Xcode",
        category: AppCategory::Ide,
        kind: LaunchKind::Xcode,
        bundle_ids: &["com.apple.dt.Xcode"],
        mac_apps: &["/Applications/Xcode.app"],
        mac_bundled_clis: &[],
        cli_names: &["xed"],
        supports_line: true,
    },
    AppSpec {
        id: "intellij",
        name: "IntelliJ IDEA",
        category: AppCategory::Ide,
        kind: LaunchKind::JetBrains,
        bundle_ids: &["com.jetbrains.intellij", "com.jetbrains.intellij.ce"],
        mac_apps: &["/Applications/IntelliJ IDEA.app", "/Applications/IntelliJ IDEA CE.app"],
        mac_bundled_clis: &["Contents/MacOS/idea"],
        cli_names: &["idea"],
        supports_line: true,
    },
    AppSpec {
        id: "webstorm",
        name: "WebStorm",
        category: AppCategory::Ide,
        kind: LaunchKind::JetBrains,
        bundle_ids: &["com.jetbrains.WebStorm"],
        mac_apps: &["/Applications/WebStorm.app"],
        mac_bundled_clis: &["Contents/MacOS/webstorm"],
        cli_names: &["webstorm"],
        supports_line: true,
    },
    AppSpec {
        id: "rustrover",
        name: "RustRover",
        category: AppCategory::Ide,
        kind: LaunchKind::JetBrains,
        bundle_ids: &["com.jetbrains.rustrover"],
        mac_apps: &["/Applications/RustRover.app"],
        mac_bundled_clis: &["Contents/MacOS/rustrover"],
        cli_names: &["rustrover"],
        supports_line: true,
    },
    AppSpec {
        id: "pycharm",
        name: "PyCharm",
        category: AppCategory::Ide,
        kind: LaunchKind::JetBrains,
        bundle_ids: &["com.jetbrains.pycharm", "com.jetbrains.pycharm.ce"],
        mac_apps: &["/Applications/PyCharm.app", "/Applications/PyCharm CE.app"],
        mac_bundled_clis: &["Contents/MacOS/pycharm"],
        cli_names: &["pycharm"],
        supports_line: true,
    },
    AppSpec {
        id: "goland",
        name: "GoLand",
        category: AppCategory::Ide,
        kind: LaunchKind::JetBrains,
        bundle_ids: &["com.jetbrains.goland"],
        mac_apps: &["/Applications/GoLand.app"],
        mac_bundled_clis: &["Contents/MacOS/goland"],
        cli_names: &["goland"],
        supports_line: true,
    },
    AppSpec {
        id: "clion",
        name: "CLion",
        category: AppCategory::Ide,
        kind: LaunchKind::JetBrains,
        bundle_ids: &["com.jetbrains.CLion"],
        mac_apps: &["/Applications/CLion.app"],
        mac_bundled_clis: &["Contents/MacOS/clion"],
        cli_names: &["clion"],
        supports_line: true,
    },
    AppSpec {
        id: "android-studio",
        name: "Android Studio",
        category: AppCategory::Ide,
        kind: LaunchKind::JetBrains,
        bundle_ids: &["com.google.android.studio"],
        mac_apps: &["/Applications/Android Studio.app"],
        mac_bundled_clis: &["Contents/MacOS/studio"],
        cli_names: &["studio"],
        supports_line: true,
    },
    AppSpec {
        id: "ghostty",
        name: "Ghostty",
        category: AppCategory::Terminal,
        kind: LaunchKind::Terminal,
        bundle_ids: &["com.mitchellh.ghostty"],
        mac_apps: &["/Applications/Ghostty.app"],
        mac_bundled_clis: &[],
        cli_names: &["ghostty"],
        supports_line: false,
    },
    AppSpec {
        id: "iterm",
        name: "iTerm",
        category: AppCategory::Terminal,
        kind: LaunchKind::Terminal,
        bundle_ids: &["com.googlecode.iterm2"],
        mac_apps: &["/Applications/iTerm.app"],
        mac_bundled_clis: &[],
        cli_names: &[],
        supports_line: false,
    },
    AppSpec {
        id: "warp",
        name: "Warp",
        category: AppCategory::Terminal,
        kind: LaunchKind::Terminal,
        bundle_ids: &["dev.warp.Warp-Stable"],
        mac_apps: &["/Applications/Warp.app"],
        mac_bundled_clis: &[],
        cli_names: &["warp-terminal"],
        supports_line: false,
    },
    AppSpec {
        id: "kitty",
        name: "Kitty",
        category: AppCategory::Terminal,
        kind: LaunchKind::Terminal,
        bundle_ids: &["net.kovidgoyal.kitty"],
        mac_apps: &["/Applications/kitty.app"],
        mac_bundled_clis: &[],
        cli_names: &["kitty"],
        supports_line: false,
    },
    AppSpec {
        id: "alacritty",
        name: "Alacritty",
        category: AppCategory::Terminal,
        kind: LaunchKind::Terminal,
        bundle_ids: &["org.alacritty"],
        mac_apps: &["/Applications/Alacritty.app"],
        mac_bundled_clis: &[],
        cli_names: &["alacritty"],
        supports_line: false,
    },
    AppSpec {
        id: "terminal",
        name: "Terminal",
        category: AppCategory::Terminal,
        kind: LaunchKind::Terminal,
        bundle_ids: &["com.apple.Terminal"],
        mac_apps: &["/System/Applications/Utilities/Terminal.app"],
        mac_bundled_clis: &[],
        cli_names: &["gnome-terminal", "konsole", "x-terminal-emulator", "wt"],
        supports_line: false,
    },
    AppSpec {
        id: "tower",
        name: "Tower",
        category: AppCategory::Git,
        kind: LaunchKind::GitGui,
        bundle_ids: &["com.fournova.Tower3", "com.fournova.Tower2"],
        mac_apps: &["/Applications/Tower.app"],
        mac_bundled_clis: &["Contents/MacOS/gittower"],
        cli_names: &["gittower"],
        supports_line: false,
    },
    AppSpec {
        id: "fork",
        name: "Fork",
        category: AppCategory::Git,
        kind: LaunchKind::GitGui,
        bundle_ids: &["com.DanPristupov.Fork"],
        mac_apps: &["/Applications/Fork.app"],
        mac_bundled_clis: &[],
        cli_names: &["fork"],
        supports_line: false,
    },
    AppSpec {
        id: "gitkraken",
        name: "GitKraken",
        category: AppCategory::Git,
        kind: LaunchKind::GitGui,
        bundle_ids: &["com.axosoft.gitkraken"],
        mac_apps: &["/Applications/GitKraken.app"],
        mac_bundled_clis: &[],
        cli_names: &["gitkraken"],
        supports_line: false,
    },
];

#[derive(Debug, Clone)]
struct DetectedInstall {
    app: ExternalApp,
    app_path: Option<PathBuf>,
    cli_path: Option<PathBuf>,
}

static CACHE: OnceLock<Mutex<Option<Vec<DetectedInstall>>>> = OnceLock::new();
#[cfg(target_os = "macos")]
static ICON_CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();

fn cache_slot() -> &'static Mutex<Option<Vec<DetectedInstall>>> {
    CACHE.get_or_init(|| Mutex::new(None))
}

#[cfg(target_os = "macos")]
fn icon_cache_slot() -> &'static Mutex<HashMap<String, Option<String>>> {
    ICON_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn find_spec(id: &str) -> Option<&'static AppSpec> {
    APP_CATALOG.iter().find(|spec| spec.id == id)
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
fn macos_bundle_path(bundle_id: &str) -> Option<PathBuf> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::NSString;
    let url = NSWorkspace::sharedWorkspace()
        .URLForApplicationWithBundleIdentifier(&NSString::from_str(bundle_id))?;
    let path = url.path()?;
    let pb = PathBuf::from(path.to_string());
    pb.exists().then_some(pb)
}

#[cfg(not(all(target_os = "macos", feature = "desktop")))]
fn macos_bundle_path(_bundle_id: &str) -> Option<PathBuf> {
    None
}

fn macos_fallback_app_path(spec: &AppSpec) -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    for candidate in spec.mac_apps {
        let p = PathBuf::from(candidate);
        if p.exists() {
            return Some(p);
        }
        if let Some(home) = dirs::home_dir() {
            if let Some(name) = candidate.strip_prefix("/Applications/") {
                let user_app = home.join("Applications").join(name);
                if user_app.exists() {
                    return Some(user_app);
                }
            }
        }
    }
    None
}

fn resolve_cli(spec: &AppSpec, app_path: Option<&Path>) -> Option<PathBuf> {
    if let Some(bundle) = app_path {
        for rel in spec.mac_bundled_clis {
            let candidate = bundle.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    for name in spec.cli_names {
        if let Ok(found) = which::which(name) {
            return Some(found);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn icon_cache_dir() -> Option<PathBuf> {
    let dir = crate::store::root().ok()?.join("cache").join("app-icons");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

#[cfg(target_os = "macos")]
fn find_icns_in_bundle(bundle: &Path) -> Option<PathBuf> {
    let resources = bundle.join("Contents").join("Resources");
    if !resources.is_dir() {
        return None;
    }
    let plist_path = bundle.join("Contents").join("Info.plist");
    if let Ok(output) = Command::new("plutil")
        .args(["-extract", "CFBundleIconFile", "raw", "-o", "-"])
        .arg(&plist_path)
        .output()
    {
        if output.status.success() {
            let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !raw.is_empty() {
                let file_name = if raw.ends_with(".icns") { raw } else { format!("{raw}.icns") };
                let candidate = resources.join(file_name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    let entries = std::fs::read_dir(&resources).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("icns")) {
            return Some(p);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn load_or_cache_icon(id: &str, bundle: &Path) -> Option<String> {
    if let Ok(guard) = icon_cache_slot().lock() {
        if let Some(cached) = guard.get(id) {
            return cached.clone();
        }
    }
    let computed = (|| {
        let cache_dir = icon_cache_dir()?;
        let cached_png = cache_dir.join(format!("{id}.png"));
        if !cached_png.is_file() {
            let icns = find_icns_in_bundle(bundle)?;
            let status = Command::new("sips")
                .args(["-s", "format", "png", "-Z", "64"])
                .arg(&icns)
                .arg("--out")
                .arg(&cached_png)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .ok()?;
            if !status.success() {
                let _ = std::fs::remove_file(&cached_png);
                return None;
            }
        }
        let bytes = std::fs::read(&cached_png).ok()?;
        if bytes.is_empty() || bytes.len() > 256 * 1024 {
            return None;
        }
        Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
    })();
    if let Ok(mut guard) = icon_cache_slot().lock() {
        guard.insert(id.to_string(), computed.clone());
    }
    computed
}

#[cfg(not(target_os = "macos"))]
fn load_or_cache_icon(_id: &str, _bundle: &Path) -> Option<String> {
    None
}

fn detect_spec(spec: &AppSpec) -> Option<DetectedInstall> {
    let mut matched_bundle: Option<String> = None;
    let mut app_path: Option<PathBuf> = None;

    if cfg!(target_os = "macos") {
        for bundle_id in spec.bundle_ids {
            if let Some(found) = macos_bundle_path(bundle_id) {
                matched_bundle = Some((*bundle_id).to_string());
                app_path = Some(found);
                break;
            }
        }
        if app_path.is_none() {
            if let Some(found) = macos_fallback_app_path(spec) {
                matched_bundle = spec.bundle_ids.first().map(|s| (*s).to_string());
                app_path = Some(found);
            }
        }
    }

    let cli_path = resolve_cli(spec, app_path.as_deref());
    if app_path.is_none() && cli_path.is_none() {
        return None;
    }

    let icon = app_path.as_deref().and_then(|bundle| load_or_cache_icon(spec.id, bundle));
    Some(DetectedInstall {
        app: ExternalApp {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            category: spec.category,
            bundle_id: matched_bundle,
            icon,
            supports_line: spec.supports_line,
        },
        app_path,
        cli_path,
    })
}

fn detect_all() -> Vec<DetectedInstall> {
    APP_CATALOG.iter().filter_map(detect_spec).collect()
}

pub fn list_installed_apps(refresh: bool) -> Vec<ExternalApp> {
    if !refresh {
        if let Ok(guard) = cache_slot().lock() {
            if let Some(cached) = guard.as_ref() {
                return cached.iter().map(|entry| entry.app.clone()).collect();
            }
        }
    }
    let detected = detect_all();
    let apps = detected.iter().map(|entry| entry.app.clone()).collect();
    if let Ok(mut guard) = cache_slot().lock() {
        *guard = Some(detected);
    }
    apps
}

fn dir_for_target(path: &Path, is_dir: bool) -> PathBuf {
    if is_dir {
        path.to_path_buf()
    } else {
        path.parent().unwrap_or(path).to_path_buf()
    }
}

/// Pure launch-plan builder for all supported editors, IDEs, terminals and Git GUIs.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_launch_plan(
    spec: &AppSpec,
    target_path: &Path,
    is_dir: bool,
    line: Option<u32>,
    col: Option<u32>,
    cli_path: Option<&Path>,
    app_path: Option<&Path>,
    bundle_id: Option<&str>,
    is_macos: bool,
) -> Result<LaunchPlan, String> {
    let path_str = target_path.to_string_lossy().to_string();
    let line_num = line.filter(|&l| l > 0);
    let col_num = col.filter(|&c| c > 0);

    match spec.kind {
        LaunchKind::VsCode => {
            if let Some(cli) = cli_path {
                let mut args = Vec::new();
                if !is_dir {
                    if let Some(l) = line_num {
                        args.push("--goto".to_string());
                        if let Some(c) = col_num {
                            args.push(format!("{path_str}:{l}:{c}"));
                        } else {
                            args.push(format!("{path_str}:{l}"));
                        }
                    } else {
                        args.push(path_str);
                    }
                } else {
                    args.push(path_str);
                }
                return Ok(LaunchPlan { program: cli.to_string_lossy().to_string(), args, cwd: None });
            }
            if is_macos {
                if let Some(bid) = bundle_id.or_else(|| spec.bundle_ids.first().copied()) {
                    return Ok(LaunchPlan {
                        program: "open".to_string(),
                        args: vec!["-b".to_string(), bid.to_string(), path_str],
                        cwd: None,
                    });
                }
            }
            Err(format!("{} is not installed.", spec.name))
        }
        LaunchKind::Zed | LaunchKind::Sublime => {
            if let Some(cli) = cli_path {
                let arg = if !is_dir {
                    match (line_num, col_num) {
                        (Some(l), Some(c)) => format!("{path_str}:{l}:{c}"),
                        (Some(l), None) => format!("{path_str}:{l}"),
                        _ => path_str,
                    }
                } else {
                    path_str
                };
                return Ok(LaunchPlan { program: cli.to_string_lossy().to_string(), args: vec![arg], cwd: None });
            }
            if is_macos {
                if let Some(bid) = bundle_id.or_else(|| spec.bundle_ids.first().copied()) {
                    return Ok(LaunchPlan {
                        program: "open".to_string(),
                        args: vec!["-b".to_string(), bid.to_string(), path_str],
                        cwd: None,
                    });
                }
            }
            Err(format!("{} is not installed.", spec.name))
        }
        LaunchKind::Xcode => {
            if !is_dir {
                if let (Some(l), Some(cli)) = (line_num, cli_path) {
                    return Ok(LaunchPlan {
                        program: cli.to_string_lossy().to_string(),
                        args: vec!["-l".to_string(), l.to_string(), path_str],
                        cwd: None,
                    });
                }
            }
            if is_macos {
                if let Some(bid) = bundle_id.or_else(|| spec.bundle_ids.first().copied()) {
                    return Ok(LaunchPlan {
                        program: "open".to_string(),
                        args: vec!["-b".to_string(), bid.to_string(), path_str],
                        cwd: None,
                    });
                }
            }
            if let Some(cli) = cli_path {
                return Ok(LaunchPlan { program: cli.to_string_lossy().to_string(), args: vec![path_str], cwd: None });
            }
            Err(format!("{} is not installed.", spec.name))
        }
        LaunchKind::JetBrains => {
            if let Some(cli) = cli_path {
                let mut args = Vec::new();
                if !is_dir {
                    if let Some(l) = line_num {
                        args.push("--line".to_string());
                        args.push(l.to_string());
                    }
                }
                args.push(path_str);
                return Ok(LaunchPlan { program: cli.to_string_lossy().to_string(), args, cwd: None });
            }
            if is_macos {
                if let Some(bundle) = app_path {
                    if !is_dir {
                        if let Some(l) = line_num {
                            return Ok(LaunchPlan {
                                program: "open".to_string(),
                                args: vec![
                                    "-na".to_string(),
                                    bundle.to_string_lossy().to_string(),
                                    "--args".to_string(),
                                    "--line".to_string(),
                                    l.to_string(),
                                    path_str,
                                ],
                                cwd: None,
                            });
                        }
                    }
                    return Ok(LaunchPlan {
                        program: "open".to_string(),
                        args: vec!["-a".to_string(), bundle.to_string_lossy().to_string(), path_str],
                        cwd: None,
                    });
                }
                if let Some(bid) = bundle_id.or_else(|| spec.bundle_ids.first().copied()) {
                    return Ok(LaunchPlan {
                        program: "open".to_string(),
                        args: vec!["-b".to_string(), bid.to_string(), path_str],
                        cwd: None,
                    });
                }
            }
            Err(format!("{} is not installed.", spec.name))
        }
        LaunchKind::Terminal => {
            let dir = dir_for_target(target_path, is_dir);
            let dir_str = dir.to_string_lossy().to_string();
            if is_macos {
                if let Some(bid) = bundle_id.or_else(|| spec.bundle_ids.first().copied()) {
                    return Ok(LaunchPlan {
                        program: "open".to_string(),
                        args: vec!["-b".to_string(), bid.to_string(), dir_str],
                        cwd: Some(dir),
                    });
                }
            }
            if let Some(cli) = cli_path {
                let exe_name = cli.file_name().and_then(|n| n.to_str()).unwrap_or("");
                let args = match exe_name {
                    "kitty" => vec!["--directory".to_string(), dir_str],
                    "alacritty" => vec!["--working-directory".to_string(), dir_str],
                    "ghostty" => vec![format!("--working-directory={dir_str}")],
                    "gnome-terminal" => vec![format!("--working-directory={dir_str}")],
                    "konsole" => vec!["--workdir".to_string(), dir_str],
                    "wt" | "wt.exe" => vec!["-d".to_string(), dir_str],
                    _ => vec![],
                };
                return Ok(LaunchPlan { program: cli.to_string_lossy().to_string(), args, cwd: Some(dir) });
            }
            Err(format!("APP_NOT_FOUND:terminal:{}", spec.name))
        }
        LaunchKind::GitGui => {
            let dir = dir_for_target(target_path, is_dir);
            let dir_str = dir.to_string_lossy().to_string();
            if is_macos {
                if let Some(bid) = bundle_id.or_else(|| spec.bundle_ids.first().copied()) {
                    return Ok(LaunchPlan {
                        program: "open".to_string(),
                        args: vec!["-b".to_string(), bid.to_string(), dir_str],
                        cwd: None,
                    });
                }
            }
            if let Some(cli) = cli_path {
                return Ok(LaunchPlan { program: cli.to_string_lossy().to_string(), args: vec![dir_str], cwd: None });
            }
            Err(format!("{} is not installed.", spec.name))
        }
    }
}

pub fn open_in_external_app(app_id: &str, path: &str, line: Option<u32>, col: Option<u32>) -> Result<(), String> {
    if path.is_empty() || path.contains('\0') {
        return Err("Invalid path.".to_string());
    }
    let target = Path::new(path);
    if !target.exists() {
        return Err(format!("Path does not exist: {path}"));
    }
    let is_dir = target.is_dir();
    let spec = find_spec(app_id).ok_or_else(|| format!("Unknown application: {app_id}"))?;

    // Re-check live installation so a removed app fails honestly (PRO-247, design 06.12).
    let detected = detect_spec(spec);
    let Some(install) = detected else {
        if spec.category == AppCategory::Terminal {
            return Err(format!("APP_NOT_FOUND:terminal:{}", spec.name));
        }
        return Err(format!("APP_NOT_FOUND:app:{}", spec.name));
    };

    let plan = build_launch_plan(
        spec,
        target,
        is_dir,
        line,
        col,
        install.cli_path.as_deref(),
        install.app_path.as_deref(),
        install.app.bundle_id.as_deref(),
        cfg!(target_os = "macos"),
    )?;

    let mut cmd = Command::new(&plan.program);
    cmd.args(&plan.args);
    if let Some(cwd) = &plan.cwd {
        cmd.current_dir(cwd);
    }
    let mut child = cmd
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to open {}: {e}", spec.name))?;
    // Reap short-lived launchers (e.g. `/usr/bin/open` or CLI shims) so they
    // do not accumulate as zombie processes.
    let _ = std::thread::Builder::new()
        .name("external-app-reaper".into())
        .spawn(move || {
            let _ = child.wait();
        });

    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn external_apps_list(refresh: Option<bool>) -> Result<Vec<ExternalApp>, String> {
    let force = refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || list_installed_apps(force))
        .await
        .map_err(|e| format!("{e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn external_apps_open(
    window: tauri::WebviewWindow,
    app_id: String,
    path: String,
    line: Option<u32>,
    col: Option<u32>,
) -> Result<(), String> {
    crate::commands::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = crate::files::existing_local_path(Path::new(&path))
            .map_err(|e| format!("{e:#}"))?;
        let roots = crate::files::allowed_read_roots();
        let allowed = crate::files::find_containing_root(&canonical, &roots).is_some()
            || crate::files::is_explicitly_allowed_file(&canonical);
        if !allowed {
            return Err(format!(
                "Path {} is outside registered workspaces and attachments.",
                canonical.display()
            ));
        }
        open_in_external_app(&app_id, &canonical.to_string_lossy(), line, col)
    })
    .await
    .map_err(|e| format!("{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vscode_and_cursor_build_goto_line_and_column_args() {
        let vscode = find_spec("vscode").unwrap();
        let plan = build_launch_plan(
            vscode,
            Path::new("/repo/src/main.rs"),
            false,
            Some(51),
            None,
            Some(Path::new("/usr/local/bin/code")),
            None,
            Some("com.microsoft.VSCode"),
            true,
        )
        .unwrap();
        assert_eq!(plan.program, "/usr/local/bin/code");
        assert_eq!(plan.args, vec!["--goto", "/repo/src/main.rs:51"]);

        let cursor = find_spec("cursor").unwrap();
        let plan = build_launch_plan(
            cursor,
            Path::new("/repo/src/app.tsx"),
            false,
            Some(42),
            Some(8),
            Some(Path::new("/usr/local/bin/cursor")),
            None,
            Some("com.todesktop.230313mzl4w4u92"),
            true,
        )
        .unwrap();
        assert_eq!(plan.args, vec!["--goto", "/repo/src/app.tsx:42:8"]);
    }

    #[test]
    fn jetbrains_builds_line_flag_for_cli_and_macos_bundle() {
        let idea = find_spec("intellij").unwrap();
        let cli_plan = build_launch_plan(
            idea,
            Path::new("/repo/App.java"),
            false,
            Some(19),
            None,
            Some(Path::new("/usr/local/bin/idea")),
            None,
            Some("com.jetbrains.intellij"),
            true,
        )
        .unwrap();
        assert_eq!(cli_plan.program, "/usr/local/bin/idea");
        assert_eq!(cli_plan.args, vec!["--line", "19", "/repo/App.java"]);

        let bundle_plan = build_launch_plan(
            idea,
            Path::new("/repo/App.java"),
            false,
            Some(19),
            None,
            None,
            Some(Path::new("/Applications/IntelliJ IDEA.app")),
            Some("com.jetbrains.intellij"),
            true,
        )
        .unwrap();
        assert_eq!(bundle_plan.program, "open");
        assert_eq!(
            bundle_plan.args,
            vec!["-na", "/Applications/IntelliJ IDEA.app", "--args", "--line", "19", "/repo/App.java"]
        );
    }

    #[test]
    fn xcode_and_zed_support_line_jumps() {
        let xcode = find_spec("xcode").unwrap();
        let xed_plan = build_launch_plan(
            xcode,
            Path::new("/repo/App.swift"),
            false,
            Some(77),
            None,
            Some(Path::new("/usr/bin/xed")),
            None,
            Some("com.apple.dt.Xcode"),
            true,
        )
        .unwrap();
        assert_eq!(xed_plan.program, "/usr/bin/xed");
        assert_eq!(xed_plan.args, vec!["-l", "77", "/repo/App.swift"]);

        let zed = find_spec("zed").unwrap();
        let zed_plan = build_launch_plan(
            zed,
            Path::new("/repo/lib.rs"),
            false,
            Some(12),
            None,
            Some(Path::new("/usr/local/bin/zed")),
            None,
            Some("dev.zed.Zed"),
            true,
        )
        .unwrap();
        assert_eq!(zed_plan.args, vec!["/repo/lib.rs:12"]);
    }

    #[test]
    fn terminals_open_at_directory_even_when_given_a_file() {
        let ghostty = find_spec("ghostty").unwrap();
        let mac_plan = build_launch_plan(
            ghostty,
            Path::new("/repo/src/lib.rs"),
            false,
            Some(5),
            None,
            None,
            None,
            Some("com.mitchellh.ghostty"),
            true,
        )
        .unwrap();
        assert_eq!(mac_plan.program, "open");
        assert_eq!(mac_plan.args, vec!["-b", "com.mitchellh.ghostty", "/repo/src"]);
        assert_eq!(mac_plan.cwd, Some(PathBuf::from("/repo/src")));

        let linux_plan = build_launch_plan(
            ghostty,
            Path::new("/repo"),
            true,
            None,
            None,
            Some(Path::new("/usr/bin/ghostty")),
            None,
            None,
            false,
        )
        .unwrap();
        assert_eq!(linux_plan.program, "/usr/bin/ghostty");
        assert_eq!(linux_plan.args, vec!["--working-directory=/repo"]);
    }

    #[test]
    fn rejects_empty_or_missing_paths() {
        assert!(open_in_external_app("vscode", "", None, None).is_err());
        assert!(open_in_external_app("vscode", "/definitely/does/not/exist/pro-247", None, None).is_err());
    }
}
