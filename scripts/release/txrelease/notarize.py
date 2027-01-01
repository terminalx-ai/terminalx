"""The notarize step: check the app Tauri notarized, then notarize, staple and check the DMG.

Every outcome other than "Apple accepted it, the ticket is stapled and Gatekeeper rates it Notarized
Developer ID" stops the release. notarization.json records the verdicts and the DMG's SHA-256 after
stapling; publish refuses any DMG whose bytes differ from it.
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

from . import credentials
from .config import Release, ReleaseError
from .proc import Result, Runner, now, read_record, require, sha256, write_json
from .source import pinned_source

NOTARIZED = 'source=Notarized Developer ID'
STAPLED = 'The validate action worked'
# Apple CloudKit propagation occasionally lags a few seconds after notarytool reports Accepted,
# causing stapler to exit with Error 65. Retry with exponential backoff before failing.
STAPLE_RETRY_DELAYS: tuple[float, ...] = (3.0, 6.0, 12.0, 24.0)
NOTARY_SUBMIT_TIMEOUT = 1800.0
NOTARY_WAIT_TIMEOUT = 45 * 60 + 120.0
NOTARY_LOG_TIMEOUT = 120.0
STAPLE_TIMEOUT = 120.0
ASSESS_TIMEOUT = 120.0
_FINAL_STATUSES = ('Accepted', 'Invalid', 'Rejected')


def gatekeeper_app(runner: Runner, app: Path) -> str:
    result = runner.run(['spctl', '--assess', '-vvv', '--type', 'exec', app], check=False, timeout=ASSESS_TIMEOUT)
    require(result.code == 0 and NOTARIZED in result.output, f'Gatekeeper does not accept {app.name} as notarized: {result.output}')
    return result.output


def gatekeeper_dmg(runner: Runner, dmg: Path) -> str:
    result = runner.run(['spctl', '--assess', '-vvv', '--type', 'open', '--context', 'context:primary-signature', dmg],
                        check=False, timeout=ASSESS_TIMEOUT)
    require(result.code == 0 and NOTARIZED in result.output, f'Gatekeeper does not accept {dmg.name} as notarized: {result.output}')
    return result.output


def stapled(runner: Runner, path: Path) -> str:
    result = runner.run(['xcrun', 'stapler', 'validate', path], check=False, timeout=ASSESS_TIMEOUT)
    require(result.code == 0 and STAPLED in result.output, f'{path.name} has no valid stapled notarization ticket: {result.output}')
    return result.output


def assess(runner: Runner, dmg: Path, app: Path | None = None) -> dict:
    """Stapling and Gatekeeper checks on a DMG and the app inside it (or a given app)."""
    report = {'dmgStapled': stapled(runner, dmg), 'dmgGatekeeper': gatekeeper_dmg(runner, dmg)}
    if app is not None:
        report['appStapled'] = stapled(runner, app)
        report['appGatekeeper'] = gatekeeper_app(runner, app)
    return report


def _parse_json_verdict(result: Result, action: str) -> dict:
    # Prefer stdout so transient stderr warnings from xcrun or notarytool never corrupt JSON.
    payload = result.stdout or result.output
    try:
        parsed = json.loads(payload)
    except json.JSONDecodeError:
        raise ReleaseError(f'{action} exited {result.code} without a verdict: {result.output[-2000:]}') from None
    if not isinstance(parsed, dict):
        raise ReleaseError(f'{action} exited {result.code} with an unexpected verdict: {result.output[-2000:]}')
    return parsed


def _resumable_submission(record: Path, version: str, source_commit: str, unsigned_sha: str) -> dict | None:
    """Return a prior in-flight or accepted submission for the exact same unsigned DMG."""
    if not record.is_file():
        return None
    try:
        prior = json.loads(record.read_text())
    except (OSError, json.JSONDecodeError):
        return None
    if prior.get('accepted') is True:
        return None
    if prior.get('version') != version or prior.get('sourceCommit') != source_commit:
        return None
    if prior.get('dmgUnsignedSha256') != unsigned_sha:
        return None
    submission = prior.get('dmgSubmission')
    if not isinstance(submission, dict) or not submission.get('id'):
        return None
    if submission.get('status') in ('Invalid', 'Rejected'):
        return None
    return submission


def _staple_with_retry(runner: Runner, dmg: Path) -> Result:
    result = runner.run(['xcrun', 'stapler', 'staple', dmg], check=False, timeout=STAPLE_TIMEOUT)
    if result.code == 0:
        return result
    for wait in STAPLE_RETRY_DELAYS:
        if result.code not in (65, 124):
            break
        if wait > 0:
            time.sleep(wait)
        result = runner.run(['xcrun', 'stapler', 'staple', dmg], check=False, timeout=STAPLE_TIMEOUT)
        if result.code == 0:
            return result
    return result


def notarize(release: Release, runner: Runner, env=os.environ) -> dict:
    pinned_source(release, runner)
    meta = read_record(release.record('build-metadata.json'), 'build')
    require(meta.get('exitCode') == 0 and meta.get('version') == release.version, 'the build did not finish; run the build step')
    key = credentials.notary_key(env)
    dmg, app = release.built_dmg, release.built_app
    record = release.record('notarization.json')
    unsigned_sha = sha256(dmg)
    resumed = _resumable_submission(record, release.version, meta['sourceCommit'], unsigned_sha)

    report: dict = {'version': release.version, 'sourceCommit': meta['sourceCommit'], 'startedAt': now(),
                    'accepted': False, 'dmgUnsignedSha256': unsigned_sha}
    if resumed is not None:
        report['dmgSubmission'] = dict(resumed)
        report['resumedSubmission'] = True
    # Written now so that a failure below leaves a record that says so, never an old pass.
    write_json(record, report)

    # The app comes out of the build already notarized and stapled.
    report['appStapled'] = stapled(runner, app)
    report['appGatekeeper'] = gatekeeper_app(runner, app)

    if resumed is None:
        # Submit without --wait first so the submission ID is recorded to disk as soon as Apple
        # accepts the upload; a dropped connection while polling can then resume without re-uploading.
        submitted = runner.run(['xcrun', 'notarytool', 'submit', dmg, *key.notarytool_args(), '--no-wait',
                                '--output-format', 'json'], check=False, timeout=NOTARY_SUBMIT_TIMEOUT)
        verdict = _parse_json_verdict(submitted, 'notarytool submit')
        report['dmgSubmission'] = {k: verdict.get(k) for k in ('id', 'status', 'message')}
        write_json(record, report)
        verdict_code = submitted.code
        if verdict.get('status') not in _FINAL_STATUSES:
            require(submitted.code == 0 and verdict.get('id'),
                    f'notarytool submit exited {submitted.code} without a submission ID: {submitted.output[-2000:]}')
            waited = runner.run(['xcrun', 'notarytool', 'wait', verdict['id'], *key.notarytool_args(),
                                 '--timeout', '45m', '--output-format', 'json'], check=False, timeout=NOTARY_WAIT_TIMEOUT)
            verdict = _parse_json_verdict(waited, 'notarytool wait')
            report['dmgSubmission'] = {k: verdict.get(k) for k in ('id', 'status', 'message')}
            write_json(record, report)
            verdict_code = waited.code
    elif resumed.get('status') == 'Accepted':
        verdict = dict(resumed)
        verdict_code = 0
    else:
        waited = runner.run(['xcrun', 'notarytool', 'wait', resumed['id'], *key.notarytool_args(),
                             '--timeout', '45m', '--output-format', 'json'], check=False, timeout=NOTARY_WAIT_TIMEOUT)
        verdict = _parse_json_verdict(waited, 'notarytool wait')
        report['dmgSubmission'] = {k: verdict.get(k) for k in ('id', 'status', 'message')}
        write_json(record, report)
        verdict_code = waited.code

    log_file = release.record('notarization-dmg-log.json')
    if verdict.get('id') and (resumed is None or not log_file.is_file()):
        log = runner.run(['xcrun', 'notarytool', 'log', verdict['id'], *key.notarytool_args()],
                         check=False, timeout=NOTARY_LOG_TIMEOUT)
        log_file.write_text((log.stdout or log.output) + '\n')
    require(verdict_code == 0 and verdict.get('status') == 'Accepted',
            f'Apple did not accept the DMG: {verdict.get("status")}: {verdict.get("message")} (log in notarization-dmg-log.json)')

    staple = _staple_with_retry(runner, dmg)
    report['dmgStaple'] = staple.output
    require(staple.code == 0, f'stapling the DMG failed: {staple.output}')
    report.update(assess(runner, dmg))
    report['dmgSha256'] = sha256(dmg)
    report['accepted'] = True
    report['finishedAt'] = now()
    write_json(record, report)
    return report


def require_notarized(release: Release, source: str, dmg: Path, *, dmg_sha256: str | None = None) -> dict:
    report = read_record(release.record('notarization.json'), 'notarize')
    require(report.get('accepted') is True, 'notarization.json does not record an accepted, stapled DMG; run the notarize step')
    require(report.get('dmgSubmission', {}).get('status') == 'Accepted', 'Apple did not accept the DMG')
    require(report.get('sourceCommit') == source, 'the notarized build is from a different commit')
    actual_sha = dmg_sha256 if dmg_sha256 is not None else sha256(dmg)
    require(report.get('dmgSha256') == actual_sha, f'{dmg.name} is not the DMG that was notarized and stapled')
    return report
