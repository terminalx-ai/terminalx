#!/usr/bin/env python3
"""Build, notarize, verify, scan and publish a TerminalX macOS release.

Cut the release branch, then run the rest from its worktree after the version bump and changelog commit:

    python3 -I scripts/release/release.py cut <version>  # release/<version> from origin/main, in its own worktree
    python3 -I scripts/release/release.py prepare
    python3 -I scripts/release/release.py all            # check → … → verify-live → merge-back, stops at the first failure
    python3 -I scripts/release/release.py publish --dry-run

Each step reads the records the earlier ones left in .raccoon/release-<version>/ and refuses to run
on anything they did not pass. docs/RELEASING.md describes the steps, the records and the
credentials (all read from outside the repository).
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

# `python3 -I` leaves this script's own directory off sys.path; the package lives beside it.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from txrelease import assets, build, config, credentials, notarize, publish, secrets_scan, source, verify  # noqa: E402
from txrelease.config import ReleaseError  # noqa: E402
from txrelease.proc import Runner, detach_dmg  # noqa: E402

PIPELINE = ['check', 'build', 'notarize', 'verify', 'assemble', 'scan', 'publish', 'verify-live', 'merge-back']


def repository_root() -> Path:
    return Path(subprocess.check_output(['git', 'rev-parse', '--show-toplevel'], text=True).strip())


def run_step(name: str, release: config.Release, runner: Runner, args: argparse.Namespace):
    release.out.mkdir(parents=True, exist_ok=True)
    if name == 'prepare':
        return source.prepare(release, runner)
    if name == 'check':
        return source.waive_checks(release, runner) if args.skip_checks else source.check(
            release, runner, resume=args.resume, skip_tests=args.skip_tests)
    if name == 'build':
        return build.build(release, runner, allow_waived_checks=args.skip_checks, skip_tests=args.skip_tests)
    if name == 'notarize':
        return notarize.notarize(release, runner)
    if name == 'verify':
        return verify.verify(release, runner)
    if name == 'assemble':
        return assets.assemble(release, runner, notes=args.notes)
    if name == 'scan':
        base = runner.out('git', 'rev-parse', '--verify', f'{args.base}^{{commit}}', cwd=release.root) if args.base else None
        result = secrets_scan.scan(release, runner, credentials.local_secrets(runner), Path.home(),
                                   base=base, include_assets=not args.commits_only)
        print(json.dumps({k: v for k, v in result.items() if k != 'secretsChecked'}, indent=2))
        print('secrets checked:', len(result['secretsChecked']))
        if not result['clean']:
            raise ReleaseError('the secret scan found something; nothing may be published (see secret-scan.json)')
        return result
    if name == 'publish':
        return publish.publish(release, runner, allow_waived_checks=args.skip_checks, skip_tests=args.skip_tests)
    if name == 'verify-live':
        return publish.verify_live(release, runner)
    if name == 'merge-back':
        return publish.merge_back(release, runner)
    raise ReleaseError(f'unknown step {name}')


def check_dmg(path: Path, runner: Runner) -> dict:
    """Read-only: is this DMG, and the app inside it, notarized, stapled and accepted by Gatekeeper?"""
    report = notarize.assess(runner, path)
    with tempfile.TemporaryDirectory(prefix='tx-dmg-') as mount:
        mount_path = Path(mount)
        runner.run(['hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', mount_path, path], timeout=120)
        try:
            app = mount_path / 'TerminalX.app'
            report['appStapled'] = notarize.stapled(runner, app)
            report['appGatekeeper'] = notarize.gatekeeper_app(runner, app)
        finally:
            detach_dmg(runner, mount_path)
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('step', choices=['cut', 'prepare', *PIPELINE, 'all', 'check-dmg'])
    parser.add_argument('target', nargs='?', help='cut: the version to release; check-dmg: the DMG to assess')
    parser.add_argument('--worktree', type=Path, help='cut: where to put the release worktree (default .raccoon/worktrees/release-<version>)')
    parser.add_argument('--dry-run', action='store_true', help='publish: run every gate, print what would be pushed and uploaded')
    parser.add_argument('--notes', help='assemble: the one-line notes latest.json carries (default "TerminalX <version>")')
    parser.add_argument('--base', help='scan: scan commits from this revision (default: the main commit prepare recorded)')
    parser.add_argument('--commits-only', action='store_true', help='scan: scan only the commits and notes, not release assets')
    policy = parser.add_mutually_exclusive_group()
    policy.add_argument('--skip-tests', action='store_true', help='skip test suites only, retaining type checks, frontend build and Clippy')
    policy.add_argument('--skip-checks', action='store_true', help='waive local release checks (explicit owner opt-in)')
    parser.add_argument('--resume', action='store_true', help='check: skip steps already passed for this commit in release-checks.json')
    args = parser.parse_args(argv)
    runner = Runner(dry_run=args.dry_run)
    try:
        if args.dry_run and args.step != 'publish':
            # Building and notarizing have no dry run: they submit to Apple. publish is the step a dry run is for.
            raise ReleaseError('--dry-run applies to the publish step only')
        if args.resume and args.step not in ('check', 'all'):
            raise ReleaseError('--resume applies to the check or all step only')
        if args.step == 'check-dmg':
            if not args.target:
                raise ReleaseError('check-dmg needs the path of a DMG')
            print(json.dumps(check_dmg(Path(args.target), runner), indent=2))
            return 0
        if args.step == 'cut':
            if not args.target:
                raise ReleaseError('cut needs the version to release, like 1.2.3')
            cut = source.cut(repository_root(), runner, args.target, args.worktree)
            print(json.dumps(cut, indent=2))
            print(f'Next, in {cut["worktree"]}: bump the version, write the changelog section, commit '
                  f'"Prepare TerminalX {args.target} release", then run prepare.', flush=True)
            return 0
        release = config.load(repository_root())
        steps = PIPELINE if args.step == 'all' else [args.step]
        if args.step == 'all' and not release.record('notes.md').is_file():
            raise ReleaseError(f'write the GitHub release notes to {release.record("notes.md")} before running all')
        for name in steps:
            print(f'== {name}', flush=True)
            result = run_step(name, release, runner, args)
            if name in ('publish', 'verify-live', 'notarize', 'merge-back') and isinstance(result, dict):
                print(json.dumps(result, indent=2))
        return 0
    except ReleaseError as error:
        print(error.code, file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
