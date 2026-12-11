"""Tests for ios-simulator.py team detection and locale handling."""

from datetime import datetime, timedelta, timezone
import importlib.util
from pathlib import Path
import plistlib
import tempfile
import unittest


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


if __name__ == "__main__":
    unittest.main()
