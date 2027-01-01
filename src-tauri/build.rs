fn main() {
    // Share the homepage with the frontend instead of maintaining a second repo target.
    println!("cargo:rerun-if-changed=../src/lib/repo.ts");
    let repo = std::fs::read_to_string("../src/lib/repo.ts").expect("read repository identity");
    let url = repo.lines().find_map(|line| line.strip_prefix("export const REPO_URL = \"").and_then(|s| s.strip_suffix("\";"))).expect("REPO_URL literal");
    assert!(url.starts_with("https://github.com/"));
    println!("cargo:rustc-env=TERMINALX_REPO_URL={url}");
    embed_cli_skill();
    #[cfg(feature = "desktop")]
    {
        ensure_terminalx_launcher();
        ensure_helper_resource_dirs();
        ensure_local_runtime_resource_dir();
        ensure_agent_browser_stand_in();
    }
    // ggml's Metal backend uses `@available` checks, which compile to a call
    // into clang's builtins runtime. Rust links with `-nodefaultlibs`, so that
    // archive has to be named explicitly or release links fail on
    // `___isPlatformVersionAtLeast`.
    #[cfg(all(target_os = "macos", feature = "desktop"))]
    {
        link_clang_builtins();
        compile_ios_simulator_bridge();
    }
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        // Windows defaults to a 1 MB main-thread stack (vs 8 MB on macOS/Linux),
        // which overflows in unoptimized dev/test builds (`opt-level = 0`).
        // Reserving 8 MB matches Unix defaults without committing extra RAM.
        println!("cargo:rustc-link-arg-bins=/STACK:8388608");
        println!("cargo:rustc-link-arg-tests=/STACK:8388608");
    }
    // `terminalx-serve` builds without the desktop feature: no Tauri context,
    // bundle resources or sidecars to check.
    #[cfg(feature = "desktop")]
    {
        prepare_tauri_sidecar_targets();
        tauri_build::build();
        place_tauri_outputs();
        // The library's unit tests link the resource tauri-build compiled for
        // the app: without its Common Controls v6 manifest they cannot start.
        if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
            println!("cargo:rustc-link-search=native={}", std::env::var("OUT_DIR").unwrap());
        }
    }
}

#[cfg(feature = "desktop")]
#[path = "build_paths.rs"]
mod build_paths;

/// Unlink pre-existing sidecar binaries in `tauri-build`'s direct copy target
/// before `tauri_build::build()` runs on Unix. `tauri-build` uses
/// `std::fs::copy`, which overwrites the existing inode in place and can
/// invalidate macOS Apple Silicon AMFI code-signature caches when a sidecar
/// daemon (such as `agent-browser`) is already running from that path.
#[cfg(feature = "desktop")]
fn prepare_tauri_sidecar_targets() {
    #[cfg(unix)]
    {
        use std::path::{Path, PathBuf};
        let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo OUT_DIR"));
        let package = std::env::var("CARGO_PKG_NAME").unwrap_or_default();
        let manifest_dir = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("Cargo CARGO_MANIFEST_DIR"));
        let cargo_target_dir = std::env::var_os("CARGO_TARGET_DIR").map(PathBuf::from);
        let target_triple = std::env::var("TARGET").ok();
        let Some(plan) = build_paths::resolve_tauri_output_plan(
            &out,
            &package,
            &manifest_dir,
            cargo_target_dir.as_deref(),
            target_triple.as_deref(),
        ) else {
            return;
        };
        let config = merged_tauri_config();
        let Some(bins) = config["bundle"]["externalBin"].as_array() else {
            return;
        };
        for bin in bins {
            let Some(name) = bin.as_str().and_then(|s| Path::new(s).file_name()) else {
                continue;
            };
            let target = plan.source.join(name);
            if target.exists() {
                let _ = std::fs::remove_file(&target);
            }
        }
    }
}

/// Put the resources and sidecars tauri-build copied where the app looks for
/// them: beside its executable. tauri-build finds that directory three levels
/// above `OUT_DIR`, which is one level short of Cargo's `build/<pkg>/<hash>/out`
/// layout (where they land in `build/`) and misses `CARGO_MANIFEST_DIR/target/<profile>/`
/// whenever Cargo uses a split `build-dir` (e.g. `~/.cargo/build/<hash>/debug/`).
/// Mirror every configured resource and sidecar to both the `OUT_DIR` profile
/// directory and the executed binary's target profile directory when they differ.
#[cfg(feature = "desktop")]
fn place_tauri_outputs() {
    use std::path::{Path, PathBuf};
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo OUT_DIR"));
    let package = std::env::var("CARGO_PKG_NAME").unwrap_or_default();
    let manifest_dir = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("Cargo CARGO_MANIFEST_DIR"));
    let cargo_target_dir = std::env::var_os("CARGO_TARGET_DIR").map(PathBuf::from);
    let target_triple = std::env::var("TARGET").ok();
    let Some(plan) = build_paths::resolve_tauri_output_plan(
        &out,
        &package,
        &manifest_dir,
        cargo_target_dir.as_deref(),
        target_triple.as_deref(),
    ) else {
        return;
    };
    if plan.destinations.is_empty() {
        return;
    }
    let config = merged_tauri_config();
    let mut names: Vec<PathBuf> = Vec::new();
    match &config["bundle"]["resources"] {
        serde_json::Value::Object(map) => names.extend(map.values().filter_map(|to| to.as_str()).map(PathBuf::from)),
        // A list keeps each source's own path (`../` as `_up_`), which this
        // does not reproduce; the config uses the map form.
        serde_json::Value::Array(_) => println!("cargo:warning=bundle.resources is a list: its resources are not placed beside the app under this Cargo's build layout"),
        _ => {}
    }
    let ext = if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") { ".exe" } else { "" };
    if let Some(bins) = config["bundle"]["externalBin"].as_array() {
        names.extend(bins.iter().filter_map(|bin| Path::new(bin.as_str()?).file_name()).map(|name| PathBuf::from(format!("{}{ext}", name.to_string_lossy()))));
    }
    for name in names {
        let name = PathBuf::from(name.to_string_lossy().trim_end_matches(['/', '\\']));
        let from = plan.source.join(&name);
        if from.exists() {
            for destination in &plan.destinations {
                if let Err(error) = build_paths::mirror(&from, &destination.join(&name)) {
                    println!(
                        "cargo:warning=could not place {} in {}: {error}",
                        name.display(),
                        destination.display()
                    );
                }
            }
        }
    }
}

/// `tauri.conf.json`, then the platform's own, then what the CLI passed in
/// `TAURI_CONFIG`, merged as JSON merge patches the way the CLI merges them.
#[cfg(feature = "desktop")]
fn merged_tauri_config() -> serde_json::Value {
    fn patch(base: &mut serde_json::Value, with: serde_json::Value) {
        match (base, with) {
            (serde_json::Value::Object(base), serde_json::Value::Object(with)) => {
                for (key, value) in with {
                    if value.is_null() { base.remove(&key); } else { patch(base.entry(key).or_insert(serde_json::Value::Null), value); }
                }
            }
            (base, with) => *base = with,
        }
    }
    let read = |path: &str| std::fs::read_to_string(path).ok().and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
    let mut config = read("tauri.conf.json").unwrap_or_default();
    let platform = match std::env::var("CARGO_CFG_TARGET_OS").as_deref() { Ok("windows") => "windows", Ok("macos") => "macos", _ => "linux" };
    if let Some(overlay) = read(&format!("tauri.{platform}.conf.json")) { patch(&mut config, overlay); }
    if let Some(cli) = std::env::var("TAURI_CONFIG").ok().and_then(|text| serde_json::from_str(&text).ok()) { patch(&mut config, cli); }
    config
}

/// `bundle.resources` names the computer-use helper app, and tauri-build
/// refuses a resource path that does not exist. The helper is a Swift build
/// (`pnpm build:computer-macos`) that `cargo test` and `clippy` should not
/// depend on, so an empty stand-in directory is created when it is missing;
/// the runtime then reports the helper as not found instead of the build
/// failing.
#[cfg(feature = "desktop")]
fn ensure_helper_resource_dirs() {
    for output in ["release", "release-dev"] {
        let dir = format!("../native/computer-use-macos/.build/{output}/TerminalX Computer Use Helper.app");
        if !std::path::Path::new(&dir).exists() {
            let _ = std::fs::create_dir_all(&dir);
        }
    }
}

/// Direct cargo checks need the resource directory, not a runnable helper.
/// Tauri's build/dev hook builds and verifies the real executable separately.
/// Never invent a successful background runtime in check-only builds.
#[cfg(feature = "desktop")]
fn ensure_local_runtime_resource_dir() {
    let directory = std::path::Path::new("target/local-runtime");
    if !directory.exists() {
        std::fs::create_dir_all(directory).expect("create local runtime resource directory");
        // Created once: undated, it costs one more rebuild on the next command.
        let _ = date_like(directory, "build.rs");
    }
    println!("cargo:rerun-if-changed=target/local-runtime");
}

fn embed_cli_skill() {
    for source in [
        "../skill-guides/terminalx-cli.md",
        "../skills/terminalx-cli/SKILL.md",
        "../skill-guides/computer-use.md",
        "../skills/computer-use/SKILL.md",
    ] {
        println!("cargo:rerun-if-changed={source}");
        std::fs::read(source).unwrap_or_else(|e| panic!("read embedded file {source}: {e}"));
    }
}

/// `bundle.externalBin` lists the agent-browser sidecar, and tauri-build
/// refuses to build when a listed binary is missing. `cargo test` and clippy
/// must not depend on the 10 MB runtime, so a stand-in that explains itself
/// is written when `scripts/ensure-agent-browser.mjs` has not run. The real
/// copy replaces it before `tauri dev` and `tauri build`.
#[cfg(feature = "desktop")]
fn ensure_agent_browser_stand_in() {
    let triple = std::env::var("TARGET").unwrap_or_default();
    if triple.is_empty() {
        return;
    }
    let ext = if triple.contains("windows") { ".exe" } else { "" };
    let path = std::path::Path::new("binaries").join(format!("agent-browser-{triple}{ext}"));
    println!("cargo:rerun-if-changed={}", path.display());
    if path.exists() {
        return;
    }
    let _ = std::fs::create_dir_all("binaries");
    let stub = "#!/bin/sh\necho '{\"success\":false,\"error\":\"agent-browser is not bundled with this build; run node scripts/ensure-agent-browser.mjs\"}'\nexit 1\n";
    if std::fs::write(&path, stub).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755));
        }
        // Its text is in this file. Written once: undated, it costs one more rebuild on the next command.
        let _ = date_like(&path, "build.rs");
    }
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
fn link_clang_builtins() {
    use std::path::PathBuf;
    use std::process::Command;
    let Ok(out) = Command::new("xcrun").args(["-f", "clang"]).output() else { return };
    let clang = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    let Some(bin) = clang.parent() else { return };
    let clang_dir = bin.join("../lib/clang");
    let Ok(versions) = std::fs::read_dir(&clang_dir) else { return };
    for v in versions.flatten() {
        let darwin = v.path().join("lib/darwin");
        if darwin.join("libclang_rt.osx.a").exists() {
            println!("cargo:rustc-link-search=native={}", darwin.display());
            println!("cargo:rustc-link-lib=static=clang_rt.osx");
            return;
        }
    }
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
fn apple_clang_target(target: &str) -> Option<&'static str> {
    match target {
        "aarch64-apple-darwin" => Some("arm64-apple-darwin"),
        "x86_64-apple-darwin" => Some("x86_64-apple-darwin"),
        _ => None,
    }
}

#[cfg(feature = "desktop")]
fn file_fingerprint(path: &std::path::Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    Some(format!("{}:{}.{:09}", meta.len(), modified.as_secs(), modified.subsec_nanos()))
}

#[cfg(feature = "desktop")]
fn write_stamp_atomically(path: &std::path::Path, contents: &str) {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    if std::fs::write(&tmp, contents).is_ok() && std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::write(path, contents);
    }
}

#[cfg(feature = "desktop")]
fn is_executable_file(meta: &std::fs::Metadata) -> bool {
    if meta.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
fn compile_ios_simulator_bridge() {
    use std::path::{Path, PathBuf};
    use std::process::Command;

    let src = "src/simulator/ios_native.m";
    println!("cargo:rerun-if-changed={src}");
    println!("cargo:rerun-if-env-changed=SDKROOT");
    println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
    println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");
    let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo OUT_DIR"));
    let obj = out_dir.join("tx_ios_sim.o");
    let lib = out_dir.join("libtx_ios_sim.a");
    let stamp = out_dir.join("libtx_ios_sim.stamp");

    let target = std::env::var("TARGET").unwrap_or_default();
    let apple_target = apple_clang_target(&target);
    let mut clang_args: Vec<&str> = Vec::new();
    if let Some(t) = apple_target {
        clang_args.extend(["-target", t]);
    }
    clang_args.extend(["-fobjc-arc", "-O2", "-c"]);

    let clang_version = Command::new("clang")
        .arg("--version")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.lines().next().map(str::to_string))
        .unwrap_or_default();

    let stamp_header = format!(
        "build_rs={}\nsrc={}\ntarget={target}\nflags={}\nsdkroot={}\ndeployment_target={}\ndeveloper_dir={}\nclang={clang_version}\n",
        file_fingerprint(Path::new("build.rs")).unwrap_or_default(),
        file_fingerprint(Path::new(src)).unwrap_or_default(),
        clang_args.join(" "),
        std::env::var("SDKROOT").unwrap_or_default(),
        std::env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_default(),
        std::env::var("DEVELOPER_DIR").unwrap_or_default(),
    );

    // Reuse the archived bridge only when source, build.rs flags, target, SDK,
    // deployment target, clang version, and archive size all match the stamp.
    let fresh = std::fs::metadata(&lib)
        .ok()
        .filter(|meta| meta.len() > 0)
        .and_then(|meta| {
            let expected = format!("{stamp_header}lib_len={}\n", meta.len());
            std::fs::read_to_string(&stamp).ok().map(|saved| saved == expected)
        })
        .unwrap_or(false);

    if !fresh {
        let status = Command::new("clang")
            .args(&clang_args)
            .args([src, "-o"])
            .arg(&obj)
            .status()
            .expect("invoke clang for ios_native.m");
        assert!(status.success(), "clang failed compiling {src}");

        let tmp_lib = out_dir.join(format!("libtx_ios_sim.a.tmp-{}", std::process::id()));
        let _ = std::fs::remove_file(&tmp_lib);
        let ar_status = Command::new("ar")
            .args(["rcs"])
            .arg(&tmp_lib)
            .arg(&obj)
            .status()
            .expect("invoke ar for libtx_ios_sim.a");
        if !ar_status.success() {
            let _ = std::fs::remove_file(&tmp_lib);
            panic!("ar failed archiving libtx_ios_sim.a");
        }
        std::fs::rename(&tmp_lib, &lib).expect("publish libtx_ios_sim.a");
        if let Ok(meta) = std::fs::metadata(&lib) {
            write_stamp_atomically(&stamp, &format!("{stamp_header}lib_len={}\n", meta.len()));
        }
    }

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=tx_ios_sim");
    for fw in ["IOSurface", "CoreImage", "CoreGraphics", "ImageIO", "Foundation"] {
        println!("cargo:rustc-link-lib=framework={fw}");
    }
}

/// Give something this script wrote the time of what it was made from.
/// tauri-build and this script watch what they package. A file written during
/// a run is newer than the run, so the next Cargo command would run the script
/// again and rebuild the whole crate with no source changed. Dated like its
/// source, it reads as changed when the source is.
#[cfg(feature = "desktop")]
fn date_like(written: impl AsRef<std::path::Path>, source: impl AsRef<std::path::Path>) -> std::io::Result<()> {
    let time = std::fs::metadata(source)?.modified()?;
    std::fs::File::open(written)?.set_modified(time)
}

#[cfg(feature = "desktop")]
fn launcher_is_fresh(
    output: &std::path::Path,
    source: &std::path::Path,
    target: &str,
    debug: bool,
    rustc_version: &str,
) -> bool {
    let Ok(out_meta) = std::fs::metadata(output) else {
        return false;
    };
    if !is_executable_file(&out_meta) {
        return false;
    }
    let Some(source_fp) = file_fingerprint(source) else {
        return false;
    };
    let Some(output_fp) = file_fingerprint(output) else {
        return false;
    };
    let opt_level = if debug { "0" } else { "2" };
    let cargo_stamp = format!("binaries/.terminalx-{target}.cargo-stamp");
    let expected_cargo_stamp = format!(
        "target={target}\nopt_level={opt_level}\nrustc={rustc_version}\nsource={source_fp}\noutput={output_fp}\n"
    );
    if std::fs::read_to_string(&cargo_stamp).ok().as_deref() == Some(expected_cargo_stamp.as_str()) {
        return true;
    }
    // Also accept a launcher built by scripts/build-terminalx-launcher.mjs only
    // when its stamp verifies the exact target, profile (debug vs release),
    // rustc version, output size, and mtime relative to source.
    let js_stamp_path = format!("binaries/.terminalx-{target}.stamp.json");
    let Ok(js_stamp_meta) = std::fs::metadata(&js_stamp_path) else {
        return false;
    };
    let Ok(src_meta) = std::fs::metadata(source) else {
        return false;
    };
    let (Ok(src_time), Ok(out_time), Ok(stamp_time)) = (src_meta.modified(), out_meta.modified(), js_stamp_meta.modified()) else {
        return false;
    };
    if out_time < src_time || stamp_time < src_time {
        return false;
    }
    let Ok(text) = std::fs::read_to_string(&js_stamp_path) else {
        return false;
    };
    let Ok(stamp) = serde_json::from_str::<serde_json::Value>(&text) else {
        return false;
    };
    stamp["target"].as_str() == Some(target)
        && stamp["debug"].as_bool() == Some(debug)
        && stamp["rustcVersion"].as_str() == Some(rustc_version)
        && stamp["outputSize"].as_u64() == Some(out_meta.len())
}

/// Direct Cargo checks also package the real CLI sidecar. No nested Cargo,
/// downloads or success stand-ins; rustc emits the requested target executable.
#[cfg(feature = "desktop")]
fn ensure_terminalx_launcher() {
    let target = std::env::var("TARGET").expect("Cargo target");
    if !target.ends_with("-apple-darwin") { return; }
    let source = "../native/terminalx-launcher/main.rs";
    println!("cargo:rerun-if-changed={source}");
    println!("cargo:rerun-if-env-changed=RUSTC");
    let output = format!("binaries/terminalx-{target}");
    let debug = std::env::var("PROFILE").as_deref() == Ok("debug");
    let opt_level = if debug { "0" } else { "2" };
    let rustc = std::env::var_os("RUSTC").expect("Cargo rustc");
    let rustc_version = std::process::Command::new(&rustc)
        .arg("-vV")
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .map(|text| text.trim().to_string())
        .unwrap_or_default();

    // Keep an existing launcher only when its target, optimization profile,
    // rustc toolchain, source, and executable bits all match.
    if !rustc_version.is_empty()
        && launcher_is_fresh(
            std::path::Path::new(&output),
            std::path::Path::new(source),
            &target,
            debug,
            &rustc_version,
        )
    {
        return;
    }
    let temporary = format!("{output}.tmp-{}", std::process::id());
    std::fs::create_dir_all("binaries").expect("create sidecar directory");
    let status = std::process::Command::new(&rustc)
        .args(["--edition=2021", "--crate-name", "terminalx_launcher", "--target", &target,
            "-C", &format!("opt-level={opt_level}"),
            source, "-o", &temporary])
        .status().expect("build native CLI launcher");
    if !status.success() {
        let _ = std::fs::remove_file(&temporary);
        panic!("native CLI launcher build failed");
    }
    // Rewritten on every run, so undated it would read as changed after every build.
    if let Err(error) = date_like(&temporary, source) {
        println!("cargo:warning=the CLI launcher keeps this build's time, so the next Cargo command rebuilds the crate: {error}");
    }
    std::fs::rename(&temporary, &output).expect("publish native CLI launcher");
    // Invalidate any stale JS stamp from another profile before recording this build.
    let _ = std::fs::remove_file(format!("binaries/.terminalx-{target}.stamp.json"));
    if let (Some(source_fp), Some(output_fp)) = (
        file_fingerprint(std::path::Path::new(source)),
        file_fingerprint(std::path::Path::new(&output)),
    ) {
        let cargo_stamp = format!("binaries/.terminalx-{target}.cargo-stamp");
        let body = format!(
            "target={target}\nopt_level={opt_level}\nrustc={rustc_version}\nsource={source_fp}\noutput={output_fp}\n"
        );
        write_stamp_atomically(std::path::Path::new(&cargo_stamp), &body);
    }
}
