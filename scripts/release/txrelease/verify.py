"""The verify step: check the shipped artifacts themselves, not the build directory around them.

The updater archive is extracted and the DMG mounted; both must hold the same, Developer ID signed,
notarized and stapled app, so an in-app update installs exactly what the download page offers.
"""
from __future__ import annotations

import json
import os
import plistlib
import re
import shutil
import stat
import tarfile
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath

from .config import BUNDLE_IDENTIFIER, SIGNATURE, Release, ReleaseError
from .credentials import team_id
from .notarize import gatekeeper_app, gatekeeper_dmg, require_notarized, stapled
from .proc import Runner, detach_dmg, now, read_record, require, sha256, write_json
from .source import pinned_source

_HEX64 = re.compile(r'^[0-9a-f]{64}$')


def agent_browser_version(root: Path) -> str:
    package = json.loads((root / 'package.json').read_text())
    version = package.get('dependencies', {}).get('agent-browser') or package.get('devDependencies', {}).get('agent-browser')
    require(isinstance(version, str) and bool(version.strip()), 'package.json has no agent-browser version to verify')
    return version


def updater_signature(release: Release, runner: Runner, archive: Path) -> dict:
    script = release.root / 'scripts/release/verify-updater.mjs'
    result = runner.run(['node', script, archive], cwd=release.root, timeout=180)
    return json.loads(result.stdout or result.output)


def members(base: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    files: list[tuple[str, Path]] = []
    for path in base.rglob('*'):
        if path.is_symlink():
            result[str(path.relative_to(base))] = 'symlink:' + os.readlink(path)
        elif path.is_file():
            files.append((str(path.relative_to(base)), path))
    if len(files) < 4:
        for rel, path in files:
            result[rel] = sha256(path)
        return result
    workers = min(8, os.cpu_count() or 4, len(files))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for rel, digest in pool.map(lambda item: (item[0], sha256(item[1])), files):
            result[rel] = digest
    return result


def _is_appledouble(name: str) -> bool:
    return name.rstrip('/').rsplit('/', 1)[-1].startswith('._')


def metadata_members(archive: Path) -> list[str]:
    """AppleDouble `._` members, read the way the updater reads the archive (not through bsdtar,
    which folds them back into extended attributes and so hides them)."""
    with tarfile.open(archive, 'r:gz') as tar:
        return [m.name for m in tar if _is_appledouble(m.name)]


def _safe_relpath(raw: str, label: str) -> PurePosixPath:
    """Validate and normalize a relative POSIX tar member or link path without touching disk."""
    require(bool(raw) and '\x00' not in raw, f'refusing empty or NUL updater archive {label}: {raw!r}')
    rel = PurePosixPath(raw)
    require(not rel.is_absolute() and not raw.startswith('/'),
            f'refusing updater archive {label} outside extraction directory: {raw}')
    parts: list[str] = []
    for part in rel.parts:
        if part in ('', '.'):
            continue
        if part == '..':
            require(False, f'refusing updater archive {label} outside extraction directory: {raw}')
        parts.append(part)
    return PurePosixPath(*parts) if parts else PurePosixPath('.')


def _safe_unresolved_target(dest_root: Path, rel: PurePosixPath, description: str) -> Path:
    """Verify no ancestor directory is a symlink and return the unresolved leaf path inside dest_root.

    Returning the unresolved leaf ensures callers check and unlink a leaf symlink rather than
    following it and overwriting its target.
    """
    if rel == PurePosixPath('.'):
        return dest_root
    current = dest_root
    for part in rel.parts[:-1]:
        current = current / part
        require(not current.is_symlink(),
                f'refusing updater archive member traversing symlink {current.relative_to(dest_root)}: {description}')
    try:
        parent_resolved = current.resolve()
    except (OSError, RuntimeError) as error:
        raise ReleaseError(
            f'refusing updater archive member with unresolvable parent ({error}): {description}'
        ) from None
    require(parent_resolved == dest_root or dest_root in parent_resolved.parents,
            f'refusing updater archive member outside extraction directory: {description}')
    return parent_resolved / rel.parts[-1]


def _check_safe_symlink(member: tarfile.TarInfo, target: Path, dest_root: Path) -> None:
    require(bool(member.linkname) and '\x00' not in member.linkname and not member.linkname.startswith('/'),
            f'refusing updater archive symlink escaping extraction directory: {member.name} -> {member.linkname}')
    lexical = Path(os.path.normpath(os.path.join(str(target.parent), member.linkname)))
    require(lexical == dest_root or dest_root in lexical.parents,
            f'refusing updater archive symlink escaping extraction directory: {member.name} -> {member.linkname}')
    try:
        link_resolved = (target.parent / member.linkname).resolve()
    except (OSError, RuntimeError) as error:
        raise ReleaseError(
            f'refusing updater archive symlink with unresolvable target ({error}): {member.name} -> {member.linkname}'
        ) from None
    require(link_resolved == dest_root or dest_root in link_resolved.parents,
            f'refusing updater archive symlink escaping extraction directory: {member.name} -> {member.linkname}')


def _check_safe_hardlink(member: tarfile.TarInfo, dest_root: Path) -> Path:
    link_rel = _safe_relpath(member.linkname, 'hardlink target')
    require(link_rel != PurePosixPath('.'),
            f'refusing updater archive hardlink to extraction root: {member.name} -> {member.linkname}')
    link_target = _safe_unresolved_target(dest_root, link_rel, f'{member.name} -> {member.linkname}')
    try:
        st = os.lstat(link_target)
    except OSError:
        raise ReleaseError(
            f'refusing updater archive hardlink to missing target: {member.name} -> {member.linkname}'
        ) from None
    require(stat.S_ISREG(st.st_mode),
            f'refusing updater archive hardlink to non-regular target: {member.name} -> {member.linkname}')
    return link_target


def _unlink_existing_leaf(target: Path, description: str) -> None:
    if target.is_symlink():
        target.unlink()
    elif target.exists():
        require(not target.is_dir(), f'refusing updater archive member replacing directory: {description}')
        target.unlink()


def extract_archive(archive: Path, dest: Path) -> None:
    """Inspect for AppleDouble `._` members and extract the updater archive in a single forward
    gunzip pass, matching how the updater extracts the tar stream without bsdtar xattr folding."""
    dest_root = dest.resolve()
    stray: list[str] = []
    open_flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_NOFOLLOW', 0)
    with tarfile.open(archive, 'r:gz') as tar:
        for member in tar:
            if _is_appledouble(member.name):
                stray.append(member.name)
                continue
            if stray:
                continue
            rel = _safe_relpath(member.name, 'member')
            target = _safe_unresolved_target(dest_root, rel, member.name)
            if member.isreg():
                require(rel != PurePosixPath('.'), f'refusing updater archive file at extraction root: {member.name}')
                target.parent.mkdir(parents=True, exist_ok=True)
                _unlink_existing_leaf(target, member.name)
                extracted = tar.extractfile(member)
                require(extracted is not None, f'could not read {member.name} from {archive.name}')
                assert extracted is not None
                fd = os.open(target, open_flags, 0o600)
                with extracted, os.fdopen(fd, 'wb') as output:
                    shutil.copyfileobj(extracted, output, 256 << 10)
                os.chmod(target, member.mode & 0o777)
            elif member.isdir():
                if rel != PurePosixPath('.'):
                    require(not target.is_symlink(), f'refusing updater archive directory replacing symlink: {member.name}')
                    target.mkdir(parents=True, exist_ok=True)
            elif member.issym():
                require(rel != PurePosixPath('.'), f'refusing updater archive symlink at extraction root: {member.name}')
                _check_safe_symlink(member, target, dest_root)
                target.parent.mkdir(parents=True, exist_ok=True)
                _unlink_existing_leaf(target, member.name)
                os.symlink(member.linkname, target)
            elif member.islnk():
                require(rel != PurePosixPath('.'), f'refusing updater archive hardlink at extraction root: {member.name}')
                link_target = _check_safe_hardlink(member, dest_root)
                target.parent.mkdir(parents=True, exist_ok=True)
                _unlink_existing_leaf(target, member.name)
                os.link(link_target, target)
            else:
                require(False, f'unexpected updater archive member type: {member.name}')
    require(not stray, f'the updater archive holds {len(stray)} macOS metadata members (first: {stray[:3]}); '
                       'the updater would write them into the signed app and break its seal')


def _verify_codesign(runner: Runner, label: str, path: Path, identity: str, team: str) -> bool:
    runner.run(['codesign', '--verify', '--deep', '--strict', path], timeout=120)
    details = runner.out('codesign', '-dv', '--verbose=4', path, timeout=60)
    require(f'Authority={identity}' in details and f'TeamIdentifier={team}' in details,
            f'{label} is not signed by the release identity')
    return True


def _verify_entitlements(runner: Runner, app: Path) -> bool:
    printed = runner.out('codesign', '-d', '--entitlements', ':-', app, timeout=60)
    start, end = printed.find('<?xml'), printed.rfind('</plist>')
    require(start >= 0 and end > start, 'codesign printed no entitlements plist for the app')
    entitlements = plistlib.loads(printed[start:end + len('</plist>')].encode())
    require(entitlements.get('com.apple.security.device.audio-input') is True, 'the app lacks the audio-input entitlement')
    return True


def _verify_local_runtime_self_test(runner: Runner, local_runtime: Path) -> str:
    with tempfile.TemporaryDirectory(prefix='tx-release-') as directory:
        env = dict(os.environ, TERMINALX_HOME=directory, ZDOTDIR=directory, SHELL='/bin/zsh')
        env.pop('TERMINALX_LOCAL_DESKTOP', None)
        result = runner.run([local_runtime, '--runtime-kind', 'local', '--data-dir', directory, '--project-root', directory, '--self-test'],
                            env=env, check=False, timeout=120)
        require(result.code == 0 and '"pty":"ok"' in result.output, f'packaged runtime self-test failed: {result.output[-2000:]}')
        return 'passed: shell PTY start, output and clean exit in a disposable store'


def verify(release: Release, runner: Runner) -> dict:
    source = pinned_source(release, runner)
    meta = read_record(release.record('build-metadata.json'), 'build')
    require(meta.get('exitCode') == 0 and meta.get('sourceCommit') == source, 'the build is not from the pinned commit')
    identity = read_record(release.record('signing-config.json'), 'build')['bundle']['macOS']['signingIdentity']
    team = team_id(identity)
    dmg, archive = release.built_dmg, release.built_archive
    notarized = require_notarized(release, source, dmg)
    record = release.record('artifact-verification.json')
    checks: dict = {'version': release.version, 'sourceCommit': source, 'passed': False, 'startedAt': now()}
    write_json(record, checks)

    # Extract into a disposable directory so verification does not leave a ~300 MB copy behind.
    with tempfile.TemporaryDirectory(prefix='tx-verify-extract-') as extract_dir:
        extract = Path(extract_dir)
        extract_archive(archive, extract)
        checks['updaterArchiveHasNoMetadataMembers'] = True
        app = extract / 'TerminalX.app'
        helper = app / 'Contents/Resources/TerminalX Computer Use Helper.app'
        local_runtime = app / 'Contents/Resources/local-runtime/terminalx-serve'
        launcher = app / 'Contents/MacOS/terminalx'
        require(not launcher.is_symlink(), 'the CLI launcher is a symlink; the updater archive would lose its signature')

        info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
        require(info['CFBundleShortVersionString'] == release.version, f'Info.plist says {info["CFBundleShortVersionString"]}')
        require(info['CFBundleIdentifier'] == BUNDLE_IDENTIFIER, f'bundle identifier is {info["CFBundleIdentifier"]}')
        checks['bundleIdentifier'] = info['CFBundleIdentifier']
        browser = agent_browser_version(release.root)

        signed_targets = [('app', app), ('helper', helper), ('localRuntime', local_runtime), ('cliLauncher', launcher), ('dmg', dmg)]

        def check_icons() -> dict:
            result = runner.run(['python3', 'scripts/verify_packaged_icons.py', 'macos', app], cwd=release.root, timeout=120)
            return json.loads(result.stdout or result.output)

        def check_launcher_arch() -> str:
            output = runner.out('file', launcher, timeout=60)
            require('Mach-O 64-bit executable arm64' in output, 'the CLI launcher is not an arm64 Mach-O')
            return output

        def check_app_arch() -> str:
            output = runner.out('file', app / 'Contents/MacOS/raccoon', timeout=60)
            require('arm64' in output, 'the app executable is not arm64')
            return output

        # Phase 1: run all static and cryptographic checks (codesign, Gatekeeper, stapling,
        # updater Ed25519 signature, DMG integrity, architecture, icons) and require every one
        # to pass before executing any binary extracted from the updater archive.
        with ThreadPoolExecutor(max_workers=min(6, os.cpu_count() or 4)) as pool:
            f_launcher_arch = pool.submit(check_launcher_arch)
            f_icons = pool.submit(check_icons)
            f_codesign = [(label, pool.submit(_verify_codesign, runner, label, path, identity, team))
                          for label, path in signed_targets]
            f_entitlements = pool.submit(_verify_entitlements, runner, app)
            # The app the updater installs carries its own stapled ticket.
            f_archive_stapled = pool.submit(stapled, runner, app)
            f_archive_gk = pool.submit(gatekeeper_app, runner, app)
            f_dmg_stapled = pool.submit(stapled, runner, dmg)
            f_dmg_gk = pool.submit(gatekeeper_dmg, runner, dmg)
            f_app_arch = pool.submit(check_app_arch)
            f_updater_sig = pool.submit(updater_signature, release, runner, archive)
            f_dmg_integrity = pool.submit(runner.out, 'hdiutil', 'verify', dmg, timeout=300)

            f_launcher_arch.result()
            checks['icons'] = f_icons.result()
            for label, future in f_codesign:
                checks[label + 'CodeSignatureVerified'] = future.result()
            checks['appAudioEntitlement'] = f_entitlements.result()
            checks['archiveAppStapled'] = f_archive_stapled.result()
            checks['archiveAppGatekeeper'] = f_archive_gk.result()
            checks['dmgStapled'] = f_dmg_stapled.result()
            checks['dmgGatekeeper'] = f_dmg_gk.result()
            f_app_arch.result()
            checks['updaterSignature'] = f_updater_sig.result()
            checks['dmgIntegrity'] = f_dmg_integrity.result()

            # Phase 2: only execute extracted binaries after all signatures and seals verified.
            f_cli_version = pool.submit(runner.out, launcher, '--version', timeout=60)
            f_runtime_version = pool.submit(runner.out, local_runtime, '--version', timeout=60)
            f_runtime_self_test = pool.submit(_verify_local_runtime_self_test, runner, local_runtime)
            f_browser_version = pool.submit(runner.out, app / 'Contents/MacOS/agent-browser', '--version', timeout=60)

            checks['cliVersion'] = f_cli_version.result()
            require(release.version in checks['cliVersion'], f'terminalx --version says {checks["cliVersion"]}')
            checks['localRuntimeVersion'] = f_runtime_version.result()
            require(release.version in checks['localRuntimeVersion'], f'terminalx-serve --version says {checks["localRuntimeVersion"]}')
            checks['localRuntimeSelfTest'] = f_runtime_self_test.result()
            checks['browserVersion'] = f_browser_version.result()
            require(browser in checks['browserVersion'], f'agent-browser is {checks["browserVersion"]}, expected {browser}')

        # Pass -noverify only after `hdiutil verify` above succeeded, avoiding a redundant full DMG
        # checksum scan on attach while mounting into an isolated temporary mountpoint.
        with tempfile.TemporaryDirectory(prefix='tx-verify-dmg-') as mount_dir:
            mount = Path(mount_dir)
            runner.run(['hdiutil', 'attach', '-readonly', '-nobrowse', '-noverify', '-mountpoint', mount, dmg], timeout=120)
            try:
                mounted_app = mount / 'TerminalX.app'
                with ThreadPoolExecutor(max_workers=5) as pool:
                    f_mounted_codesign = pool.submit(runner.run, ['codesign', '--verify', '--deep', '--strict', mounted_app], timeout=120)
                    f_dmg_app_stapled = pool.submit(stapled, runner, mounted_app)
                    f_dmg_app_gk = pool.submit(gatekeeper_app, runner, mounted_app)
                    f_packaged = pool.submit(members, app)
                    f_mounted = pool.submit(members, mounted_app)

                    f_mounted_codesign.result()
                    checks['dmgAppStapled'] = f_dmg_app_stapled.result()
                    checks['dmgAppGatekeeper'] = f_dmg_app_gk.result()
                    packaged = f_packaged.result()
                    mounted = f_mounted.result()
                require(packaged == mounted, 'the app in the DMG differs from the app in the updater archive')
                checks['matchingPackagedMembers'] = len(packaged)
                checks['dmgMatchesUpdaterArchive'] = True
            finally:
                detach_dmg(runner, mount)

    signature = archive.with_name(SIGNATURE)
    updater_sha = checks['updaterSignature'].get('sha256')
    archive_sha = updater_sha if isinstance(updater_sha, str) and _HEX64.match(updater_sha) else sha256(archive)
    checks['artifacts'] = {
        dmg.name: {'sha256': notarized['dmgSha256'], 'bytes': dmg.stat().st_size},
        archive.name: {'sha256': archive_sha, 'bytes': archive.stat().st_size},
        signature.name: {'sha256': sha256(signature), 'bytes': signature.stat().st_size},
    }
    checks['passed'] = True
    checks['finishedAt'] = now()
    write_json(record, checks)
    return checks


def require_verified(release: Release, source: str) -> dict:
    checks = read_record(release.record('artifact-verification.json'), 'verify')
    require(checks.get('passed') is True and checks.get('sourceCommit') == source, 'the artifacts were not verified at the pinned commit; run the verify step')
    return checks
