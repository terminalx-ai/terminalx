"""The prepare and check steps: pin the source commit, then run the project's own checks on it."""
from __future__ import annotations

import json
import os
import re
import shutil
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Mapping

from .config import Release, ReleaseError
from .proc import Runner, now, read_record, require, tail_lines, write_json

# The serve integration tests a release runs (the CI headless-serve job runs a subset of these).
SERVE_TESTS = ['owner_pretool', 'local_platform', 'local_lifetime', 'local_sharing_owner', 'local_mobile',
               'local_legacy', 'local_handover', 'local_issue_start', 'agent_setup', 'session_parent',
               'headless_pair', 'headless_update']

# Enumerate test-suite exemptions explicitly so any newly added non-test check stays mandatory by default.
TEST_STEPS = frozenset({
    'vitest',
    'mobile-vitest',
    'release-tooling',
    'source-icons',
    'packaged-icon-tests',
    'webkit-install',
    'webkit',
    'console-layout',
    'local-sharing',
    'swift-tests',
    'rust-tests',
    'rust-doctests',
    'serve-tests',
})

# Independent fast checks that read the installed workspace without touching Cargo's target dir
# or each other's outputs, so they can run concurrently after `install` finishes.
PARALLEL_FAST_STEPS = frozenset({
    'tsc',
    'mobile-tsc',
    'vitest',
    'mobile-vitest',
    'release-tooling',
    'source-icons',
    'packaged-icon-tests',
    'swift-tests',
    'frontend',
})


def has_nextest(env: Mapping[str, str] = os.environ) -> bool:
    """True when cargo-nextest is available on PATH."""
    return shutil.which('cargo-nextest', path=env.get('PATH')) is not None


def check_steps(release: Release, env: Mapping[str, str] = os.environ) -> list[tuple[str, list[str], Path]]:
    root = release.root
    use_nextest = has_nextest(env)
    # Run serve-tests from src-tauri so src-tauri/.cargo/config.toml applies, and prefer
    # cargo-nextest when installed so each test gets its own process without temp_home()
    # mutex serialization across ~1,620 tests.
    if use_nextest:
        rust_tests = ['cargo', 'nextest', 'run', '--no-fail-fast', '--locked']
        serve = ['cargo', 'nextest', 'run', '--no-fail-fast', '--locked',
                 '--manifest-path', 'serve/Cargo.toml', '--features', 'local-ui']
        for test in SERVE_TESTS:
            serve += ['--test', test]
    else:
        rust_tests = ['cargo', 't', '--locked', '--', '--test-threads=4']
        serve = ['cargo', 't', '--locked', '--manifest-path', 'serve/Cargo.toml', '--features', 'local-ui']
        for test in SERVE_TESTS:
            serve += ['--test', test]
        serve += ['--', '--test-threads=4']
    return [
        ('install', ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline'], root),
        ('tsc', ['pnpm', 'exec', 'tsc', '--noEmit'], root),
        ('mobile-tsc', ['pnpm', '--dir', 'mobile', 'typecheck'], root),
        ('vitest', ['pnpm', 'exec', 'vitest', 'run'], root),
        ('mobile-vitest', ['pnpm', '--dir', 'mobile', 'exec', 'vitest', 'run'], root),
        ('release-tooling', ['python3', '-m', 'unittest', 'discover', '-s', 'scripts/release', '-p', 'test_*.py'], root),
        ('source-icons', ['python3', 'scripts/test_icons.py'], root),
        ('packaged-icon-tests', ['python3', 'scripts/test_packaged_icons.py'], root),
        # The tsc step already type-checked src/; invoke Vite directly instead of `pnpm build`
        # so TypeScript is not run a second time.
        ('frontend', ['pnpm', 'exec', 'vite', 'build'], root),
        ('webkit-install', ['pnpm', 'exec', 'playwright', 'install', 'webkit'], root),
        ('webkit', ['pnpm', 'test:webkit-layout'], root),
        ('console-layout', ['node', 'scripts/webkit/organization-console-link.mjs'], root),
        ('local-sharing', ['pnpm', 'test:webkit-local-sharing'], root),
        ('swift-tests', ['swift', 'test', '--package-path', 'native/computer-use-macos'], root),
        ('clippy', ['cargo', 'clippy', '--all-targets', '--locked', '--', '-D', 'warnings'], root / 'src-tauri'),
        ('rust-tests', rust_tests, root / 'src-tauri'),
        # cargo-nextest does not execute doc tests; keep an explicit doc-test step whose name is
        # invariant across environments so require_checks_passed expects the same step set.
        ('rust-doctests', ['cargo', 'test', '--locked', '--doc'], root / 'src-tauri'),
        ('serve-tests', serve, root / 'src-tauri'),
    ]


def head(runner: Runner, root: Path) -> str:
    return runner.out('git', 'rev-parse', 'HEAD', cwd=root)


def release_branch(version: str) -> str:
    """The branch a release is cut to (docs/RELEASING.md, Cut a version)."""
    return f'release/{version}'


def require_release_checkout(runner: Runner, root: Path, version: str) -> str:
    """A clean checkout on release/<version> (or, as before release branches, on main). Returns the branch."""
    branch = runner.out('git', 'branch', '--show-current', cwd=root)
    allowed = (release_branch(version), 'main')
    require(branch in allowed, f'releases are built from {allowed[0]} (cut it with the cut step) or main; '
                               f'this checkout is on {branch or "a detached HEAD"}')
    require(not runner.out('git', 'status', '--porcelain', cwd=root), 'the working tree has uncommitted changes; commit or remove them first')
    return branch


def cut(root: Path, runner: Runner, version: str, worktree: Path | None = None) -> dict:
    """Create release/<version> from the current origin/main in a worktree of its own, so the main
    checkout stays free and later merges to main cannot reach the release."""
    require(re.fullmatch(r'\d+\.\d+\.\d+', version), f'"{version}" is not a version like 1.2.3')
    branch = release_branch(version)
    runner.run(['git', 'fetch', '--quiet', 'origin', 'main'], cwd=root, timeout=300)
    exists = runner.run(['git', 'rev-parse', '-q', '--verify', f'refs/heads/{branch}'], cwd=root, check=False)
    require(exists.code, f'{branch} already exists here; release from its worktree or delete the branch first')
    remote = runner.run(['git', 'ls-remote', '--exit-code', '--heads', 'origin', branch], cwd=root, check=False, timeout=120)
    require(remote.code, f'{branch} already exists on origin')
    base = runner.out('git', 'rev-parse', 'origin/main', cwd=root)
    path = worktree or root / '.raccoon' / 'worktrees' / f'release-{version}'
    require(not path.exists(), f'{path} already exists')
    runner.run(['git', 'worktree', 'add', '--quiet', '--no-track', '-b', branch, path, base], cwd=root)
    return {'version': version, 'branch': branch, 'baseMainCommit': base, 'worktree': str(path), 'cutAt': now()}


def prepare(release: Release, runner: Runner) -> dict:
    """Pin the release: a clean release/<version> branch cut from main (or main itself, containing
    all of origin/main), with a changelog section."""
    root = release.root
    branch = require_release_checkout(runner, root, release.version)
    runner.run(['git', 'fetch', '--quiet', 'origin', 'main'], cwd=root, timeout=300)
    if branch == 'main':
        base = runner.out('git', 'rev-parse', 'origin/main', cwd=root)
        contains = runner.run(['git', 'merge-base', '--is-ancestor', base, 'HEAD'], cwd=root, check=False)
        require(contains.code == 0, f'HEAD does not contain origin/main ({base[:8]}); pull main and validate again')
    else:
        # Main may move on after the cut; the release is what was cut plus the branch's own commits.
        found = runner.run(['git', 'merge-base', 'HEAD', 'origin/main'], cwd=root, check=False)
        require(found.code == 0 and found.output, f'{branch} shares no history with origin/main; cut it from main')
        base = found.output
    changelog = (root / 'CHANGELOG.md').read_text()
    require(f'\n## {release.version}\n' in changelog, f'CHANGELOG.md has no "## {release.version}" section')
    context = {'version': release.version, 'branch': branch, 'baseMainCommit': base, 'sourceCommit': head(runner, root),
               'preparedAt': now()}
    write_json(release.record('release-context.json'), context)
    return context


def pinned_context(release: Release, runner: Runner) -> dict:
    """prepare's record; refuses if the checkout has moved, changed or switched branch since."""
    context = read_record(release.record('release-context.json'), 'prepare')
    require(context['version'] == release.version, f'release-context.json is for {context["version"]}, not {release.version}')
    branch = require_release_checkout(runner, release.root, release.version)
    pinned = context.get('branch', 'main')
    require(branch == pinned, f'prepare pinned {pinned}, but this checkout is on {branch}')
    current = head(runner, release.root)
    require(current == context['sourceCommit'], f'HEAD moved from {context["sourceCommit"][:8]} to {current[:8]}; run prepare and the checks again')
    return context


def pinned_source(release: Release, runner: Runner) -> str:
    """The commit prepare pinned; refuses if the checkout has moved or changed since."""
    return pinned_context(release, runner)['sourceCommit']


def _load_resumable_steps(release: Release, source: str) -> dict[str, dict]:
    """Return prior passing step entries for this exact commit, keyed by step name."""
    record = release.record('release-checks.json')
    if not record.is_file():
        return {}
    try:
        prior = json.loads(record.read_text())
    except (OSError, json.JSONDecodeError):
        return {}
    if prior.get('sourceCommit') != source:
        return {}
    passed: dict[str, dict] = {}
    for entry in prior.get('steps', []):
        if isinstance(entry, dict) and entry.get('exitCode') == 0 and isinstance(entry.get('name'), str):
            passed[entry['name']] = entry
    return passed


def check(release: Release, runner: Runner, env=os.environ, *, resume: bool = False, skip_tests: bool = False) -> dict:
    source = pinned_source(release, runner)
    planned_steps = check_steps(release, env)
    all_steps = [step for step in planned_steps if not (skip_tests and step[0] in TEST_STEPS)]
    prior_passed = _load_resumable_steps(release, source) if resume else {}
    # Pre-seed matching passed steps so interrupting a resumed run never drops already-passed steps.
    results_by_name: dict[str, dict] = {
        name: prior_passed[name]
        for name, argv, _ in all_steps
        if name in prior_passed and prior_passed[name].get('command') == argv
    }
    report: dict = {'passed': False, 'sourceCommit': source, 'startedAt': now(), 'steps': []}
    if skip_tests:
        report['skippedTests'] = [name for name, _, _ in planned_steps if name in TEST_STEPS]
        print('Skipping test steps: ' + ', '.join(report['skippedTests']), flush=True)
    check_env = dict(env)
    check_env['CARGO_TARGET_DIR'] = str(release.target_dir) + '-check'
    # Match CI (ci.yml): omit debuginfo in check/test builds to cut Rust compile/link time and RAM.
    check_env.setdefault('CARGO_PROFILE_DEV_DEBUG', '0')
    check_env.setdefault('CARGO_PROFILE_TEST_DEBUG', '0')

    lock = threading.Lock()
    record_path = release.record('release-checks.json')

    def save_report() -> None:
        # Always write steps in deterministic check_steps() order regardless of parallel completion order.
        report['steps'] = [results_by_name[name] for name, _, _ in all_steps if name in results_by_name]
        write_json(record_path, report)

    save_report()

    def run_one(step: tuple[str, list[str], Path]) -> dict:
        name, argv, cwd = step
        reused = results_by_name.get(name)
        if reused is not None and reused.get('exitCode') == 0 and reused.get('command') == argv:
            with lock:
                save_report()
                print(f'SKIP {name} (passed in previous run)', flush=True)
            return reused
        with lock:
            print(f'START {name}', flush=True)
        started = now()
        log_path = release.record(f'{name}.log')
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with log_path.open('w') as log:
            result = runner.run(argv, cwd=cwd, env=check_env, check=False, log=log)
        entry = {'name': name, 'command': argv, 'exitCode': result.code, 'startedAt': started, 'finishedAt': now()}
        with lock:
            results_by_name[name] = entry
            save_report()
            print(f'END {name} exit={result.code}', flush=True)
        return entry

    def raise_if_failed(batch: list[tuple[str, list[str], Path]]) -> None:
        for name, _, _ in batch:
            entry = results_by_name.get(name)
            if entry is not None and entry['exitCode']:
                tail = tail_lines(release.record(f'{name}.log'), 60)
                raise ReleaseError(f'check {name} failed (log in {name}.log):\n{tail}')

    install_steps = [step for step in all_steps if step[0] == 'install']
    fast_steps = [step for step in all_steps if step[0] in PARALLEL_FAST_STEPS]
    later_steps = [step for step in all_steps if step[0] != 'install' and step[0] not in PARALLEL_FAST_STEPS]

    for step in install_steps:
        run_one(step)
        raise_if_failed([step])

    if fast_steps:
        workers = min(4, os.cpu_count() or 2, len(fast_steps))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(run_one, step) for step in fast_steps]
            for future in futures:
                future.result()
        raise_if_failed(fast_steps)

    for step in later_steps:
        run_one(step)
        raise_if_failed([step])

    report['passed'] = True
    report['finishedAt'] = now()
    save_report()
    return report


def waive_checks(release: Release, runner: Runner) -> dict:
    """Record an explicit owner waiver of local release checks for the pinned commit."""
    source = pinned_source(release, runner)
    report = {'passed': False, 'waived': True, 'sourceCommit': source, 'waivedAt': now(), 'steps': []}
    write_json(release.record('release-checks.json'), report)
    return report


def require_checks_passed(release: Release, source: str, *, allow_waived: bool = False, skip_tests: bool = False) -> None:
    checks = read_record(release.record('release-checks.json'), 'check')
    require(checks.get('sourceCommit') == source, 'the checks ran on a different commit; run the check step again')
    if allow_waived and checks.get('waived') is True:
        return
    require(checks.get('passed') is True, 'release-checks.json does not record a pass; run the check step')
    expected = {name for name, _, _ in check_steps(release)}
    if skip_tests and checks.get('skippedTests'):
        expected -= TEST_STEPS.intersection(checks['skippedTests'])
    ran = {step['name'] for step in checks.get('steps', []) if step.get('exitCode') == 0}
    missing = sorted(expected - ran)
    require(not missing, f'checks did not pass: {", ".join(missing)}')
