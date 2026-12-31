"""Tests for infra/ci-runners/check_budget.py."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parent / "check_budget.py"


class CheckBudgetTest(unittest.TestCase):
    def run_cli(self, *args, summary=None):
        env = {k: v for k, v in os.environ.items() if k != "GITHUB_STEP_SUMMARY"}
        if summary is not None:
            env["GITHUB_STEP_SUMMARY"] = str(summary)
        return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, env=env)

    def test_warm_within_budget_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            summary = Path(tmp) / "summary.md"
            done = self.run_cli("--job", "frontend", "--started", "1000", "--now", "1045", "--budget", "90", "--warm", "true", summary=summary)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("45s", done.stdout)
            self.assertIn("Budget check:", summary.read_text(encoding="utf-8"))

    def test_warm_over_budget_fails_with_annotation(self):
        done = self.run_cli("--job", "frontend", "--started", "1000", "--now", "1120", "--budget", "90", "--warm", "true")
        self.assertEqual(done.returncode, 1)
        self.assertIn("::error::frontend exceeded its 1m30s warm-cache budget (2m00s)", done.stdout)

    def test_cold_over_budget_reports_without_failing(self):
        done = self.run_cli("--job", "frontend", "--started", "1000", "--now", "1400", "--budget", "90", "--warm", "false")
        self.assertEqual(done.returncode, 0)
        self.assertIn("cache: cold", done.stdout)


if __name__ == "__main__":
    unittest.main()
