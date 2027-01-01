"""Tests for ios-simulator.py team detection and locale handling."""

from datetime import datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path
import plistlib
import sys
import tempfile
import unittest
from unittest import mock


def load_ios_simulator():
    script = Path(__file__).resolve().parent / "ios-simulator.py"
    spec = importlib.util.spec_from_file_location("ios_simulator", script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write_profile(path: Path, *, team: str, app_id: str, created: datetime, expires: datetime):
    payload = {
        "TeamIdentifier": [team],
        "CreationDate": created,
        "ExpirationDate": expires,
        "Entitlements": {"application-identifier": app_id},
    }
    raw = b"DER-PREFIX" + plistlib.dumps(payload, fmt=plistlib.FMT_XML) + b"DER-SUFFIX"
    path.write_bytes(raw)


class IosSimulatorTest(unittest.TestCase):
    def setUp(self):
        self.mod = load_ios_simulator()

    def test_detect_development_team_prefers_newest_unexpired_exact_match(self):
        now = datetime.now(timezone.utc)
        with tempfile.TemporaryDirectory() as tmp:
            profiles = Path(tmp)
            # Alphabetically earlier unrelated team must not win.
            write_profile(
                profiles / "other.mobileprovision",
                team="2M69U53N5W",
                app_id="2M69U53N5W.com.other.app",
                created=now - timedelta(days=1),
                expires=now + timedelta(days=30),
            )
            # Expired exact match must be skipped.
            write_profile(
                profiles / "expired.mobileprovision",
                team="EXPIRED001",
                app_id="EXPIRED001.com.terminalx.next.mobile",
                created=now - timedelta(days=2),
                expires=now - timedelta(days=1),
            )
            # Older valid exact match.
            write_profile(
                profiles / "older.mobileprovision",
                team="OLDER00001",
                app_id="OLDER00001.com.terminalx.next.mobile",
                created=now - timedelta(days=10),
                expires=now + timedelta(days=30),
            )
            # Newest valid exact match.
            write_profile(
                profiles / "current.mobileprovision",
                team="H95S4NW26R",
                app_id="H95S4NW26R.com.terminalx.next.mobile",
                created=now - timedelta(days=3),
                expires=now + timedelta(days=30),
            )
            team = self.mod.detect_development_team("com.terminalx.next.mobile", [profiles])
            self.assertEqual(team, "H95S4NW26R")

    def test_detect_development_team_returns_empty_when_none_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            team = self.mod.detect_development_team("com.terminalx.next.mobile", [Path(tmp)])
            self.assertEqual(team, "")

    def test_main_parallelizes_xcodebuild_and_waits_for_bootstatus_after_build(self):
        calls = []

        def fake_run(*args, **_kwargs):
            calls.append(args)
            if args[:4] == ("xcrun", "simctl", "list", "devices"):
                payload = {
                    "devices": {
                        "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
                            {"udid": "SIM-1", "state": "Shutdown", "name": "iPhone 16"}
                        ]
                    }
                }
                return mock.Mock(stdout=json.dumps(payload))
            return mock.Mock(stdout="")

        with mock.patch.object(self.mod, "run", side_effect=fake_run), \
             mock.patch.object(self.mod, "verify_app", return_value="com.terminalx.next.mobile"), \
             mock.patch.object(sys, "argv", ["ios-simulator.py", "--device", "SIM-1", "--team", ""]):
            self.mod.main()

        boot_idx = calls.index(("xcrun", "simctl", "boot", "SIM-1"))
        xcode_idx = next(i for i, cmd in enumerate(calls) if cmd[0] == "xcodebuild")
        bootstatus_idx = calls.index(("xcrun", "simctl", "bootstatus", "SIM-1", "-b"))
        install_idx = next(i for i, cmd in enumerate(calls) if cmd[:3] == ("xcrun", "simctl", "install"))

        self.assertIn("-parallelizeTargets", calls[xcode_idx])
        self.assertLess(boot_idx, xcode_idx)
        self.assertLess(xcode_idx, bootstatus_idx)
        self.assertLess(bootstatus_idx, install_idx)


if __name__ == "__main__":
    unittest.main()
