"""The build step: a Developer ID signed build in which Tauri notarizes and staples the app.

Tauri notarizes the .app with the App Store Connect API key and staples its ticket before it
packages the DMG, so the app inside both the DMG and updater archive is the notarized one. A
rejected or failed notarization makes `tauri build` exit non-zero, and the release stops here.

The updater private key (`TAURI_SIGNING_PRIVATE_KEY`) and Windows Authenticode credentials are
never exposed to `pnpm tauri build` (which executes npm, Vite, and Cargo build scripts). Once
the build finishes, `TerminalX.app.tar.gz` is archived and signed in an isolated post-build step.
"""
from __future__ import annotations

import os
import shutil
from typing import Mapping

from . import credentials
from .config import SIGNATURE, Release, ReleaseError
from .proc import Runner, now, tail_lines, write_json
from .source import pinned_source, require_checks_passed

# Sensitive signing variables that must never be exposed to build scripts.
_BUILD_STRIPPED_ENV = (
    'TAURI_SIGNING_PRIVATE_KEY',
    'TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
    'WINDOWS_CERTIFICATE',
    'WINDOWS_CERTIFICATE_PASSWORD',
    'TERMINALX_WINDOWS_CERTIFICATE_THUMBPRINT',
)


def build_command(release: Release) -> list[str]:
    return ['pnpm', 'tauri', 'build', '--ci', '--bundles', 'app,dmg',
            '--config', '{"bundle":{"createUpdaterArtifacts":false}}',
            '--config', str(release.record('signing-config.json')), '--', '--locked']


def build_env(
    release: Release,
    runner: Runner,
    env=os.environ,
    *,
    allow_waived_checks: bool = False,
) -> tuple[dict[str, str], str]:
    identity = credentials.signing_identity(runner, env)
    notary = credentials.notary_key(env)
    # Verify the updater key exists upfront before running the long build,
    # without exposing it to the build process environment.
    credentials.updater_key(env)
    build = {k: v for k, v in env.items() if k not in _BUILD_STRIPPED_ENV}
    # Release builds inherit `[profile.release]` from src-tauri/Cargo.toml
    # (opt-level = 2, lto = false, codegen-units = 64) rather than forcing fat LTO.
    build.update({
        'CARGO_TARGET_DIR': str(release.target_dir),
        'TERMINALX_MAC_RELEASE': '1',
        'APPLE_SIGNING_IDENTITY': identity,
        **notary.tauri_env(),
    })
    if allow_waived_checks:
        # Waived-check builds did not run `source.check`, so pre-build must still run `tsc`.
        build.pop('TERMINALX_SKIP_PREBUILD_TSC', None)
    else:
        # `source.check` already ran `tsc --noEmit` on the exact pinned commit, so
        # `scripts/prepare-desktop.mjs --build` can skip the redundant third typecheck.
        build['TERMINALX_SKIP_PREBUILD_TSC'] = '1'
    return build, identity


def updater_sign_env(env=os.environ) -> dict[str, str]:
    """Minimal environment for the isolated post-build updater signing step."""
    sign_env = {k: v for k, v in env.items() if k not in _BUILD_STRIPPED_ENV}
    sign_env['TAURI_SIGNING_PRIVATE_KEY'] = credentials.updater_key(env)
    sign_env['TAURI_SIGNING_PRIVATE_KEY_PASSWORD'] = credentials.updater_key_password(env)
    return sign_env


def archive_command(release: Release, env: Mapping[str, str] = os.environ) -> list[str]:
    # macOS tar stores each file's extended attributes (every built file carries
    # com.apple.provenance) as AppleDouble `._` members. bsdtar hides them when it lists or
    # extracts, but the updater's tar extractor writes them into the bundle as files, which
    # breaks the app's code seal. --no-mac-metadata and COPYFILE_DISABLE leave them out.
    # Use pigz for parallel gzip compression when available; both macOS bsdtar and GNU tar
    # accept --use-compress-program (whereas bsdtar reserves -I for --files-from).
    compress = ['--use-compress-program', 'pigz', '-cf'] if shutil.which('pigz', path=env.get('PATH')) else ['-czf']
    return ['tar', '--no-mac-metadata', *compress, str(release.built_archive),
            '-C', str(release.built_app.parent), release.built_app.name]


def archive_env(env=os.environ) -> dict[str, str]:
    archive = {k: v for k, v in env.items() if k not in _BUILD_STRIPPED_ENV}
    archive['COPYFILE_DISABLE'] = '1'
    return archive


def package_and_sign_updater(release: Release, runner: Runner, env=os.environ) -> None:
    """Archive the notarized `.app` and sign it in isolation after build scripts finish."""
    runner.run(archive_command(release, env), cwd=release.root, env=archive_env(env))
    sign_env = updater_sign_env(env)
    runner.run(['pnpm', 'tauri', 'signer', 'sign', str(release.built_archive)], cwd=release.root, env=sign_env)
    signature = release.built_archive.with_name(SIGNATURE)
    if not signature.exists():
        raise ReleaseError(f'updater signing did not produce {signature.name}')


def build(release: Release, runner: Runner, env=os.environ, *, allow_waived_checks: bool = False, skip_tests: bool = False) -> dict:
    source = pinned_source(release, runner)
    require_checks_passed(release, source, allow_waived=allow_waived_checks, skip_tests=skip_tests)
    build_environment, identity = build_env(release, runner, env, allow_waived_checks=allow_waived_checks)
    write_json(release.record('signing-config.json'), {'bundle': {'macOS': {'signingIdentity': identity}}})
    # A DMG or archive left by an earlier, failed build must never be mistaken for this one.
    for stale in (release.bundle / 'dmg', release.bundle / 'macos'):
        if stale.exists():
            shutil.rmtree(stale)
    command = build_command(release)
    meta = {'version': release.version, 'sourceCommit': source, 'startedAt': now(), 'variant': 'production',
            'architecture': 'aarch64', 'buildCommand': command, 'notarizationRequested': True,
            'notarizedWith': 'App Store Connect API key'}
    write_json(release.record('build-metadata.json'), meta)
    print(f'Building Developer ID signed TerminalX {release.version} from {source}', flush=True)
    with release.record('build.log').open('w') as log:
        result = runner.run(command, cwd=release.root, env=build_environment, check=False, log=log)
    meta['exitCode'] = result.code
    meta['finishedAt'] = now()
    write_json(release.record('build-metadata.json'), meta)
    if result.code:
        tail = tail_lines(release.record('build.log'), 40)
        raise ReleaseError(f'tauri build exited {result.code} (a failed app notarization stops it here); log in build.log:\n{tail}')
    for path in (release.built_app, release.built_dmg):
        if not path.exists():
            raise ReleaseError(f'the build did not produce {path.name}')
    package_and_sign_updater(release, runner, env)
    if not release.built_archive.exists():
        raise ReleaseError(f'the build did not produce {release.built_archive.name}')
    return meta
