"""Tests for infra/ci-runners/pr_select.py, including adversarial selection proofs."""

from pathlib import Path
import re
import unittest

import pr_select

ROOT = Path(__file__).resolve().parents[2]
IMPORT_SPEC = re.compile(r"""(?:from|import)\s+["']([^"']+)["']""")


def _resolve_ts_import(importer: Path, specifier: str) -> Path | None:
    if specifier.startswith("@/"):
        base = ROOT / "src" / specifier[2:]
    elif specifier.startswith("@terminalx/portable/"):
        base = ROOT / "packages/portable/src" / specifier[len("@terminalx/portable/"):]
    elif specifier.startswith("."):
        base = (importer.parent / specifier).resolve()
    else:
        return None
    for candidate in (
        base,
        *(base.with_suffix(ext) for ext in (".ts", ".tsx", ".mts", ".mjs", ".js", ".jsx", ".json")),
        *(base / f"index{ext}" for ext in (".ts", ".tsx", ".js")),
    ):
        if candidate.is_file():
            return candidate
    return None


class PrSelectTest(unittest.TestCase):
    def test_docs_only_diff_skips_all_build_and_test_lanes(self):
        out = pr_select.select_pr("abc123", "def456", changed=["README.md", "docs/DESIGN.md"])
        self.assertEqual(out["docs_only"], "true")
        self.assertEqual(out["frontend"], "false")
        self.assertEqual(out["phone"], "false")
        self.assertEqual(out["rust"], "false")
        self.assertEqual(out["ci_policy"], "false")
        self.assertEqual(out["root_inputs"], "false")

    def test_changelog_is_not_docs_only_because_frontend_imports_it(self):
        out = pr_select.select_pr("abc123", "def456", changed=["CHANGELOG.md"])
        self.assertEqual(out["docs_only"], "false")
        self.assertEqual(out["frontend"], "true")

    def test_frontend_file_selects_diff_reachable_vitest_without_root_inputs(self):
        out = pr_select.select_pr("abc123", "def456", changed=["src/lib/time.ts"])
        self.assertEqual(out["docs_only"], "false")
        self.assertEqual(out["frontend"], "true")
        self.assertEqual(out["rust"], "false")
        self.assertEqual(out["phone"], "false")
        self.assertEqual(out["root_inputs"], "false")

    def test_root_input_forces_full_suite(self):
        for root_file in ("package.json", "pnpm-lock.yaml", "tsconfig.json", "vite.config.ts", "src/test/setup.ts", "schemas/settings.schema.json"):
            with self.subTest(path=root_file):
                out = pr_select.select_pr("abc123", "def456", changed=[root_file])
                self.assertEqual(out["docs_only"], "false")
                self.assertEqual(out["frontend"], "true")
                self.assertEqual(out["root_inputs"], "true")

    def test_shared_rust_events_file_selects_both_rust_and_frontend_full_suite(self):
        # Adversarial selection proof: changing src-tauri/src/events.rs must select
        # both Rust and frontend AND force full Vitest (root_inputs=true) because
        # scripts/events-contract.test.mjs reads it via fs.readFileSync, not JS import.
        out = pr_select.select_pr("abc123", "def456", changed=["src-tauri/src/events.rs"])
        self.assertEqual(out["rust"], "true")
        self.assertEqual(out["frontend"], "true")
        self.assertEqual(out["root_inputs"], "true")

    def test_css_file_forces_full_frontend_suite_for_fs_read_tests(self):
        out = pr_select.select_pr("abc123", "def456", changed=["src/styles/app.css"])
        self.assertEqual(out["frontend"], "true")
        self.assertEqual(out["root_inputs"], "true")

    def test_shared_desktop_type_selects_phone_too(self):
        out = pr_select.select_pr("abc123", "def456", changed=["src/types/orchestration.ts"])
        self.assertEqual(out["frontend"], "true")
        self.assertEqual(out["phone"], "true")

    def test_workflow_change_selects_ci_policy_and_root_inputs(self):
        out = pr_select.select_pr("abc123", "def456", changed=[".github/workflows/pr-ci.yml"])
        self.assertEqual(out["ci_policy"], "true")
        self.assertEqual(out["root_inputs"], "true")

    def test_portable_platform_profiles_and_all_terminal_drop_transitive_deps_request_zsh(self):
        out = pr_select.select_pr("abc123", "def456", changed=["packages/portable/src/platformProfiles.ts"])
        self.assertEqual(out["frontend"], "true")
        self.assertEqual(out["root_inputs"], "false")
        self.assertEqual(out["needs_zsh"], "true")

        # Walk the real static import closure of terminalDrop.test.ts so any new
        # transitive dependency added later also keeps `needs_zsh=true` on PRs.
        pending = [ROOT / "src/lib/terminalDrop.test.ts"]
        visited: set[Path] = set()
        while pending:
            current = pending.pop()
            if current in visited:
                continue
            visited.add(current)
            rel = current.relative_to(ROOT).as_posix()
            with self.subTest(dep=rel):
                selected = pr_select.select_pr("abc123", "def456", changed=[rel])
                self.assertEqual(selected["needs_zsh"], "true", f"{rel} reaches terminalDrop.test.ts and needs zsh")
            if current.suffix == ".json":
                continue
            text = current.read_text(encoding="utf-8")
            for spec in IMPORT_SPEC.findall(text):
                resolved = _resolve_ts_import(current, spec)
                if resolved is not None and resolved not in visited:
                    pending.append(resolved)
        self.assertIn(ROOT / "packages/portable/src/platformProfiles.ts", visited)


if __name__ == "__main__":
    unittest.main()
