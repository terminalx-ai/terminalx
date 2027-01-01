"""The publish and verify-live steps.

publish checks every earlier step's record first and only then changes anything: a release whose
checks, notarization, stapling, artifact verification or secret scan did not pass never gets a tag,
a push or a GitHub release. It then pushes the release branch (or main) and the tag, uploads a
draft release, downloads it back and compares, and only then marks it Latest, which moves both the
in-app update feed and the stable download link to it. If it stops after the draft exists, running
it again reuses that draft: the push is a no-op once the branch and the tag are there, and the
draft's notes and assets are replaced.

merge-back then brings a release branch into main with a merge commit, so main gets the version bump
and the changelog however far it moved meanwhile. The tagged commit is never rebased. A conflict
that is only the new changelog section is resolved here; any other conflict, or a main that keeps
moving, becomes a "Release TerminalX <version>" pull request instead of a failed release.
"""
from __future__ import annotations

import json
import re
import shutil
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable, Mapping

from .assets import check_assets
from .config import ARCHIVE, LATEST_DMG, MANIFEST, REPO, SIGNATURE, STABLE_DOWNLOAD_URL, Release, ReleaseError
from .notarize import gatekeeper_dmg, require_notarized, stapled
from .proc import Result, Runner, now, read_record, require, sha256, write_json
from .secrets_scan import require_clean_scan
from .source import pinned_context, release_branch, require_checks_passed
from .verify import require_verified, updater_signature

GH_RETRY_DELAYS: tuple[float, ...] = (2.0, 5.0, 10.0)
LIVE_FEED_RETRY_DELAYS: tuple[float, ...] = (2.0, 4.0, 8.0, 16.0)
GH_COMMAND_TIMEOUT = 120.0
GH_TRANSFER_TIMEOUT = 1800.0
GIT_NETWORK_TIMEOUT = 300.0
_HEX_OID = re.compile(r'^[0-9a-f]{40,64}$')
_TRANSIENT_GH_MARKERS = (
    'http 5', '502', '503', '504', 'bad gateway', 'service unavailable', 'gateway timeout',
    'timed out', 'timeout', 'connection reset', 'eof', 'tls handshake', 'broken pipe',
    'temporary failure', 'could not resolve host', 'rate limit',
)


def _is_transient_gh_error(result: Result) -> bool:
    if result.code == 124:
        return True
    lowered = result.output.lower()
    return any(marker in lowered for marker in _TRANSIENT_GH_MARKERS)


def _run_gh(runner: Runner, argv: list[object], *, cwd: Path, mutates: bool = False,
            timeout: float = GH_COMMAND_TIMEOUT, check: bool = True,
            before_retry: Callable[[], None] | None = None) -> Result:
    result = runner.run(argv, cwd=cwd, check=False, mutates=mutates, timeout=timeout)
    if result.code == 0 or (mutates and runner.dry_run):
        return result
    for wait in GH_RETRY_DELAYS:
        if not _is_transient_gh_error(result):
            break
        if wait > 0:
            time.sleep(wait)
        if before_retry is not None:
            before_retry()
        result = runner.run(argv, cwd=cwd, check=False, mutates=mutates, timeout=timeout)
        if result.code == 0:
            return result
    if check and result.code:
        cmd = [str(a) for a in argv]
        raise ReleaseError(f'{" ".join(cmd[:2])} exited {result.code}: {result.output[-2000:]}')
    return result


def gates(release: Release, runner: Runner, *, allow_waived_checks: bool = False, skip_tests: bool = False) -> dict:
    """Everything that must already hold before publish changes anything. Returns what it checked."""
    context = pinned_context(release, runner)
    source = context['sourceCommit']
    meta = read_record(release.record('build-metadata.json'), 'build')
    require(meta.get('exitCode') == 0 and meta.get('sourceCommit') == source, 'the build did not pass at the pinned commit')
    require_checks_passed(release, source, allow_waived=allow_waived_checks, skip_tests=skip_tests)
    require(release.assets.is_dir(), 'there are no assets; run the assemble step')
    digests = check_assets(release, release.assets)
    notarization = require_notarized(release, source, release.assets / release.dmg_name,
                                     dmg_sha256=digests[release.dmg_name])
    require_verified(release, source)
    notes = release.record('notes.md')
    require(notes.is_file(), 'notes.md (the GitHub release notes) is missing from the release directory')
    require('@@' not in notes.read_text(), 'notes.md still holds an @@ placeholder')
    assets = sorted(release.assets.iterdir())
    scan = require_clean_scan(release, source, [notes, *assets])
    return {'sourceCommit': source, 'branch': context.get('branch', 'main'), 'baseMainCommit': context['baseMainCommit'], 'assets': digests, 'notarizationSubmission': notarization['dmgSubmission']['id'],
            'secretScan': scan['scanned']}


def compare_download(release: Release, runner: Runner, downloaded: Path, *,
                     local_digests: Mapping[str, str] | None = None) -> dict:
    """A downloaded copy of the release must be the local assets byte for byte."""
    local = dict(local_digests) if local_digests is not None else check_assets(release, release.assets)
    remote = check_assets(release, downloaded)
    require(local == remote, 'the downloaded assets differ from the local ones')
    updater = updater_signature(release, runner, downloaded / ARCHIVE)
    require(updater.get('signatureVerified') is True, 'the downloaded updater archive signature does not verify')
    return {'allAssetsMatchLocal': True, 'checksumsVerified': True, 'manifestVerified': True, 'updater': updater}


def existing_release(release: Release, runner: Runner) -> dict | None:
    """The GitHub release for this tag, if there is one: whether it is a draft, its asset names,
    and any SHA-256 digests GitHub reports for those assets."""
    found = _run_gh(runner, ['gh', 'release', 'view', release.tag, '--repo', REPO, '--json', 'isDraft,assets'],
                    cwd=release.root, check=False)
    if found.code:
        require('release not found' in found.output, f'gh release view exited {found.code}: {found.output[-2000:]}')
        return None
    document = json.loads(found.stdout or found.output)
    remote_assets = document.get('assets', [])
    asset_digests = {a['name']: a['digest'] for a in remote_assets
                     if isinstance(a.get('name'), str) and isinstance(a.get('digest'), str) and a['digest']}
    return {
        'isDraft': document['isDraft'],
        'assets': sorted(a['name'] for a in remote_assets),
        'assetDigests': asset_digests,
    }


def _sync_existing_draft(release: Release, runner: Runner, existing: dict, paths: list[Path],
                         local_digests: Mapping[str, str] | None) -> None:
    root, tag = release.root, release.tag
    title, notes = f'TerminalX {release.version}', release.record('notes.md')
    require(existing['isDraft'], f'{tag} is already published on GitHub; run the verify-live step to check what it serves')
    print(f'Reusing the draft release {tag} an earlier publish left.', flush=True)
    wanted = {p.name for p in paths}
    for name in existing['assets']:
        if name not in wanted:
            _run_gh(runner, ['gh', 'release', 'delete-asset', tag, name, '--repo', REPO, '--yes'],
                    cwd=root, mutates=True)
    _run_gh(runner, ['gh', 'release', 'edit', tag, '--repo', REPO, '--title', title, '--notes-file', notes],
            cwd=root, mutates=True)
    # Skip re-uploading assets whose remote GitHub SHA-256 digest already matches the local file;
    # always upload when GitHub omits the digest or the digest differs.
    remote_digests = existing.get('assetDigests', {})
    to_upload: list[Path] = []
    skipped: list[str] = []
    for path in paths:
        remote_digest = remote_digests.get(path.name)
        expected_digest = f'sha256:{local_digests[path.name]}' if local_digests and path.name in local_digests else None
        if remote_digest and expected_digest and remote_digest == expected_digest:
            skipped.append(path.name)
        else:
            to_upload.append(path)
    if skipped:
        print(f'Skipping draft assets already matching local SHA-256: {", ".join(skipped)}', flush=True)
    if to_upload:
        _run_gh(runner, ['gh', 'release', 'upload', tag, '--repo', REPO, '--clobber', *to_upload],
                cwd=root, mutates=True, timeout=GH_TRANSFER_TIMEOUT)


def upload_draft(release: Release, runner: Runner, *, local_digests: Mapping[str, str] | None = None) -> None:
    """Create the draft release, or bring the draft an earlier, failed publish left back to exactly
    this release's notes and assets, so publish can simply be run again."""
    root, tag = release.root, release.tag
    paths = sorted(release.assets.iterdir())
    title, notes = f'TerminalX {release.version}', release.record('notes.md')
    existing = existing_release(release, runner)
    if existing is not None:
        _sync_existing_draft(release, runner, existing, paths, local_digests)
        return
    create_argv: list[object] = ['gh', 'release', 'create', tag, '--repo', REPO, '--verify-tag', '--draft',
                                 '--title', title, '--notes-file', notes, *paths]
    result = runner.run(create_argv, cwd=root, check=False, mutates=True, timeout=GH_TRANSFER_TIMEOUT)
    if result.code == 0 or runner.dry_run:
        return
    for wait in GH_RETRY_DELAYS:
        if not _is_transient_gh_error(result):
            break
        if wait > 0:
            time.sleep(wait)
        # If the initial create dropped mid-upload after creating the draft on GitHub, resume it
        # instead of failing with an "already exists" error.
        created_draft = existing_release(release, runner)
        if created_draft is not None:
            _sync_existing_draft(release, runner, created_draft, paths, local_digests)
            return
        result = runner.run(create_argv, cwd=root, check=False, mutates=True, timeout=GH_TRANSFER_TIMEOUT)
        if result.code == 0:
            return
    raise ReleaseError(f'gh release exited {result.code}: {result.output[-2000:]}')


def publish(release: Release, runner: Runner, *, allow_waived_checks: bool = False, skip_tests: bool = False) -> dict:
    checked = gates(release, runner, allow_waived_checks=allow_waived_checks, skip_tests=skip_tests)
    source = checked['sourceCommit']
    root, tag = release.root, release.tag
    print(f'All gates passed for {tag} at {source[:8]}.', flush=True)

    if runner.run(['git', 'rev-parse', '-q', '--verify', f'refs/tags/{tag}'], cwd=root, check=False).code:
        runner.run(['git', 'tag', '-a', tag, '-m', f'TerminalX {release.version}', source], cwd=root, mutates=True)
    elif not runner.dry_run:
        require(runner.out('git', 'rev-parse', f'{tag}^{{}}', cwd=root) == source, f'tag {tag} already exists on another commit')
    # The branch and the tag go together or not at all. A release branch and its tag are new refs, so
    # merges to main since the cut cannot refuse them; on main, an atomic push refuses a stale main.
    # Neither overwrites remote history.
    runner.run(['git', 'push', '--atomic', 'origin', checked['branch'], f'refs/tags/{tag}'],
               cwd=root, mutates=True, timeout=GIT_NETWORK_TIMEOUT)
    upload_draft(release, runner, local_digests=checked['assets'])
    downloaded = release.record('downloaded')
    if runner.dry_run:
        print('[dry run] would download the draft back and compare it with the local assets', flush=True)
        uploaded = None
    else:
        def _clear_downloaded() -> None:
            if downloaded.exists():
                shutil.rmtree(downloaded)

        _clear_downloaded()
        _run_gh(runner, ['gh', 'release', 'download', tag, '--repo', REPO, '--dir', downloaded, '--clobber'],
                cwd=root, timeout=GH_TRANSFER_TIMEOUT, before_retry=_clear_downloaded)
        uploaded = compare_download(release, runner, downloaded, local_digests=checked['assets'])
        write_json(release.record('upload-verification.json'), uploaded)
    # Marking it Latest moves /releases/latest/download/ (the update feed and the stable DMG link).
    _run_gh(runner, ['gh', 'release', 'edit', tag, '--repo', REPO, '--draft=false', '--latest'], cwd=root, mutates=True)
    result = {**checked, 'tag': tag, 'dryRun': runner.dry_run, 'uploadVerification': uploaded, 'publishedAt': now()}
    if not runner.dry_run:
        view = _run_gh(runner, ['gh', 'release', 'view', tag, '--repo', REPO, '--json', 'url', '--jq', '.url'], cwd=root)
        result['releaseUrl'] = view.stdout
        write_json(release.record('release-result.json'), result)
    return result


def download(runner: Runner, url: str, path: Path) -> None:
    # Avoid a fixed --max-time cap that aborts healthy slow connections on 100 MiB assets;
    # fail only on connect timeout or sustained throughput below 10 KiB/s for 60s, and resume
    # interrupted transfers with -C - (falling back cleanly if the server refuses Range requests).
    base = ['curl', '--fail', '--silent', '--show-error', '--location',
            '--connect-timeout', '30', '--speed-limit', '10240', '--speed-time', '60',
            '--retry', '4', '--retry-delay', '3', '--retry-all-errors']
    result = runner.run([*base, '-C', '-', url, '--output', path], check=False)
    if result.code == 33:
        path.unlink(missing_ok=True)
        runner.run([*base, url, '--output', path])
    elif result.code:
        raise ReleaseError(f'curl --fail exited {result.code}: {result.output[-2000:]}')


def _fetch_live_manifest(release: Release, runner: Runner, feed: str, target: Path) -> dict:
    """Fetch latest.json with backoff to tolerate brief GitHub CDN lag after flipping --latest."""
    delays = (0.0, *LIVE_FEED_RETRY_DELAYS)
    last_error: ReleaseError | None = None
    for index, wait in enumerate(delays):
        if wait > 0:
            time.sleep(wait)
        target.unlink(missing_ok=True)
        try:
            download(runner, feed, target)
            document = json.loads(target.read_text())
        except (ReleaseError, json.JSONDecodeError) as error:
            last_error = error if isinstance(error, ReleaseError) else ReleaseError(f'invalid {MANIFEST} from {feed}: {error}')
            continue
        if document.get('version') == release.version:
            return document
        last_error = ReleaseError(f'the update feed serves {document.get("version")}, not {release.version}')
        if index < len(delays) - 1:
            continue
    assert last_error is not None
    raise last_error


def _files_match_streaming(first: Path, second: Path) -> bool:
    """Compare two files in constant memory without loading multi-hundred-MB payloads into RAM."""
    if first.stat().st_size != second.stat().st_size:
        return False
    return sha256(first) == sha256(second)


def verify_live(release: Release, runner: Runner) -> dict:
    """What a user and an installed app now get: the update feed and the stable download link."""
    live = release.record('live')
    if live.exists():
        shutil.rmtree(live)
    live.mkdir(parents=True)
    feed = release.feed_url
    document = _fetch_live_manifest(release, runner, feed, live / MANIFEST)
    url = document['platforms']['darwin-aarch64']['url']
    require(url == release.archive_url, f'the update feed points at {url}')
    targets = [
        (url, live / ARCHIVE),
        (url + '.sig', live / SIGNATURE),
        (STABLE_DOWNLOAD_URL, live / LATEST_DMG),
    ]
    with ThreadPoolExecutor(max_workers=3) as pool:
        futures = [pool.submit(download, runner, target_url, target_path) for target_url, target_path in targets]
        for future in futures:
            future.result()
    names = (MANIFEST, ARCHIVE, SIGNATURE, LATEST_DMG)
    with ThreadPoolExecutor(max_workers=4) as pool:
        matches = list(pool.map(lambda name: (name, _files_match_streaming(live / name, release.assets / name)), names))
    for name, equal in matches:
        require(equal, f'the live {name} differs from the published one')
    with ThreadPoolExecutor(max_workers=3) as pool:
        f_updater = pool.submit(updater_signature, release, runner, live / ARCHIVE)
        f_stapled = pool.submit(stapled, runner, live / LATEST_DMG)
        f_gatekeeper = pool.submit(gatekeeper_dmg, runner, live / LATEST_DMG)
        updater = f_updater.result()
        dmg_stapled = f_stapled.result()
        dmg_gatekeeper = f_gatekeeper.result()
    report = {'feed': feed, 'version': release.version, 'stableDownload': STABLE_DOWNLOAD_URL, 'liveAssetsMatchLocal': True,
              'stableDownloadStapled': dmg_stapled, 'stableDownloadGatekeeper': dmg_gatekeeper,
              'updaterSignatureVerified': updater['signatureVerified'], 'archiveSha256': updater['sha256'], 'checkedAt': now()}
    write_json(release.record('live-verification.json'), report)
    return report


MERGE_ATTEMPTS = 3


def release_section(changelog: str, version: str) -> str | None:
    """The "## <version>" section of a changelog, heading included, up to the next "## " heading."""
    match = re.search(rf'^## {re.escape(version)}\n.*?(?=^## |\Z)', changelog, re.M | re.S)
    return match.group(0) if match else None


def merged_changelog(base: str, main: str, branch: str, version: str) -> str | None:
    """main's changelog with the release's new section added, when the branch only added that section
    to the changelog it was cut with. Entries main gained since stay under "Unreleased". None when the
    branch changed anything else, which a person has to merge."""
    section = release_section(branch, version)
    flat = lambda text: re.sub(r'\n{3,}', '\n\n', text).strip()
    if section is None or release_section(main, version) is not None or flat(branch.replace(section, '', 1)) != flat(base):
        return None
    later = re.search(r'^## (?!Unreleased\n)', main, re.M)
    if later is None:
        return main.rstrip('\n') + '\n\n' + section.rstrip('\n') + '\n'
    return main[:later.start()] + section.rstrip('\n') + '\n\n' + main[later.start():]


def conflicted(runner: Runner, worktree: Path) -> list[str]:
    return runner.out('git', 'diff', '--name-only', '--diff-filter=U', cwd=worktree).split()


def _merge_tree_into_main(release: Release, runner: Runner, branch: str, source: str, main: str) -> dict | None:
    """Perform a clean merge in Git's object store with zero working-tree checkout (Git >= 2.38).
    Returns None on conflicts or unsupported Git versions so the caller falls back to a worktree."""
    merged_tree = runner.run(['git', 'merge-tree', '--write-tree', main, source],
                             cwd=release.root, check=False, timeout=120)
    if merged_tree.code != 0:
        return None
    tree_lines = (merged_tree.stdout or merged_tree.output).splitlines()
    tree_oid = tree_lines[0].strip() if tree_lines else ''
    if not _HEX_OID.match(tree_oid):
        return None
    message = f'Merge {branch} into main (TerminalX {release.version})'
    # git commit-tree is plumbing and ignores commit.gpgsign unless -S is passed explicitly.
    commit_argv: list[object] = ['git', 'commit-tree']
    gpgsign = runner.run(['git', 'config', '--bool', '--get', 'commit.gpgsign'],
                         cwd=release.root, check=False, timeout=30)
    if gpgsign.code == 0 and (gpgsign.stdout or gpgsign.output).strip().lower() == 'true':
        commit_argv.append('-S')
    commit_argv.extend([tree_oid, '-p', main, '-p', source, '-m', message])
    commit = runner.run(commit_argv, cwd=release.root, timeout=60)
    merge_commit = (commit.stdout or commit.output).strip()
    require(bool(_HEX_OID.match(merge_commit)), f'git commit-tree returned an unexpected commit ID: {merge_commit}')
    return {'merged': True, 'mergeCommit': merge_commit, 'changelogResolved': False}


def merge_into_main(release: Release, runner: Runner, branch: str, source: str, worktree: Path) -> dict:
    """Merge the tagged commit into the current origin/main in a scratch worktree. Returns what happened:
    merged (with the merge commit) or the conflicted files a person has to resolve."""
    message = f'Merge {branch} into main (TerminalX {release.version})'
    merge = runner.run(['git', 'merge', '--no-ff', '--no-edit', '--no-verify', '-m', message, source], cwd=worktree, check=False)
    if merge.code:
        files = conflicted(runner, worktree)
        resolved = None
        if files == ['CHANGELOG.md']:
            stage = lambda n: runner.out('git', 'show', f':{n}:CHANGELOG.md', cwd=worktree) + '\n'
            resolved = merged_changelog(stage(1), stage(2), stage(3), release.version)
        if resolved is None:
            runner.run(['git', 'merge', '--abort'], cwd=worktree, check=False)
            return {'merged': False, 'conflicts': files or ['(the merge failed: ' + merge.output[-500:] + ')']}
        (worktree / 'CHANGELOG.md').write_text(resolved)
        runner.run(['git', 'add', 'CHANGELOG.md'], cwd=worktree)
        runner.run(['git', 'commit', '--no-edit', '--no-verify'], cwd=worktree)
    return {'merged': True, 'mergeCommit': runner.out('git', 'rev-parse', 'HEAD', cwd=worktree),
            'changelogResolved': bool(merge.code)}


def open_release_pr(release: Release, runner: Runner, branch: str, reason: str) -> str:
    """The open "Release TerminalX <version>" pull request from the branch into main, opened if needed."""
    root = release.root
    found = _run_gh(runner, ['gh', 'pr', 'list', '--repo', REPO, '--base', 'main', '--head', branch, '--state', 'open',
                             '--json', 'url', '--jq', '.[0].url // ""'], cwd=root).stdout
    if found:
        return found
    body = (f'TerminalX {release.version} is published from `{branch}` ({release.tag}). This brings its version bump and '
            f'changelog into main. It could not be merged by the release pipeline: {reason}\n\n'
            'Merge it with a merge commit; do not rebase or squash, so the tagged commit stays in main\'s history.')
    created = _run_gh(runner, ['gh', 'pr', 'create', '--repo', REPO, '--base', 'main', '--head', branch,
                               '--title', f'Release TerminalX {release.version}', '--body', body], cwd=root, mutates=True)
    text = created.stdout or created.output
    return text.strip().splitlines()[-1] if text.strip() else ''


def merge_back(release: Release, runner: Runner) -> dict:
    """After publish: get the release branch into main, by a merge commit or, failing that, a PR."""
    context = read_record(release.record('release-context.json'), 'prepare')
    branch, source, root = context.get('branch', 'main'), context['sourceCommit'], release.root
    if branch == 'main':
        return {'branch': 'main', 'method': 'none', 'note': 'built from main; publish pushed it there'}
    require(branch == release_branch(release.version), f'release-context.json names {branch}, not {release_branch(release.version)}')
    result = read_record(release.record('release-result.json'), 'publish')
    require(result.get('sourceCommit') == source and not result.get('dryRun'), 'publish has not published this commit; run the publish step')
    report: dict = {'branch': branch, 'sourceCommit': source, 'attempts': []}
    worktree = release.record('merge-back')
    reason = ''
    for _ in range(MERGE_ATTEMPTS):
        runner.run(['git', 'fetch', '--quiet', 'origin', 'main'], cwd=root, timeout=GIT_NETWORK_TIMEOUT)
        main = runner.out('git', 'rev-parse', 'origin/main', cwd=root)
        if runner.run(['git', 'merge-base', '--is-ancestor', source, main], cwd=root, check=False).code == 0:
            report.update(method='already-merged', mainCommit=main)
            break
        merged = _merge_tree_into_main(release, runner, branch, source, main)
        if merged is not None:
            report['attempts'].append({'main': main, **merged})
        else:
            if worktree.exists():
                runner.run(['git', 'worktree', 'remove', '--force', worktree], cwd=root, check=False)
                shutil.rmtree(worktree, ignore_errors=True)
            runner.run(['git', 'worktree', 'add', '--quiet', '--detach', worktree, main], cwd=root)
            try:
                merged = merge_into_main(release, runner, branch, source, worktree)
                report['attempts'].append({'main': main, **merged})
                if not merged['merged']:
                    reason = 'these files conflict with main: ' + ', '.join(merged['conflicts'])
                    break
            finally:
                runner.run(['git', 'worktree', 'remove', '--force', worktree], cwd=root, check=False)
        # Refused, and nothing written, if main moved since the fetch: then merge again onto the new main.
        pushed = runner.run(['git', 'push', 'origin', f'{merged["mergeCommit"]}:refs/heads/main'],
                            cwd=root, check=False, mutates=True, timeout=GIT_NETWORK_TIMEOUT)
        if pushed.code == 0:
            report.update(method='merge', mainCommit=merged['mergeCommit'])
            break
        reason = f'main kept moving ({MERGE_ATTEMPTS} merges were refused as no longer fast-forward)'
    if 'method' not in report:
        report.update(method='pull-request', reason=reason, pullRequest=open_release_pr(release, runner, branch, reason))
        print(f'{branch} could not be merged into main ({reason}); opened {report["pullRequest"] or "a pull request"}.', flush=True)
    report['finishedAt'] = now()
    write_json(release.record('merge-back.json'), report)
    return report
