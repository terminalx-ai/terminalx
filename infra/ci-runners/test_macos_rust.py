"""Exercise the selector against real Git histories, and its rules against this tree."""

import importlib.util
from pathlib import Path
import os
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("macos_rust", Path(__file__).with_name("macos-rust.py"))
selector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(selector)

ROOT = Path(__file__).resolve().parents[2]
LONG_APPLE_FUNCTION = '#[cfg(target_os = "macos")]\nfn apple() {\n' + "".join(f"    step({n});\n" for n in range(40)) + "}\n"
LONG_SHARED_FUNCTION = "fn shared() {\n" + "".join(f"    step({n});\n" for n in range(40)) + "}\n"
# run-all.mjs as it stands: the checks, then the ones left to macOS, each with its reason.
RUN_ALL = (
    'export const checks = [\n  "chat-find", "chat-scrollbar",\n];\n'
    'export const macOnly = new Map([\n  ["chat-scrollbar", "measures macOS\'s overlay scrollbars"],\n]);\n'
)


class Fixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        previous = os.getcwd()
        os.chdir(self.temp.name)
        self.addCleanup(os.chdir, previous)
        self.git("init", "-q")
        self.git("config", "user.name", "CI selector test")
        self.git("config", "user.email", "test@example.invalid")
        self.write("src-tauri/src/platform.rs", '#[cfg(target_os = "macos")]\nfn apple() {}\n')
        self.write("src-tauri/src/computer/mod.rs", '#[cfg(target_os = "macos")]\nmod helper;\n')
        self.write("src-tauri/src/computer/helper.rs", "fn helper() {}\n")
        self.write("src-tauri/src/long.rs", LONG_APPLE_FUNCTION + "\n" + LONG_SHARED_FUNCTION)
        self.write("src-tauri/src/startup/macos.rs", "fn launch() {}\n")
        self.write("src/app.ts", "export {};\n")
        self.write("scripts/webkit/run-all.mjs", RUN_ALL)
        self.write("scripts/webkit/harness.mjs", 'const stub = await read("./tauri-stub.js");\n')
        self.write("scripts/webkit/tauri-stub.js", "window.stub = 1;\n")
        self.write("scripts/webkit/chat-scrollbar.mjs", 'import { launch } from "./harness.mjs";\n')
        self.write("scripts/webkit/chat-find.mjs", 'import { launch } from "./harness.mjs";\nimport "./find-only.mjs";\n')
        self.write("scripts/webkit/find-only.mjs", "export {};\n")
        self.commit()
        self.base = self.git("rev-parse", "HEAD").strip()

    def git(self, *args):
        return subprocess.check_output(["git", *args], encoding="utf-8")

    def write(self, path, text):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(text, encoding="utf-8")

    def commit(self):
        self.git("add", ".")
        self.git("commit", "-q", "--allow-empty", "-m", "fixture")


class MacosRustSelection(Fixture):
    def selected(self):
        self.commit()
        return selector.select(self.base, "HEAD")

    def test_frontend_only_does_not_select(self):
        self.write("src/app.ts", "export const value = 1;\n")
        self.assertEqual(self.selected(), [])

    def test_shared_rust_without_apple_code_does_not_select(self):
        self.write("src-tauri/src/shared.rs", "fn shared() {}\n")
        self.assertEqual(self.selected(), [])

    def test_new_apple_cfg_selects(self):
        path = "src-tauri/src/new.rs"
        self.write(path, '#[cfg(all(unix, target_os = "macos"))]\nfn apple() {}\n')
        self.assertEqual(self.selected(), [path])

    def test_removing_last_cfg_still_selects(self):
        path = "src-tauri/src/platform.rs"
        self.write(path, "fn shared() {}\n")
        self.assertEqual(self.selected(), [path])

    def test_rename_still_selects_deleted_macos_path(self):
        self.git("mv", "src-tauri/src/platform.rs", "src-tauri/src/shared.rs")
        self.write("src-tauri/src/shared.rs", "fn shared() {}\n")
        self.assertIn("src-tauri/src/platform.rs", self.selected())

    def test_apple_only_module_selects_without_a_cfg_of_its_own(self):
        path = "src-tauri/src/startup/macos.rs"
        self.write(path, "fn launch() { panic!(); }\n")
        self.assertEqual(self.selected(), [path])

    def test_change_deep_inside_an_apple_function_selects(self):
        path = "src-tauri/src/long.rs"
        self.write(path, (LONG_APPLE_FUNCTION + "\n" + LONG_SHARED_FUNCTION).replace("    step(30);\n}\n\nfn shared", "    other(30);\n}\n\nfn shared", 1).replace("step(30);", "other(30);", 1))
        self.assertEqual(self.selected(), [path])

    def test_change_far_from_the_apple_cfg_in_the_same_file_selects(self):
        # A change anywhere in a file can break its Apple branch: the whole file counts, not the lines near the cfg.
        path = "src-tauri/src/long.rs"
        text = LONG_APPLE_FUNCTION + "\n" + LONG_SHARED_FUNCTION
        head, _, tail = text.rpartition("step(30);")
        self.write(path, head + "other(30);" + tail)
        self.assertEqual(self.selected(), [path])

    def test_a_name_git_would_quote_still_selects(self):
        for path in ("src-tauri/src/with space.rs", "src-tauri/src/caf\u00e9.rs"):
            self.write(path, '#[cfg(target_os = "macos")]\nfn apple() {}\nfn shared() {}\n')
        self.commit()
        for path in ("src-tauri/src/with space.rs", "src-tauri/src/caf\u00e9.rs"):
            self.write(path, '#[cfg(target_os = "macos")]\nfn apple() {}\nfn shared() { changed(); }\n')
        self.assertEqual(self.selected(), ["src-tauri/src/caf\u00e9.rs", "src-tauri/src/with space.rs"])

    def test_restored_macos_inputs_select(self):
        for path in ("scripts/verify_packaged_icons.py", ".nvmrc", "src-tauri/capabilities/default.json", "src-tauri/src/transcription/native-detector/build.rs"):
            self.write(path, "changed\n")
        self.assertEqual(len(self.selected()), 4)

    def test_native_and_build_inputs_select(self):
        for path in ("native/helper.swift", "src-tauri/Cargo.lock", "rust-toolchain.toml"):
            self.write(path, "changed\n")
        self.assertEqual(len(self.selected()), 3)

    def test_approval_wrapper_and_its_tests_select_without_an_apple_cfg(self):
        paths = ["src-tauri/src/harness/read_only.rs", "src-tauri/src/harness/read_only_security_tests.rs"]
        for path in paths:
            self.write(path, "fn portable_approval_guard() {}\n")
        self.assertEqual(self.selected(), paths)

    def test_base_branch_changes_are_not_pr_changes(self):
        self.write("src/app.ts", "export const value = 1;\n")
        self.commit()
        head = self.git("rev-parse", "HEAD").strip()
        self.git("checkout", "-qb", "other", self.base)
        self.write("src-tauri/src/platform.rs", "fn other() {}\n")
        self.commit()
        self.assertEqual(selector.select("HEAD", head), [])

    def test_batched_cat_file_matches_single_file_semantics_across_large_diff(self):
        # Mix added, deleted, renamed, empty, binary-like, non-Rust, and many Rust files.
        expected = []
        for i in range(150):
            path = f"src-tauri/src/bulk/file_{i:03d}.rs"
            if i % 10 == 0:
                self.write(path, '#[cfg(target_os = "macos")]\nfn apple() {}\n')
                expected.append(path)
            elif i % 10 == 1:
                self.write(path, "")
            else:
                self.write(path, f"fn shared_{i}() {{}}\n")
        self.write("src-tauri/src/bulk/notes.txt", '#[cfg(target_os = "macos")]\n')
        self.write("src-tauri/src/bulk/deleted_apple.rs", '#[cfg(target_vendor = "apple")]\nfn gone() {}\n')
        self.write("src-tauri/src/bulk/deleted_plain.rs", "fn gone_plain() {}\n")
        self.commit()
        before_batch = self.git("rev-parse", "HEAD").strip()

        # Delete one apple and one non-apple file, rename an apple file, and add new ones.
        self.git("rm", "-q", "src-tauri/src/bulk/deleted_apple.rs", "src-tauri/src/bulk/deleted_plain.rs")
        self.git("mv", "src-tauri/src/bulk/file_000.rs", "src-tauri/src/bulk/renamed_target.rs")
        self.write("src-tauri/src/bulk/renamed_target.rs", "fn now_plain() {}\n")
        self.write("src-tauri/src/bulk/added_apple.rs", '#[cfg(target_os = "macos")]\nfn added() {}\n')
        self.write("src-tauri/src/bulk/added_plain.rs", "fn added_plain() {}\n")
        self.commit()

        # Verify against the whole base..HEAD and before_batch..HEAD ranges.
        base_diff = selector.changed_files(self.base, "HEAD")[1]
        self.assertEqual(
            selector.holds_an_apple_cfg(self.base, "HEAD", base_diff),
            sorted(set(expected) - {"src-tauri/src/bulk/file_000.rs"} | {"src-tauri/src/bulk/added_apple.rs"}),
        )
        batch_diff = selector.changed_files(before_batch, "HEAD")[1]
        self.assertEqual(
            selector.holds_an_apple_cfg(before_batch, "HEAD", batch_diff),
            sorted(["src-tauri/src/bulk/added_apple.rs", "src-tauri/src/bulk/deleted_apple.rs", "src-tauri/src/bulk/file_000.rs"]),
        )

    def test_unreadable_file_on_both_sides_still_selects_conservatively(self):
        self.assertEqual(
            selector.holds_an_apple_cfg(self.base, "HEAD", ["src-tauri/src/does_not_exist_anywhere.rs", "src/not_rust.ts"]),
            ["src-tauri/src/does_not_exist_anywhere.rs"],
        )

    def test_empty_path_list_returns_empty(self):
        self.assertEqual(selector.holds_an_apple_cfg(self.base, "HEAD", []), [])
        self.assertEqual(selector.read_blobs([]), [])

    def test_blobless_partial_clone_batches_missing_promisor_blobs_in_one_fetch(self):
        origin = Path(self.temp.name) / "origin.git"
        self.git("init", "-q", "--bare", "--initial-branch=main", str(origin))
        self.git("-C", str(origin), "config", "uploadpack.allowFilter", "true")
        self.git("-C", str(origin), "config", "uploadpack.allowAnySHA1InWant", "true")
        self.git("remote", "add", "origin", f"file://{origin}")
        for i in range(6):
            self.write(f"src-tauri/src/p_{i}.rs", f'#[cfg(target_os = "macos")]\nfn v1_{i}() {{}}\n')
        self.commit()
        v1 = self.git("rev-parse", "HEAD").strip()
        for i in range(6):
            self.write(f"src-tauri/src/p_{i}.rs", f"fn v2_{i}() {{}}\n")
        self.commit()
        v2 = self.git("rev-parse", "HEAD").strip()
        self.git("push", "-q", "origin", "HEAD:refs/heads/main")

        clone = Path(self.temp.name) / "blobless"
        self.git("clone", "-q", "--filter=blob:none", f"file://{origin}", str(clone))
        previous = os.getcwd()
        os.chdir(clone)
        try:
            fetches = []
            real_run = subprocess.run

            def spy_run(cmd, *args, **kwargs):
                if isinstance(cmd, list) and len(cmd) >= 2 and cmd[0] == "git" and cmd[1] == "fetch":
                    fetches.append((cmd, kwargs.get("input")))
                return real_run(cmd, *args, **kwargs)

            subprocess.run = spy_run
            try:
                changed = [f"src-tauri/src/p_{i}.rs" for i in range(6)]
                selected = selector.holds_an_apple_cfg(v1, v2, changed)
            finally:
                subprocess.run = real_run

            self.assertEqual(selected, sorted(changed))
            self.assertEqual(len(fetches), 1, "expected one batched promisor fetch for all missing historical blobs")
            self.assertIn("--stdin", fetches[0][0])
            self.assertEqual(len(fetches[0][1].decode().splitlines()), 6)
        finally:
            os.chdir(previous)


class WhatAChangeNeeds(Fixture):
    def needs(self, *paths):
        for path in paths:
            self.write(path, "changed\n")
        self.commit()
        return {name for name, found in selector.answers(self.base, "HEAD").items() if found}

    def test_each_kind_of_change_runs_its_own_jobs(self):
        for paths, expected in [
            (["docs/NOTES.md"], set()),
            (["README.md", "docs/screens/one.png"], set()),
            (["src/components/App.tsx"], {"frontend"}),
            (["scripts/webkit/run-all.mjs"], {"frontend", "mac-webkit"}),
            # A WebKit check that runs on Linux, and a file only it loads: the Linux parts alone.
            (["scripts/webkit/chat-find.mjs", "scripts/webkit/find-only.mjs"], {"frontend"}),
            # A mac-only check, what it loads, and what it loads in turn.
            (["scripts/webkit/chat-scrollbar.mjs"], {"frontend", "mac-webkit"}),
            (["scripts/webkit/harness.mjs"], {"frontend", "mac-webkit"}),
            (["scripts/webkit/tauri-stub.js"], {"frontend", "mac-webkit"}),
            # What it renders, and what every mac-only check renders; not what none of them does.
            (["src/components/chat/Chat.tsx"], {"frontend", "mac-webkit"}),
            (["src/styles/app.css"], {"frontend", "mac-webkit"}),
            (["pnpm-lock.yaml"], {"frontend", "phone", "mac-webkit"}),
            (["src/components/settings/ShortcutsTab.tsx"], {"frontend"}),
            (["src/components/changes/PrConversation.tsx"], {"frontend"}),
            (["mobile/app/index.tsx", "mobile/app.json"], {"phone"}),
            # The desktop imports from the phone app's sources, and the root Vitest run includes their tests.
            (["mobile/src/ui/transcript-rows.ts"], {"phone", "frontend"}),
            (["src-tauri/src/shared.rs"], {"rust"}),
            (["src-tauri/serve/tests/owner_pretool.rs"], {"rust"}),
            (["src-tauri/src/startup/macos.rs"], {"rust", "required"}),
            (["native/computer-use-macos/Sources/main.swift"], {"rust", "frontend", "required"}),
            (["src-tauri/Cargo.lock"], {"rust", "required"}),
            # Read from both sides: a Rust test and a frontend test hold each other to these.
            (["packages/portable/src/sessionStatusCases.json"], {"rust", "frontend", "phone"}),
            (["src-tauri/src/remote/protocol.rs"], {"rust", "frontend"}),
            (["src/lib/fixtures/cloudWorkspaceList.server.json"], {"rust", "frontend"}),
            (["scripts/remote-runtime/fake-claude"], {"rust", "frontend"}),
            # Nothing else shows the jobs themselves still work.
            ([".github/workflows/ci.yml"], {"required", "rust", "frontend", "phone", "mac-webkit"}),
            (["infra/ci-runners/macos-rust.py"], {"required", "rust", "frontend", "phone", "mac-webkit"}),
            (["docs/NOTES.md", "mobile/app/index.tsx", "src-tauri/src/shared.rs"], {"phone", "rust"}),
        ]:
            with self.subTest(paths=paths):
                self.git("checkout", "-q", "--detach", self.base)
                self.assertEqual(self.needs(*paths), expected)

    def test_a_deleted_file_counts(self):
        self.git("rm", "-q", "src/app.ts")
        self.assertEqual(self.needs("docs/NOTES.md"), {"frontend"})

    def test_a_check_moved_to_mac_only_selects_its_script(self):
        # Moved in this change: the check's script selects on the head's list, and run-all.mjs itself selects.
        self.write("scripts/webkit/run-all.mjs", RUN_ALL.replace('  ["chat-scrollbar",', '  ["chat-find", "x"],\n  ["chat-scrollbar",'))
        self.commit()
        self.base = self.git("rev-parse", "HEAD").strip()
        self.assertEqual(self.needs("scripts/webkit/find-only.mjs"), {"frontend", "mac-webkit"})

    def test_a_check_moved_off_mac_only_still_selects_in_that_change(self):
        # Read from the base too: the change that takes a check off the list still runs it on macOS once.
        self.write("scripts/webkit/run-all.mjs", RUN_ALL.replace('  ["chat-scrollbar", "measures macOS\'s overlay scrollbars"],\n', '  ["chat-find", "x"],\n'))
        self.write("scripts/webkit/chat-scrollbar.mjs", "changed\n")
        self.commit()
        found = selector.answers(self.base, "HEAD")["mac-webkit"]
        self.assertEqual(found, ["scripts/webkit/chat-scrollbar.mjs", "scripts/webkit/run-all.mjs"])

    def test_a_mac_only_check_with_no_rendered_paths_selects_on_every_frontend_change(self):
        self.write("scripts/webkit/run-all.mjs", RUN_ALL.replace('  ["chat-scrollbar",', '  ["not-yet-placed", "x"],\n  ["chat-scrollbar",'))
        self.commit()
        self.base = self.git("rev-parse", "HEAD").strip()
        self.assertEqual(self.needs("src/components/settings/ShortcutsTab.tsx"), {"frontend", "mac-webkit"})

    def test_an_unreadable_mac_only_list_selects_on_every_frontend_change(self):
        for text in ("export const checks = [];\n", 'export const macOnly = new Map(entries);\n'):
            with self.subTest(text=text):
                self.git("checkout", "-q", "--detach", self.base)
                self.write("scripts/webkit/run-all.mjs", text)
                self.commit()
                head = self.git("rev-parse", "HEAD").strip()
                self.write("src/components/settings/ShortcutsTab.tsx", "changed\n")
                self.commit()
                self.assertEqual(selector.answers(head, "HEAD")["mac-webkit"], ["src/components/settings/ShortcutsTab.tsx"])
        self.git("checkout", "-q", "--detach", self.base)
        self.git("rm", "-q", "scripts/webkit/run-all.mjs")
        self.commit()
        head = self.git("rev-parse", "HEAD").strip()
        self.write("src/components/changes/PrConversation.tsx", "changed\n")
        self.commit()
        self.assertEqual(selector.answers(head, "HEAD")["mac-webkit"], ["src/components/changes/PrConversation.tsx"])

    def test_mac_webkit_rules_fails_closed_when_a_script_batch_read_fails(self):
        # run-all.mjs succeeds, then a later batch fails (returns None): must fall back to FRONTEND
        # instead of silently dropping transitive script dependencies.
        real_read_blobs = selector.read_blobs
        calls = {"n": 0}

        def failing_second_batch(specs):
            calls["n"] += 1
            if calls["n"] == 1:
                return real_read_blobs(specs)
            return [None] * len(specs)

        selector.read_blobs = failing_second_batch
        try:
            rules = selector.mac_webkit_rules(self.base)
        finally:
            selector.read_blobs = real_read_blobs
        self.assertTrue(set(selector.FRONTEND).issubset(rules))

    def run_main(self, *args):
        output = Path(self.temp.name) / "github-output"
        output.write_text("", encoding="utf-8")
        script = Path(__file__).with_name("macos-rust.py")
        printed = subprocess.check_output(["python3", str(script), *args], env={**os.environ, "GITHUB_OUTPUT": str(output)}, text=True)
        return printed, dict(line.split("=") for line in output.read_text(encoding="utf-8").split())

    def test_a_pull_request_gets_every_answer(self):
        self.write("mobile/app/index.tsx", "changed\n")
        self.commit()
        _, written = self.run_main("--base", self.base, "--head", "HEAD")
        self.assertEqual(written, {"required": "false", "rust": "false", "frontend": "false", "phone": "true", "mac-webkit": "false"})

    def test_every_other_run_gets_everything(self):
        # The macOS WebKit job among them: every push to main, nightly and manual run.
        _, written = self.run_main("--all")
        self.assertEqual(written, {"required": "true", "rust": "true", "frontend": "true", "phone": "true", "mac-webkit": "true"})

    def test_the_macos_filters_are_one_line_of_arguments(self):
        printed, written = self.run_main("--filters")
        self.assertEqual(printed.split(), list(selector.MACOS_FILTERS))
        self.assertEqual(written, {})


class RulesAgainstThisTree(unittest.TestCase):
    """The lists in macos-rust.py are written by hand; these fail when the source outgrows them."""

    def test_the_rules_cover_this_tree(self):
        for what, missing in selector.gaps(ROOT).items():
            with self.subTest(what=what):
                self.assertEqual(missing, [])

    def test_every_listed_apple_only_module_exists(self):
        files = subprocess.check_output(["git", "-C", str(ROOT), "ls-files", "src-tauri"], encoding="utf-8").split("\n")
        for module in selector.APPLE_ONLY:
            with self.subTest(module=module):
                self.assertTrue(any(f == module or f.startswith(module) for f in files), "no such module: remove it from APPLE_ONLY")

    def test_every_mac_only_check_and_what_it_renders_is_in_this_tree(self):
        names = selector.mac_only_checks((ROOT / selector.RUN_ALL).read_text(encoding="utf-8"))
        self.assertIsNotNone(names, "run-all.mjs's macOnly could not be read")
        self.assertEqual(sorted(selector.MAC_WEBKIT_RENDERS), sorted(names), "MAC_WEBKIT_RENDERS names the checks in macOnly, no more")
        files = subprocess.check_output(["git", "-C", str(ROOT), "ls-files"], encoding="utf-8").split("\n")
        for path in [*selector.MAC_WEBKIT_SHELL, *(p for paths in selector.MAC_WEBKIT_RENDERS.values() for p in paths)]:
            with self.subTest(path=path):
                self.assertTrue(any(f == path or f.startswith(path) for f in files), "no such path: a rule that matches nothing selects nothing")
        rules = selector.mac_webkit_rules("HEAD", lambda path: selector.read_tree(ROOT, path))
        for name in names:
            with self.subTest(check=name):
                self.assertIn(f"scripts/webkit/{name}.mjs", rules)
        self.assertIn("scripts/webkit/harness.mjs", rules)

    def test_every_macos_filter_names_a_module(self):
        files = subprocess.check_output(["git", "-C", str(ROOT), "ls-files", "src-tauri/src"], encoding="utf-8").split("\n")
        for name in selector.MACOS_FILTERS:
            with self.subTest(filter=name):
                self.assertTrue(any(f.startswith(selector.filter_path(name)) for f in files), "a filter that matches no module runs no test")


class RulesAgainstAGrowingTree(Fixture):
    """The same checks do fail: each kind of gap, made in a small tree."""

    def gaps(self):
        self.commit()
        return selector.gaps(".")

    def test_an_unlisted_apple_only_module_is_found(self):
        gaps = self.gaps()
        self.assertEqual(gaps["Apple-only modules not in APPLE_ONLY"], ["src-tauri/src/computer/helper.rs"])

    def test_an_inline_apple_only_module_and_a_file_wide_cfg_are_found(self):
        self.write("src-tauri/src/sound.rs", '#[cfg(target_os = "macos")]\npub(crate) mod mac {\n}\n')
        self.write("src-tauri/src/tray/mod.rs", '#![cfg(target_vendor = "apple")]\n')
        self.write("src-tauri/src/linux.rs", '#[cfg(not(target_os = "macos"))]\nmod other;\n')
        self.write("src-tauri/src/linux/other.rs", "")
        found = self.gaps()["Apple-only modules not in APPLE_ONLY"]
        self.assertEqual(found, ["src-tauri/src/computer/helper.rs", "src-tauri/src/sound.rs", "src-tauri/src/tray/mod.rs"])

    def test_a_file_with_an_apple_cfg_under_no_filter_is_found(self):
        self.assertEqual(self.gaps()["files with an Apple cfg under no macOS test filter"], ["src-tauri/src/long.rs", "src-tauri/src/platform.rs"])

    def test_a_path_a_rust_test_reads_is_found(self):
        self.write("docs/PROTOCOL.md", "text\n")
        self.write("website/pricing.json", "{}\n")
        self.write("src-tauri/src/protocol.rs", 'const DOC: &str = include_str!("../../docs/PROTOCOL.md");\n')
        self.write("src-tauri/serve/tests/prices.rs", 'fn prices() { read(concat!(env!("CARGO_MANIFEST_DIR"), "/../../website/pricing.json")); }\n')
        # Named, or not a file in the repository: neither is a gap.
        self.write("packages/portable/src/cases.json", "{}\n")
        self.write("src-tauri/src/cases.rs", 'const A: &str = include_str!("../../packages/portable/src/cases.json");\nconst B: &str = "../notes.md";\n')
        self.assertEqual(self.gaps()["paths a Rust source reads that RUST does not name"], ["docs/PROTOCOL.md", "website/pricing.json"])

    def test_a_path_a_frontend_test_reads_is_found(self):
        self.write("src-tauri/src/wire.rs", "")
        self.write("docs/KEYS.md", "text\n")
        self.write("docs/ROOT_REL.md", "text\n")
        self.write("src/lib/wire.test.ts", 'read("src-tauri/src/wire.rs"); read(`../../docs/KEYS.md`); read("./docs/ROOT_REL.md"); import "../lib/other";\n')
        # The phone app's tests are not the frontend jobs'.
        self.write("mobile/src/wire.test.ts", 'read("../../docs/KEYS.md");\n')
        self.assertEqual(self.gaps()["paths a frontend test reads that FRONTEND does not name"], ["docs/KEYS.md", "docs/ROOT_REL.md", "src-tauri/src/wire.rs"])

    def test_a_file_the_desktop_frontend_imports_from_outside_is_found(self):
        self.write("src-tauri/src/store/reserved.json", "{}\n")
        self.write("src-tauri/icons/64.png", "png\n")
        self.write("src/lib/reserved.ts", 'import reserved from "../../src-tauri/src/store/reserved.json";\nimport other from "./other";\n')
        self.write("src/components/Start.tsx", 'import icon from "../../src-tauri/icons/64.png?url";\n')
        self.assertEqual(self.gaps()["files the desktop frontend imports that FRONTEND does not name"], ["src-tauri/src/store/reserved.json"])

    def test_a_desktop_file_the_phone_app_imports_is_found(self):
        self.write("src/types/sessions.ts", "export type S = 1;\n")
        self.write("src/types/bots.ts", "export type B = 1;\n")
        self.write("mobile/src/data/api.ts", 'import type { S } from "../../../src/types/sessions";\nexport type T = import("../../../src/types/bots").B;\n')
        self.assertEqual(self.gaps()["files the phone app imports that PHONE does not name"], ["src/types/sessions.ts"])

    def test_an_apple_only_path_dependency_is_found(self):
        self.write("src-tauri/Cargo.toml", '[package]\nname = "x"\n[target.\'cfg(target_os = "macos")\'.dependencies]\nmetal = { path = "src/metal" }\nobjc = "1"\n[target.\'cfg(unix)\'.dependencies]\nposix = { path = "src/posix" }\n')
        self.assertEqual(self.gaps()["Apple-only path dependencies that MACOS does not name"], ["src-tauri/src/metal"])

    def test_a_mac_only_check_without_rendered_paths_is_found(self):
        self.write("scripts/webkit/run-all.mjs", RUN_ALL.replace('  ["chat-scrollbar",', '  ["not-yet-placed", "x"],\n  ["chat-scrollbar",'))
        self.assertEqual(self.gaps()["mac-only WebKit checks MAC_WEBKIT_RENDERS does not name"], ["not-yet-placed"])

    def test_a_script_the_macos_job_runs_is_found(self):
        self.write("scripts/sign.py", "import sign_lib\nimport os\n")
        self.write("scripts/sign_lib.py", "")
        self.write("scripts/lint.py", "")
        self.write(".github/workflows/ci.yml", "jobs:\n  frontend:\n    steps:\n      - run: python3 scripts/lint.py\n  macos-native:\n    steps:\n      - run: python3 scripts/sign.py\n  check:\n    steps: []\n")
        self.assertEqual(self.gaps()["scripts the macOS job runs that MACOS does not name"], ["scripts/sign.py", "scripts/sign_lib.py"])


if __name__ == "__main__":
    unittest.main()
