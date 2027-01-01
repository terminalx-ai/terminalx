"""Guard the CI security and performance contract, including negative policy fixtures.

This checks the checked-in workflows, not fork-controlled copies of them. Access
to registered runners still needs the external boundary in CI-RUNNERS.md.
"""
from copy import deepcopy
from functools import cache
import json
import os
from pathlib import Path
import re
import subprocess
import tomllib
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github/workflows/ci.yml"
RUN_ALL = ROOT / "scripts/webkit/run-all.mjs"
NEXTEST = ROOT / "src-tauri/.config/nextest.toml"
SERVE_TESTS = ROOT / "src-tauri/serve/tests"
HOSTED = {"ubuntu-latest", "ubuntu-24.04-arm", "macos-latest", "windows-latest"}
MAIN_RUNNER = "${{ github.ref == 'refs/heads/main' && contains(fromJSON('[\"push\",\"schedule\",\"workflow_dispatch\"]'), github.event_name) && vars.CI_LINUX_RUNNER || 'ubuntu-latest' }}"
CACHE_SCOPE = "${{ github.ref == 'refs/heads/main' && 'main' || format('run-{0}', github.run_id) }}"

# Only these jobs may be skipped by the selector, each on one answer, and
# `check` / `check-macos` accept a skip only when that answer was "false".
SELECTED = {
    "linux-rust": "rust",
    "linux-rust-build": "rust",
    "linux-rust-tests": "rust",
    "linux-rust-extras": "rust",
    "headless-serve": "rust",
    "serve-tests-build": "rust",
    "serve-tests": "rust",
    "machines-e2e": "machines",
    "vitest": "frontend",
    "webkit-layout-linux": "frontend",
    "phone-app": "phone",
    "macos-native": "required",
    "machine-compat": "machines",
    "webkit-mac-only": "mac-webkit",
}
ANSWERS = ["required", "rust", "frontend", "phone", "mac-webkit", "machines"]
MACOS_NATIVE = {"macos-native"}
MACOS = {"macos-native", "machine-compat", "webkit-mac-only"}
NOT_HELD = ["macos-native", "machine-compat", "webkit-mac-only"]
WEBKIT_PARTS = ["1", "2", "3", "4", "5", "6"]
WEBKIT_PART_RUN = "node scripts/webkit/run-all.mjs --shard ${{ matrix.part }}/6"
WEBKIT_MAC_RUN = "node scripts/webkit/run-all.mjs --only mac-only"
# The Linux library suite runs in 4 shards from a single prebuilt nextest archive;
# binaries/doc tests and local-ui run in parallel in linux-rust-extras.
RUST_LIB_PARTS = ["1", "2", "3", "4"]
RUST_EXTRA_PARTS = ["binaries", "local-ui"]
LIBRARY_PART = (
    'set -o pipefail\n'
    'mkdir -p "$RUNNER_TEMP/nextest-run"\n'
    'cargo nextest run --archive-file "$RUNNER_TEMP/raccoon-lib-tests.tar.zst" '
    '--workspace-remap . --extract-to "$RUNNER_TEMP/nextest-run" --extract-overwrite '
    '--profile ci --partition count:${{ matrix.part }}/4 2>&1 | tee "$RUNNER_TEMP/nextest.log"\n'
)
VITEST_PARTS = ["1", "2", "3", "4"]
SERVE_PARTS = ["1", "2"]
LOCK = "${{ hashFiles('src-tauri/Cargo.lock') }}"
CACHE_MISS = "!endsWith(steps.cargo-cache.outputs.cache-matched-key, hashFiles('src-tauri/Cargo.lock'))"
CLEAN = "cargo clean --locked -p raccoon -p terminalx-serve && rm -rf target/debug/incremental"
ASIDE = f'mv target "$RUNNER_TEMP/target"\ncp -cpR "$RUNNER_TEMP/target" target\n{CLEAN}\n'
PUT_BACK = 'test -d "$RUNNER_TEMP/target"\nrm -rf target && mv "$RUNNER_TEMP/target" target\n'
BUILD_ONCE = ROOT / "infra/ci-runners/cargo-build-once.sh"
BUILD_ONCE_COMMANDS = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'if [ "$#" -eq 0 ]; then',
    '  echo "usage: cargo-build-once.sh <cargo test target arguments>, for example --lib" >&2',
    "  exit 2",
    "fi",
    'dir="${RUNNER_TEMP:-$(mktemp -d)}"',
    'cargo test --locked "$@" --no-run --message-format=json-render-diagnostics > "$dir/build.jsonl"',
    "out_dir=$(jq -r 'select(.reason == \"build-script-executed\" and (.package_id | test(\"[#/]raccoon@\"))) | .out_dir' \"$dir/build.jsonl\")",
    'test -d "$out_dir"',
    'find "$out_dir" -type f -exec touch -t 200001010000 {} +',
    "cargo test --locked \"$@\" --no-run -v --message-format=json 2> \"$dir/fresh.log\" | jq -s -e '[.[] | select(.reason == \"compiler-artifact\")] | (length > 0) and all(.fresh)' || { sed -E 's/\\x1b\\[[0-9;]*m//g' \"$dir/fresh.log\" | grep -E '^ *Dirty' | cut -c1-600; exit 1; }",
]
BUILD_ONCE_CALLS = {
    "macos-native": "../infra/ci-runners/cargo-build-once.sh --lib",
    "linux-rust-extras": "../infra/ci-runners/cargo-build-once.sh --bins --test '*'",
}
# The cargo cache each job restores. linux-rust-extras and serve-tests restore
# their matching build caches (linux-rust-tests for desktop binaries,
# headless-serve for local-ui and serve-tests) and save none.
CARGO_CACHES = {
    "linux-rust": "linux-rust",
    "linux-rust-build": "linux-rust-tests",
    "linux-rust-extras": "${{ matrix.part == 'local-ui' && 'headless-serve' || 'linux-rust-tests' }}",
    "macos-native": "macos-native",
    "headless-serve": "headless-serve",
    "serve-tests-build": "headless-serve",
    "machine-compat": "machine-compat",
    "machines-e2e": "machines-e2e",
    "desktop-platforms": "desktop-platforms",
}
CARGO_RESTORE_ONLY = {"linux-rust-extras", "serve-tests-build"}
SERVE_ELSEWHERE = {
    "machine_compat": "machine-compat",
    "machines_e2e": "machines-e2e",
    "machine_routes": "machines-e2e",
    "local_issue_start": "headless-serve",
}
SERVE_ARCHIVE = 'cargo nextest archive --locked --bins "${tests[@]}" --archive-file "$RUNNER_TEMP/serve-tests.tar.zst"'
SERVE_NEXTEST = (
    'set -o pipefail\n'
    '# Extract into `src-tauri` itself so `target/debug/terminalx-serve`\n'
    '# lands at the exact compile-time `env!("CARGO_BIN_EXE_terminalx-serve")` path.\n'
    'cargo nextest run --archive-file "$RUNNER_TEMP/serve-tests.tar.zst" '
    '--workspace-remap . --extract-to . --extract-overwrite '
    '--profile ci --partition count:${{ matrix.part }}/2 2>&1 | tee "$RUNNER_TEMP/nextest.log"\n'
)
SERVE_CARGO = ROOT / "src-tauri/serve/Cargo.toml"
FLAKY_SUMMARY = "grep -aE '^[[:space:]]*(FLAKY|LEAK)[[:space:]]' \"$RUNNER_TEMP/nextest.log\" | sort -u || echo \"none\""
STAND_IN = "mkdir -p dist && printf '<!doctype html><title>TerminalX</title>\\n' > dist/index.html"
WINDOWS_NIGHTLY_STEPS = (
    "Install cargo-nextest",
    "Windows library tests",
    "Windows frontend tests",
)
SERVE_DEDUP_BINARIES = (
    "owner_pretool", "local_lifetime", "local_handover", "session_parent",
    "machine_host", "headless_pair", "headless_update",
)


def without_harness():
    """The serve test binaries built with `harness = false`."""
    return sorted(test["name"] for test in tomllib.loads(SERVE_CARGO.read_text(encoding="utf-8")).get("test", []) if test.get("harness") is False)


def cargo_cache_key(name, scope, lock=LOCK):
    return f"ci-v8-{name}-{scope}-${{{{ runner.os }}}}-${{{{ runner.arch }}}}-${{{{ steps.toolchain.outputs.rustc }}}}-{lock}"


def load(path):
    return yaml.load(path.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)


@cache
def bash():
    """The bash a workflow's `run` script gets. On Windows a bare `bash` resolves to System32's WSL
    launcher before PATH is searched, so Git for Windows' own is used; its bin/bash.exe puts
    Git's POSIX tools on PATH."""
    if os.name != "nt":
        return "bash"
    found = subprocess.run(["git", "--exec-path"], capture_output=True, encoding="utf-8")
    for folder in Path(found.stdout.strip()).parents if found.returncode == 0 else ():
        if (folder / "bin/bash.exe").is_file() and (folder / "usr/bin").is_dir():
            return str(folder / "bin/bash.exe")
    raise unittest.SkipTest("workflow scripts need a POSIX bash; on Windows that is Git for Windows' bash, which was not found")


def gate_passes(workflow, needs, gate="check"):
    """Run the aggregate's own script against these job results."""
    script = workflow["jobs"][gate]["steps"][0]["run"]
    done = subprocess.run([bash(), "-c", script], env={**os.environ, "RESULTS": json.dumps(needs)}, capture_output=True)
    return done.returncode == 0


def results(workflow, skipped=(), ended=None, gate="check", **answers):
    """Every job succeeded and every answer was "true", but for `skipped`, `ended`, and `answers`."""
    needs = {name: {"result": "success", "outputs": {}} for name in workflow["jobs"][gate]["needs"]}
    if "macos-rust-changes" in needs:
        needs["macos-rust-changes"]["outputs"] = {answer: answers.get(answer, "true") for answer in ANSWERS}
    for name, result in {**{name: "skipped" for name in skipped}, **(ended or {})}.items():
        needs[name]["result"] = result
    return needs


def runs(job):
    return [step.get("run", "") for step in job["steps"]]


def webkit_gate_passes(workflow, needs):
    """Run webkit-layout's own verdict against these job results."""
    script = workflow["jobs"]["webkit-layout"]["steps"][0]["run"]
    done = subprocess.run([bash(), "-c", script], env={**os.environ, "RESULTS": json.dumps(needs)}, capture_output=True)
    return done.returncode == 0


def run_all_lists(arguments, platform):
    preload = f"data:text/javascript,Object.defineProperty(process,'platform',{{value:{json.dumps(platform)}}})"
    environment = {key: value for key, value in os.environ.items() if key != "WEBKIT_MAC_ONLY_TOO"}
    done = subprocess.run(["node", "--import", preload, str(RUN_ALL), *arguments, "--list"], cwd=ROOT, env=environment, capture_output=True, encoding="utf-8")
    assert done.returncode == 0, f"run-all.mjs {' '.join(arguments)} --list: {done.stderr}"
    return done.stdout.split()


def run_all_arguments(command):
    match = re.fullmatch(r"node scripts/webkit/run-all\.mjs((?: [^\s;&|]+)*)", command.strip())
    return match.group(1).split() if match else None


def webkit_runs(workflow):
    found = []
    for name, job in workflow["jobs"].items():
        for step in job["steps"]:
            run = step.get("run", "")
            if "run-all.mjs" not in run and "test:webkit-layout" not in run:
                continue
            assert "if" not in step, f"{name} runs its WebKit checks only sometimes"
            platform = "darwin" if job["runs-on"] == "macos-latest" else "linux"
            parts = job.get("strategy", {}).get("matrix", {}).get("part", [None])
            for part in parts:
                command = run.replace("${{ matrix.part }}", str(part))
                arguments = run_all_arguments(command)
                assert arguments is not None and "${{" not in command, f"{name} runs the WebKit checks in a way this test cannot read: {run!r}"
                found.append((f"{name} ({part})" if part else name, run_all_lists(arguments, platform)))
    return found


def validate_webkit_coverage(workflow):
    assert "WEBKIT_MAC_ONLY_TOO" not in str(workflow), "a Linux part that also runs the mac-only checks"
    every = run_all_lists([], "darwin")
    assert every, "run-all.mjs lists no checks"
    where = {}
    for job, names in webkit_runs(workflow):
        for name in names:
            where.setdefault(name, []).append(job)
    nowhere = [name for name in every if name not in where]
    twice = {name: jobs for name, jobs in where.items() if len(jobs) > 1}
    assert not nowhere, f"WebKit checks no job runs: {nowhere}"
    assert not twice, f"WebKit checks run twice: {twice}"
    assert set(where) == set(every), "a job runs a name the suite does not list"


def validate_common(workflow):
    assert workflow.get("permissions") == {"contents": "read"}, "workflow token must be read-only"
    for expression in re.findall(r"\$\{\{.*?\}\}", str(workflow), re.DOTALL):
        assert not re.search(r"\bsecrets\b", expression, re.IGNORECASE), "secret expression anywhere in workflow"
    assert not {"pull_request", "pull_request_target", "workflow_run"} & set(workflow["on"]), "disallowed trigger"
    allowed = {"NEXTEST_VERSION", "NEXTEST_SHA256"}
    assert not any(key.startswith("NEXTEST_") for key in workflow.get("env", {})), "a NEXTEST_ variable for the whole workflow"
    for name, job in workflow["jobs"].items():
        assert not any(key.startswith("NEXTEST_") for key in job.get("env", {})), f"a NEXTEST_ variable for job {name}"
        for step in job["steps"]:
            extra = {key for key in step.get("env", {}) if key.startswith("NEXTEST_")} - (allowed if step.get("name") == "Install cargo-nextest" else set())
            assert not extra, f"a NEXTEST_ variable in {name}: {sorted(extra)}"
            assert not re.search(r"NEXTEST_\w+=|--retries\b|--no-fail-fast\b.*--retries", step.get("run", "")), f"a retry set outside nextest.toml in {name}"
    for name, job in workflow["jobs"].items():
        assert "permissions" not in job, "job token escalation"
        assert "secrets" not in job, "job secrets"
        assert "continue-on-error" not in job, "required job failure ignored"
        for step in job["steps"]:
            action = step.get("uses", "")
            if action:
                assert re.fullmatch(r"[\w.-]+/[\w./-]+@[0-9a-f]{40}", action), "mutable action reference"
            inputs = step.get("with", {})
            if action.startswith("actions/checkout@"):
                assert inputs.get("persist-credentials") == "false", "checkout token persisted"
            if action.startswith("actions/setup-node@"):
                assert "cache" not in inputs, "implicit shared Node cache"
            assert "secrets." not in str(step), "secret expression"
            assert "continue-on-error" not in step, "required step failure ignored"
            if re.search(r"apt-get\b.*\binstall\b|playwright install --with-deps", step.get("run", "")):
                assert step["run"].startswith("sudo infra/ci-runners/apt-mirrors.sh && "), "a package install that leaves the runner's mirror as it is"
                assert any(s.get("uses", "").startswith("actions/checkout@") for s in job["steps"][: job["steps"].index(step)]), "the mirror script before the checkout"
            if re.search(r"apt-get\b.*\binstall\b", step.get("run", "")):
                calls = step["run"].count("apt-get ")
                assert calls and all(step["run"].count(option) == calls for option in ("Acquire::Retries=5", "Acquire::http::Timeout=30", "Acquire::https::Timeout=30")) and ("timeout-minutes" in step or "timeout-minutes" in job), "a package install without retries, a stall limit and a time limit of its own or its job's"


def save_condition(clean):
    assert clean.get("id"), "the clean step before a cache save has an id"
    prefix = "!cancelled() && " if clean.get("if", "").startswith("${{ !cancelled() && ") else ""
    return f"${{{{ {prefix}steps.{clean['id']}.outcome == 'success' }}}}"


def validate_cargo_saves(workflow):
    """Every job that saves a cargo cache saves only after its clean step succeeded."""
    saving = 0
    for name, job in workflow["jobs"].items():
        steps = job["steps"]
        for i, step in enumerate(steps):
            if "/save@" not in step.get("uses", "") or step.get("name") != "Save the cargo cache":
                continue
            saving += 1
            clean = steps[i - 1]
            assert clean.get("name") == "Leave this crate's own output out of the cache", f"{name}: the save comes right after the clean step"
            assert step.get("if") == save_condition(clean), f"{name}: the cache is saved only once its clean step succeeded"
    assert saving == len(CARGO_CACHES) - len(CARGO_RESTORE_ONLY), "every job that keeps a cargo cache saves it"


def validate_nextest_install(step, expected_check_cmd):
    assert re.fullmatch(r"\d+\.\d+\.\d+", step["env"]["NEXTEST_VERSION"]) and re.fullmatch(r"[0-9a-f]{64}", step["env"]["NEXTEST_SHA256"]), "cargo-nextest by version and checksum"
    lines = step["run"].split("\n")
    check = next((i for i, line in enumerate(lines) if line == expected_check_cmd), None)
    assert check is not None and all("nextest." not in line or "curl " in line for line in lines[:check]), "the archive is checked before it is opened"
    assert "$NEXTEST_VERSION/" in step["run"] and "latest" not in step["run"], "a named release, not the newest"


def validate(workflow):
    validate_common(workflow)
    validate_cargo_saves(workflow)
    assert set(workflow["on"]) == {"push", "schedule", "workflow_dispatch"}, "CI runs on main pushes, nightly schedule, and manual dispatch only (never on PRs)"
    assert workflow["on"]["push"]["branches"] == ["main"], "push scope"
    env = workflow["env"]
    assert env["CI_CACHE_SCOPE"] == CACHE_SCOPE, "cache trust scope"
    assert env.get("CARGO_INCREMENTAL") == "0" and env.get("CARGO_PROFILE_DEV_OPT_LEVEL") == "0" and env.get("CARGO_PROFILE_DEV_DEBUG") == "0" and env.get("CARGO_PROFILE_TEST_DEBUG") == "0", "CI Rust builds stay unoptimized, debuginfo-free, and non-incremental"
    jobs = workflow["jobs"]
    assert {"check", "check-macos", "frontend", "webkit-layout"} <= jobs.keys(), "required status names"
    assert set(jobs["check"]["needs"]) == jobs.keys() - {"check", "check-macos", *NOT_HELD}, "aggregate must require every non-macOS job"
    assert jobs["check"]["if"] == "always()", "aggregate must report failures and cancellations"
    held = jobs["check-macos"]
    assert set(held["needs"]) == {"check", "macos-rust-changes", *NOT_HELD} and held["if"] == "always()", "check-macos holds main, nightly and manual runs to check and the selected macOS jobs"
    assert held["runs-on"] in {"ubuntu-latest", "ubuntu-24.04-arm"} and "permissions" not in held and len(held["steps"]) == 1, "a gate and nothing else"
    gate = jobs["check"]["steps"][0]["run"]
    assert '$selector.result == "success"' in gate, "a skip is accepted on a failed selector's word"
    accepted = re.search(r"(\{[^{}]*\}) as \$selected", gate)
    assert accepted and json.loads(accepted.group(1)) == {name: answer for name, answer in SELECTED.items() if name not in NOT_HELD}, "aggregate must reject every other skipped dependency"
    assert '$selector.outputs[$selected[$job]] == "false"' in gate and "$selected[$job] != null" in gate, "a skip is accepted only on the selector's own answer"
    selector = jobs["macos-rust-changes"]
    assert set(selector["outputs"]) == set(ANSWERS), "the selector's answers"
    assert any("macos-rust.py --all" in run and "macos-rust.py --base" in run for run in runs(selector)), "selector diffs push commits and falls back to --all"
    for name, job in jobs.items():
        if name == "linux-rust-tests":
            assert job.get("if") == "needs.macos-rust-changes.outputs.rust == 'true' && needs.linux-rust-build.result == 'success'", "linux-rust-tests runs after linux-rust-build succeeds"
            assert set(job["needs"]) == {"macos-rust-changes", "linux-rust-build"}, "linux-rust-tests depends on selector and build"
        elif name == "serve-tests":
            assert job.get("if") == "needs.macos-rust-changes.outputs.rust == 'true' && needs.serve-tests-build.result == 'success'", "serve-tests runs after serve-tests-build succeeds"
            assert set(job["needs"]) == {"macos-rust-changes", "serve-tests-build"}, "serve-tests depends on selector and build"
        elif name in SELECTED:
            assert job.get("if") == f"needs.macos-rust-changes.outputs.{SELECTED[name]} == 'true'", f"{name} job selection"
            assert job["needs"] == "macos-rust-changes", f"{name} selection dependency"
        elif name in {"check", "check-macos", "webkit-layout"}:
            assert job.get("if") == "always()", f"{name} must report a failed or cancelled part"
        else:
            assert "if" not in job, f"{name}: a job the aggregate would see skipped"
        if name in {"macos-native", "machine-compat"}:
            assert job["concurrency"] == {
                "group": f"ci-{name}-${{{{ github.event_name == 'push' && 'main' || github.run_id }}}}",
                "cancel-in-progress": "false",
            }, "main keeps the running macOS job and the newest waiting one; other runs are not grouped"
        else:
            assert "concurrency" not in job, f"{name}: a job another run could cancel"
        runner = job["runs-on"]
        if name == "linux-rust":
            assert runner == MAIN_RUNNER, "linux-rust uses guarded runner variable"
        elif runner == "${{ matrix.os }}":
            assert set(job["strategy"]["matrix"]["os"]) <= HOSTED - {"macos-latest"}, "custom or unselected macOS matrix runner"
        else:
            assert runner in HOSTED, f"{name}: custom runner"
            assert (runner == "macos-latest") == (name in MACOS), "macOS runner time outside the selected jobs"
        restored_cargo = False
        previous = {}
        for step in job["steps"]:
            action = step.get("uses", "")
            inputs = step.get("with", {})
            if action.startswith("actions/cache"):
                assert "/restore@" in action or "/save@" in action, "a cache action that saves by itself"
                if step.get("id") == "cargo-cache" or step.get("name") == "Save the cargo cache":
                    assert name in CARGO_CACHES, f"{name}: unexpected cargo cache"
                    if "/save@" in action:
                        assert restored_cargo and name not in CARGO_RESTORE_ONLY, "save without a restore, or by a job that only restores"
                        assert inputs["key"] == "${{ steps.cargo-cache.outputs.cache-primary-key }}", "save must use restored scope"
                        assert CACHE_MISS in previous.get("if", ""), "a cache is saved only when none built from this lock file was restored"
                        assert previous.get("run") == (ASIDE if name in MACOS_NATIVE else CLEAN) and previous.get("working-directory") == "src-tauri", "a cache must not hold this crate's own output"
                    else:
                        assert step["id"] == "cargo-cache", "cache step name"
                        assert inputs["key"] == cargo_cache_key(CARGO_CACHES[name], "${{ env.CI_CACHE_SCOPE }}"), "cache writes must stay in the run's own scope, keyed by compiler and lock file"
                        assert inputs.get("restore-keys", "").splitlines() == [cargo_cache_key(CARGO_CACHES[name], "main"), cargo_cache_key(CARGO_CACHES[name], "main", "")], "restore only own scope, then trusted main"
                        assert any(s.get("id") == "toolchain" and 'echo "rustc=$(rustc --version' in s.get("run", "") for s in job["steps"]), "cache key names the compiler"
                        restored_cargo = True
                else:
                    # Non-cargo caches (pnpm store, pip, tsc incremental, Playwright WebKit, Swift) must be scoped and safe.
                    if "/restore@" in action:
                        assert "${{ env.CI_CACHE_SCOPE }}" in inputs["key"], f"{name}: cache key must be scoped"
                        if step.get("id") == "swift-cache":
                            assert "native/computer-use-macos/" in inputs["key"] and "${{ steps.swift-toolchain.outputs.swift }}" in inputs["key"], f"{name}: swift cache key must name toolchain and Swift inputs"
                        elif step.get("id") not in ("pip-cache", "tsc-cache"):
                            assert "${{ hashFiles('pnpm-lock.yaml') }}" in inputs["key"], f"{name}: pnpm/playwright cache key must be lockfile-keyed"
                        for fallback in inputs.get("restore-keys", "").splitlines():
                            assert "-main-" in fallback, f"{name}: cache fallback must be main-scoped"
                    else:
                        assert inputs["key"].endswith(".outputs.cache-primary-key }}"), f"{name}: cache save must use restored primary key"
            previous = step
    assert not any(re.search(r"pnpm build(?!:)", run) for job in jobs.values() for run in runs(job)), "`pnpm build` runs tsc again: only `frontend` runs it"
    assert sum("pnpm exec tsc --noEmit" in run for job in jobs.values() for run in runs(job)) == 1, "tsc runs once"
    frontend = jobs["frontend"]
    assert any("python3 -m unittest discover -s infra/ci-runners -p 'test_*.py'" in s.get("run", "") and "if" not in s for s in frontend["steps"]), "the CI policy tests always run"
    assert any("python3 scripts/linux-runtime-probe.test.py" in s.get("run", "") and "if" not in s for s in frontend["steps"]), "legacy runtime probe runs in frontend"
    assert any("python3 native/computer-use-linux/runtime_render_test.py" in s.get("run", "") and "if" not in s for s in frontend["steps"]), "Linux render tests run in frontend"
    icons = next((i for i, s in enumerate(frontend["steps"]) if "python3 scripts/test_icons.py" in s.get("run", "")), None)
    assert icons is not None and all("if" not in s or s.get("name") in ("Save pnpm store cache", "Save pip cache") for s in frontend["steps"][: icons + 1]), "the icon check and install always run"
    assert any("pnpm install --frozen-lockfile" in s.get("run", "") for s in frontend["steps"][:icons]), "the icon check runs after the packages are installed"
    assert any("pnpm exec tsc --noEmit" in s.get("run", "") and s.get("if") == "needs.macos-rust-changes.outputs.frontend == 'true'" for s in frontend["steps"]), "tsc when the frontend changed"
    assert "pnpm --dir mobile test" in runs(jobs["phone-app"]) and any("pnpm --dir mobile exec tsc --noEmit" in r for r in runs(jobs["phone-app"])), "the phone app's checks"
    rust = jobs["linux-rust"]["steps"]
    assert any(s.get("run") == "cargo clippy --locked --all-targets -- -D warnings" for s in rust), "Linux Clippy"
    # Single-compile Linux library tests: linux-rust-build archives once; linux-rust-tests runs 4 shards from the archive.
    rust_build = jobs["linux-rust-build"]
    assert any("cargo nextest archive --locked --lib --archive-file" in s.get("run", "") for s in rust_build["steps"]), "linux-rust-build creates a single nextest archive"
    names = [s.get("name") for s in rust_build["steps"]]
    assert "Add swap for the compiler" in names and names.index("Add swap for the compiler") < names.index("Archive the library's test binary"), "the compiler gets its swap before it starts"
    swap = rust_build["steps"][names.index("Add swap for the compiler")]
    assert "if" not in swap and swap.get("continue-on-error") is None and "fallocate -l 12G /swapfile-build" in swap["run"] and "swapon /swapfile-build" in swap["run"], "the swap is added on every run"
    build_nextest = next(s for s in rust_build["steps"] if s.get("name") == "Install cargo-nextest")
    validate_nextest_install(build_nextest, 'echo "$NEXTEST_SHA256  $RUNNER_TEMP/nextest.tar.gz" | sha256sum --check')
    tests = jobs["linux-rust-tests"]
    assert tests["strategy"]["matrix"] == {"part": RUST_LIB_PARTS}, "the four library test shards must stay exact"
    assert tests["strategy"]["fail-fast"] == "false", "every part reports"
    assert any(s.get("run") == LIBRARY_PART and "if" not in s for s in tests["steps"]), "every library shard runs from the prebuilt archive"
    test_nextest = next(s for s in tests["steps"] if s.get("name") == "Install cargo-nextest")
    validate_nextest_install(test_nextest, 'echo "$NEXTEST_SHA256  $RUNNER_TEMP/nextest.tar.gz" | sha256sum --check')
    # Parallel extras: binaries/doc tests (via cargo-build-once.sh) and local-ui.
    extras = jobs["linux-rust-extras"]
    assert extras["strategy"]["matrix"] == {"part": RUST_EXTRA_PARTS}, "extras runs binaries and local-ui"
    assert extras["strategy"]["fail-fast"] == "false", "every extra part reports"
    others = next((s for s in extras["steps"] if s.get("run", "").startswith("cargo test --locked --bins --test '*'\n")), None)
    assert others and others["if"] == "matrix.part == 'binaries'" and others["run"].split("\n")[:2] == ["cargo test --locked --bins --test '*'", "cargo test --locked --doc"], "the other test binaries and the doc tests"
    built = [i for i, s in enumerate(extras["steps"]) if s.get("run") == BUILD_ONCE_CALLS["linux-rust-extras"]]
    assert len(built) == 1 and extras["steps"][built[0]].get("id") == "build" and extras["steps"][built[0]].get("if") == "matrix.part == 'binaries'" and extras["steps"][built[0]].get("working-directory") == "src-tauri", "binaries builds once through cargo-build-once.sh"
    assert built[0] < extras["steps"].index(others), "binaries builds before it runs the tests"
    assert not any("--no-run" in s.get("run", "") for s in extras["steps"]), "binaries builds its tests through cargo-build-once.sh alone"
    validate_build_once(BUILD_ONCE.read_text(encoding="utf-8"))
    assert os.access(BUILD_ONCE, os.X_OK), "cargo-build-once.sh is run by its path"
    assert any(s.get("run") == "cargo test --locked --no-default-features --features local-ui --lib control::issue_tests" and s.get("if") == "matrix.part == 'local-ui'" for s in extras["steps"]), "the local owner path without desktop features runs in its own parallel part"
    vitest = jobs["vitest"]
    assert vitest["strategy"]["matrix"] == {"part": VITEST_PARTS}, "every part of the Vitest run"
    assert vitest["strategy"]["fail-fast"] == "false", "every part reports"
    assert any(s.get("run") == "pnpm vitest run --shard=${{ matrix.part }}/4" and "if" not in s for s in vitest["steps"]), "full Vitest run"
    assert any("install -y zsh && command -v zsh" in run for run in runs(vitest)), "the shell Vitest's terminal tests run"
    install = next(s for s in rust if s.get("name") == "Install Linux build dependencies")
    assert install["if"] == "runner.environment == 'github-hosted'", "sudo on the private pool"
    for steps in [rust, rust_build["steps"], extras["steps"]]:
        inst = next(s for s in steps if s.get("name") == "Install Linux build dependencies")
        assert "ripgrep" in inst["run"] and "zsh" in inst["run"], "security fixture dependencies"
        assert any(s.get("run") == STAND_IN for s in steps), "the Rust jobs build against a stand-in for the frontend's output"
    native = jobs["macos-native"]
    for steps in [rust, rust_build["steps"], tests["steps"], extras["steps"], native["steps"], jobs["serve-tests"]["steps"]]:
        assert any("command -v rg && command -v zsh" in s.get("run", "") for s in steps), "security fixtures must not skip missing tools"
    # macOS uses cargo-nextest (verified by SHA-256), single clippy, stand-in dist, and saves cache before tests.
    mac_nextest = next(s for s in native["steps"] if s.get("name") == "Install cargo-nextest")
    validate_nextest_install(mac_nextest, 'echo "$NEXTEST_SHA256  $RUNNER_TEMP/nextest.tar.gz" | shasum -a 256 --check')
    assert any(s.get("run") == STAND_IN for s in native["steps"]), "macos-native uses stand-in dist instead of redundant vite build"
    names = [s.get("run", "") for s in native["steps"]]
    clippy = [i for i, run in enumerate(names) if run.startswith("cargo clippy")]
    assert BUILD_ONCE_CALLS["macos-native"] in names, "the macOS build dates its OUT_DIR back and proves the next cargo command compiles nothing"
    build = names.index(BUILD_ONCE_CALLS["macos-native"])
    steps = native["steps"]
    assert steps[build].get("working-directory") == "src-tauri" and steps[build].get("name") == "build the library's tests by themselves", "the macOS build of the library's tests"
    save = next(i for i, s in enumerate(steps) if s.get("name") == "Save the cargo cache")
    nextest_steps = [i for i, s in enumerate(steps) if s.get("name", "").startswith("cargo nextest")]
    assert len(nextest_steps) == 2 and build < save - 1 and steps[save - 1].get("id") == "aside" and steps[save - 1]["if"].startswith("${{ !cancelled() && steps.build.outcome == 'success' && "), "the cache is saved right after the build"
    assert steps[save + 1].get("run") == PUT_BACK and steps[save + 1].get("if") == "${{ !cancelled() && steps.aside.outcome != 'skipped' }}" and steps[save + 1].get("working-directory") == "src-tauri", "the build is put back after the save"
    assert save + 1 < min(nextest_steps), "the cache is saved before the tests"
    assert [names[i] for i in clippy] == [
        "cargo clippy --locked --lib -- -D warnings",
        "cargo clippy --locked --test serde_field_naming -- -D warnings",
        "cargo clippy --locked --all-targets -j 1 -- -D warnings",
    ] and max(clippy) < build, "non-swapping macOS Clippy passes ahead of the tests"
    after_helper = "${{ !cancelled() && steps.helper.outcome == 'success' }}"
    assert native["steps"][clippy[0]].get("if") == "github.event_name == 'push'", "push runs single-process lib clippy on macOS"
    assert native["steps"][clippy[1]].get("if") == "github.event_name != 'push'", "nightly/manual primes lib clippy first"
    assert native["steps"][clippy[2]].get("if") == "${{ !cancelled() && steps.helper.outcome == 'success' && github.event_name != 'push' }}", "nightly/manual runs all-targets clippy with -j 1"
    assert native["steps"][build].get("if") == after_helper and native["steps"][build].get("id") == "build", "macOS builds the library's tests whenever it runs, also after a lint"
    assert any(s.get("id") == "helper" and s.get("run") == "node scripts/build-computer-macos.mjs" for s in native["steps"][: clippy[0]]), "the step the build waits on"
    assert any("macos-rust.py --filters" in s.get("run", "") and s.get("if") == "${{ !cancelled() && steps.build.outcome == 'success' && github.event_name == 'push' }}" for s in native["steps"]), "push runs macOS platform filters under nextest"
    assert any("cargo nextest run --locked --lib --profile ci" in s.get("run", "") and "cargo test --locked --bins --test '*'" in s.get("run", "") and s.get("if") == "${{ !cancelled() && steps.build.outcome == 'success' && github.event_name != 'push' }}" for s in native["steps"]), "nightly/manual runs full macOS suite under nextest"
    for name, job in jobs.items():
        assert "continue-on-error" not in job and all("continue-on-error" not in s for s in job["steps"]), f"{name} hides a failure"
    for check in ("swift test --package-path native/computer-use-macos", "node scripts/build-computer-macos.mjs"):
        assert any(s.get("run") == check and "if" not in s for s in native["steps"]), "the Swift tests and the helper build whenever macOS runs"
    # Serve tests coverage: single-compile serve-tests-build -> zero-compile serve-tests shards.
    serve_build = jobs["serve-tests-build"]
    serve_job = jobs["serve-tests"]
    assert serve_job["strategy"] == {"fail-fast": "false", "matrix": {"part": SERVE_PARTS}}, "serve-tests runs in two parts"
    serve_steps = serve_job["steps"]
    serve_archive_run = next(run for run in runs(serve_build) if "tests/*.rs" in run)
    left_out = re.findall(r"^\s*([\w|]+)\) ;;$", serve_archive_run, re.MULTILINE)
    assert len(left_out) == 2 and set(left_out[0].split("|")) == set(SERVE_ELSEWHERE), "serve-tests-build leaves out only the binaries another job runs"
    harnessless = without_harness()
    assert sorted(left_out[1].split("|")) == harnessless, "nextest leaves out the serve binaries without libtest's harness, and only those"
    for binary in harnessless:
        assert any(s.get("run") == f"cargo test --locked --test {binary}" and s.get("working-directory") == "src-tauri/serve" and "if" not in s for s in jobs["headless-serve"]["steps"]), f"{binary} has no libtest harness and headless-serve does not run it"
    assert serve_archive_run.startswith("set -o pipefail\n") and '*) tests+=(--test "$name") ;;' in serve_archive_run and serve_archive_run.rstrip("\n").endswith("\n" + SERVE_ARCHIVE), "every other serve test binary archived once under nextest"
    assert any(s.get("run") == SERVE_NEXTEST and "if" not in s for s in serve_steps), "serve-tests shards run from the prebuilt archive"
    headless_runs = "\n".join(runs(jobs["headless-serve"]))
    for binary in SERVE_DEDUP_BINARIES:
        assert not re.search(rf"--test\s+{binary}\b", headless_runs), f"headless-serve duplicates {binary}, which serve-tests already runs"
    serve_build_install = next((s for s in serve_build["steps"] if s.get("name") == "Install cargo-nextest"), None)
    assert serve_build_install and "if" not in serve_build_install and {k: v for k, v in serve_build_install.items()} == {k: v for k, v in build_nextest.items() if k != "if"}, "serve-tests-build installs the same nextest release, checked the same way"
    serve_install = next((s for s in serve_steps if s.get("name") == "Install cargo-nextest"), None)
    assert serve_install and "if" not in serve_install and {k: v for k, v in serve_install.items()} == {k: v for k, v in build_nextest.items() if k != "if"}, "serve-tests installs the same nextest release, checked the same way"
    assert serve_steps.index(serve_install) < next(i for i, s in enumerate(serve_steps) if s.get("run") == SERVE_NEXTEST), "nextest is installed before the tests"
    summary = next((s for s in serve_steps if s.get("name") == "Name the flaky and leaky tests in the summary"), None)
    assert summary and FLAKY_SUMMARY in summary["run"] and '>> "$GITHUB_STEP_SUMMARY"' in summary["run"] and summary.get("if") == "${{ !cancelled() }}", "serve-tests names its flaky and leaky tests"
    junit = [s for s in serve_steps if s.get("uses", "").startswith("actions/upload-artifact@")]
    assert len(junit) == 1 and junit[0]["with"] == {"name": "serve-junit-${{ matrix.part }}", "path": "src-tauri/target/nextest/ci/junit.xml", "if-no-files-found": "warn"} and junit[0].get("if") == "${{ !cancelled() }}", "serve-tests keeps its JUnit report per part"
    for binary, job in SERVE_ELSEWHERE.items():
        assert (SERVE_TESTS / f"{binary}.rs").exists(), f"{binary} is no longer a serve test binary"
        assert any(re.search(rf"\b{binary}\b", run) for run in runs(jobs[job])), f"{binary} is left out of serve-tests and {job} does not run it"
    # desktop-platforms: fast Windows check + native tests on Rust pushes; full cross-platform Windows suite on nightly/manual.
    dp_steps = {s.get("name"): s for s in jobs["desktop-platforms"]["steps"] if s.get("name")}
    for step_name in WINDOWS_NIGHTLY_STEPS:
        assert step_name in dp_steps, f"desktop-platforms missing {step_name}"
        assert "github.event_name != 'push'" in dp_steps[step_name].get("if", ""), f"desktop-platforms step {step_name!r} would slow down main pushes"
    for step_name in ("Platform build", "Windows native tests"):
        assert step_name in dp_steps and "needs.macos-rust-changes.outputs.rust == 'true'" in dp_steps[step_name].get("if", ""), f"desktop-platforms step {step_name!r} must be gated on rust changes"
    # WebKit coverage.
    assert {"webkit-layout-linux", "webkit-mac-only"} <= jobs.keys(), "the Linux WebKit parts and the mac-only WebKit job"
    parts = jobs["webkit-layout-linux"]
    assert parts["runs-on"] == "ubuntu-latest", "the WebKit parts on hosted Linux"
    assert parts["strategy"] == {"fail-fast": "false", "matrix": {"part": WEBKIT_PARTS}}, "every part runs and reports"
    assert WEBKIT_PART_RUN in runs(parts), "every WebKit check, in exactly one part"
    assert any("playwright install --with-deps webkit" in run for run in runs(parts)), "WebKit and its libraries on Linux"
    gate = jobs["webkit-layout"]
    assert gate["runs-on"] in {"ubuntu-latest", "ubuntu-24.04-arm"}, "the required WebKit status on Linux"
    assert set(gate["needs"]) == {"macos-rust-changes", "webkit-layout-linux"}, "webkit-layout stands for the Linux parts"
    assert int(gate["timeout-minutes"]) <= 10, "webkit-layout waits for nothing but its parts"
    assert gate["steps"][0].get("env") == {"RESULTS": "${{ toJSON(needs) }}"} and "if" not in gate["steps"][0], "the verdict reads every part's result"
    assert not any(run_all_arguments(run) is not None or "webkit" in run for run in runs(gate)[1:]), "webkit-layout runs no check of its own"
    upload = [s for s in parts["steps"] if s.get("uses", "").startswith("actions/upload-artifact@")]
    assert len(upload) == 1 and upload[0]["with"]["name"] == "machine-screens-${{ matrix.part }}" and "if" not in upload[0], "each part keeps its machine screens"
    kept = [s for s in gate["steps"] if s.get("uses", "").startswith("actions/upload-artifact@")]
    assert len(kept) == 1 and kept[0]["with"]["name"] == "machine-screens" and kept[0]["with"]["if-no-files-found"] == "error", "the machine screens are kept, and missing ones fail"
    mac = jobs["webkit-mac-only"]
    assert WEBKIT_MAC_RUN in runs(mac), "the mac-only WebKit checks"
    assert int(mac["timeout-minutes"]) <= 30, "the mac-only job holds a macOS runner no longer than its checks need"
    validate_webkit_coverage(workflow)


def validate_build_once(text):
    lines = text.splitlines()
    assert lines and lines[0] == "#!/usr/bin/env bash", "the script runs under bash"
    commands = [line for i, line in enumerate(lines) if line.strip() and (i == 0 or not line.lstrip().startswith("#"))]
    assert commands == BUILD_ONCE_COMMANDS, "cargo-build-once.sh: the build, the dates put back in OUT_DIR alone, and the freshness check, under pipefail"


def validate_nextest(config):
    ci = config["profile"]["ci"]
    assert ci["retries"] == 0, "a failed test fails the run"
    for override in ci.get("overrides", []):
        assert set(override) == {"filter", "retries"} and re.fullmatch(r"test\(=[\w:]+\)", override["filter"]) and override["retries"] in (1, 2), f"an override that does more than retry one named test: {override}"
    assert ci["fail-fast"] is False, "every test runs after a failure"
    assert ci.get("junit", {}).get("path") == "junit.xml", "the JUnit report CI keeps"
    assert ci["final-status-level"] == "flaky", "a test that passed on a retry is reported"
    for name, profile in config["profile"].items():
        assert "default-filter" not in profile and (name == "ci" or "overrides" not in profile), f"profile {name} could leave a test out or treat it differently"
    assert "test-groups" not in config, "a group could hide a test that cannot run beside others"


class WorkflowSecurity(unittest.TestCase):
    def setUp(self):
        self.workflow = load(WORKFLOW)

    def test_workflow_meets_public_repository_policy(self):
        validate(self.workflow)

    def rejects(self, mutate):
        changed = deepcopy(self.workflow)
        mutate(changed)
        with self.assertRaises(AssertionError):
            validate(changed)

    def step(self, w, job, **match):
        return next(s for s in w["jobs"][job]["steps"] if all(s.get(key, "").startswith(value) for key, value in match.items()))

    def test_pull_request_triggers_stay_strictly_sandboxed_to_pr_ci(self):
        """Only pr-ci.yml may trigger on pull_request (never pull_request_target), with read-only caches and zero secrets."""
        self.assertFalse((ROOT / ".github/workflows/stop-closed-pr-runs.yml").exists())
        for path in sorted((ROOT / ".github/workflows").glob("*.yml")):
            w = load(path)
            with self.subTest(workflow=path.name):
                self.assertNotIn("pull_request_target", w.get("on", {}), f"{path.name} must never run on pull_request_target")
                if path.name == "pr-ci.yml":
                    self.assertEqual(set(w.get("on", {})), {"pull_request"}, "pr-ci.yml triggers only on pull_request")
                    self.assertIn("ready_for_review", w["on"]["pull_request"].get("types", []), "pr-ci.yml runs when Draft PRs become ready")
                    self.assertEqual(w.get("permissions"), {"contents": "read"}, "pr-ci.yml token must be read-only")
                    self.assertEqual(w.get("concurrency", {}).get("cancel-in-progress"), "true", "pr-ci.yml cancels superseded runs")
                    for expr in re.findall(r"\$\{\{.*?\}\}", str(w), re.DOTALL):
                        self.assertNotRegex(expr, r"(?i)\bsecrets\b", "no secret expressions anywhere in pr-ci.yml")
                    for jname, job in w["jobs"].items():
                        self.assertNotIn("permissions", job, f"{jname}: no job token escalation")
                        self.assertNotIn("secrets", job, f"{jname}: no secrets in PR CI")
                        self.assertNotIn("continue-on-error", job, f"{jname}: required PR job failure ignored")
                        self.assertIn(job["runs-on"], {"ubuntu-latest", "ubuntu-24.04-arm"}, f"{jname}: PR CI uses hosted Linux only")
                        for step in job["steps"]:
                            self.assertNotIn("continue-on-error", step, f"{jname}: required PR step failure ignored")
                            action = step.get("uses", "")
                            inputs = step.get("with", {})
                            if action:
                                self.assertRegex(action, r"^[\w.-]+/[\w./-]+@[0-9a-f]{40}$", f"{jname}: pinned actions only")
                            self.assertNotIn("/save@", action, f"{jname}: PR CI must never write caches")
                            if action.startswith("actions/setup-node@"):
                                self.assertNotIn("cache", inputs, f"{jname}: no implicit Node cache write on PRs")
                            if action.startswith("actions/cache"):
                                self.assertIn("/restore@", action, f"{jname}: PR CI must only restore caches")
                                self.assertIn("-main-", inputs["key"], f"{jname}: PR CI restores main caches only")
                                for fb in inputs.get("restore-keys", "").splitlines():
                                    self.assertIn("-main-", fb, f"{jname}: PR CI restore-keys must be main-scoped")
                            if action.startswith("actions/checkout@"):
                                self.assertEqual(inputs.get("persist-credentials"), "false")
                            run_cmd = step.get("run", "")
                            if re.search(r"apt-get\b.*\binstall\b", run_cmd):
                                self.assertTrue(run_cmd.startswith("sudo infra/ci-runners/apt-mirrors.sh && "), f"{jname}: apt must use apt-mirrors.sh")
                                for opt in ("Acquire::Retries=5", "Acquire::http::Timeout=30", "Acquire::https::Timeout=30"):
                                    self.assertIn(opt, run_cmd, f"{jname}: apt missing {opt}")
                else:
                    self.assertNotIn("pull_request", w.get("on", {}), f"{path.name} must not run on pull requests")

    def test_unguarded_runner_variable_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["linux-rust"].update({"runs-on": "${{ vars.CI_LINUX_RUNNER || 'ubuntu-latest' }}"}))

    def test_custom_matrix_runner_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["desktop-platforms"]["strategy"]["matrix"].update(os=["self-hosted"]))

    def test_privileged_or_pr_trigger_is_rejected(self):
        self.rejects(lambda w: w["on"].update(pull_request=""))
        self.rejects(lambda w: w["on"].update(pull_request_target={}))
        self.rejects(lambda w: w["on"].update(workflow_run={}))

    def test_token_escalation_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["frontend"].update(permissions={"contents": "write"}))

    def test_global_secret_environment_is_rejected(self):
        self.rejects(lambda w: w["env"].update(PRIVATE_TOKEN="${{ secrets['DEPLOY_TOKEN'] }}"))

    def test_mutable_action_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["frontend"]["steps"][0].update(uses="actions/checkout@v4"))

    def test_shared_cache_fallback_is_rejected(self):
        def change(w):
            cache = self.step(w, "linux-rust", id="cargo-cache")
            cache["with"]["restore-keys"] = "ci-v8-linux-rust-"
        self.rejects(change)

    def test_all_cargo_jobs_require_main_fallback_without_shared_writes(self):
        caches = [
            s for job in self.workflow["jobs"].values() for s in job["steps"]
            if s.get("id") == "cargo-cache"
        ]
        self.assertEqual(len(caches), len(CARGO_CACHES))
        for cache in caches:
            self.assertIn("${{ env.CI_CACHE_SCOPE }}", cache["with"]["key"])
            for fallback in cache["with"]["restore-keys"].splitlines():
                self.assertIn("-main-", fallback)
        saves = [name for name, job in self.workflow["jobs"].items() if any(s.get("name") == "Save the cargo cache" for s in job["steps"])]
        self.assertEqual(set(saves), set(CARGO_CACHES) - CARGO_RESTORE_ONLY)
        validate(self.workflow)

    def test_missing_main_fallback_is_rejected(self):
        def change(w):
            del self.step(w, "macos-native", id="cargo-cache")["with"]["restore-keys"]
        self.rejects(change)

    def test_fallback_to_another_job_platform_or_compiler_is_rejected(self):
        for old, new in [("ci-v8-linux-rust-main", "ci-v8-main"), ("-${{ runner.os }}", ""), ("-${{ steps.toolchain.outputs.rustc }}", "")]:
            with self.subTest(dropped=old):
                def change(w):
                    cache = self.step(w, "linux-rust", id="cargo-cache")
                    first, second = cache["with"]["restore-keys"].splitlines()
                    cache["with"]["restore-keys"] = "\n".join([first, second.replace(old, new)])
                self.rejects(change)

    def test_shared_main_primary_key_is_rejected(self):
        def change(w):
            cache = self.step(w, "desktop-platforms", id="cargo-cache")
            cache["with"]["key"] = cache["with"]["key"].replace("${{ env.CI_CACHE_SCOPE }}", "main")
        self.rejects(change)

    def test_saving_to_the_matched_fallback_key_is_rejected(self):
        def change(w):
            self.step(w, "linux-rust", name="Save the cargo cache")["with"]["key"] = "${{ steps.cargo-cache.outputs.cache-matched-key }}"
        self.rejects(change)

    def test_cache_holding_this_crates_output_is_rejected(self):
        def change(w):
            steps = w["jobs"]["macos-native"]["steps"]
            steps.remove(next(s for s in steps if s.get("run") == ASIDE))
        self.rejects(change)
        self.rejects(lambda w: self.step(w, "headless-serve", run="cargo clean").update({"run": "cargo clean --locked -p terminalx-serve"}))
        self.rejects(lambda w: self.step(w, "linux-rust", run="cargo clean").update({"if": "always()"}))

    def test_every_cache_save_needs_its_clean_step(self):
        validate_cargo_saves(self.workflow)
        saving = [name for name, job in self.workflow["jobs"].items() if any(s.get("name") == "Save the cargo cache" for s in job["steps"])]
        self.assertEqual(sorted(saving), sorted(["linux-rust", "linux-rust-build", "macos-native", "headless-serve", "machine-compat", "machines-e2e", "desktop-platforms"]))
        for job in saving:
            with self.subTest(job=job):
                def clean(w, job=job):
                    return self.step(w, job, name="Leave this crate's own output out of the cache")

                def save(w, job=job):
                    return self.step(w, job, name="Save the cargo cache")
                self.rejects(lambda w: save(w).update({"if": clean(w)["if"]}))
                self.rejects(lambda w: save(w).update({"if": save(w)["if"].replace("== 'success'", "!= 'skipped'")}))
                self.rejects(lambda w: save(w).update({"if": "always()"}))
                self.rejects(lambda w: clean(w).pop("id"))
                self.rejects(lambda w: save(w).update({"if": save(w)["if"].replace(f"steps.{clean(w)['id']}.", "steps.cargo-cache.")}))
        self.rejects(lambda w: self.step(w, "linux-rust-build", name="Save the cargo cache").update({"if": "${{ steps.clean.outcome == 'success' }}"}))

    def test_cache_saved_by_a_job_that_only_restores_is_rejected(self):
        def change(w):
            w["jobs"]["serve-tests-build"]["steps"] += deepcopy([s for s in w["jobs"]["headless-serve"]["steps"] if s.get("run") == CLEAN or s.get("name") == "Save the cargo cache"])
        self.rejects(change)

    def test_narrowed_vitest_run_is_rejected(self):
        self.rejects(lambda w: self.step(w, "vitest", name="vitest").update({"run": "pnpm vitest run src --shard=${{ matrix.part }}/4"}))

    def test_missing_vitest_part_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["vitest"]["strategy"]["matrix"]["part"].pop())

    def test_changed_rust_part_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["linux-rust-tests"]["strategy"]["matrix"]["part"].remove("3"))
        self.rejects(lambda w: w["jobs"]["linux-rust-extras"]["strategy"]["matrix"]["part"].remove("binaries"))
        self.rejects(lambda w: w["jobs"]["linux-rust-extras"]["strategy"]["matrix"]["part"].remove("local-ui"))
        for run in [LIBRARY_PART.replace("/4", "/8"), LIBRARY_PART + " -E 'not test(/slow/)'", LIBRARY_PART.replace(" --profile ci", "")]:
            with self.subTest(run=run):
                self.rejects(lambda w: self.step(w, "linux-rust-tests", name="The library's tests, this part").update({"run": run}))

    def test_retries_set_outside_the_nextest_file_are_rejected(self):
        self.rejects(lambda w: w.setdefault("env", {}).update(NEXTEST_RETRIES="2"))
        self.rejects(lambda w: w["jobs"]["linux-rust-tests"].setdefault("env", {}).update(NEXTEST_RETRIES="2"))
        self.rejects(lambda w: self.step(w, "linux-rust-tests", name="The library's tests, this part").setdefault("env", {}).update(NEXTEST_PROFILE="default"))
        self.rejects(lambda w: self.step(w, "linux-rust-tests", name="Install cargo-nextest")["env"].update(NEXTEST_RETRIES="2"))

    def test_narrowed_rust_part_is_rejected(self):
        self.rejects(lambda w: self.step(w, "linux-rust-tests", name="The library's tests, this part").update({"if": "matrix.part == '1'"}))
        self.rejects(lambda w: self.step(w, "linux-rust-extras", name="cargo test (the other").update({"run": "cargo test --locked --bins"}))
        self.rejects(lambda w: self.step(w, "linux-rust-extras", run="cargo test --locked --no-default-features").update({"if": "false"}))

    def test_unchecked_or_unpinned_nextest_is_rejected(self):
        def install(w):
            return self.step(w, "linux-rust-build", name="Install cargo-nextest")
        self.rejects(lambda w: install(w).update({"run": install(w)["run"].replace('echo "$NEXTEST_SHA256  $RUNNER_TEMP/nextest.tar.gz" | sha256sum --check\n', "")}))
        self.rejects(lambda w: install(w).update({"run": install(w)["run"].replace("$NEXTEST_VERSION/", "latest/")}))
        self.rejects(lambda w: install(w)["env"].update(NEXTEST_VERSION="latest"))
        self.rejects(lambda w: install(w)["env"].update(NEXTEST_SHA256=""))

        def opened_first(w):
            lines = install(w)["run"].split("\n")
            lines[1], lines[2] = lines[2], lines[1]
            install(w)["run"] = "\n".join(lines)
        self.rejects(opened_first)

    def test_commit_keyed_cache_is_rejected(self):
        def change(w):
            self.step(w, "macos-native", id="cargo-cache")["with"]["key"] += "-${{ github.sha }}"
        self.rejects(change)

    def test_cache_saved_over_a_restored_one_is_rejected(self):
        for condition in ["steps.cargo-cache.outputs.cache-hit != 'true'", "always()"]:
            with self.subTest(condition=condition):
                def change(w):
                    for step in w["jobs"]["linux-rust"]["steps"]:
                        if step.get("run") == CLEAN or step.get("name") == "Save the cargo cache":
                            step["if"] = condition
                self.rejects(change)

    def test_self_saving_cache_action_is_rejected(self):
        def change(w):
            cache = self.step(w, "headless-serve", id="cargo-cache")
            cache["uses"] = cache["uses"].replace("actions/cache/restore@", "actions/cache@")
        self.rejects(change)

    def test_macos_runner_outside_the_selected_jobs_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["frontend"].update({"runs-on": "macos-latest"}))
        self.rejects(lambda w: w["jobs"]["serve-tests"].update({"runs-on": "macos-latest"}))
        self.rejects(lambda w: w["jobs"]["desktop-platforms"]["strategy"]["matrix"].update(os=["windows-latest", "macos-latest"]))

    def test_unselected_job_condition_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["linux-rust"].update({"if": "needs.macos-rust-changes.outputs.frontend == 'true'"}))
        self.rejects(lambda w: w["jobs"]["frontend"].update({"if": "needs.macos-rust-changes.outputs.frontend == 'true'"}))
        self.rejects(lambda w: w["jobs"]["macos-native"].pop("if"))

    def test_heavy_windows_steps_on_push_are_rejected(self):
        for step_name in WINDOWS_NIGHTLY_STEPS:
            with self.subTest(step=step_name):
                self.rejects(lambda w, step_name=step_name: self.step(w, "desktop-platforms", name=step_name).update({"if": "runner.os == 'Windows'"}))

    def test_duplicate_serve_tests_in_headless_serve_are_rejected(self):
        self.rejects(lambda w: w["jobs"]["headless-serve"]["steps"].append({"name": "Dup", "run": "cargo test --locked --test owner_pretool"}))

    def test_policy_tests_that_could_be_skipped_are_rejected(self):
        for name in ("Verify the CI policy and Linux diagnostic scripts", "Verify portable source icons and off-macOS helper no-op", "Install npm dependencies"):
            self.rejects(lambda w, name=name: self.step(w, "frontend", name=name).update({"if": "needs.macos-rust-changes.outputs.frontend == 'true'"}))
        self.rejects(lambda w: w["jobs"]["frontend"]["steps"].insert(1, w["jobs"]["frontend"]["steps"].pop(next(i for i, s in enumerate(w["jobs"]["frontend"]["steps"]) if s.get("name") == "Verify portable source icons and off-macOS helper no-op"))))

    def test_a_second_tsc_is_rejected(self):
        self.rejects(lambda w: self.step(w, "webkit-layout-linux", name="Build the frontend").update({"run": "pnpm build"}))
        self.rejects(lambda w: self.step(w, "webkit-mac-only", name="Build the frontend").update({"run": "pnpm build"}))
        self.rejects(lambda w: self.step(w, "frontend", name="tsc").update({"if": "false"}))

    def test_missing_phone_checks_are_rejected(self):
        self.rejects(lambda w: w["jobs"]["phone-app"]["steps"].pop())

    def test_macos_cache_saved_after_the_tests_or_left_out_is_rejected(self):
        def save_last(w):
            steps = w["jobs"]["macos-native"]["steps"]
            i = next(i for i, s in enumerate(steps) if s.get("id") == "aside")
            moved = steps[i : i + 3]
            del steps[i : i + 3]
            steps.extend(moved)
        self.rejects(save_last)
        self.rejects(lambda w: self.step(w, "macos-native", name="Leave this crate").update({"run": CLEAN}))
        self.rejects(lambda w: w["jobs"]["macos-native"]["steps"].remove(self.step(w, "macos-native", name="Put this crate")))
        self.rejects(lambda w: self.step(w, "macos-native", name="Put this crate").update({"if": "always()"}))

    def test_second_compile_is_rejected(self):
        self.rejects(lambda w: self.step(w, "macos-native", name="build the library").update({"run": "cargo test --locked --lib --no-run\n"}))
        self.rejects(lambda w: self.step(w, "linux-rust-extras", name="Build the other test binaries").update({"run": "cargo test --locked --bins --test '*' --no-run"}))
        self.rejects(lambda w: self.step(w, "linux-rust-extras", name="Build the other test binaries").update({"run": BUILD_ONCE_CALLS["macos-native"]}))
        self.rejects(lambda w: self.step(w, "macos-native", name="build the library").update({"run": BUILD_ONCE_CALLS["linux-rust-extras"]}))

        def built_after_the_tests(w):
            steps = w["jobs"]["linux-rust-extras"]["steps"]
            steps.append(steps.pop(steps.index(self.step(w, "linux-rust-extras", name="Build the other test binaries"))))
        self.rejects(built_after_the_tests)

    def test_build_once_script_holds_its_commands(self):
        validate_build_once(BUILD_ONCE.read_text(encoding="utf-8"))
        text = BUILD_ONCE.read_text(encoding="utf-8")
        for old, new in [
            ('find "$out_dir" -type f -exec touch -t 200001010000 {} +\n', ""),
            (" and all(.fresh)", ""),
            ('find "$out_dir"', "find target/debug/build -path '*/raccoon/*/out/*'"),
            ("set -euo pipefail", "set -eu"),
            ("exit 1; }", "true; }"),
            ('test -d "$out_dir"\n', ""),
        ]:
            with self.subTest(dropped=old):
                self.assertIn(old, text)
                with self.assertRaises(AssertionError):
                    validate_build_once(text.replace(old, new))

    def test_cancelling_a_running_main_job_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["macos-native"]["concurrency"].update({"cancel-in-progress": "true"}))

    def test_macos_clippy_stopping_the_suite_is_rejected(self):
        self.rejects(lambda w: self.step(w, "macos-native", name="clippy (library on push)").update({"continue-on-error": True}))
        self.rejects(lambda w: self.step(w, "macos-native", name="build the library").pop("if"))
        self.rejects(lambda w: self.step(w, "macos-native", name="clippy (all targets").update({"if": "false"}))
        self.rejects(lambda w: self.step(w, "macos-native", run="swift test").update({"if": "github.event_name != 'push'"}))

    def test_serve_test_binary_run_by_no_job_is_rejected(self):
        def run(w):
            return next(s for s in w["jobs"]["serve-tests-build"]["steps"] if "tests/*.rs" in s.get("run", ""))
        self.rejects(lambda w: run(w).update({"run": run(w)["run"].replace("machine_compat|", "machine_compat|local_lifetime|")}))
        self.rejects(lambda w: run(w).update({"run": run(w)["run"].replace('*) tests+=(--test "$name") ;;', "owner_pretool) tests+=(--test owner_pretool) ;;")}))
        self.rejects(lambda w: run(w).update({"run": run(w)["run"].replace("local_supervisor) ;;", "local_supervisor|scheduled_run) ;;")}))
        self.rejects(lambda w: w["jobs"]["headless-serve"]["steps"].remove(self.step(w, "headless-serve", run="cargo test --locked --test local_supervisor")))
        self.rejects(lambda w: self.step(w, "headless-serve", run="cargo test --locked --test local_supervisor").update({"if": "github.event_name != 'push'"}))
        self.rejects(lambda w: w["jobs"]["headless-serve"]["steps"].remove(self.step(w, "headless-serve", name="CLI issue starts")))

    def test_serve_tests_off_nextest_or_without_their_reports_are_rejected(self):
        def run(w):
            return self.step(w, "serve-tests", name="cargo nextest")
        self.rejects(lambda w: w["jobs"]["serve-tests"]["strategy"]["matrix"]["part"].pop())
        for old, new in [
            (SERVE_NEXTEST, 'cargo test --locked --bins'),
            (" --profile ci", ""),
            (" --partition count:${{ matrix.part }}/2", ""),
            ("set -o pipefail\n", ""),
            (SERVE_NEXTEST, SERVE_NEXTEST + " -E 'not test(/slow/)'"),
            (SERVE_NEXTEST, SERVE_NEXTEST.replace(' 2>&1 | tee "$RUNNER_TEMP/nextest.log"', "")),
        ]:
            with self.subTest(old=old, new=new):
                self.rejects(lambda w: run(w).update({"run": run(w)["run"].replace(old, new)}))
        self.rejects(lambda w: w["jobs"]["serve-tests"]["steps"].remove(self.step(w, "serve-tests", uses="actions/upload-artifact@")))
        self.rejects(lambda w: self.step(w, "serve-tests", uses="actions/upload-artifact@")["with"].update({"name": "rust-junit-serve"}))
        self.rejects(lambda w: w["jobs"]["serve-tests"]["steps"].remove(self.step(w, "serve-tests", name="Name the flaky")))

        def install(w):
            return self.step(w, "serve-tests", name="Install cargo-nextest")
        self.rejects(lambda w: install(w)["env"].update(NEXTEST_VERSION="0.9.153"))
        self.rejects(lambda w: install(w).update({"run": install(w)["run"].replace('echo "$NEXTEST_SHA256  $RUNNER_TEMP/nextest.tar.gz" | sha256sum --check\n', "")}))
        self.rejects(lambda w: w["jobs"]["serve-tests"]["steps"].remove(install(w)))
        self.rejects(lambda w: install(w)["env"].update(NEXTEST_RETRIES="2"))

    def test_package_install_without_retries_or_a_limit_is_rejected(self):
        self.rejects(lambda w: self.step(w, "vitest", name="Install shells").update({"run": "sudo apt-get update && sudo apt-get install -y zsh && command -v zsh"}))
        self.rejects(lambda w: w["jobs"]["linux-rust-tests"].pop("timeout-minutes"))
        self.rejects(lambda w: self.step(w, "linux-rust", name="Install Linux build dependencies").update({"run": self.step(w, "linux-rust", name="Install Linux build dependencies")["run"].removeprefix("sudo infra/ci-runners/apt-mirrors.sh && ")}))
        self.rejects(lambda w: self.step(w, "linux-rust-build", name="Install Linux build dependencies").update({"run": self.step(w, "linux-rust-build", name="Install Linux build dependencies")["run"].replace(" -o Acquire::http::Timeout=30", "", 1)}))
        self.rejects(lambda w: self.step(w, "webkit-layout-linux", name="Install WebKit and the libraries it needs").update({"run": "pnpm exec playwright install --with-deps webkit"}))
        self.rejects(lambda w: self.step(w, "webkit-layout-linux", name="Install WebKit and the libraries it needs").update({"run": "pnpm exec playwright install webkit"}))

    def test_library_build_without_its_swap_is_rejected(self):
        swap = lambda w: self.step(w, "linux-rust-build", name="Add swap for the compiler")
        steps = lambda w: w["jobs"]["linux-rust-build"]["steps"]
        self.rejects(lambda w: steps(w).remove(swap(w)))
        self.rejects(lambda w: steps(w).append(steps(w).pop(steps(w).index(swap(w)))))
        self.rejects(lambda w: swap(w).update({"if": "false"}))
        self.rejects(lambda w: swap(w).update({"continue-on-error": "true"}))
        self.rejects(lambda w: swap(w).update({"run": swap(w)["run"].replace("sudo swapon /swapfile-build\n", "")}))

    def test_missing_vitest_shell_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["vitest"]["steps"].remove(self.step(w, "vitest", name="Install shells")))

    def test_rust_job_without_the_stand_in_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["linux-rust"]["steps"].remove(self.step(w, "linux-rust", name="Stand in")))

    def test_dropped_machine_screens_are_rejected(self):
        self.rejects(lambda w: w["jobs"]["webkit-layout"]["steps"].pop())
        self.rejects(lambda w: w["jobs"]["webkit-layout-linux"]["steps"].pop())
        self.rejects(lambda w: self.step(w, "webkit-layout", name="Upload the machine screens")["with"].update({"if-no-files-found": "warn"}))

    def test_the_webkit_checks_are_where_the_suite_says(self):
        validate_webkit_coverage(self.workflow)
        every = run_all_lists([], "darwin")
        mac = run_all_lists(["--only", "mac-only"], "darwin")
        linux = [name for part in WEBKIT_PARTS for name in run_all_lists(["--shard", f"{part}/{len(WEBKIT_PARTS)}"], "linux")]
        self.assertTrue(mac, "no check is left to macOS")
        self.assertEqual(sorted(linux + mac), sorted(every))

    def test_a_webkit_check_that_runs_nowhere_or_twice_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["webkit-layout-linux"]["strategy"]["matrix"]["part"].pop())
        self.rejects(lambda w: self.step(w, "webkit-layout-linux", name="WebKit layout checks").update({"run": "node scripts/webkit/run-all.mjs --shard ${{ matrix.part }}/7"}))
        self.rejects(lambda w: self.step(w, "webkit-layout-linux", name="WebKit layout checks").update({"run": "node scripts/webkit/run-all.mjs settings-navigation"}))
        self.rejects(lambda w: self.step(w, "webkit-layout-linux", name="WebKit layout checks").update({"if": "matrix.part != '6'"}))
        self.rejects(lambda w: self.step(w, "webkit-layout-linux", name="WebKit layout checks").update({"env": {"WEBKIT_MAC_ONLY_TOO": "1"}}))
        self.rejects(lambda w: w["jobs"].pop("webkit-mac-only"))
        with self.assertRaisesRegex(AssertionError, "WebKit checks no job runs"):
            changed = deepcopy(self.workflow)
            self.step(changed, "webkit-mac-only", name="WebKit layout checks").update({"run": "node scripts/webkit/run-all.mjs chat-scrollbar"})
            validate_webkit_coverage(changed)
        with self.assertRaisesRegex(AssertionError, "WebKit checks run twice"):
            changed = deepcopy(self.workflow)
            self.step(changed, "webkit-layout-linux", name="WebKit layout checks").update({"env": {}})
            self.step(changed, "webkit-mac-only", name="WebKit layout checks").update({"run": "node scripts/webkit/run-all.mjs"})
            validate_webkit_coverage(changed)
        self.rejects(lambda w: self.step(w, "webkit-mac-only", name="WebKit layout checks").update({"run": "node scripts/webkit/run-all.mjs chat-scrollbar"}))
        self.rejects(lambda w: self.step(w, "webkit-mac-only", name="WebKit layout checks").update({"run": "pnpm test:webkit-layout"}))
        self.rejects(lambda w: w["jobs"]["webkit-mac-only"].update({"runs-on": "ubuntu-latest"}))

    def test_webkit_layout_without_its_parts_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["check"]["needs"].remove("webkit-layout-linux"))
        self.rejects(lambda w: w["jobs"]["check-macos"]["needs"].remove("webkit-mac-only"))
        self.rejects(lambda w: w["jobs"]["webkit-layout"]["needs"].remove("webkit-layout-linux"))
        self.rejects(lambda w: w["jobs"]["webkit-layout"].update({"if": "success()"}))
        self.rejects(lambda w: w["jobs"]["webkit-layout"].pop("if"))
        self.rejects(lambda w: w["jobs"]["webkit-layout"].update({"timeout-minutes": "50"}))
        self.rejects(lambda w: w["jobs"]["webkit-layout"]["steps"].pop(0))
        self.rejects(lambda w: w["jobs"].pop("webkit-layout"))
        self.rejects(lambda w: w["jobs"].pop("webkit-layout-linux"))

    def test_webkit_layout_passes_only_when_every_part_did(self):
        w = self.workflow
        self.assertTrue(webkit_gate_passes(w, results(w)))
        self.assertTrue(webkit_gate_passes(w, results(w, skipped=["webkit-layout-linux"], frontend="false")))
        self.assertFalse(webkit_gate_passes(w, results(w, skipped=["webkit-layout-linux"])))
        self.assertFalse(webkit_gate_passes(w, results(w, skipped=["webkit-layout-linux"], frontend="")))
        self.assertFalse(webkit_gate_passes(w, results(w, skipped=["webkit-layout-linux"], ended={"macos-rust-changes": "failure"}, frontend="false")))
        self.assertFalse(webkit_gate_passes(w, results(w, skipped=["webkit-layout-linux"], ended={"macos-rust-changes": "cancelled"}, frontend="false")))
        for result in ("failure", "cancelled"):
            for answer in ("true", "false"):
                with self.subTest(result=result, frontend=answer):
                    self.assertFalse(webkit_gate_passes(w, results(w, ended={"webkit-layout-linux": result}, frontend=answer)))
        self.assertFalse(webkit_gate_passes(w, results(w, ended={"macos-rust-changes": "failure"})))
        needs = results(w)
        del needs["webkit-layout-linux"]
        self.assertFalse(webkit_gate_passes(w, needs))

    def test_webkit_layout_that_accepts_a_failed_part_is_rejected(self):
        def change(w):
            verdict = w["jobs"]["webkit-layout"]["steps"][0]
            verdict["run"] = verdict["run"].replace('$parts == "success"', '$parts != "skipped"')
        changed = deepcopy(self.workflow)
        change(changed)
        self.assertTrue(webkit_gate_passes(changed, results(changed, ended={"webkit-layout-linux": "failure"})), "the mutation must weaken the verdict")
        self.assertFalse(webkit_gate_passes(self.workflow, results(self.workflow, ended={"webkit-layout-linux": "failure"})))

    def test_the_trial_workflow_is_gone(self):
        self.assertFalse((ROOT / ".github/workflows/webkit-linux.yml").exists())
        others = [path for path in (ROOT / ".github/workflows").glob("*.yml") if path != WORKFLOW]
        self.assertFalse([path.name for path in others if "run-all.mjs" in path.read_text(encoding="utf-8") or "test:webkit-layout" in path.read_text(encoding="utf-8")], "the WebKit checks run in ci.yml alone")

    def test_aggregate_accepts_a_skip_only_on_the_selectors_word(self):
        w = self.workflow
        self.assertTrue(gate_passes(w, results(w)))
        for name, answer in SELECTED.items():
            if name not in w["jobs"]["check"]["needs"]:
                continue
            with self.subTest(job=name):
                self.assertTrue(gate_passes(w, results(w, skipped=[name], **{answer: "false"})))
                self.assertFalse(gate_passes(w, results(w, skipped=[name])))
                others = {other: "false" for other in ANSWERS if other != answer}
                self.assertFalse(gate_passes(w, results(w, skipped=[name], **others)))
                self.assertFalse(gate_passes(w, results(w, skipped=[name], **{answer: ""})))
                self.assertFalse(gate_passes(w, results(w, skipped=[name], ended={"macos-rust-changes": "failure"}, **{answer: "false"})))
                for result in ("cancelled", "failure"):
                    self.assertFalse(gate_passes(w, results(w, ended={name: result}, **{answer: "false"})))
        nothing = {answer: "false" for answer in ANSWERS}
        self.assertTrue(gate_passes(w, results(w, skipped=[name for name in SELECTED if name in w["jobs"]["check"]["needs"]], **nothing)))
        for name in set(w["jobs"]["check"]["needs"]) - set(SELECTED):
            with self.subTest(job=name):
                self.assertFalse(gate_passes(w, results(w, skipped=[name], **nothing)))
                self.assertFalse(gate_passes(w, results(w, ended={name: "failure"})))

    def test_main_is_held_to_the_selected_macos_jobs(self):
        w = self.workflow
        self.assertTrue(gate_passes(w, results(w, gate="check-macos"), gate="check-macos"))
        for job, answer in (("macos-native", "required"), ("machine-compat", "machines"), ("webkit-mac-only", "mac-webkit")):
            with self.subTest(job=job):
                self.assertTrue(gate_passes(w, results(w, skipped=[job], gate="check-macos", **{answer: "false"}), gate="check-macos"))
                self.assertFalse(gate_passes(w, results(w, skipped=[job], gate="check-macos"), gate="check-macos"))
                for result in ("failure", "cancelled"):
                    self.assertFalse(gate_passes(w, results(w, ended={job: result}, gate="check-macos", **{answer: "false"}), gate="check-macos"))
        # check itself may never be skipped or failed.
        for result in ("failure", "cancelled", "skipped"):
            self.assertFalse(gate_passes(w, results(w, ended={"check": result}, gate="check-macos"), gate="check-macos"))
        for job in NOT_HELD:
            with self.subTest(missing=job):
                self.rejects(lambda w, job=job: w["jobs"]["check-macos"]["needs"].remove(job))
        self.rejects(lambda w: w["jobs"].pop("check-macos"))

    def test_missing_gate_dependency_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["check"]["needs"].remove("linux-rust"))
        self.rejects(lambda w: w["jobs"]["check"]["needs"].remove("serve-tests"))

    def test_gate_accepting_another_skip_is_rejected(self):
        def change(w):
            gate = w["jobs"]["check"]["steps"][0]
            gate["run"] = gate["run"].replace('"phone-app": "phone"}', '"phone-app": "phone", "frontend": "frontend"}')
        self.rejects(change)

    def test_missing_selector_answer_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["macos-rust-changes"]["outputs"].pop("rust"))

        def change(w):
            select = self.step(w, "macos-rust-changes", id="select")
            select["run"] = select["run"].replace("python3 infra/ci-runners/macos-rust.py --all", "echo 'required=true' >> \"$GITHUB_OUTPUT\"")
        self.rejects(change)

    def test_missing_macos_tool_check_is_rejected(self):
        def change(w):
            show = self.step(w, "macos-native", name="Show the Rust toolchain")
            show["run"] = show["run"].replace(" && command -v rg", "")
        self.rejects(change)

    def test_missing_security_fixture_dependency_is_rejected(self):
        def change(w):
            install = self.step(w, "linux-rust", name="Install Linux build dependencies")
            install["run"] = install["run"].replace(" ripgrep", "")
        self.rejects(change)

    def test_companion_workflows_stay_synced_to_ci_cargo_cache_and_hardening(self):
        """Companion workflows that restore ci.yml caches must match its version prefix, Cargo env, linker, and security rules."""
        ci_machines_key = cargo_cache_key("machines-e2e", "main")
        ci_linux_tests_key = cargo_cache_key("linux-rust-tests", "main")
        ci_linux_rust_key = cargo_cache_key("linux-rust", "main")
        expected_cargo_env = {
            "CARGO_INCREMENTAL": "0",
            "CARGO_PROFILE_DEV_OPT_LEVEL": "0",
            "CARGO_PROFILE_DEV_DEBUG": "0",
            "CARGO_PROFILE_TEST_DEBUG": "0",
        }
        expected_linker_env = {
            "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER": "clang",
            "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS": "-C link-arg=-fuse-ld=lld",
        }

        def assert_readonly_hardened(wf, filename):
            self.assertEqual(wf.get("permissions"), {"contents": "read"}, f"{filename}: read-only token")
            for jname, job in wf["jobs"].items():
                self.assertNotIn("permissions", job, f"{filename}/{jname}: no job token escalation")
                for step in job["steps"]:
                    action = step.get("uses", "")
                    if action:
                        self.assertRegex(action, r"^[\w.-]+/[\w./-]+@[0-9a-f]{40}$", f"{filename}/{jname}: pinned action")
                    self.assertNotIn("/save@", action, f"{filename}/{jname}: restore-only workflow must not save caches")
                    if action.startswith("actions/checkout@"):
                        self.assertEqual(step.get("with", {}).get("persist-credentials"), "false")
                    if action.startswith("actions/cache"):
                        self.assertIn("/restore@", action, f"{filename}/{jname}: restore-only cache")
                        self.assertIn("-main-", step["with"]["key"], f"{filename}/{jname}: main-scoped restore")
                    run_cmd = step.get("run", "")
                    if re.search(r"apt-get\b.*\binstall\b", run_cmd):
                        self.assertTrue(run_cmd.startswith("sudo infra/ci-runners/apt-mirrors.sh && "), f"{filename}/{jname}: apt-mirrors.sh required")
                        calls = run_cmd.count("apt-get ")
                        for opt in ("Acquire::Retries=5", "Acquire::http::Timeout=30", "Acquire::https::Timeout=30"):
                            self.assertEqual(run_cmd.count(opt), calls, f"{filename}/{jname}: apt missing {opt}")

        # 1. machines-e2e-breaks.yml must stay synced to ci.yml machines-e2e cache & fingerprints.
        breaks_wf = load(ROOT / ".github/workflows/machines-e2e-breaks.yml")
        assert_readonly_hardened(breaks_wf, "machines-e2e-breaks.yml")
        breaks_job = breaks_wf["jobs"]["breaks"]
        merged_breaks_env = {**breaks_wf.get("env", {}), **breaks_job.get("env", {})}
        for key, value in {**expected_cargo_env, **expected_linker_env}.items():
            self.assertEqual(merged_breaks_env.get(key), value, f"machines-e2e-breaks.yml missing {key}={value}")
        breaks_cache = self.step(breaks_wf, "breaks", id="cargo-cache")
        self.assertEqual(breaks_cache["with"]["key"], ci_machines_key, "machines-e2e-breaks.yml cache key drifted from ci.yml")
        self.assertTrue(any("clang lld" in s.get("run", "") for s in breaks_job["steps"]), "machines-e2e-breaks.yml must install clang + lld")

        # 2. repeat-flaky-tests.yml must stay synced to ci.yml linux-rust-tests cache, swap, stand-in dist, and vite build.
        repeat_wf = load(ROOT / ".github/workflows/repeat-flaky-tests.yml")
        assert_readonly_hardened(repeat_wf, "repeat-flaky-tests.yml")
        repeat_rust = repeat_wf["jobs"]["repeat-linux-rust"]
        merged_repeat_env = {**repeat_wf.get("env", {}), **repeat_rust.get("env", {})}
        for key, value in {**expected_cargo_env, **expected_linker_env}.items():
            self.assertEqual(merged_repeat_env.get(key), value, f"repeat-flaky-tests.yml missing {key}={value}")
        repeat_cache = self.step(repeat_wf, "repeat-linux-rust", name="Restore the cargo cache")
        self.assertEqual(repeat_cache["with"]["key"], ci_linux_tests_key, "repeat-flaky-tests.yml cache key drifted from ci.yml")
        self.assertTrue(any(s.get("run") == STAND_IN for s in repeat_rust["steps"]), "repeat-linux-rust must use stand-in dist/index.html")
        self.assertTrue(any("fallocate -l 12G /swapfile-build" in s.get("run", "") and "swapon /swapfile-build" in s.get("run", "") for s in repeat_rust["steps"]), "repeat-linux-rust must add 12G swapfile")
        for jname, job in repeat_wf["jobs"].items():
            self.assertFalse(any(re.search(r"pnpm build(?!:)", s.get("run", "")) for s in job["steps"]), f"repeat-flaky-tests.yml/{jname} should not run pnpm build")

        # 3. pr-ci.yml must stay synced to ci.yml's linux-rust cache key, blobless selector checkout, and wired PR optimizations.
        pr_wf = load(ROOT / ".github/workflows/pr-ci.yml")
        self.assertEqual(self.step(pr_wf, "pr-rust-clippy", id="cargo-cache")["with"]["key"], ci_linux_rust_key)
        self.assertEqual(self.step(pr_wf, "changes", uses="actions/checkout@")["with"].get("filter"), "blob:none")
        self.assertEqual(self.step(self.workflow, "macos-rust-changes", uses="actions/checkout@")["with"].get("filter"), "blob:none")
        self.assertEqual(self.step(pr_wf, "pr-vitest", name="Install shells").get("if"), "needs.changes.outputs.needs_zsh == 'true'")
        self.assertEqual(self.step(pr_wf, "pr-typecheck-lint", id="pip-cache")["with"]["key"], "ci-v1-pip-main-${{ runner.os }}-${{ runner.arch }}-Pillow-11.1.0-PyYAML-6.0.2")
        self.assertNotIn("fetch-depth", self.step(pr_wf, "pr-phone", uses="actions/checkout@")["with"])
        self.assertIn("ci-v1-tsc-mobile-main-", self.step(pr_wf, "pr-phone", id="tsc-cache")["with"]["key"])
        # Non-main runs must not save duplicate Playwright caches.
        self.assertIn("env.CI_CACHE_SCOPE == 'main'", self.step(self.workflow, "webkit-layout-linux", name="Save Playwright WebKit cache")["if"])
        self.assertIn("env.CI_CACHE_SCOPE == 'main'", self.step(self.workflow, "webkit-mac-only", name="Save Playwright WebKit cache")["if"])


class NextestProfile(unittest.TestCase):
    def setUp(self):
        self.config = tomllib.loads(NEXTEST.read_text(encoding="utf-8"))

    def test_ci_profile_retries_reports_and_leaves_nothing_out(self):
        validate_nextest(self.config)

    def rejects(self, mutate):
        changed = deepcopy(self.config)
        mutate(changed)
        with self.assertRaises(AssertionError):
            validate_nextest(changed)

    def test_every_retried_test_names_its_ticket(self):
        text = NEXTEST.read_text(encoding="utf-8")
        blocks = re.findall(r"^(.*)\n\[\[profile\.ci\.overrides\]\]$", text, re.M)
        self.assertEqual(len(blocks), len(self.config["profile"]["ci"].get("overrides", [])))
        for above in blocks:
            self.assertRegex(above, r"^# (PRO-\d+|#\d+)$", "the line above an override is its ticket")

    def test_wider_retries_are_rejected(self):
        self.rejects(lambda c: c["profile"]["ci"].update({"retries": 2}))
        self.rejects(lambda c: c["profile"]["ci"]["overrides"].append({"filter": "all()", "retries": 2}))
        self.rejects(lambda c: c["profile"]["ci"]["overrides"].append({"filter": "test(/session::/)", "retries": 1}))
        self.rejects(lambda c: c["profile"]["ci"]["overrides"].append({"filter": "test(=a::b)", "retries": 5}))
        self.rejects(lambda c: c["profile"]["ci"]["overrides"].append({"filter": "test(=a::b)", "retries": 1, "slow-timeout": "600s"}))
        self.rejects(lambda c: c["profile"]["default"].update({"overrides": [{"filter": "test(=a::b)", "retries": 1}]}))

    def test_profile_that_hides_a_test_is_rejected(self):
        self.rejects(lambda c: c["profile"]["ci"].update({"default-filter": "not test(/session::/)"}))
        self.rejects(lambda c: c["profile"]["default"].update({"default-filter": "not test(/session::/)"}))
        self.rejects(lambda c: c["profile"]["ci"].update(overrides=[{"filter": "test(/flaky/)", "retries": 10}]))
        self.rejects(lambda c: c.update({"test-groups": {"serial": {"max-threads": 1}}}))

    def test_profile_that_stops_early_or_reports_nothing_is_rejected(self):
        self.rejects(lambda c: c["profile"]["ci"].update({"fail-fast": True}))
        self.rejects(lambda c: c["profile"]["ci"].pop("junit"))
        self.rejects(lambda c: c["profile"]["ci"].update({"final-status-level": "fail"}))


RELEASE_DESKTOP = ROOT / ".github/workflows/release-desktop.yml"
RELEASE_SERVE = ROOT / ".github/workflows/release-serve.yml"
RELEASE_DESKTOP_SECRETS = {("plan", "secrets"), ("sign-windows", "import-cert"), ("sign-updater", "Sign for the updater")}
RELEASE_DESKTOP_BUILD_JOBS = ("build-windows", "build-linux")
RELEASE_DESKTOP_TRUSTED_JOBS = ("sign-windows", "sign-updater", "publish")
RELEASE_CARGO_CLEAN = "cargo clean --locked --release -p raccoon -p terminalx-serve"
TRUSTED_MAIN_REF = "github.ref == 'refs/heads/main'"
PNPM_LOCK = "${{ hashFiles('pnpm-lock.yaml') }}"
PNPM_CACHE_MISS = "!endsWith(steps.pnpm-cache.outputs.cache-matched-key, hashFiles('pnpm-lock.yaml'))"


def _validate_release_cargo_cache(job_name, job, expected_prefix):
    steps = job["steps"]
    restores = [s for s in steps if s.get("id") == "cargo-cache"]
    saves = [(i, s) for i, s in enumerate(steps) if s.get("name") == "Save the cargo cache"]
    assert len(restores) == 1, f"{job_name}: expected one cargo-cache restore step"
    restore = restores[0]
    assert "/restore@" in restore.get("uses", ""), f"{job_name}: cargo cache must use actions/cache/restore"
    key = restore.get("with", {}).get("key", "")
    assert key.startswith(expected_prefix) and "${{ steps.toolchain.outputs.rustc }}" in key and LOCK in key, f"{job_name}: cargo cache key must name prefix, compiler, and Cargo.lock"
    assert any(s.get("id") == "toolchain" and 'echo "rustc=$(rustc --version' in s.get("run", "") for s in steps), f"{job_name}: cargo cache must name the compiler"
    assert len(saves) == 1, f"{job_name}: expected one cargo-cache save step"
    save_idx, save = saves[0]
    assert "/save@" in save.get("uses", ""), f"{job_name}: cargo save must use actions/cache/save"
    assert save.get("with", {}).get("key") == "${{ steps.cargo-cache.outputs.cache-primary-key }}", f"{job_name}: save must use restored primary key"
    clean = steps[save_idx - 1]
    assert clean.get("name") == "Leave this crate's own output out of the cache", f"{job_name}: cargo clean must immediately precede save"
    assert clean.get("working-directory") == "src-tauri", f"{job_name}: cargo clean must run in src-tauri"
    assert RELEASE_CARGO_CLEAN in clean.get("run", ""), f"{job_name}: cargo clean must strip release artifacts of raccoon and terminalx-serve"
    clean_if = clean.get("if", "")
    assert TRUSTED_MAIN_REF in clean_if, f"{job_name}: cargo cache saves must be gated on refs/heads/main"
    assert "github.event_name == 'release'" not in clean_if, f"{job_name}: release tag runs must not save unreachable tag-scoped cargo caches"
    assert CACHE_MISS in clean_if, f"{job_name}: clean/save must run only on a Cargo.lock miss"
    assert save.get("if") == save_condition(clean), f"{job_name}: cargo cache save must require clean step success"


def _validate_release_pnpm_cache(job_name, job):
    steps = job["steps"]
    restores = [s for s in steps if s.get("id") == "pnpm-cache"]
    saves = [s for s in steps if s.get("name") == "Save pnpm store cache"]
    assert len(restores) == 1, f"{job_name}: expected one pnpm-cache restore step"
    restore = restores[0]
    assert "/restore@" in restore.get("uses", ""), f"{job_name}: pnpm cache must use actions/cache/restore"
    key = restore.get("with", {}).get("key", "")
    assert key.startswith("ci-v1-pnpm-main-") and PNPM_LOCK in key, f"{job_name}: pnpm cache key must be main-scoped and hash pnpm-lock.yaml"
    assert len(saves) == 1, f"{job_name}: expected one pnpm-cache save step"
    save = saves[0]
    assert "/save@" in save.get("uses", ""), f"{job_name}: pnpm save must use actions/cache/save"
    assert save.get("with", {}).get("key") == "${{ steps.pnpm-cache.outputs.cache-primary-key }}", f"{job_name}: pnpm save must use restored primary key"
    save_if = save.get("if", "")
    assert TRUSTED_MAIN_REF in save_if, f"{job_name}: pnpm cache saves must be gated on refs/heads/main"
    assert "github.event_name == 'release'" not in save_if, f"{job_name}: release tag runs must not save unreachable tag-scoped pnpm caches"
    assert PNPM_CACHE_MISS in save_if, f"{job_name}: pnpm save must run only on a pnpm-lock.yaml miss"


def validate_release_desktop(workflow):
    triggers = workflow["on"]
    assert set(triggers) == {"release", "workflow_dispatch"}, "a desktop release runs only for a release or by hand"
    assert workflow["permissions"] == {"contents": "read"}, "the workflow's token is read-only"
    jobs = workflow["jobs"]
    assert "build" not in jobs and set(RELEASE_DESKTOP_BUILD_JOBS) <= jobs.keys(), "Windows and Linux builds run as separate parallel jobs"
    for name, job in jobs.items():
        assert "timeout-minutes" in job, f"{name} has no time limit"
        if name == "publish":
            assert job.get("permissions") == {"contents": "write"}, "publish writes only contents"
        else:
            assert "permissions" not in job, f"{name} widens the token"
        for step in job["steps"]:
            label = (name, step.get("id") or step.get("name", ""))
            action = step.get("uses", "")
            if action:
                assert re.fullmatch(r"[\w.-]+/[\w./-]+@[0-9a-f]{40}", action), "mutable action reference"
            if action.startswith("actions/checkout@"):
                assert step.get("with", {}).get("persist-credentials") == "false", "checkout token persisted"
            if action.startswith("actions/setup-node@"):
                assert "cache" not in step.get("with", {}), "implicit shared Node cache"
            if action.startswith("actions/cache"):
                assert "/restore@" in action or "/save@" in action, f"{name}: self-saving actions/cache is disallowed"
            if action.startswith("actions/upload-artifact@"):
                assert step.get("with", {}).get("compression-level") == "0", f"{name}: release artifact upload must disable redundant zip compression"
            if "secrets." in str(step):
                assert label in RELEASE_DESKTOP_SECRETS, f"{label} reads a secret"
            if re.search(r"apt-get\b.*\binstall\b", step.get("run", "")):
                assert step["run"].startswith("sudo infra/ci-runners/apt-mirrors.sh && "), "a package install that leaves the runner's mirror as it is"
                calls = step["run"].count("apt-get ")
                assert all(step["run"].count(option) == calls for option in ("Acquire::Retries=5", "Acquire::http::Timeout=30", "Acquire::https::Timeout=30")), "apt without retries and stall limits"
    for build_name in RELEASE_DESKTOP_BUILD_JOBS:
        build_job = jobs[build_name]
        assert "GH_TOKEN" not in str(build_job), f"{build_name}: build scripts run with a token that can call the API"
        builds = [step for step in build_job["steps"] if "tauri build" in step.get("run", "")]
        assert builds and all('"createUpdaterArtifacts":false' in step["run"] for step in builds), f"{build_name}: the build makes updater artifacts it cannot sign"
        assert "TAURI_SIGNING_PRIVATE_KEY" not in str(build_job), f"{build_name}: the updater key reaches the build"
        assert "WINDOWS_CERTIFICATE" not in str(build_job), f"{build_name}: the Windows signing certificate reaches the build"
        assert "CARGO_PROFILE_RELEASE_LTO" not in str(build_job) and "CARGO_PROFILE_RELEASE_CODEGEN_UNITS" not in str(build_job), f"{build_name}: build must inherit [profile.release] from Cargo.toml"
        _validate_release_pnpm_cache(build_name, build_job)
        _validate_release_cargo_cache(build_name, build_job, "release-desktop-v1-main-")
    linux_steps = jobs["build-linux"]["steps"]
    linux_names = [s.get("name") for s in linux_steps]
    assert "Add swap for the compiler" in linux_names and linux_names.index("Add swap for the compiler") < linux_names.index("Build the installers"), "build-linux must add swap before building"
    linux_swap = linux_steps[linux_names.index("Add swap for the compiler")]
    assert "fallocate -l 12G /swapfile-build" in linux_swap["run"] and "swapon /swapfile-build" in linux_swap["run"], "build-linux swap step must allocate and enable 12G swapfile"
    assert any("lld" in s.get("run", "") for s in linux_steps if "apt-get" in s.get("run", "")), "build-linux must install lld"
    assert set(jobs["sign-windows"]["needs"]) == {"plan", "build-windows"}, "sign-windows must depend only on plan and build-windows so it overlaps with build-linux"
    assert set(jobs["sign-updater"]["needs"]) == {"plan", "build-linux", "build-windows", "sign-windows"}, "sign-updater must wait on both build jobs and sign-windows"
    for trusted_job in RELEASE_DESKTOP_TRUSTED_JOBS:
        assert not any(s.get("uses", "").startswith("actions/cache") for s in jobs[trusted_job]["steps"]), f"{trusted_job}: signing and publishing jobs must never restore or save mutable caches"
    assert "needs.plan.outputs.tag != ''" in jobs["sign-windows"]["if"], "Windows signing runs on an untagged build"
    assert "needs.plan.outputs.tag != ''" in jobs["sign-updater"]["if"], "the updater key signs an untagged build"


def validate_release_serve(workflow):
    triggers = workflow["on"]
    assert set(triggers) == {"workflow_run", "workflow_dispatch"}, "release-serve runs only after CI on main or by manual dispatch"
    assert workflow["permissions"] == {"contents": "read"}, "release-serve workflow token must be read-only"
    for expr in re.findall(r"\$\{\{.*?\}\}", str(workflow), re.DOTALL):
        assert not re.search(r"\bsecrets\b", expr, re.IGNORECASE), "release-serve must never read secrets (prereleases are signed locally)"
    jobs = workflow["jobs"]
    for name, job in jobs.items():
        assert "timeout-minutes" in job, f"{name} has no time limit"
        if name == "publish":
            assert job.get("permissions") == {"contents": "write"}, "publish writes only contents"
        else:
            assert "permissions" not in job, f"{name} widens the token"
        for step in job["steps"]:
            action = step.get("uses", "")
            if action:
                assert re.fullmatch(r"[\w.-]+/[\w./-]+@[0-9a-f]{40}", action), "mutable action reference"
            if action.startswith("actions/checkout@"):
                assert step.get("with", {}).get("persist-credentials") == "false", "checkout token persisted"
            if action.startswith("actions/cache"):
                assert "/restore@" in action or "/save@" in action, f"{name}: self-saving actions/cache is disallowed"
    plan = jobs["plan"]
    plan_checkout = next(s for s in plan["steps"] if s.get("uses", "").startswith("actions/checkout@"))
    assert plan_checkout.get("with", {}).get("filter") == "blob:none", "plan checkout must use blobless partial clone"
    assert any("macos-rust.py" in s.get("run", "") for s in plan["steps"]), "plan must gate builds using macos-rust.py"
    build_job = jobs["build"]
    assert "GH_TOKEN" not in str(build_job), "build runs with a token that can call the API"
    assert "CARGO_PROFILE_RELEASE_LTO" not in str(build_job) and "CARGO_PROFILE_RELEASE_CODEGEN_UNITS" not in str(build_job), "build must inherit [profile.release] from Cargo.toml"
    assert build_job.get("concurrency") == {"group": "release-serve-build-${{ matrix.asset }}", "cancel-in-progress": "true"}, "build must cancel superseded in-flight builds per matrix leg without cancelling siblings"
    assert build_job.get("strategy", {}).get("fail-fast") == "false", "build strategy must report every platform"
    _validate_release_cargo_cache("build", build_job, "release-serve-v1-main-")
    uploads = [s for s in build_job["steps"] if s.get("uses", "").startswith("actions/upload-artifact@")]
    assert uploads and all(s.get("with", {}).get("compression-level") == "0" for s in uploads), "serve upload must disable redundant zip compression"
    publish_job = jobs["publish"]
    assert publish_job.get("concurrency", {}).get("cancel-in-progress") == "false", "publish must serialize without cancellation"
    publish_runs = "\n".join(s.get("run", "") for s in publish_job["steps"])
    assert publish_runs.count("repos/$GH_REPO/releases?per_page=100") == 1, "publish must paginate the releases API once and reuse it for pruning"
    create_pos = publish_runs.find('gh release create "$TAG" --draft')
    upload_pos = publish_runs.find('gh release upload "$TAG"')
    publish_pos = publish_runs.find('gh release edit "$TAG" --draft=false')
    assert 0 <= create_pos < upload_pos < publish_pos, "publish must atomically create a draft, upload assets, then flip --draft=false"


class ReleaseDesktop(unittest.TestCase):
    def setUp(self):
        self.workflow = load(RELEASE_DESKTOP)

    def test_the_desktop_release_keeps_its_secrets_and_token_narrow(self):
        validate_release_desktop(self.workflow)

    def rejects(self, mutate):
        workflow = deepcopy(self.workflow)
        mutate(workflow)
        with self.assertRaises(AssertionError):
            validate_release_desktop(workflow)

    def step(self, workflow, job, name):
        return next(step for step in workflow["jobs"][job]["steps"] if step.get("name") == name or step.get("id") == name)

    def test_a_wider_trigger_or_token_is_rejected(self):
        self.rejects(lambda w: w["on"].update(pull_request=""))
        self.rejects(lambda w: w["on"].update(push={"tags": ["v*"]}))
        self.rejects(lambda w: w.update(permissions={"contents": "write"}))
        for build_job in RELEASE_DESKTOP_BUILD_JOBS:
            with self.subTest(job=build_job):
                self.rejects(lambda w, j=build_job: w["jobs"][j].update(permissions={"contents": "write"}))
                self.rejects(lambda w, j=build_job: w["jobs"][j].pop("timeout-minutes"))
        self.rejects(lambda w: w["jobs"]["publish"].update(permissions={"contents": "write", "actions": "write"}))

    def test_a_secret_or_token_where_build_scripts_run_is_rejected(self):
        for build_job in RELEASE_DESKTOP_BUILD_JOBS:
            with self.subTest(job=build_job):
                self.rejects(lambda w, j=build_job: self.step(w, j, "Build the installers").update(env={"TAURI_SIGNING_PRIVATE_KEY": "${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}"}))
                self.rejects(lambda w, j=build_job: self.step(w, j, "Build the installers").update(env={"WINDOWS_CERTIFICATE": "cert"}))
                self.rejects(lambda w, j=build_job: self.step(w, j, "Build the installers").update(env={"GH_TOKEN": "${{ github.token }}"}))
        self.rejects(lambda w: self.step(w, "sign-updater", "Write the update feeds").update(env={"KEY": "${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}"}))

    def test_signing_an_untagged_build_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["sign-updater"].update({"if": "needs.plan.outputs.sign_updater == 'true'"}))
        self.rejects(lambda w: w["jobs"]["sign-windows"].update({"if": "needs.plan.outputs.sign_windows == 'true'"}))

    def test_updater_artifacts_in_the_build_are_rejected(self):
        for build_job in RELEASE_DESKTOP_BUILD_JOBS:
            with self.subTest(job=build_job):
                def unsigned(w, j=build_job):
                    step = self.step(w, j, "Build the installers")
                    step["run"] = step["run"].replace(' --config \'{"bundle":{"createUpdaterArtifacts":false}}\'', "")
                self.rejects(unsigned)

    def test_an_unpinned_action_or_kept_credentials_are_rejected(self):
        for build_job in RELEASE_DESKTOP_BUILD_JOBS:
            with self.subTest(job=build_job):
                def unpin(w, j=build_job):
                    checkout = next(s for s in w["jobs"][j]["steps"] if s.get("uses", "").startswith("actions/checkout@"))
                    checkout["uses"] = "actions/checkout@v4"
                def persist(w, j=build_job):
                    checkout = next(s for s in w["jobs"][j]["steps"] if s.get("uses", "").startswith("actions/checkout@"))
                    checkout["with"]["persist-credentials"] = "true"
                self.rejects(unpin)
                self.rejects(persist)

    def test_cache_hygiene_and_parallel_signing_contract_are_enforced(self):
        self.rejects(lambda w: w["jobs"]["sign-windows"]["needs"].append("build-linux"))
        self.rejects(lambda w: self.step(w, "build-linux", "cargo-cache").update(uses="actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830"))
        self.rejects(lambda w: self.step(w, "build-windows", "Leave this crate's own output out of the cache").update(run="true"))
        self.rejects(lambda w: self.step(w, "build-windows", "Leave this crate's own output out of the cache").update({"if": f"${{{{ {CACHE_MISS} }}}}"}))
        self.rejects(lambda w: self.step(w, "build-linux", "Leave this crate's own output out of the cache").update({"if": f"${{{{ (github.event_name == 'release' || {TRUSTED_MAIN_REF}) && {CACHE_MISS} }}}}"}))
        self.rejects(lambda w: self.step(w, "build-linux", "Save the cargo cache").update({"if": "always()"}))
        self.rejects(lambda w: self.step(w, "build-windows", "Save pnpm store cache").update({"if": f"${{{{ {PNPM_CACHE_MISS} }}}}"}))
        self.rejects(lambda w: self.step(w, "build-linux", "Save pnpm store cache").update({"if": f"${{{{ (github.event_name == 'release' || {TRUSTED_MAIN_REF}) && {PNPM_CACHE_MISS} }}}}"}))
        self.rejects(lambda w: self.step(w, "build-windows", "pnpm-cache")["with"].update(key="ci-v1-pnpm-pr-key"))
        for trusted_job in RELEASE_DESKTOP_TRUSTED_JOBS:
            with self.subTest(trusted_job=trusted_job):
                self.rejects(lambda w, j=trusted_job: w["jobs"][j]["steps"].append({"name": "Bad restore", "uses": "actions/cache/restore@0057852bfaa89a56745cba8c7296529d2fc39830"}))
                self.rejects(lambda w, j=trusted_job: w["jobs"][j]["steps"].append({"name": "Bad save", "uses": "actions/cache/save@0057852bfaa89a56745cba8c7296529d2fc39830"}))


class ReleaseServe(unittest.TestCase):
    def setUp(self):
        self.workflow = load(RELEASE_SERVE)

    def test_the_runtime_release_enforces_security_caching_and_atomic_publish(self):
        validate_release_serve(self.workflow)

    def rejects(self, mutate):
        workflow = deepcopy(self.workflow)
        mutate(workflow)
        with self.assertRaises(AssertionError):
            validate_release_serve(workflow)

    def step(self, workflow, job, name):
        return next(step for step in workflow["jobs"][job]["steps"] if step.get("name") == name or step.get("id") == name)

    def test_secrets_tokens_or_unpinned_actions_are_rejected(self):
        self.rejects(lambda w: w.update(permissions={"contents": "write"}))
        self.rejects(lambda w: w["jobs"]["build"].update(permissions={"contents": "write"}))
        self.rejects(lambda w: w["jobs"]["build"].setdefault("env", {}).update(GH_TOKEN="${{ github.token }}"))
        self.rejects(lambda w: w["jobs"]["publish"].setdefault("env", {}).update(SIGN_KEY="${{ secrets.SIGNING_KEY }}"))
        self.rejects(lambda w: w["jobs"]["build"]["steps"][0].update(uses="actions/checkout@v4"))
        self.rejects(lambda w: w["jobs"]["build"]["steps"][0]["with"].update({"persist-credentials": "true"}))

    def test_unsafe_caching_or_non_atomic_publish_is_rejected(self):
        self.rejects(lambda w: w["jobs"]["build"]["concurrency"].update(group="release-serve-build"))
        self.rejects(lambda w: self.step(w, "build", "cargo-cache").update(uses="actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830"))
        self.rejects(lambda w: self.step(w, "build", "Leave this crate's own output out of the cache").update(run="cargo clean --locked -p raccoon"))
        self.rejects(lambda w: self.step(w, "build", "Leave this crate's own output out of the cache").update({"if": f"${{{{ {CACHE_MISS} }}}}"}))
        self.rejects(lambda w: self.step(w, "build", "Save the cargo cache").update({"if": "always()"}))
        self.rejects(lambda w: self.step(w, "publish", "Publish the runtime prerelease").update(
            run=self.step(w, "publish", "Publish the runtime prerelease")["run"].replace('gh release create "$TAG" --draft', 'gh release create "$TAG"')
        ))
        self.rejects(lambda w: self.step(w, "publish", "Publish the runtime prerelease").update(
            run=self.step(w, "publish", "Publish the runtime prerelease")["run"].replace('gh release edit "$TAG" --draft=false', 'echo done')
        ))


if __name__ == "__main__":
    unittest.main()
