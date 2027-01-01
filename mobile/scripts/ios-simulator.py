"""Build, verify and launch a standalone iOS simulator app with working Keychain access."""

import argparse
from datetime import datetime, timezone
import json
import os
import platform
import plistlib
import struct
import subprocess
import sys
from pathlib import Path


MOBILE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MOBILE.parent / "scripts"))


def run(*args, **kwargs):
    env = {**os.environ, "APP_VARIANT": "production"}
    # CocoaPods crashes under Ruby 4 with Encoding::CompatibilityError when the
    # parent shell uses ASCII/C locale instead of UTF-8.
    if "UTF-8" not in env.get("LANG", "").upper():
        env["LANG"] = "en_US.UTF-8"
    if "LC_ALL" in env and "UTF-8" not in env["LC_ALL"].upper():
        env["LC_ALL"] = "en_US.UTF-8"
    return subprocess.run(args, check=True, cwd=MOBILE, env=env, **kwargs)


def configured_bundle_id():
    app_json = MOBILE / "app.json"
    if not app_json.exists():
        return "com.terminalx.next.mobile"
    data = json.loads(app_json.read_text(encoding="utf-8"))
    return data.get("expo", {}).get("ios", {}).get("bundleIdentifier", "com.terminalx.next.mobile")


def detect_development_team(bundle_id, profile_dirs=None):
    """Find the Apple team ID from installed provisioning profiles matching bundle_id.

    Leaving DEVELOPMENT_TEAM empty on a Mac with multiple Apple teams causes
    Xcode to embed whichever team comes first alphabetically in the simulator's
    application-identifier entitlement, isolating Keychain items from earlier
    signed builds.
    """
    dirs = profile_dirs if profile_dirs is not None else [
        Path.home() / "Library/Developer/Xcode/UserData/Provisioning Profiles",
        Path.home() / "Library/MobileDevice/Provisioning Profiles",
    ]
    now = datetime.now(timezone.utc)
    matches = []
    for directory in dirs:
        if not directory.is_dir():
            continue
        for profile in directory.glob("*.mobileprovision"):
            try:
                raw = profile.read_bytes()
                start = raw.index(b"<?xml")
                end = raw.index(b"</plist>", start) + len(b"</plist>")
                payload = plistlib.loads(raw[start:end])
            except (OSError, ValueError, plistlib.InvalidFileException):
                continue
            expires = payload.get("ExpirationDate")
            if isinstance(expires, datetime):
                exp_utc = expires if expires.tzinfo else expires.replace(tzinfo=timezone.utc)
                if exp_utc <= now:
                    continue
            teams = payload.get("TeamIdentifier") or []
            app_id = payload.get("Entitlements", {}).get("application-identifier", "")
            if not teams or not isinstance(app_id, str):
                continue
            team = teams[0]
            if app_id == f"{team}.{bundle_id}":
                created = payload.get("CreationDate")
                created_ts = created.timestamp() if isinstance(created, datetime) else 0.0
                matches.append((created_ts, team))
    if not matches:
        return ""
    matches.sort(reverse=True)
    return matches[0][1]


def verify_app(app):
    from verify_packaged_icons import verify_app as verify_icons

    print(json.dumps(verify_icons(app, "ios", "production"), indent=2), flush=True)
    info = plistlib.loads((app / "Info.plist").read_bytes())
    if info.get("CFBundleSupportedPlatforms") != ["iPhoneSimulator"]:
        raise ValueError("Expected an iOS simulator app")
    binary = (app / info["CFBundleExecutable"]).read_bytes()
    # This build uses only the host architecture. Simulator entitlements live in
    # a Mach-O section; codesign --entitlements can show an empty plist instead.
    if binary[:4] != b"\xcf\xfa\xed\xfe":
        raise ValueError("Expected a thin, little-endian 64-bit simulator executable")
    command_offset = 32
    for _ in range(struct.unpack_from("<I", binary, 16)[0]):
        command, command_size = struct.unpack_from("<II", binary, command_offset)
        if command == 0x19:  # LC_SEGMENT_64
            section_count = struct.unpack_from("<I", binary, command_offset + 64)[0]
            for index in range(section_count):
                section = command_offset + 72 + index * 80
                name = binary[section:section + 16].rstrip(b"\0")
                segment = binary[section + 16:section + 32].rstrip(b"\0")
                if (segment, name) != (b"__TEXT", b"__entitlements"):
                    continue
                size, offset = struct.unpack_from("<QI", binary, section + 40)
                entitlements = plistlib.loads(binary[offset:offset + size].rstrip(b"\0"))
                identifier = entitlements.get("application-identifier", "")
                bundle = info["CFBundleIdentifier"]
                if identifier == bundle or identifier.endswith("." + bundle):
                    print(f"Verified simulator Keychain entitlement: {identifier}", flush=True)
                    return bundle
        command_offset += command_size
    raise ValueError(
        "Simulator app is missing its Keychain application-identifier. "
        "Rebuild with CODE_SIGNING_ALLOWED=YES and CODE_SIGN_IDENTITY=-; "
        "CODE_SIGNING_ALLOWED=NO breaks SecureStore pairing."
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", help="Simulator UDID; defaults to the only booted iPhone")
    parser.add_argument("--derived-data", type=Path, default=MOBILE / "dist/simulator-build")
    parser.add_argument("--team", help="Apple Development Team ID (defaults to DEVELOPMENT_TEAM env or installed provisioning profile)")
    parser.add_argument("--verify-only", type=Path, metavar="APP", help="Check an existing .app without installing it")
    args = parser.parse_args()
    if args.verify_only:
        verify_app(args.verify_only.resolve())
        return

    devices = json.loads(run("xcrun", "simctl", "list", "devices", "available", "--json", capture_output=True).stdout)
    candidates = [
        device for runtime, entries in devices["devices"].items()
        if ".iOS-" in runtime
        for device in entries
        if (device["udid"] == args.device if args.device else
            device["state"] == "Booted" and device["name"].startswith("iPhone"))
    ]
    if len(candidates) != 1:
        raise ValueError("Boot one iPhone in Simulator, or select one with --device <UDID> (xcrun simctl list devices available)")
    device = candidates[0]
    # Start booting the simulator before prebuild and compilation so boot overlaps with the build;
    # wait for bootstatus only right before simctl install actually needs a ready simulator.
    if device["state"] != "Booted":
        run("xcrun", "simctl", "boot", device["udid"])
    run("open", "-a", "Simulator")

    xcodeproj = MOBILE / "ios/TerminalX.xcodeproj"
    workspace = MOBILE / "ios/TerminalX.xcworkspace"
    # Refresh native icons even when a previous build already created the
    # workspace (for example, after switching from the D-badged dev variant).
    # Fresh checkouts only have ios/TerminalX/Images.xcassets; --clean avoids an
    # interactive prompt when no .xcodeproj exists yet.
    local_expo = MOBILE / "node_modules/.bin/expo"
    expo_cmd = [str(local_expo)] if local_expo.is_file() else ["pnpm", "exec", "expo"]
    prebuild = [*expo_cmd, "prebuild", "--platform", "ios",
                "--no-clean" if xcodeproj.exists() else "--clean"]
    if workspace.exists():
        prebuild.append("--no-install")
    run(*prebuild)
    derived = args.derived_data.resolve()
    team = (
        args.team if args.team is not None
        else os.environ.get("DEVELOPMENT_TEAM") if "DEVELOPMENT_TEAM" in os.environ
        else detect_development_team(configured_bundle_id())
    )
    # Ad-hoc simulator signing needs no Apple certificate or paid team, but must
    # remain enabled so Xcode embeds the identity used by Simulator's Keychain.
    # When a matching team is available, keep its prefix so simulator Keychain
    # items stay readable across rebuilds on multi-team Macs.
    signing_flags = (
        ["CODE_SIGNING_ALLOWED=YES", "CODE_SIGN_STYLE=Automatic", f"DEVELOPMENT_TEAM={team}"]
        if team
        else ["CODE_SIGNING_ALLOWED=YES", "CODE_SIGN_IDENTITY=-", "DEVELOPMENT_TEAM="]
    )
    if team:
        print(f"Using Apple Development Team {team} for simulator Keychain identity", flush=True)
    run(
        "xcodebuild", "-workspace", str(workspace), "-scheme", "TerminalX",
        "-configuration", "Release", "-destination", f"id={device['udid']}",
        "-derivedDataPath", str(derived), "-parallelizeTargets",
        f"ARCHS={platform.machine()}", "ONLY_ACTIVE_ARCH=YES", *signing_flags, "build",
    )
    app = derived / "Build/Products/Release-iphonesimulator/TerminalX.app"
    bundle = verify_app(app)
    run("xcrun", "simctl", "bootstatus", device["udid"], "-b")
    run("xcrun", "simctl", "install", device["udid"], str(app))
    run("xcrun", "simctl", "launch", "--terminate-running-process", device["udid"], bundle)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f"Simulator build failed: {error}", file=sys.stderr)
        sys.exit(1)
