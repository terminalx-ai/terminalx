"""Tests for the release pipeline (scripts/release/txrelease). They need Python 3.9 or newer (the
python3 macOS ships is 3.9) and git, and run on macOS or not: git runs for real in scratch
repositories, and every other command goes through a fake runner, so nothing is built, notarized,
pushed or uploaded.

    python3 -m unittest discover -s scripts/release -p 'test_*.py'
"""
from __future__ import annotations

import contextlib
import gzip
import io
import json
import os
import plistlib
import shutil
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
import zipfile
import zlib
from pathlib import Path, PureWindowsPath

sys.path.insert(0, str(Path(__file__).resolve().parent))

import release as cli  # noqa: E402
from txrelease import assets, build, config, content, credentials, notarize, proc, publish, secrets_scan, source, verify  # noqa: E402
from txrelease.config import LATEST_DMG, ReleaseError  # noqa: E402
from txrelease.proc import Result, Runner, detach_dmg, sha256, tail_lines, write_json  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[2]
VERSION = '9.8.7'
HEAD = 'a' * 40
BASE = 'b' * 40
IDENTITY = 'Developer ID Application: Example Maker (ABCDE12345)'
# Credential-shaped fixtures are put together at run time: written out whole, they would be in the
# diff the next release's secret scan reads, and it would refuse to publish.
PEM_KEY = '-----BEGIN ' + 'PRIVATE KEY-----\n{body}\n-----END ' + 'PRIVATE KEY-----\n'
AWS_SHAPED = 'AKIA' + 'ABCDEFGHIJKLMNOP'
SLACK_SHAPED = 'xoxb' + '-1234567890-abcdefghij'


class FakeRunner(Runner):
    """Answers commands from (prefix, response) pairs, first match wins; records every call."""

    def __init__(self, responses=(), dry_run=False):
        super().__init__(dry_run=dry_run)
        self.responses = list(responses)
        self.calls: list[list[str]] = []

    def execute(self, argv, *, cwd, env, log, timeout=None):
        with self._lock:
            self.calls.append(argv)
        for prefix, response in self.responses:
            if argv[:len(prefix)] == prefix:
                return response(argv) if callable(response) else response
        raise AssertionError(f'unexpected command: {argv}')

    def ran(self, *prefix: str) -> bool:
        with self._lock:
            return any(call[:len(prefix)] == list(prefix) for call in self.calls)


def git_responses(branch='main', status='', head=HEAD):
    return [
        (['git', 'branch', '--show-current'], Result(0, branch)),
        (['git', 'status', '--porcelain'], Result(0, status)),
        (['git', 'rev-parse', 'HEAD'], Result(0, head)),
    ]


def write_repo(root: Path, versions=(VERSION, VERSION, VERSION)) -> None:
    (root / 'src-tauri').mkdir(parents=True, exist_ok=True)
    (root / 'package.json').write_text(json.dumps({'version': versions[0], 'dependencies': {'agent-browser': '0.27.0'}}))
    (root / 'src-tauri/tauri.conf.json').write_text(json.dumps({
        'version': versions[1],
        'plugins': {'updater': {'endpoints': ['https://github.com/terminalx-ai/raccoon/releases/latest/download/latest.json']}},
    }))
    (root / 'src-tauri/Cargo.toml').write_text(f'[package]\nname = "raccoon"\nversion = "{versions[2]}"\n\n[dependencies]\nserde = {{ version = "1" }}\n')
    (root / 'CHANGELOG.md').write_text(f'# TerminalX changelog\n\n## Unreleased\n\n## {VERSION}\n\n- Things.\n')


def make_archive(path: Path, members: dict[str, bytes]) -> None:
    staging = path.parent / 'archive-staging'
    for name, data in members.items():
        (staging / name).parent.mkdir(parents=True, exist_ok=True)
        (staging / name).write_bytes(data)
    with tarfile.open(path, 'w:gz') as archive:
        archive.add(staging / 'TerminalX.app', arcname='TerminalX.app')
    shutil.rmtree(staging)


class Fixture:
    """A release whose every step has passed: build output, records and assets on disk."""

    def __init__(self, directory: Path):
        self.root = directory / 'repo'
        write_repo(self.root)
        self.release = config.Release(root=self.root, version=VERSION, out=self.root / f'.raccoon/release-{VERSION}',
                                      target_dir=directory / 'target')
        r = self.release
        (r.bundle / 'dmg').mkdir(parents=True)
        r.built_app.mkdir(parents=True)
        r.built_dmg.write_bytes(b'stapled dmg bytes ' * 1000)
        make_archive(r.built_archive, {'TerminalX.app/Contents/Info.plist': b'<plist/>'})
        r.built_archive.with_name(config.SIGNATURE).write_bytes(b'c2lnbmF0dXJl\n')
        write_json(r.record('release-context.json'), {'version': VERSION, 'baseMainCommit': BASE, 'sourceCommit': HEAD})
        write_json(r.record('build-metadata.json'), {'version': VERSION, 'sourceCommit': HEAD, 'exitCode': 0})
        write_json(r.record('signing-config.json'), {'bundle': {'macOS': {'signingIdentity': IDENTITY}}})
        steps = [{'name': name, 'exitCode': 0} for name, _, _ in source.check_steps(r)]
        write_json(r.record('release-checks.json'), {'passed': True, 'sourceCommit': HEAD, 'steps': steps})
        write_json(r.record('notarization.json'), {'accepted': True, 'sourceCommit': HEAD, 'dmgSha256': sha256(r.built_dmg),
                                                   'dmgSubmission': {'id': 'submission-1', 'status': 'Accepted', 'message': 'ok'}})
        write_json(r.record('artifact-verification.json'), {'passed': True, 'sourceCommit': HEAD})
        assets.copy_assets(r, r.assets, f'TerminalX {VERSION}', pub_date='2026-11-11T00:00:00Z')
        r.record('notes.md').write_text('Release notes.\n')
        self.scan_clean()

    def scan_clean(self, **overrides) -> None:
        time.sleep(0.01)  # the scan record must be newer than the assets and notes it covers
        write_json(self.release.record('secret-scan.json'),
                   {'clean': True, 'findings': [], 'assetsScanned': True, 'head': HEAD, 'base': BASE, 'scanned': {'files': 9, 'bytes': 1}, **overrides})

    def runner(self, dry_run=True, tag_exists=False, on_github=None) -> FakeRunner:
        """``on_github`` is the GitHub release ``gh release view`` finds for the tag: None for none."""
        found = Result(1, 'release not found') if on_github is None else Result(0, json.dumps(on_github))
        return FakeRunner([
            *git_responses(),
            (['git', 'rev-parse', '-q', '--verify'], Result(0 if tag_exists else 1, '')),
            (['git', 'rev-parse', f'{self.release.tag}^{{}}'], Result(0, HEAD)),
            (['gh', 'release', 'view', self.release.tag, '--repo', config.REPO, '--json', 'isDraft,assets'], found),
        ], dry_run=dry_run)


class TempCase(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix='tx-release-test-'))
        self.addCleanup(shutil.rmtree, self.directory, True)


class BrowserVersionTests(TempCase):
    def test_reads_browser_version_from_either_dependency_group(self):
        for group in ('devDependencies', 'dependencies'):
            with self.subTest(group=group):
                package = {'dependencies': {'react': '19.3.0'}, group: {'agent-browser': '0.27.0'}}
                (self.directory / 'package.json').write_text(json.dumps(package))
                self.assertEqual(verify.agent_browser_version(self.directory), '0.27.0')

    def test_refuses_a_missing_browser_version(self):
        (self.directory / 'package.json').write_text(json.dumps({'dependencies': {}}))
        with self.assertRaisesRegex(ReleaseError, 'agent-browser'):
            verify.agent_browser_version(self.directory)


class ConfigTests(TempCase):
    def test_loads_the_version_and_computes_paths_without_a_fixed_home(self):
        write_repo(self.directory)
        release = config.load(self.directory, env={'TERMINALX_RELEASE_TARGET_DIR': str(self.directory / 't')})
        self.assertEqual(release.version, VERSION)
        self.assertEqual(release.out, self.directory / f'.raccoon/release-{VERSION}')
        self.assertEqual(release.built_dmg, self.directory / f't/release/bundle/dmg/TerminalX_{VERSION}_aarch64.dmg')
        self.assertEqual(release.archive_url, f'https://github.com/terminalx-ai/terminalx/releases/download/v{VERSION}/TerminalX.app.tar.gz')
        default = config.load(self.directory, env={})
        self.assertEqual(default.target_dir, Path.home() / 'Library/Caches/terminalx-release')

    def test_refuses_version_files_that_disagree(self):
        write_repo(self.directory, versions=(VERSION, VERSION, '9.8.6'))
        with self.assertRaises(ReleaseError) as raised:
            config.load(self.directory, env={})
        self.assertIn('src-tauri/Cargo.toml 9.8.6', str(raised.exception.code))

    def test_the_repository_versions_agree(self):
        self.assertEqual(len(set(config.read_versions(REPO_ROOT).values())), 1)

    def test_the_stable_download_link_names_the_latest_asset(self):
        self.assertEqual(config.STABLE_DOWNLOAD_URL,
                         'https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-aarch64.dmg')
        self.assertIn(LATEST_DMG, config.asset_names(VERSION))


class CredentialTests(TempCase):
    def notary_env(self, data=None, key_name='AuthKey_TEST.p8'):
        key = self.directory / key_name
        key.write_text(PEM_KEY.format(body='TESTKEYBODYLINE0123456789'))
        config_path = self.directory / 'notary.json'
        config_path.write_text(json.dumps(data if data is not None else {'keyPath': str(key), 'keyId': 'KEYID12345', 'issuerId': 'issuer-uuid-1'}))
        return {'TERMINALX_NOTARY_CONFIG': str(config_path), 'HOME': str(self.directory)}

    def test_archive_scan_loads_available_secrets_without_release_setup(self):
        import base64
        password = 'archive-password-' + 'fixture-only'
        decoded = 'signing-material-' + 'z' * 40
        key = base64.b64encode(decoded.encode()).decode()
        key_path = self.directory / 'updater.key'
        key_path.write_text(key)
        env = {'HOME': str(self.directory), 'TERMINALX_UPDATER_KEY': str(key_path),
               'TAURI_SIGNING_PRIVATE_KEY_PASSWORD': password}
        needles = credentials.local_secrets(FakeRunner([(['gh', 'auth', 'token'], Result(1, ''))]), env, require_signing=False)
        for value in (key, decoded, password):
            self.assertIn(value, needles.values())
            scanner = secrets_scan.Scanner({label: text.encode() for label, text in needles.items()})
            scanner.scan('fixture', value.encode())
            self.assertTrue(scanner.findings)
            self.assertNotIn(value, json.dumps(scanner.findings))
            patterns_only = secrets_scan.Scanner({})
            patterns_only.scan('fixture', value.encode())
            self.assertFalse(patterns_only.findings)
        self.assertEqual(credentials.local_secrets(FakeRunner([(['gh', 'auth', 'token'], Result(1, ''))]), {'HOME': str(self.directory)},
                                                  require_signing=False), {})
        with self.assertRaises(ReleaseError):
            credentials.local_secrets(FakeRunner([(['gh', 'auth', 'token'], Result(1, ''))]), env)

    def test_archive_scan_refuses_broken_configured_credentials(self):
        env = {'HOME': str(self.directory), 'TERMINALX_UPDATER_KEY': str(self.directory / 'missing')}
        with self.assertRaises(ReleaseError):
            credentials.local_secrets(FakeRunner([(['gh', 'auth', 'token'], Result(1, ''))]), env, require_signing=False)
        env = self.notary_env({'keyPath': 'missing', 'keyId': 'test-id', 'issuerId': 'test-issuer'})
        with self.assertRaises(ReleaseError):
            credentials.local_secrets(FakeRunner([(['gh', 'auth', 'token'], Result(1, ''))]), env, require_signing=False)

    def test_a_missing_notary_config_names_the_file_and_the_override(self):
        with self.assertRaises(ReleaseError) as raised:
            credentials.notary_key({'HOME': str(self.directory)})
        message = raised.exception.code
        self.assertIn(str(self.directory / '.appstoreconnect/terminalx-notary.json'), message)
        self.assertIn('TERMINALX_NOTARY_CONFIG', message)
        self.assertIn('docs/RELEASING.md', message)

    def test_a_notary_config_without_fields_or_key_file_is_refused(self):
        with self.assertRaises(ReleaseError) as raised:
            credentials.notary_key(self.notary_env({'keyPath': '', 'keyId': 'x'}))
        self.assertIn('keyPath, issuerId', raised.exception.code)
        with self.assertRaises(ReleaseError) as raised:
            credentials.notary_key(self.notary_env({'keyPath': str(self.directory / 'gone.p8'), 'keyId': 'K', 'issuerId': 'I'}))
        self.assertIn('missing or is not a .p8 file', raised.exception.code)

    def test_reads_the_notary_key_and_hands_it_to_tauri_and_notarytool(self):
        key = credentials.notary_key(self.notary_env())
        self.assertEqual(key.tauri_env()['APPLE_API_KEY'], 'KEYID12345')
        self.assertEqual(key.tauri_env()['APPLE_API_ISSUER'], 'issuer-uuid-1')
        self.assertEqual(key.notarytool_args()[:2], ['--key', str(self.directory / 'AuthKey_TEST.p8')])

    def test_a_missing_updater_key_says_how_it_is_made(self):
        with self.assertRaises(ReleaseError) as raised:
            credentials.updater_key({'HOME': str(self.directory)})
        self.assertIn('tauri signer generate', raised.exception.code)
        self.assertIn('TERMINALX_UPDATER_KEY', raised.exception.code)

    def test_signing_identity_comes_from_the_environment_or_the_one_keychain_identity(self):
        self.assertEqual(credentials.signing_identity(FakeRunner(), {'APPLE_SIGNING_IDENTITY': IDENTITY}), IDENTITY)
        with self.assertRaises(ReleaseError):
            credentials.signing_identity(FakeRunner(), {'APPLE_SIGNING_IDENTITY': 'Apple Development: Someone'})
        listing = f'  1) 0123 "{IDENTITY}"\n  2) 4567 "Apple Development: Example (ZZZZZ99999)"\n     2 valid identities found'
        runner = FakeRunner([(['security', 'find-identity'], Result(0, listing))])
        self.assertEqual(credentials.signing_identity(runner, {}), IDENTITY)
        two = listing + '\n  3) 89AB "Developer ID Application: Other Maker (QWERT67890)"'
        with self.assertRaises(ReleaseError) as raised:
            credentials.signing_identity(FakeRunner([(['security', 'find-identity'], Result(0, two))]), {})
        self.assertIn('set APPLE_SIGNING_IDENTITY', raised.exception.code)
        with self.assertRaises(ReleaseError) as raised:
            credentials.signing_identity(FakeRunner([(['security', 'find-identity'], Result(0, '0 valid identities found'))]), {})
        self.assertIn('install the Developer ID Application certificate', raised.exception.code)
        self.assertEqual(credentials.team_id(IDENTITY), 'ABCDE12345')


class AssetTests(TempCase):
    def setUp(self):
        super().setUp()
        self.fixture = Fixture(self.directory)
        self.release = self.fixture.release

    def test_the_latest_dmg_is_a_byte_identical_copy_listed_in_the_checksums(self):
        directory = self.release.assets
        self.assertEqual(sorted(p.name for p in directory.iterdir()), sorted(config.asset_names(VERSION)))
        self.assertEqual((directory / LATEST_DMG).read_bytes(), (directory / self.release.dmg_name).read_bytes())
        lines = dict(reversed(line.split('  ', 1)) for line in (directory / 'SHA256SUMS').read_text().splitlines())
        self.assertEqual(set(lines), config.asset_names(VERSION) - {'SHA256SUMS'})
        self.assertEqual(lines[LATEST_DMG], lines[self.release.dmg_name])
        self.assertEqual(lines[LATEST_DMG], sha256(self.release.built_dmg))
        assets.check_assets(self.release, directory)

    def test_latest_json_points_the_updater_at_this_release_archive(self):
        document = json.loads((self.release.assets / 'latest.json').read_text())
        self.assertEqual(document['version'], VERSION)
        self.assertEqual(document['platforms']['darwin-aarch64'],
                         {'signature': 'c2lnbmF0dXJl', 'url': self.release.archive_url})

    def test_a_latest_dmg_that_differs_is_refused(self):
        (self.release.assets / LATEST_DMG).write_bytes(b'something else')
        assets.write_checksums(self.release.assets, [self.release.dmg_name, LATEST_DMG, 'TerminalX.app.tar.gz', 'TerminalX.app.tar.gz.sig', 'latest.json'])
        with self.assertRaises(ReleaseError) as raised:
            assets.check_assets(self.release, self.release.assets)
        self.assertIn('not byte-identical', raised.exception.code)

    def test_checksums_that_leave_out_the_latest_dmg_are_refused(self):
        assets.write_checksums(self.release.assets, [self.release.dmg_name, 'TerminalX.app.tar.gz', 'TerminalX.app.tar.gz.sig', 'latest.json'])
        with self.assertRaises(ReleaseError) as raised:
            assets.check_assets(self.release, self.release.assets)
        self.assertIn('every asset but itself', raised.exception.code)

    def test_a_missing_asset_is_refused(self):
        (self.release.assets / LATEST_DMG).unlink()
        with self.assertRaises(ReleaseError):
            assets.check_assets(self.release, self.release.assets)


class UpdaterArchiveTests(TempCase):
    """The updater extracts TerminalX.app.tar.gz with a plain tar reader, so a `._` member becomes a file in the app."""

    def test_the_archive_is_made_without_macos_metadata_and_without_signing_secrets(self):
        release = Fixture(self.directory).release
        command = build.archive_command(release)
        self.assertEqual(command[:2], ['tar', '--no-mac-metadata'])
        self.assertIn(str(release.built_archive), command)
        env = build.archive_env({'PATH': '/bin', 'TAURI_SIGNING_PRIVATE_KEY': 'secret', 'WINDOWS_CERTIFICATE': 'cert'})
        self.assertEqual(env, {'PATH': '/bin', 'COPYFILE_DISABLE': '1'})

    def _signing_env(self) -> dict[str, str]:
        key = self.directory / 'AuthKey_BUILD.p8'
        key.write_text(PEM_KEY.format(body='BUILDKEYBODY0123456789'))
        notary = self.directory / 'notary-build.json'
        notary.write_text(json.dumps({'keyPath': str(key), 'keyId': 'KEYID12345', 'issuerId': 'issuer-uuid-1'}))
        updater = self.directory / 'updater-build.key'
        updater.write_text('dGVzdC11cGRhdGVyLWtleQ==')
        return {
            'PATH': '/bin',
            'HOME': str(self.directory),
            'APPLE_SIGNING_IDENTITY': IDENTITY,
            'TERMINALX_NOTARY_CONFIG': str(notary),
            'TERMINALX_UPDATER_KEY': str(updater),
            'TAURI_SIGNING_PRIVATE_KEY': 'must-not-reach-build',
            'WINDOWS_CERTIFICATE': 'must-not-reach-build',
        }

    def test_build_env_inherits_cargo_profile_and_skips_prebuild_tsc_only_when_checks_ran(self):
        release = Fixture(self.directory).release
        base_env = self._signing_env()

        checked_env, identity = build.build_env(release, FakeRunner(), base_env, allow_waived_checks=False)
        self.assertEqual(identity, IDENTITY)
        self.assertEqual(checked_env.get('TERMINALX_SKIP_PREBUILD_TSC'), '1')
        self.assertNotIn('CARGO_PROFILE_RELEASE_LTO', checked_env)
        self.assertNotIn('CARGO_PROFILE_RELEASE_CODEGEN_UNITS', checked_env)
        self.assertNotIn('TAURI_SIGNING_PRIVATE_KEY', checked_env)
        self.assertNotIn('WINDOWS_CERTIFICATE', checked_env)

        # Even if the caller's shell set TERMINALX_SKIP_PREBUILD_TSC=1, waived-check builds must run tsc.
        waived_env, _ = build.build_env(
            release, FakeRunner(), {**base_env, 'TERMINALX_SKIP_PREBUILD_TSC': '1'}, allow_waived_checks=True
        )
        self.assertNotIn('TERMINALX_SKIP_PREBUILD_TSC', waived_env)
        self.assertNotIn('CARGO_PROFILE_RELEASE_LTO', waived_env)
        self.assertNotIn('CARGO_PROFILE_RELEASE_CODEGEN_UNITS', waived_env)

    def test_build_passes_prebuild_tsc_env_based_on_waived_checks(self):
        for allow_waived in (False, True):
            with self.subTest(allow_waived=allow_waived):
                fixture = Fixture(self.directory / f'build-{allow_waived}')
                release = fixture.release
                if allow_waived:
                    write_json(release.record('release-checks.json'),
                               {'passed': False, 'waived': True, 'sourceCommit': HEAD, 'steps': []})
                recorded_build_env: dict[str, str] = {}

                class BuildSpyRunner(FakeRunner):
                    def execute(self, argv, *, cwd, env, log, timeout=None):
                        if argv[:3] == ['pnpm', 'tauri', 'build']:
                            recorded_build_env.update(env or {})
                            (release.bundle / 'dmg').mkdir(parents=True, exist_ok=True)
                            release.built_app.mkdir(parents=True, exist_ok=True)
                            release.built_dmg.write_bytes(b'built dmg')
                            return Result(0, '')
                        if argv[:1] == ['tar']:
                            make_archive(release.built_archive, {'TerminalX.app/Contents/Info.plist': b'<plist/>'})
                            return Result(0, '')
                        if argv[:4] == ['pnpm', 'tauri', 'signer', 'sign']:
                            release.built_archive.with_name(config.SIGNATURE).write_bytes(b'c2ln\n')
                            return Result(0, '')
                        return super().execute(argv, cwd=cwd, env=env, log=log, timeout=timeout)

                runner = BuildSpyRunner(git_responses())
                with contextlib.redirect_stdout(io.StringIO()):
                    build.build(release, runner, env=self._signing_env(), allow_waived_checks=allow_waived)
                self.assertNotIn('CARGO_PROFILE_RELEASE_LTO', recorded_build_env)
                self.assertNotIn('CARGO_PROFILE_RELEASE_CODEGEN_UNITS', recorded_build_env)
                if allow_waived:
                    self.assertNotIn('TERMINALX_SKIP_PREBUILD_TSC', recorded_build_env)
                else:
                    self.assertEqual(recorded_build_env.get('TERMINALX_SKIP_PREBUILD_TSC'), '1')

    def test_verify_finds_appledouble_members_that_bsdtar_would_hide(self):
        clean = self.directory / 'clean.tar.gz'
        make_archive(clean, {'TerminalX.app/Contents/MacOS/raccoon': b'bin'})
        self.assertEqual(verify.metadata_members(clean), [])
        dirty = self.directory / 'dirty.tar.gz'
        make_archive(dirty, {'TerminalX.app/Contents/MacOS/raccoon': b'bin', 'TerminalX.app/Contents/MacOS/._raccoon': b'meta',
                             'TerminalX.app/._Contents': b'meta'})
        self.assertEqual(sorted(verify.metadata_members(dirty)),
                         ['TerminalX.app/._Contents', 'TerminalX.app/Contents/MacOS/._raccoon'])

    def test_archive_command_uses_pigz_when_available_and_falls_back_to_gzip(self):
        release = Fixture(self.directory).release
        bin_dir = self.directory / 'bin'
        bin_dir.mkdir()
        fake_pigz = bin_dir / 'pigz'
        fake_pigz.write_text('#!/bin/sh\nexit 0\n')
        fake_pigz.chmod(0o755)
        with_pigz = build.archive_command(release, env={'PATH': str(bin_dir)})
        self.assertEqual(with_pigz[:5], ['tar', '--no-mac-metadata', '--use-compress-program', 'pigz', '-cf'])
        without_pigz = build.archive_command(release, env={'PATH': ''})
        self.assertEqual(without_pigz[:3], ['tar', '--no-mac-metadata', '-czf'])

    def test_extract_archive_rejects_appledouble_and_path_traversal_in_one_pass(self):
        clean = self.directory / 'clean.tar.gz'
        make_archive(clean, {'TerminalX.app/Contents/MacOS/raccoon': b'bin'})
        dest = self.directory / 'out-clean'
        dest.mkdir()
        verify.extract_archive(clean, dest)
        self.assertEqual((dest / 'TerminalX.app/Contents/MacOS/raccoon').read_bytes(), b'bin')

        dirty = self.directory / 'dirty.tar.gz'
        make_archive(dirty, {'TerminalX.app/Contents/MacOS/raccoon': b'bin',
                             'TerminalX.app/Contents/MacOS/._raccoon': b'meta'})
        dest_dirty = self.directory / 'out-dirty'
        dest_dirty.mkdir()
        with self.assertRaisesRegex(ReleaseError, 'macOS metadata members'):
            verify.extract_archive(dirty, dest_dirty)

        traversal = self.directory / 'traversal.tar.gz'
        with tarfile.open(traversal, 'w:gz') as archive:
            info = tarfile.TarInfo('../escaped.txt')
            info.size = 4
            archive.addfile(info, io.BytesIO(b'boom'))
        dest_trav = self.directory / 'out-trav'
        dest_trav.mkdir()
        with self.assertRaisesRegex(ReleaseError, 'outside extraction directory'):
            verify.extract_archive(traversal, dest_trav)


class NotarizeTests(TempCase):
    def setUp(self):
        super().setUp()
        self.fixture = Fixture(self.directory)
        self.release = self.fixture.release
        self.release.record('notarization.json').unlink()
        key = self.directory / 'AuthKey_T.p8'
        key.write_text(PEM_KEY.format(body='BODY'))
        (self.directory / 'notary.json').write_text(json.dumps({'keyPath': str(key), 'keyId': 'KID', 'issuerId': 'ISS'}))
        self.env = {'TERMINALX_NOTARY_CONFIG': str(self.directory / 'notary.json')}
        original_delays = notarize.STAPLE_RETRY_DELAYS
        notarize.STAPLE_RETRY_DELAYS = (0.0, 0.0, 0.0, 0.0)
        self.addCleanup(setattr, notarize, 'STAPLE_RETRY_DELAYS', original_delays)

    def runner(self, verdict='Accepted', staple_code=0, validate_code=0, app_source='Notarized Developer ID'):
        def validate(argv):
            if argv[-1].endswith('.dmg') and validate_code:
                return Result(validate_code, 'TerminalX.dmg does not have a ticket stapled to it.')
            return Result(0, 'The validate action worked!')
        return FakeRunner([
            *git_responses(),
            (['xcrun', 'stapler', 'validate'], validate),
            (['spctl', '--assess', '-vvv', '--type', 'exec'], Result(0, f'accepted\nsource={app_source}')),
            (['spctl', '--assess', '-vvv', '--type', 'open'], Result(0, 'accepted\nsource=Notarized Developer ID')),
            (['xcrun', 'notarytool', 'submit'], Result(0 if verdict == 'Accepted' else 1, json.dumps({'id': 'sub-1', 'status': verdict, 'message': 'm'}))),
            (['xcrun', 'notarytool', 'log'], Result(0, '{"issues": null}')),
            (['xcrun', 'stapler', 'staple'], Result(staple_code, 'The staple and validate action worked!' if not staple_code else 'staple failed')),
        ])

    def record(self):
        return json.loads(self.release.record('notarization.json').read_text())

    def test_an_accepted_stapled_dmg_is_recorded_with_its_digest(self):
        report = notarize.notarize(self.release, self.runner(), env=self.env)
        self.assertTrue(report['accepted'])
        self.assertEqual(self.record()['dmgSha256'], sha256(self.release.built_dmg))
        self.assertEqual(self.record()['dmgSubmission']['status'], 'Accepted')
        self.assertNotIn('KID', self.release.record('notarization.json').read_text())

    def test_a_rejected_dmg_stops_the_release_before_stapling(self):
        runner = self.runner(verdict='Invalid')
        with self.assertRaises(ReleaseError) as raised:
            notarize.notarize(self.release, runner, env=self.env)
        self.assertIn('Apple did not accept the DMG: Invalid', raised.exception.code)
        self.assertFalse(runner.ran('xcrun', 'stapler', 'staple'))
        self.assertFalse(self.record()['accepted'])

    def test_a_failed_staple_or_missing_ticket_stops_the_release(self):
        with self.assertRaises(ReleaseError) as raised:
            notarize.notarize(self.release, self.runner(staple_code=65), env=self.env)
        self.assertIn('stapling the DMG failed', raised.exception.code)
        self.assertFalse(self.record()['accepted'])
        with self.assertRaises(ReleaseError) as raised:
            notarize.notarize(self.release, self.runner(validate_code=65), env=self.env)
        self.assertIn('no valid stapled notarization ticket', raised.exception.code)
        self.assertFalse(self.record()['accepted'])

    def test_an_app_the_build_did_not_notarize_stops_before_submitting_the_dmg(self):
        runner = self.runner(app_source='Developer ID')
        with self.assertRaises(ReleaseError) as raised:
            notarize.notarize(self.release, runner, env=self.env)
        self.assertIn('Gatekeeper does not accept TerminalX.app as notarized', raised.exception.code)
        self.assertFalse(runner.ran('xcrun', 'notarytool', 'submit'))

    def test_a_dmg_changed_after_stapling_is_not_the_notarized_one(self):
        notarize.notarize(self.release, self.runner(), env=self.env)
        self.release.built_dmg.write_bytes(b'rebuilt')
        with self.assertRaises(ReleaseError) as raised:
            notarize.require_notarized(self.release, HEAD, self.release.built_dmg)
        self.assertIn('is not the DMG that was notarized', raised.exception.code)

    def test_stapler_retries_cloudkit_error_65_before_succeeding(self):
        attempts = {'staple': 0}

        def flaky_staple(argv):
            attempts['staple'] += 1
            if attempts['staple'] < 3:
                return Result(65, 'CloudKit query for TerminalX.dmg failed due to "(null)".\nThe staple and validate action failed! Error 65.')
            return Result(0, 'The staple and validate action worked!')

        runner = FakeRunner([
            *git_responses(),
            (['xcrun', 'stapler', 'validate'], Result(0, 'The validate action worked!')),
            (['spctl', '--assess', '-vvv', '--type', 'exec'], Result(0, 'accepted\nsource=Notarized Developer ID')),
            (['spctl', '--assess', '-vvv', '--type', 'open'], Result(0, 'accepted\nsource=Notarized Developer ID')),
            (['xcrun', 'notarytool', 'submit'], Result(0, json.dumps({'id': 'sub-retry', 'status': 'Accepted', 'message': 'ok'}))),
            (['xcrun', 'notarytool', 'log'], Result(0, '{"issues": null}')),
            (['xcrun', 'stapler', 'staple'], flaky_staple),
        ])
        report = notarize.notarize(self.release, runner, env=self.env)
        self.assertTrue(report['accepted'])
        self.assertEqual(attempts['staple'], 3)

    def test_notarize_tolerates_stderr_warnings_and_resumes_saved_submission_without_reuploading(self):
        submit_payload = json.dumps({'id': 'sub-42', 'message': 'Successfully uploaded file'})
        first_runner = FakeRunner([
            *git_responses(),
            (['xcrun', 'stapler', 'validate'], Result(0, 'The validate action worked!')),
            (['spctl', '--assess', '-vvv', '--type', 'exec'], Result(0, 'accepted\nsource=Notarized Developer ID')),
            (['xcrun', 'notarytool', 'submit'], Result(0, submit_payload + '\nxcrun warning: transient notice',
                                                       stdout=submit_payload, stderr='xcrun warning: transient notice')),
            (['xcrun', 'notarytool', 'wait'], Result(124, 'timed out after 2820s', stdout='', stderr='timed out after 2820s')),
        ])
        with self.assertRaisesRegex(ReleaseError, 'notarytool wait exited 124'):
            notarize.notarize(self.release, first_runner, env=self.env)
        saved = self.record()
        self.assertFalse(saved['accepted'])
        self.assertEqual(saved['dmgSubmission']['id'], 'sub-42')
        self.assertEqual(saved['dmgUnsignedSha256'], sha256(self.release.built_dmg))

        wait_payload = json.dumps({'id': 'sub-42', 'status': 'Accepted', 'message': 'Processing complete'})
        # Pre-seed a stale log from an earlier failed submission; resuming must overwrite it.
        stale_log = self.release.record('notarization-dmg-log.json')
        stale_log.write_text('{"stale": true}\n')
        resume_runner = FakeRunner([
            *git_responses(),
            (['xcrun', 'stapler', 'validate'], Result(0, 'The validate action worked!')),
            (['spctl', '--assess', '-vvv', '--type', 'exec'], Result(0, 'accepted\nsource=Notarized Developer ID')),
            (['spctl', '--assess', '-vvv', '--type', 'open'], Result(0, 'accepted\nsource=Notarized Developer ID')),
            (['xcrun', 'notarytool', 'wait', 'sub-42'], Result(0, wait_payload + '\nstderr warning',
                                                               stdout=wait_payload, stderr='stderr warning')),
            (['xcrun', 'notarytool', 'log'], Result(0, '{"id": "sub-42", "issues": null}')),
            (['xcrun', 'stapler', 'staple'], Result(0, 'The staple and validate action worked!')),
        ])
        report = notarize.notarize(self.release, resume_runner, env=self.env)
        self.assertTrue(report['accepted'])
        self.assertTrue(report['resumedSubmission'])
        self.assertFalse(resume_runner.ran('xcrun', 'notarytool', 'submit'))
        self.assertTrue(resume_runner.ran('xcrun', 'notarytool', 'wait', 'sub-42'))
        self.assertTrue(resume_runner.ran('xcrun', 'notarytool', 'log', 'sub-42'))
        self.assertEqual(json.loads(stale_log.read_text())['id'], 'sub-42')

        # A rebuilt DMG with different bytes must never resume an earlier submission ID.
        write_json(self.release.record('notarization.json'), saved)
        self.release.built_dmg.write_bytes(b'rebuilt unsigned dmg bytes')
        fresh_runner = self.runner()
        fresh_report = notarize.notarize(self.release, fresh_runner, env=self.env)
        self.assertTrue(fresh_report['accepted'])
        self.assertNotIn('resumedSubmission', fresh_report)
        self.assertTrue(fresh_runner.ran('xcrun', 'notarytool', 'submit'))


class PublishGateTests(TempCase):
    def setUp(self):
        super().setUp()
        self.fixture = Fixture(self.directory)
        self.release = self.fixture.release
        original_delays = publish.GH_RETRY_DELAYS
        publish.GH_RETRY_DELAYS = (0.0, 0.0, 0.0)
        self.addCleanup(setattr, publish, 'GH_RETRY_DELAYS', original_delays)

    def refused(self, fragment: str):
        runner = self.fixture.runner(dry_run=False)
        with self.assertRaises(ReleaseError) as raised:
            publish.publish(self.release, runner)
        self.assertIn(fragment, raised.exception.code)
        self.assertEqual(runner.mutations, [], 'nothing may be tagged, pushed or uploaded after a failed gate')
        self.assertFalse(runner.ran('gh'))

    def test_a_dry_run_passes_every_gate_and_only_prints_the_publishing_commands(self):
        runner = self.fixture.runner(dry_run=True)
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            result = publish.publish(self.release, runner)
        self.assertTrue(result['dryRun'])
        self.assertEqual([m[:3] for m in runner.mutations], [['git', 'tag', '-a'], ['git', 'push', '--atomic'],
                                                             ['gh', 'release', 'create'], ['gh', 'release', 'edit']])
        create = runner.mutations[2]
        self.assertIn('--draft', create)
        self.assertIn(str(self.release.assets / LATEST_DMG), create)
        self.assertIn(str(self.release.assets / 'SHA256SUMS'), create)
        self.assertIn('--latest', runner.mutations[3])
        # The only gh command a dry run runs is the read-only look for a draft an earlier run left.
        self.assertEqual([c[:3] for c in runner.calls if c[0] == 'gh'], [['gh', 'release', 'view']])
        self.assertIn('[dry run] would run: git push --atomic origin main refs/tags/v9.8.7', printed.getvalue())
        self.assertFalse(self.release.record('release-result.json').exists())

    def test_refuses_without_an_accepted_notarization(self):
        write_json(self.release.record('notarization.json'), {'accepted': False, 'sourceCommit': HEAD})
        self.fixture.scan_clean()
        self.refused('does not record an accepted, stapled DMG')

    def test_refuses_a_dmg_other_than_the_stapled_one(self):
        report = json.loads(self.release.record('notarization.json').read_text())
        report['dmgSha256'] = '0' * 64
        write_json(self.release.record('notarization.json'), report)
        self.refused('is not the DMG that was notarized and stapled')

    def test_refuses_a_scan_that_found_something(self):
        self.fixture.scan_clean(clean=False, findings=[{'where': 'notes.md', 'what': 'GitHub token pattern'}])
        self.refused('GitHub token pattern in notes.md')

    def test_refuses_a_scan_that_skipped_the_assets(self):
        self.fixture.scan_clean(assetsScanned=False)
        self.refused('did not cover the release assets')

    def test_refuses_a_scan_older_than_the_assets_or_notes(self):
        time.sleep(0.01)
        self.release.record('notes.md').write_text('Edited after the scan.\n')
        self.refused('the secret scan is older than notes.md')

    def test_refuses_a_scan_that_skipped_commits_on_top_of_main(self):
        self.fixture.scan_clean(base=HEAD)
        self.refused('the secret scan did not start at bbbbbbbb')

    def test_refuses_a_missing_scan(self):
        self.release.record('secret-scan.json').unlink()
        self.refused('secret-scan.json is missing: run the scan step first')

    def test_refuses_failed_checks_or_unverified_artifacts(self):
        write_json(self.release.record('release-checks.json'), {'passed': False, 'sourceCommit': HEAD, 'steps': []})
        self.refused('does not record a pass')

    def test_refuses_unverified_artifacts(self):
        write_json(self.release.record('artifact-verification.json'), {'passed': False, 'sourceCommit': HEAD})
        self.refused('the artifacts were not verified')

    def test_refuses_a_checkout_that_moved_since_prepare(self):
        runner = FakeRunner(git_responses(head='c' * 40))
        with self.assertRaises(ReleaseError) as raised:
            publish.publish(self.release, runner)
        self.assertIn('HEAD moved', raised.exception.code)
        self.assertEqual(runner.mutations, [])

    def test_refuses_a_branch_other_than_main_or_a_dirty_tree(self):
        for responses, fragment in [(git_responses(branch='feature'), 'releases are built from release/9.8.7 (cut it with the cut step) or main'),
                                    (git_responses(status=' M README.md'), 'uncommitted changes')]:
            runner = FakeRunner(responses)
            with self.assertRaises(ReleaseError) as raised:
                publish.publish(self.release, runner)
            self.assertIn(fragment, raised.exception.code)
            self.assertEqual(runner.mutations, [])

    def test_publishes_and_marks_latest_only_after_the_download_matches(self):
        downloaded = self.release.record('downloaded')

        def fake_download(argv):
            shutil.copytree(self.release.assets, downloaded)
            return Result(0, '')
        runner = FakeRunner([
            *self.fixture.runner().responses,
            (['gh', 'release', 'download'], fake_download),
            (['node'], Result(0, json.dumps({'signatureVerified': True, 'sha256': 'x'}))),
            (['gh', 'release', 'view'], Result(0, 'https://github.com/terminalx-ai/terminalx/releases/tag/v9.8.7')),
            (['git', 'tag'], Result(0, '')), (['git', 'push'], Result(0, '')),
            (['gh', 'release', 'create'], Result(0, '')), (['gh', 'release', 'edit'], Result(0, '')),
        ])
        result = publish.publish(self.release, runner)
        self.assertTrue(result['uploadVerification']['allAssetsMatchLocal'])
        order = [c[:3] for c in runner.calls if c[0] in ('gh', 'git') and c[1] in ('release', 'push', 'tag')]
        self.assertEqual(order, [['git', 'tag', '-a'], ['git', 'push', '--atomic'], ['gh', 'release', 'view'], ['gh', 'release', 'create'],
                                 ['gh', 'release', 'download'], ['gh', 'release', 'edit'], ['gh', 'release', 'view']])
        self.assertTrue(self.release.record('release-result.json').exists())

    def test_running_publish_again_reuses_the_draft_an_earlier_run_left(self):
        # The first run pushed and created the draft, then stopped: the draft holds a stray file and
        # misses SHA256SUMS. The second run must bring it back to exactly this release, not fail.
        names = sorted(p.name for p in self.release.assets.iterdir())
        draft = {'isDraft': True, 'assets': [{'name': n} for n in names if n != 'SHA256SUMS'] + [{'name': 'stray.txt'}]}
        runner = self.fixture.runner(dry_run=True, tag_exists=True, on_github=draft)
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            publish.publish(self.release, runner)
        self.assertIn('Reusing the draft release v9.8.7', printed.getvalue())
        self.assertEqual([m[:3] for m in runner.mutations], [['git', 'push', '--atomic'], ['gh', 'release', 'delete-asset'],
                                                             ['gh', 'release', 'edit'], ['gh', 'release', 'upload'],
                                                             ['gh', 'release', 'edit']])
        self.assertEqual(runner.mutations[1][3:5], ['v9.8.7', 'stray.txt'])
        self.assertIn('--notes-file', runner.mutations[2])
        self.assertNotIn('--latest', runner.mutations[2])
        upload = runner.mutations[3]
        self.assertIn('--clobber', upload)
        self.assertEqual(sorted(Path(a).name for a in upload if a.startswith(str(self.release.assets))), names)
        self.assertIn('--latest', runner.mutations[4])

    def test_refuses_to_touch_a_release_already_published(self):
        runner = self.fixture.runner(dry_run=False, tag_exists=True, on_github={'isDraft': False, 'assets': []})
        runner.responses.append((['git', 'push'], Result(0, 'Everything up-to-date')))
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(ReleaseError) as raised:
            publish.publish(self.release, runner)
        self.assertIn('v9.8.7 is already published on GitHub; run the verify-live step', raised.exception.code)
        self.assertEqual([m[:2] for m in runner.mutations], [['git', 'push']])

    def test_a_failed_look_for_the_draft_stops_before_uploading(self):
        runner = self.fixture.runner(dry_run=True)
        runner.responses.insert(0, (['gh', 'release', 'view'], Result(1, 'HTTP 502: Bad Gateway')))
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(ReleaseError) as raised:
            publish.publish(self.release, runner)
        self.assertIn('gh release view exited 1: HTTP 502', raised.exception.code)
        self.assertFalse(any(m[:2] == ['gh', 'release'] for m in runner.mutations))

    def test_a_download_that_differs_never_becomes_latest(self):
        downloaded = self.release.record('downloaded')

        def corrupted(argv):
            shutil.copytree(self.release.assets, downloaded)
            (downloaded / LATEST_DMG).write_bytes(b'truncated')
            return Result(0, '')
        runner = FakeRunner([
            *self.fixture.runner().responses,
            (['gh', 'release', 'download'], corrupted),
            (['git', 'tag'], Result(0, '')), (['git', 'push'], Result(0, '')), (['gh', 'release', 'create'], Result(0, '')),
        ])
        with self.assertRaises(ReleaseError):
            publish.publish(self.release, runner)
        self.assertFalse(runner.ran('gh', 'release', 'edit'))

    def test_reusing_draft_skips_assets_whose_github_digest_matches_local_sha256(self):
        digests = {p.name: sha256(p) for p in self.release.assets.iterdir()}
        matching = sorted(digests)[:4]
        stale_name, missing_name = sorted(digests)[4], sorted(digests)[5]
        draft_assets = [{'name': name, 'digest': f'sha256:{digests[name]}'} for name in matching]
        draft_assets.append({'name': stale_name, 'digest': 'sha256:' + '0' * 64})
        runner = self.fixture.runner(dry_run=True, tag_exists=True, on_github={'isDraft': True, 'assets': draft_assets})
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            publish.publish(self.release, runner)
        self.assertIn('Skipping draft assets already matching local SHA-256', printed.getvalue())
        upload = next(m for m in runner.mutations if m[:3] == ['gh', 'release', 'upload'])
        uploaded_names = sorted(Path(a).name for a in upload if a.startswith(str(self.release.assets)))
        self.assertEqual(uploaded_names, sorted([stale_name, missing_name]))

    def test_existing_release_ignores_stderr_warnings_and_retries_transient_502(self):
        attempts = {'view': 0}
        payload = json.dumps({'isDraft': True, 'assets': [{'name': 'latest.json', 'digest': 'sha256:' + 'a' * 64}]})

        def flaky_view(argv):
            attempts['view'] += 1
            if attempts['view'] == 1:
                return Result(1, 'HTTP 502: Bad Gateway')
            return Result(0, payload + '\nA new release of gh is available', stdout=payload, stderr='A new release of gh is available')

        runner = FakeRunner([(['gh', 'release', 'view'], flaky_view)])
        existing = publish.existing_release(self.release, runner)
        self.assertEqual(attempts['view'], 2)
        self.assertTrue(existing['isDraft'])
        self.assertEqual(existing['assetDigests']['latest.json'], 'sha256:' + 'a' * 64)

    def test_download_retry_clears_partial_files_and_passes_clobber(self):
        downloaded = self.release.record('downloaded')
        attempts = {'download': 0}

        def flaky_download(argv):
            attempts['download'] += 1
            self.assertIn('--clobber', argv)
            if attempts['download'] == 1:
                downloaded.mkdir(parents=True, exist_ok=True)
                (downloaded / LATEST_DMG).write_bytes(b'partial-truncated')
                return Result(1, 'HTTP 502: Bad Gateway')
            self.assertFalse(downloaded.exists(), 'retry should clear partial downloaded dir before re-downloading')
            shutil.copytree(self.release.assets, downloaded)
            return Result(0, '')

        runner = FakeRunner([
            *self.fixture.runner().responses,
            (['gh', 'release', 'download'], flaky_download),
            (['node'], Result(0, json.dumps({'signatureVerified': True, 'sha256': 'x'}))),
            (['gh', 'release', 'view'], Result(0, 'https://github.com/terminalx-ai/terminalx/releases/tag/v9.8.7')),
            (['git', 'tag'], Result(0, '')), (['git', 'push'], Result(0, '')),
            (['gh', 'release', 'create'], Result(0, '')), (['gh', 'release', 'edit'], Result(0, '')),
        ])
        result = publish.publish(self.release, runner)
        self.assertEqual(attempts['download'], 2)
        self.assertTrue(result['uploadVerification']['allAssetsMatchLocal'])


class VerifyLiveTests(TempCase):
    def setUp(self):
        super().setUp()
        original_delays = publish.LIVE_FEED_RETRY_DELAYS
        publish.LIVE_FEED_RETRY_DELAYS = (0.0, 0.0, 0.0, 0.0)
        self.addCleanup(setattr, publish, 'LIVE_FEED_RETRY_DELAYS', original_delays)

    def test_the_stable_link_must_serve_the_published_dmg(self):
        fixture = Fixture(self.directory)
        release = fixture.release
        served = {release.feed_url: release.assets / 'latest.json',
                  release.archive_url: release.assets / 'TerminalX.app.tar.gz',
                  release.archive_url + '.sig': release.assets / 'TerminalX.app.tar.gz.sig',
                  config.STABLE_DOWNLOAD_URL: release.assets / LATEST_DMG}

        def curl(argv):
            Path(argv[argv.index('--output') + 1]).write_bytes(served[argv[argv.index('--output') - 1]].read_bytes())
            return Result(0, '')
        responses = [(['curl'], curl), (['node'], Result(0, json.dumps({'signatureVerified': True, 'sha256': 'x'}))),
                     (['xcrun', 'stapler', 'validate'], Result(0, 'The validate action worked!')),
                     (['spctl'], Result(0, 'accepted\nsource=Notarized Developer ID'))]
        report = publish.verify_live(release, FakeRunner(responses))
        self.assertEqual(report['stableDownload'], config.STABLE_DOWNLOAD_URL)
        stale = self.directory / 'stale.dmg'
        stale.write_bytes(b'an older release')
        served[config.STABLE_DOWNLOAD_URL] = stale
        with self.assertRaises(ReleaseError) as raised:
            publish.verify_live(release, FakeRunner(responses))
        self.assertIn(f'the live {LATEST_DMG} differs', raised.exception.code)

    def test_verify_live_retries_stale_cdn_manifest_and_uses_slow_link_curl_flags(self):
        fixture = Fixture(self.directory)
        release = fixture.release
        served = {release.feed_url: release.assets / 'latest.json',
                  release.archive_url: release.assets / 'TerminalX.app.tar.gz',
                  release.archive_url + '.sig': release.assets / 'TerminalX.app.tar.gz.sig',
                  config.STABLE_DOWNLOAD_URL: release.assets / LATEST_DMG}
        feed_calls = {'count': 0}
        range_rejected = {'done': False}

        def curl(argv):
            url = argv[argv.index('--output') - 1]
            out = Path(argv[argv.index('--output') + 1])
            if url == release.feed_url:
                feed_calls['count'] += 1
                if feed_calls['count'] == 1:
                    return Result(22, 'The requested URL returned error: 404')
                if feed_calls['count'] == 2:
                    old = json.loads((release.assets / 'latest.json').read_text())
                    old['version'] = '9.8.6'
                    out.write_text(json.dumps(old))
                    return Result(0, '')
            if url == config.STABLE_DOWNLOAD_URL and '-C' in argv and not range_rejected['done']:
                range_rejected['done'] = True
                return Result(33, 'HTTP server does not seem to support byte ranges')
            out.write_bytes(served[url].read_bytes())
            return Result(0, '')

        runner = FakeRunner([
            (['curl'], curl),
            (['node'], Result(0, json.dumps({'signatureVerified': True, 'sha256': 'x'}))),
            (['xcrun', 'stapler', 'validate'], Result(0, 'The validate action worked!')),
            (['spctl'], Result(0, 'accepted\nsource=Notarized Developer ID')),
        ])
        report = publish.verify_live(release, runner)
        self.assertEqual(feed_calls['count'], 3)
        self.assertTrue(range_rejected['done'])
        self.assertEqual(report['version'], VERSION)
        curl_calls = [c for c in runner.calls if c[0] == 'curl']
        self.assertTrue(all('--max-time' not in c for c in curl_calls))
        self.assertTrue(all('--speed-limit' in c and '--speed-time' in c and '--connect-timeout' in c for c in curl_calls))
        self.assertTrue(any('-C' not in c and config.STABLE_DOWNLOAD_URL in c for c in curl_calls))


GIT = ['git', '-c', 'user.name=Release Test', '-c', 'user.email=release-test@example.invalid', '-c', 'commit.gpgsign=false',
       '-c', 'core.hooksPath=/dev/null', '-c', 'init.defaultBranch=main']


class GitRunner(FakeRunner):
    """Runs git for real, in a scratch repository; answers everything else from its responses."""

    def execute(self, argv, *, cwd, env, log, timeout=None):
        if argv[0] == 'git':
            with self._lock:
                self.calls.append(argv)
            return Runner.execute(self, argv, cwd=cwd, env=env, log=log, timeout=timeout)
        return super().execute(argv, cwd=cwd, env=env, log=log, timeout=timeout)

    def execute_bytes(self, argv, *, cwd, input, timeout=None):
        if argv[0] != 'git':
            raise AssertionError(f'unexpected command: {argv}')
        with self._lock:
            self.calls.append(argv)
        return Runner.execute_bytes(self, argv, cwd=cwd, input=input, timeout=timeout)


def zip_bytes(members: dict[str, bytes], encrypted: bool = False) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name, data in members.items():
            archive.writestr(name, data)
    data = bytearray(buffer.getvalue())
    if encrypted:
        # Set the "encrypted" flag on the first member's local and central headers.
        for offset in (0, data.rindex(b'PK\x01\x02')):
            flag_at = offset + (6 if offset == 0 else 8)
            data[flag_at] |= 1
    return bytes(data)


def tar_gz_bytes(members: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
        for name, data in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def png_bytes(text_chunk: bytes = b'') -> bytes:
    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))
    header = struct.pack('>IIBBBBB', 1, 1, 8, 0, 0, 0, 0)
    chunks = chunk(b'IHDR', header)
    if text_chunk:
        chunks += chunk(b'zTXt', b'Comment\x00\x00' + zlib.compress(text_chunk))
    return b'\x89PNG\r\n\x1a\n' + chunks + chunk(b'IDAT', zlib.compress(b'\x00\x00')) + chunk(b'IEND', b'')


class SecretScanTests(TempCase):
    SECRET = 'not-a-real-secret-value-0123456789'

    def setUp(self):
        super().setUp()
        self.fixture = Fixture(self.directory)
        self.release = self.fixture.release
        self.root = self.release.root
        self.git('init', '-q')
        (self.root / '.gitignore').write_text('/.raccoon/\n')
        self.git('add', '-A')
        self.git('commit', '-q', '-m', 'Published main')
        self.base = self.git('rev-parse', 'HEAD')
        write_json(self.release.record('release-context.json'), {'version': VERSION, 'baseMainCommit': self.base, 'sourceCommit': self.base})

    def git(self, *args: str) -> str:
        return subprocess.run([*GIT, *args], cwd=self.root, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, files: dict[str, bytes | None], message: str = 'Release commit') -> str:
        for name, data in files.items():
            path = self.root / name
            if data is None:
                path.unlink()
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        self.git('add', '-A')
        self.git('commit', '-q', '-m', message)
        return self.git('rev-parse', 'HEAD')

    def blob(self, name: str, rev: str = 'HEAD') -> str:
        return self.git('rev-parse', f'{rev}:{name}')[:8]

    def runner(self):
        return GitRunner([(['hdiutil'], Result(0, ''))])

    def scan(self, runner=None, **kwargs):
        return secrets_scan.scan(self.release, runner or self.runner(), {'test secret': self.SECRET}, Path('/Users/example-person'), **kwargs)

    def assertFound(self, result, where: str, what: str):
        self.assertIn({'where': where, 'what': what}, result['findings'])
        self.assertFalse(result['clean'])

    def test_a_clean_release_passes_and_covers_every_asset(self):
        head = self.commit({'CHANGELOG.md': b'# TerminalX changelog\n\n## 9.8.7\n\n- Clean.\n', 'icon.png': png_bytes()})
        result = self.scan()
        self.assertTrue(result['clean'], result['findings'])
        self.assertTrue(result['assetsScanned'])
        self.assertEqual((result['base'], result['head']), (self.base, head))
        secrets_scan.require_clean_scan(self.release, head, sorted(self.release.assets.iterdir()))

    def test_finds_a_local_secret_without_ever_writing_it(self):
        self.commit({'src/config.ts': f'export const token = "{self.SECRET}"\n'.encode()})
        result = self.scan()
        self.assertFound(result, f'git src/config.ts ({self.blob("src/config.ts")})', 'test secret')
        self.assertNotIn(self.SECRET, self.release.record('secret-scan.json').read_text())

    def test_finds_a_secret_inside_a_binary_file(self):
        blob = b'\xcf\xfa\xed\xfe' + bytes(4096) + self.SECRET.encode() + b'\x00' + bytes(range(16)) * 256
        self.commit({'resources/model.bin': blob})
        self.assertIn('Binary files', self.git('diff', f'{self.base}..HEAD'), 'git diff alone would not show this file')
        self.assertFound(self.scan(), f'git resources/model.bin ({self.blob("resources/model.bin")})', 'test secret')

    def test_finds_a_secret_inside_a_nested_archive(self):
        inner = tar_gz_bytes({'bundle/settings.json': f'{{"awsKey": "{AWS_SHAPED}"}}'.encode()})
        outer = zip_bytes({'vendor/bundle.tar.gz': inner, 'README.txt': b'nothing here'})
        self.commit({'fixtures/vendor.zip': outer})
        where = f'git fixtures/vendor.zip ({self.blob("fixtures/vendor.zip")})!vendor/bundle.tar.gz!gunzip!bundle/settings.json'
        self.assertFound(self.scan(), where, 'AWS access key pattern')

    def test_finds_a_secret_inside_a_png_text_chunk(self):
        self.commit({'docs/shot.png': png_bytes(f'token={self.SECRET}'.encode())})
        self.assertFound(self.scan(), f'git docs/shot.png ({self.blob("docs/shot.png")})!zTXt Comment', 'test secret')

    def test_finds_a_secret_a_later_commit_removed_again(self):
        self.commit({'notes/scratch.txt': f'{self.SECRET}\n'.encode()}, 'Add scratch')
        removed = self.git('rev-parse', 'HEAD:notes/scratch.txt')[:8]
        self.commit({'notes/scratch.txt': None}, 'Remove scratch')
        self.assertFound(self.scan(), f'git notes/scratch.txt ({removed})', 'test secret')

    def test_a_pattern_already_on_main_is_not_new_but_a_new_one_is(self):
        self.commit({'docs/example.md': f'old: {AWS_SHAPED}\n'.encode()}, 'On main already')
        self.base = self.git('rev-parse', 'HEAD')
        write_json(self.release.record('release-context.json'), {'version': VERSION, 'baseMainCommit': self.base, 'sourceCommit': self.base})
        self.commit({'docs/example.md': f'old: {AWS_SHAPED}\nunrelated edit\n'.encode()})
        self.assertTrue(self.scan()['clean'])
        self.commit({'docs/example.md': f'old: {AWS_SHAPED}\nnew: AKIA{"Z" * 16}\n'.encode()})
        self.assertFound(self.scan(), f'git docs/example.md ({self.blob("docs/example.md")})', 'AWS access key pattern')

    def test_a_file_the_scan_cannot_open_fails_unless_its_format_is_allowed(self):
        self.commit({'vendor/tools.7z': b"7z\xbc\xaf'\x1c" + bytes(64)})
        self.assertFound(self.scan(), f'git vendor/tools.7z ({self.blob("vendor/tools.7z")})',
                         '7z archive the scan cannot open; add it to ALLOWED_OPAQUE with a reason, or do not publish it')
        self.commit({'vendor/tools.7z': None, 'vendor/blob.dat': os.urandom(64 << 10)})
        self.assertFound(self.scan(), f'git vendor/blob.dat ({self.blob("vendor/blob.dat")})',
                         'compressed or encrypted data in no format the scan knows; recognise its format in content.sniff() '
                         'and either open it (OPENERS) or name it in ALLOWED_OPAQUE with a reason, or do not publish it')
        # The earlier commits are still pushed, so their files still count; the allowed JPEG adds nothing.
        self.commit({'vendor/blob.dat': None, 'docs/photo.jpg': b'\xff\xd8\xff\xe0' + os.urandom(64 << 10)})
        self.assertEqual([f for f in self.scan()['findings'] if 'docs/photo.jpg' in f['where']], [])
        self.assertIn('JPEG image', content.ALLOWED_OPAQUE)

    def test_an_archive_the_scan_cannot_read_fails(self):
        self.commit({'fixtures/locked.zip': zip_bytes({'key.txt': b'hidden'}, encrypted=True),
                     'fixtures/cut.gz': gzip.compress(os.urandom(100000))[:200]})
        result = self.scan()
        self.assertTrue(any(f['where'] == f'git fixtures/locked.zip ({self.blob("fixtures/locked.zip")})'
                            and f['what'].startswith('unreadable zip archive (key.txt is encrypted)') for f in result['findings']), result['findings'])
        self.assertTrue(any(f['where'] == f'git fixtures/cut.gz ({self.blob("fixtures/cut.gz")})'
                            and f['what'].startswith('unreadable gzip stream') for f in result['findings']), result['findings'])

    def test_an_archive_that_expands_too_far_fails(self):
        self.commit({'fixtures/zeros.gz': gzip.compress(bytes(1 << 20))})
        original = content.MAX_EXPANDED
        content.MAX_EXPANDED = 1 << 16
        self.addCleanup(setattr, content, 'MAX_EXPANDED', original)
        result = self.scan()
        self.assertTrue(any('expands past' in f['what'] for f in result['findings']), result['findings'])

    def test_finds_secrets_inside_assets_and_notes(self):
        signature = self.release.assets / 'TerminalX.app.tar.gz.sig'
        signature.write_bytes(self.SECRET.encode())
        self.release.record('notes.md').write_text(f'Key: {AWS_SHAPED}\n')
        result = self.scan()
        self.assertFound(result, 'asset TerminalX.app.tar.gz.sig', 'test secret')
        self.assertFound(result, 'notes.md', 'AWS access key pattern')

    def test_a_home_path_counts_in_commits_and_notes_but_not_inside_binaries(self):
        self.commit({'docs/setup.md': b'cd /Users/example-person/code\n'})
        self.assertFound(self.scan(), f'git docs/setup.md ({self.blob("docs/setup.md")})', 'home directory path')
        self.commit({'docs/setup.md': None})
        self.release.built_dmg.write_bytes(b'/Users/example-person/.cargo/registry panic path')
        assets.copy_assets(self.release, self.release.assets, 'n', pub_date='2026-11-11T00:00:00Z')
        self.assertEqual([f for f in self.scan()['findings'] if 'docs/setup.md' not in f['where']], [])

    def test_a_windows_home_path_counts_with_either_separator(self):
        home = PureWindowsPath(r'C:\Users\example-person')
        self.commit({'docs/setup.md': b'cd C:\\Users\\example-person\\code\n'})
        self.release.record('notes.md').write_text('Built in C:/Users/example-person/code.\n')
        result = secrets_scan.scan(self.release, self.runner(), {'test secret': self.SECRET}, home, include_assets=False)
        self.assertFound(result, f'git docs/setup.md ({self.blob("docs/setup.md")})', 'home directory path')
        self.assertFound(result, 'notes.md', 'home directory path')

    def test_finds_a_secret_inside_the_updater_archive_and_archives_within_it(self):
        resources = 'TerminalX.app/Contents/Resources/'
        make_archive(self.release.assets / 'TerminalX.app.tar.gz', {
            resources + 'config.json': f'{{"k": "{self.SECRET}"}}'.encode(),
            resources + 'skills.zip': zip_bytes({'skill/notes.md': f'key {AWS_SHAPED}'.encode()}),
        })
        result = self.scan()
        archive = 'asset TerminalX.app.tar.gz (archive)!gunzip!'
        self.assertFound(result, archive + resources + 'config.json', 'test secret')
        self.assertFound(result, archive + resources + 'skills.zip!skill/notes.md', 'AWS access key pattern')

    def test_the_identical_latest_dmg_is_scanned_once(self):
        runner = self.runner()
        result = self.scan(runner)
        attaches = [c for c in runner.calls if c[:2] == ['hdiutil', 'attach']]
        self.assertEqual(len(attaches), 1)
        self.assertTrue(result['clean'], result['findings'])

    def test_a_commits_only_scan_cannot_clear_a_publish(self):
        head = self.commit({'README.md': b'Hello.\n'})
        self.scan(include_assets=False, base=self.base)
        with self.assertRaises(ReleaseError):
            secrets_scan.require_clean_scan(self.release, head, [])

    def test_the_slack_prefixes_the_app_uses_on_purpose_do_not_match(self):
        scanner = secrets_scan.Scanner({})
        scanner.scan('source', b"const prefixes = ['xoxb-', 'xoxp-'];")
        self.assertEqual(scanner.findings, [])
        scanner.scan('source', SLACK_SHAPED.encode())
        self.assertEqual(scanner.findings, [{'where': 'source', 'what': 'Slack token pattern'}])


def mach_o(body: bytes, filetype=2) -> bytes:
    """A 64-bit arm64 Mach-O header with one load command, then ``body``."""
    command = struct.pack('<II', 0x19, 72) + bytes(64)
    return struct.pack('<IiiIIIII', 0xfeedfacf, 0x0100000c, 0, filetype, 1, len(command), 0, 0) + command + body


class ContentTests(unittest.TestCase):
    """The format checks an executable or a video passes, and the high-entropy data it would otherwise be."""

    def inspect(self, data: bytes) -> list[str]:
        inspector = content.Inspector({'test secret': b'tx-test-secret-value'}, dict(secrets_scan.PATTERNS))
        inspector.inspect('file', data)
        return [hit.what for hit in inspector.hits]

    def test_an_executable_with_compressed_data_inside_is_searched_and_allowed(self):
        # The main app executable measures about 7.3 bits per byte (Tauri compresses the frontend
        # into it); a larger frontend must not stop a release, and its bytes are still searched.
        payload = zlib.compress(os.urandom(256 << 10), 9)
        self.assertGreater(content.entropy(mach_o(payload)), content.OPAQUE_ENTROPY)
        self.assertEqual(content.sniff(mach_o(payload)), 'Mach-O executable')
        self.assertEqual(self.inspect(mach_o(payload)), [])
        self.assertEqual(self.inspect(mach_o(payload + b'tx-test-secret-value' + payload)), ['test secret'])
        fat = struct.pack('>II', 0xcafebabe, 1) + struct.pack('>iiIII', 0x0100000c, 0, 4096, len(mach_o(payload)), 14)
        fat += bytes(4096 - len(fat)) + mach_o(payload)
        self.assertEqual(content.sniff(fat), 'Mach-O executable')
        self.assertEqual(content.sniff(b'\x7fELF\x02\x01\x01' + payload), 'ELF executable')
        self.assertIn('Mach-O executable', content.ALLOWED_OPAQUE)

    def test_only_a_well_formed_header_counts_as_an_executable(self):
        noise = os.urandom(64 << 10)
        for data in (b'\xcf\xfa\xed\xfe' + noise,              # Mach-O magic, nonsense header
                     mach_o(noise, filetype=0),                  # no such file type
                     b'\xca\xfe\xba\xbe\x00\x00\x00\x34' + noise,  # a Java class file (version 52)
                     b'\x7fELF\x09' + noise):                     # ELF magic, no such class
            self.assertIsNone(content.sniff(data), data[:8])
            self.assertEqual(len(self.inspect(data)), 1)
            self.assertTrue(self.inspect(data)[0].startswith('compressed or encrypted data in no format the scan knows'))

    def test_a_video_is_searched_and_allowed(self):
        samples = os.urandom(128 << 10)
        mp4 = struct.pack('>I', 24) + b'ftypisom' + bytes(12) + struct.pack('>I', 8 + len(samples)) + b'mdat' + samples
        self.assertEqual(content.sniff(mp4), 'ISO media file')
        self.assertEqual(self.inspect(mp4), [])
        self.assertEqual(self.inspect(mp4 + f'udta {AWS_SHAPED}'.encode()), ['AWS access key pattern'])
        self.assertEqual(content.sniff(b'\x1a\x45\xdf\xa3' + samples), 'Matroska or WebM video')
        self.assertIsNone(content.sniff(struct.pack('>I', 3) + b'ftyp' + samples))


class SourceTests(TempCase):
    def test_every_serve_test_the_release_runs_exists(self):
        for name in source.SERVE_TESTS:
            self.assertTrue((REPO_ROOT / f'src-tauri/serve/tests/{name}.rs').is_file(), name)

    def test_every_check_names_a_script_or_file_in_the_repository(self):
        release = config.Release(root=REPO_ROOT, version=VERSION, out=self.directory, target_dir=self.directory)
        scripts = json.loads((REPO_ROOT / 'package.json').read_text())['scripts']
        for name, argv, _ in source.check_steps(release):
            if argv[:1] == ['pnpm'] and len(argv) == 2:
                self.assertIn(argv[1], scripts, name)
            for arg in argv:
                if arg.startswith('scripts/') or arg.startswith('native/'):
                    self.assertTrue((REPO_ROOT / arg).exists(), f'{name}: {arg}')

    def test_prepare_refuses_without_a_changelog_section(self):
        write_repo(self.directory)
        (self.directory / 'CHANGELOG.md').write_text('# TerminalX changelog\n\n## Unreleased\n')
        release = config.load(self.directory, env={'TERMINALX_RELEASE_TARGET_DIR': str(self.directory / 't')})
        runner = FakeRunner([*git_responses(), (['git', 'fetch'], Result(0, '')), (['git', 'rev-parse', 'origin/main'], Result(0, BASE)),
                             (['git', 'merge-base'], Result(0, ''))])
        with self.assertRaises(ReleaseError) as raised:
            source.prepare(release, runner)
        self.assertIn(f'no "## {VERSION}" section', raised.exception.code)

    def test_prepare_refuses_a_head_without_origin_main(self):
        write_repo(self.directory)
        release = config.load(self.directory, env={'TERMINALX_RELEASE_TARGET_DIR': str(self.directory / 't')})
        runner = FakeRunner([*git_responses(), (['git', 'fetch'], Result(0, '')), (['git', 'rev-parse', 'origin/main'], Result(0, BASE)),
                             (['git', 'merge-base'], Result(1, ''))])
        with self.assertRaises(ReleaseError) as raised:
            source.prepare(release, runner)
        self.assertIn('does not contain origin/main', raised.exception.code)
        runner = FakeRunner([*git_responses(), (['git', 'fetch'], Result(0, '')), (['git', 'rev-parse', 'origin/main'], Result(0, BASE)),
                             (['git', 'merge-base'], Result(0, ''))])
        context = source.prepare(release, runner)
        self.assertEqual((context['baseMainCommit'], context['sourceCommit']), (BASE, HEAD))

    def test_check_steps_skip_duplicate_tsc_and_use_nextest_when_available(self):
        release = config.Release(root=REPO_ROOT, version=VERSION, out=self.directory, target_dir=self.directory)
        bin_dir = self.directory / 'bin'
        bin_dir.mkdir()
        fake_nextest = bin_dir / 'cargo-nextest'
        fake_nextest.write_text('#!/bin/sh\nexit 0\n')
        fake_nextest.chmod(0o755)

        with_nextest = {name: (argv, cwd) for name, argv, cwd in source.check_steps(release, env={'PATH': str(bin_dir)})}
        without_nextest = {name: (argv, cwd) for name, argv, cwd in source.check_steps(release, env={'PATH': ''})}
        self.assertEqual(list(with_nextest), list(without_nextest))
        self.assertEqual(with_nextest['frontend'][0], ['pnpm', 'exec', 'vite', 'build'])
        self.assertEqual(with_nextest['rust-tests'][0], ['cargo', 'nextest', 'run', '--no-fail-fast', '--locked'])
        self.assertEqual(without_nextest['rust-tests'][0], ['cargo', 't', '--locked', '--', '--test-threads=4'])
        self.assertEqual(with_nextest['serve-tests'][1], REPO_ROOT / 'src-tauri')
        self.assertEqual(without_nextest['serve-tests'][1], REPO_ROOT / 'src-tauri')
        self.assertEqual(with_nextest['serve-tests'][0][:5], ['cargo', 'nextest', 'run', '--no-fail-fast', '--locked'])
        self.assertIn('serve/Cargo.toml', with_nextest['serve-tests'][0])
        self.assertIn('rust-doctests', with_nextest)

    def test_check_runs_fast_steps_in_parallel_preserves_order_and_supports_resume(self):
        fixture = Fixture(self.directory)
        release = fixture.release
        release.record('release-checks.json').unlink()
        seen_envs: dict[str, dict[str, str]] = {}
        active = {'fast': 0, 'max_fast': 0}
        state_lock = threading.Lock()
        fail_clippy = {'yes': True}

        class CheckRunner(FakeRunner):
            def execute(self, argv, *, cwd, env, log, timeout=None):
                with self._lock:
                    self.calls.append(argv)
                if argv[0] == 'git':
                    return super().execute(argv, cwd=cwd, env=env, log=log, timeout=timeout)
                cmd_key = ' '.join(argv[:3])
                with state_lock:
                    seen_envs[cmd_key] = dict(env or {})
                is_fast = argv[:3] in (['pnpm', 'exec', 'tsc'], ['pnpm', '--dir', 'mobile'], ['pnpm', 'exec', 'vitest'],
                                       ['pnpm', 'exec', 'vite'], ['python3', '-m', 'unittest'])
                if is_fast:
                    with state_lock:
                        active['fast'] += 1
                        active['max_fast'] = max(active['max_fast'], active['fast'])
                    time.sleep(0.02)
                    with state_lock:
                        active['fast'] -= 1
                if argv[:2] == ['cargo', 'clippy'] and fail_clippy['yes']:
                    if log is not None:
                        log.write('clippy line 1\nclippy error line\n')
                    return Result(1, '')
                return Result(0, '')

        env = {'PATH': ''}
        first = CheckRunner(git_responses())
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(ReleaseError, 'check clippy failed'):
            source.check(release, first, env=env)
        self.assertGreater(active['max_fast'], 1, 'independent fast checks should overlap in the bounded pool')
        for recorded_env in seen_envs.values():
            self.assertEqual(recorded_env.get('CARGO_PROFILE_DEV_DEBUG'), '0')
            self.assertEqual(recorded_env.get('CARGO_PROFILE_TEST_DEBUG'), '0')
        partial = json.loads(release.record('release-checks.json').read_text())
        self.assertFalse(partial['passed'])
        expected_names = [name for name, _, _ in source.check_steps(release, env=env)]
        recorded_names = [step['name'] for step in partial['steps']]
        self.assertEqual(recorded_names, [n for n in expected_names if n in recorded_names])

        fail_clippy['yes'] = False
        resumed = CheckRunner(git_responses())
        with contextlib.redirect_stdout(io.StringIO()):
            report = source.check(release, resumed, env=env, resume=True)
        self.assertTrue(report['passed'])
        self.assertEqual([step['name'] for step in report['steps']], expected_names)
        # Already-passed steps (like install, tsc, vitest) were skipped on resume; clippy and later ran.
        self.assertFalse(resumed.ran('pnpm', 'install'))
        self.assertFalse(resumed.ran('pnpm', 'exec', 'tsc'))
        self.assertTrue(resumed.ran('cargo', 'clippy'))
        source.require_checks_passed(release, HEAD)


def git(cwd: Path, *args: str) -> str:
    return subprocess.run([*GIT, *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class ReleaseBranchCase(TempCase):
    """A bare origin with a main that has a release and a changelog, a clone to release from, and a
    second clone that keeps merging to main while the release runs."""

    def setUp(self):
        super().setUp()
        self.origin = self.directory / 'origin.git'
        subprocess.run([*GIT, 'init', '-q', '--bare', str(self.origin)], check=True)
        self.root = self.directory / 'repo'
        self.root.mkdir()
        write_repo(self.root, versions=('9.8.6', '9.8.6', '9.8.6'))
        (self.root / 'CHANGELOG.md').write_text('# TerminalX changelog\n\n## Unreleased\n\n## 9.8.6\n\n- Older things.\n')
        (self.root / '.gitignore').write_text('.raccoon/\n')
        (self.root / 'app.txt').write_text('one\n')
        git(self.root, 'init', '-q')
        self.configure(self.root)
        git(self.root, 'add', '-A')
        git(self.root, 'commit', '-qm', 'initial')
        git(self.root, 'remote', 'add', 'origin', str(self.origin))
        git(self.root, 'push', '-q', 'origin', 'main')
        self.other = self.directory / 'other'
        subprocess.run([*GIT, 'clone', '-q', str(self.origin), str(self.other)], check=True)
        self.configure(self.other)

    @staticmethod
    def configure(repo: Path) -> None:
        for key, value in [('user.name', 'Release Test'), ('user.email', 'release-test@example.invalid'),
                           ('commit.gpgsign', 'false'), ('core.hooksPath', '/dev/null')]:
            git(repo, 'config', key, value)

    def merge_to_main(self, path: str, text: str, message: str) -> str:
        """Another PR lands on main: edit a file in the other clone and push it."""
        git(self.other, 'pull', '-q', '--ff-only', 'origin', 'main')
        target = self.other / path
        target.write_text(text(target.read_text()) if callable(text) else text)
        git(self.other, 'commit', '-qam', message)
        git(self.other, 'push', '-q', 'origin', 'main')
        return git(self.other, 'rev-parse', 'HEAD')

    def cut_and_prepare_commit(self) -> Path:
        """cut release/9.8.7, then bump and changelog in its worktree, as docs/RELEASING.md says."""
        with contextlib.redirect_stdout(io.StringIO()):
            cut = source.cut(self.root, GitRunner(), VERSION)
        worktree = Path(cut['worktree'])
        self.assertEqual(git(worktree, 'branch', '--show-current'), 'release/9.8.7')
        self.cut_base = cut['baseMainCommit']
        write_repo(worktree)
        (worktree / '.gitignore').write_text('.raccoon/\n')
        (worktree / 'CHANGELOG.md').write_text(
            f'# TerminalX changelog\n\n## Unreleased\n\n## {VERSION}\n\n- New things.\n\n## 9.8.6\n\n- Older things.\n')
        git(worktree, 'commit', '-qam', f'Prepare TerminalX {VERSION} release')
        return worktree

    def release_for(self, worktree: Path) -> config.Release:
        return config.load(worktree, env={'TERMINALX_RELEASE_TARGET_DIR': str(self.directory / 'target')})


class CutAndPrepareTests(ReleaseBranchCase):
    def test_prepare_on_a_release_branch_pins_the_cut_while_main_moves_on(self):
        worktree = self.cut_and_prepare_commit()
        self.merge_to_main('app.txt', 'two\n', 'A PR merged after the cut')
        release = self.release_for(worktree)
        context = source.prepare(release, GitRunner())
        self.assertEqual(context['branch'], 'release/9.8.7')
        self.assertEqual(context['baseMainCommit'], self.cut_base)
        self.assertEqual(context['sourceCommit'], git(worktree, 'rev-parse', 'HEAD'))
        self.assertEqual(source.pinned_source(release, GitRunner()), context['sourceCommit'])

    def test_later_steps_refuse_a_branch_head_that_moved_or_another_branch(self):
        worktree = self.cut_and_prepare_commit()
        release = self.release_for(worktree)
        source.prepare(release, GitRunner())
        (worktree / 'app.txt').write_text('changed on the branch\n')
        git(worktree, 'commit', '-qam', 'A commit after prepare')
        with self.assertRaises(ReleaseError) as raised:
            source.pinned_source(release, GitRunner())
        self.assertIn('HEAD moved', raised.exception.code)
        git(worktree, 'switch', '-q', '-c', 'release-copy')
        with self.assertRaises(ReleaseError) as raised:
            source.pinned_source(release, GitRunner())
        self.assertIn('this checkout is on release-copy', raised.exception.code)

    def test_cut_refuses_a_branch_that_already_exists(self):
        self.cut_and_prepare_commit()
        with self.assertRaises(ReleaseError) as raised:
            source.cut(self.root, GitRunner(), VERSION, self.directory / 'second')
        self.assertIn('release/9.8.7 already exists here', raised.exception.code)
        with self.assertRaises(ReleaseError):
            source.cut(self.root, GitRunner(), '9.8', self.directory / 'third')


class PublishFromBranchTests(ReleaseBranchCase):
    def published(self, worktree: Path, main_moves) -> tuple[config.Release, dict]:
        """Every step's record for the pinned branch head, then main moves, then publish runs: git for
        real against the bare origin, gh and the signature check answered by fakes."""
        release = self.release_for(worktree)
        context = source.prepare(release, GitRunner())
        fixture = Fixture(self.directory / 'records')
        shutil.copytree(fixture.release.out, release.out, dirs_exist_ok=True)
        write_json(release.record('release-context.json'), context)
        shutil.copytree(fixture.release.target_dir, release.target_dir, dirs_exist_ok=True)
        head, base = context['sourceCommit'], context['baseMainCommit']
        for record in release.out.glob('*.json'):
            value = json.loads(record.read_text())
            if record.name == 'release-context.json':
                continue
            for key in ('sourceCommit', 'head'):
                if key in value:
                    value[key] = head
            if 'base' in value:
                value['base'] = base
            write_json(record, value)
        os.utime(release.record('secret-scan.json'))
        main_moves()
        downloaded = release.record('downloaded')

        def fake_download(argv):
            shutil.copytree(release.assets, downloaded)
            return Result(0, '')
        runner = GitRunner([
            (['gh', 'release', 'view', release.tag, '--repo', config.REPO, '--json', 'isDraft,assets'], Result(1, 'release not found')),
            (['gh', 'release', 'download'], fake_download),
            (['node'], Result(0, json.dumps({'signatureVerified': True, 'sha256': 'x'}))),
            (['gh', 'release', 'view'], Result(0, 'https://github.com/terminalx-ai/terminalx/releases/tag/v9.8.7')),
            (['gh', 'release', 'create'], Result(0, '')), (['gh', 'release', 'edit'], Result(0, '')),
        ])
        with contextlib.redirect_stdout(io.StringIO()):
            result = publish.publish(release, runner)
        return release, result

    def test_publish_pushes_the_branch_and_tag_after_main_moved(self):
        worktree = self.cut_and_prepare_commit()
        moved = []
        release, result = self.published(worktree, lambda: moved.append(self.merge_to_main('app.txt', 'two\n', 'A PR merged mid-release')))
        head = result['sourceCommit']
        self.assertEqual(result['branch'], 'release/9.8.7')
        self.assertEqual(git(self.origin, 'rev-parse', 'refs/heads/release/9.8.7'), head)
        self.assertEqual(git(self.origin, 'rev-parse', 'refs/tags/v9.8.7^{}'), head)
        self.assertEqual(git(self.origin, 'rev-parse', 'refs/heads/main'), moved[0], 'publish leaves main to merge-back')

    def merged_back(self, main_change) -> tuple[config.Release, dict, str]:
        worktree = self.cut_and_prepare_commit()
        release, result = self.published(worktree, main_change)
        runner = GitRunner([
            (['gh', 'pr', 'list'], Result(0, '')),
            (['gh', 'pr', 'create'], Result(0, 'https://github.com/terminalx-ai/terminalx/pull/1')),
        ])
        with contextlib.redirect_stdout(io.StringIO()):
            report = publish.merge_back(release, runner)
        self.runner = runner
        return release, report, result['sourceCommit']

    def test_merge_back_merges_into_a_main_that_moved(self):
        release, report, head = self.merged_back(lambda: self.merge_to_main('app.txt', 'two\n', 'A PR merged mid-release'))
        self.assertEqual(report['method'], 'merge')
        main = git(self.origin, 'rev-parse', 'refs/heads/main')
        self.assertEqual(main, report['mainCommit'])
        self.assertEqual(git(self.origin, 'rev-parse', f'{main}^2'), head, 'the tagged commit is merged, not rebased')
        self.assertEqual(git(self.origin, 'show', f'{main}:app.txt'), 'two')
        self.assertIn('version = "9.8.7"', git(self.origin, 'show', f'{main}:src-tauri/Cargo.toml'))
        self.assertTrue(release.record('merge-back.json').is_file())
        self.assertFalse(release.record('merge-back').exists(), 'the scratch worktree is removed')
        self.assertTrue(self.runner.ran('git', 'merge-tree', '--write-tree'))
        self.assertFalse(self.runner.ran('git', 'worktree', 'add'), 'clean merge-back should not check out a worktree')

    def test_merge_back_keeps_later_main_entries_under_unreleased(self):
        def unreleased_entry():
            self.merge_to_main('CHANGELOG.md', lambda text: text.replace('## Unreleased\n', '## Unreleased\n\n- Merged after the cut.\n'),
                               'A PR with a changelog line')
        release, report, head = self.merged_back(unreleased_entry)
        self.assertEqual(report['method'], 'merge')
        self.assertTrue(report['attempts'][-1]['changelogResolved'])
        changelog = git(self.origin, 'show', 'refs/heads/main:CHANGELOG.md')
        self.assertEqual(changelog, '# TerminalX changelog\n\n## Unreleased\n\n- Merged after the cut.\n\n'
                                    f'## {VERSION}\n\n- New things.\n\n## 9.8.6\n\n- Older things.')
        self.assertEqual(git(self.origin, 'rev-parse', 'refs/heads/main^2'), head)

    def test_merge_back_opens_a_pull_request_for_any_other_conflict(self):
        def conflicting():
            git(self.root, 'fetch', '-q', 'origin')
            self.merge_to_main('src-tauri/Cargo.toml', lambda text: text.replace('version = "9.8.6"', 'version = "9.9.0"'), 'Someone else bumped')
        before = []
        release, report, head = self.merged_back(lambda: (conflicting(), before.append(git(self.origin, 'rev-parse', 'refs/heads/main'))))
        self.assertEqual(report['method'], 'pull-request')
        self.assertEqual(report['pullRequest'], 'https://github.com/terminalx-ai/terminalx/pull/1')
        self.assertIn('src-tauri/Cargo.toml', report['reason'])
        create = next(call for call in self.runner.calls if call[:3] == ['gh', 'pr', 'create'])
        self.assertEqual(create[create.index('--head') + 1], 'release/9.8.7')
        self.assertEqual(create[create.index('--title') + 1], 'Release TerminalX 9.8.7')
        self.assertEqual(git(self.origin, 'rev-parse', 'refs/heads/main'), before[0], 'main is left alone')

    def test_merge_back_tries_again_when_main_moves_during_the_merge(self):
        worktree = self.cut_and_prepare_commit()
        release, result = self.published(worktree, lambda: None)
        pushes = []

        class Racing(GitRunner):
            def execute(inner, argv, *, cwd, env, log, timeout=None):
                if argv[:2] == ['git', 'push'] and not pushes:
                    pushes.append(argv)
                    self.merge_to_main('app.txt', 'raced\n', 'A PR merged during merge-back')
                return GitRunner.execute(inner, argv, cwd=cwd, env=env, log=log, timeout=timeout)
        with contextlib.redirect_stdout(io.StringIO()):
            report = publish.merge_back(release, Racing())
        self.assertEqual(report['method'], 'merge')
        self.assertEqual(len(report['attempts']), 2)
        self.assertEqual(git(self.origin, 'show', 'refs/heads/main:app.txt'), 'raced')
        self.assertEqual(git(self.origin, 'rev-parse', 'refs/heads/main^2'), result['sourceCommit'])

    def test_merge_back_needs_a_published_release(self):
        worktree = self.cut_and_prepare_commit()
        release = self.release_for(worktree)
        source.prepare(release, GitRunner())
        with self.assertRaises(ReleaseError) as raised:
            publish.merge_back(release, GitRunner())
        self.assertIn('release-result.json is missing', raised.exception.code)

    def test_merge_tree_into_main_passes_dash_s_when_commit_gpgsign_is_enabled(self):
        worktree = self.cut_and_prepare_commit()
        release = self.release_for(worktree)
        tree_oid = '1' * 40
        commit_oid = '2' * 40

        signed_runner = FakeRunner([
            (['git', 'merge-tree', '--write-tree'], Result(0, tree_oid)),
            (['git', 'config', '--bool', '--get', 'commit.gpgsign'], Result(0, 'true')),
            (['git', 'commit-tree'], Result(0, commit_oid)),
        ])
        merged = publish._merge_tree_into_main(release, signed_runner, 'release/9.8.7', HEAD, BASE)
        self.assertEqual(merged['mergeCommit'], commit_oid)
        commit_call = next(c for c in signed_runner.calls if c[:2] == ['git', 'commit-tree'])
        self.assertIn('-S', commit_call)

        unsigned_runner = FakeRunner([
            (['git', 'merge-tree', '--write-tree'], Result(0, tree_oid)),
            (['git', 'config', '--bool', '--get', 'commit.gpgsign'], Result(0, 'false')),
            (['git', 'commit-tree'], Result(0, commit_oid)),
        ])
        publish._merge_tree_into_main(release, unsigned_runner, 'release/9.8.7', HEAD, BASE)
        unsigned_call = next(c for c in unsigned_runner.calls if c[:2] == ['git', 'commit-tree'])
        self.assertNotIn('-S', unsigned_call)


class ProcTests(TempCase):
    def test_runner_separates_stdout_and_stderr_and_enforces_timeouts(self):
        runner = Runner()
        script = 'import sys; sys.stdout.write(\'{"ok": true}\\n\'); sys.stderr.write("warning: noisy\\n")'
        result = runner.run([sys.executable, '-c', script])
        self.assertEqual(json.loads(result.stdout), {'ok': True})
        self.assertEqual(result.stderr, 'warning: noisy')
        self.assertIn('warning: noisy', result.output)

        positional = Result(0, '{"a": 1}')
        self.assertEqual(positional.stdout, '{"a": 1}')
        stderr_only = Result(1, 'warn', stdout='', stderr='warn')
        self.assertEqual(stderr_only.stdout, '')

        timed = runner.run([sys.executable, '-c', 'import time; time.sleep(2)'], check=False, timeout=0.1)
        self.assertEqual(timed.code, 124)
        self.assertIn('timed out', timed.output)
        with self.assertRaisesRegex(ReleaseError, 'exited 124'):
            runner.run([sys.executable, '-c', 'import time; time.sleep(2)'], timeout=0.1)
        with self.assertRaisesRegex(ReleaseError, 'exited 124'):
            runner.capture([sys.executable, '-c', 'import time; time.sleep(2)'], timeout=0.1)

    def test_tail_lines_reads_small_empty_and_large_files_from_eof(self):
        empty = self.directory / 'empty.log'
        empty.write_text('')
        self.assertEqual(tail_lines(empty, 10), '')
        self.assertEqual(tail_lines(empty, 0), '')

        short = self.directory / 'short.log'
        short.write_text('one\ntwo\nthree')
        self.assertEqual(tail_lines(short, 2), 'two\nthree')

        large = self.directory / 'large.log'
        lines = [f'line-{i:05d} ' + 'x' * 60 for i in range(1500)]
        large.write_text('\n'.join(lines) + '\n')
        self.assertEqual(tail_lines(large, 40), '\n'.join(lines[-40:]))

    def test_detach_dmg_retries_on_resource_busy_and_falls_back_to_force(self):
        mount = self.directory / 'mnt'
        attempts = {'n': 0}

        def recovers(argv):
            attempts['n'] += 1
            if attempts['n'] < 3:
                return Result(16, 'hdiutil: detach failed - Resource busy')
            return Result(0, '')

        runner = FakeRunner([(['hdiutil', 'detach'], recovers)])
        detach_dmg(runner, mount, delays=(0.0, 0.0, 0.0))
        self.assertEqual(attempts['n'], 3)
        self.assertFalse(runner.ran('hdiutil', 'detach', '-force'))

        def always_busy(argv):
            if '-force' in argv:
                return Result(0, '')
            return Result(16, 'hdiutil: detach failed - Resource busy')

        forced = FakeRunner([(['hdiutil', 'detach'], always_busy)])
        detach_dmg(forced, mount, delays=(0.0, 0.0))
        self.assertTrue(forced.ran('hdiutil', 'detach', '-force'))


class VerifyTests(TempCase):
    def test_verify_cleans_up_extracted_dir_uses_noverify_after_verify_and_retries_detach(self):
        fixture = Fixture(self.directory)
        release = fixture.release
        plist = plistlib.dumps({'CFBundleShortVersionString': VERSION, 'CFBundleIdentifier': config.BUNDLE_IDENTIFIER})
        app_files = {
            'TerminalX.app/Contents/Info.plist': plist,
            'TerminalX.app/Contents/MacOS/terminalx': b'launcher',
            'TerminalX.app/Contents/MacOS/raccoon': b'main-bin',
            'TerminalX.app/Contents/MacOS/agent-browser': b'browser',
            'TerminalX.app/Contents/Resources/local-runtime/terminalx-serve': b'serve',
            'TerminalX.app/Contents/Resources/TerminalX Computer Use Helper.app/Contents/Info.plist': b'<plist/>',
        }
        make_archive(release.built_archive, app_files)
        original_delays = proc.DETACH_RETRY_DELAYS
        proc.DETACH_RETRY_DELAYS = (0.0, 0.0)
        self.addCleanup(setattr, proc, 'DETACH_RETRY_DELAYS', original_delays)

        detach_attempts = {'n': 0}
        sig_payload = json.dumps({'signatureVerified': True, 'sha256': sha256(release.built_archive)})

        def fake_attach(argv):
            mount = Path(argv[argv.index('-mountpoint') + 1])
            for rel, data in app_files.items():
                target = mount / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            return Result(0, '')

        def fake_detach(argv):
            detach_attempts['n'] += 1
            if detach_attempts['n'] == 1:
                return Result(16, 'hdiutil: detach failed - Resource busy')
            return Result(0, '')

        entitlements = plistlib.dumps({'com.apple.security.device.audio-input': True}).decode()
        runner = FakeRunner([
            *git_responses(),
            (['file'], Result(0, 'Mach-O 64-bit executable arm64')),
            (['python3', 'scripts/verify_packaged_icons.py'], Result(0, '{"ok": true}\nstderr note', stdout='{"ok": true}', stderr='stderr note')),
            (['codesign', '--verify'], Result(0, '')),
            (['codesign', '-dv'], Result(0, f'Authority={IDENTITY}\nTeamIdentifier=ABCDE12345')),
            (['codesign', '-d', '--entitlements'], Result(0, entitlements)),
            (['xcrun', 'stapler', 'validate'], Result(0, 'The validate action worked!')),
            (['spctl'], Result(0, 'accepted\nsource=Notarized Developer ID')),
            (['node'], Result(0, sig_payload + '\nnode warning', stdout=sig_payload, stderr='node warning')),
            (['hdiutil', 'verify'], Result(0, 'verified')),
            (['hdiutil', 'attach'], fake_attach),
            (['hdiutil', 'detach'], fake_detach),
            ([str(release.root)], Result(0, '')),
        ])

        # Match version and self-test calls against the extracted temp directory paths.
        def fallback_exec(argv, *, cwd, env, log, timeout=None):
            if argv[-1] == '--version':
                return Result(0, f'{VERSION} 0.27.0')
            if '--self-test' in argv:
                return Result(0, '{"pty":"ok"}')
            return FakeRunner.execute(runner, argv, cwd=cwd, env=env, log=log, timeout=timeout)

        runner.execute = fallback_exec  # type: ignore[method-assign]
        checks = verify.verify(release, runner)
        self.assertTrue(checks['passed'])
        self.assertEqual(checks['matchingPackagedMembers'], len(app_files))
        self.assertFalse(release.record('extracted').exists(), 'verify must not leave an extracted copy behind')
        self.assertEqual(detach_attempts['n'], 2)

        hdiutil_ops = [c[:2] for c in runner.calls if c[0] == 'hdiutil']
        self.assertEqual(hdiutil_ops[0], ['hdiutil', 'verify'])
        self.assertEqual(hdiutil_ops[1], ['hdiutil', 'attach'])
        attach_call = next(c for c in runner.calls if c[:2] == ['hdiutil', 'attach'])
        self.assertIn('-noverify', attach_call)

    def test_extract_archive_blocks_hardlink_to_symlink_leaf_overwrite_and_symlink_loops(self):
        def write_tar(path: Path, entries: list[tuple[str, str, bytes | str]]) -> None:
            with tarfile.open(path, 'w:gz') as tar:
                for kind, name, payload in entries:
                    info = tarfile.TarInfo(name)
                    if kind == 'reg':
                        assert isinstance(payload, bytes)
                        info.type = tarfile.REGTYPE
                        info.size = len(payload)
                        info.mode = 0o755
                        tar.addfile(info, io.BytesIO(payload))
                    elif kind == 'dir':
                        info.type = tarfile.DIRTYPE
                        info.mode = 0o755
                        tar.addfile(info)
                    elif kind == 'sym':
                        assert isinstance(payload, str)
                        info.type = tarfile.SYMTYPE
                        info.linkname = payload
                        tar.addfile(info)
                    elif kind == 'lnk':
                        assert isinstance(payload, str)
                        info.type = tarfile.LNKTYPE
                        info.linkname = payload
                        tar.addfile(info)

        # 1. Hardlink to an inside symlink must be refused (prevents symlink escape via hardlink).
        hl_sym = self.directory / 'hl-sym.tar.gz'
        write_tar(hl_sym, [
            ('reg', 'inside.txt', b'ok'),
            ('sym', 'a/s', '../inside.txt'),
            ('lnk', 'escape', 'a/s'),
        ])
        with self.assertRaisesRegex(ReleaseError, 'hardlink to non-regular target'):
            verify.extract_archive(hl_sym, self.directory / 'out-hl-sym')

        # 2. Hardlink to an escaping symlink is refused at the symlink member itself.
        hl_esc = self.directory / 'hl-esc.tar.gz'
        write_tar(hl_esc, [
            ('sym', 'a/s', '../../outside'),
            ('lnk', 'escape', 'a/s'),
        ])
        with self.assertRaisesRegex(ReleaseError, 'escaping extraction directory'):
            verify.extract_archive(hl_esc, self.directory / 'out-hl-esc')

        # 3. Extracting a regular file over an existing leaf symlink must unlink the symlink,
        # never overwrite the symlink's target.
        overwrite = self.directory / 'leaf-sym.tar.gz'
        write_tar(overwrite, [
            ('reg', 'b', b'original-b'),
            ('sym', 'a', 'b'),
            ('reg', 'a', b'new-a'),
        ])
        out_overwrite = self.directory / 'out-overwrite'
        out_overwrite.mkdir()
        verify.extract_archive(overwrite, out_overwrite)
        self.assertFalse((out_overwrite / 'a').is_symlink())
        self.assertEqual((out_overwrite / 'a').read_bytes(), b'new-a')
        self.assertEqual((out_overwrite / 'b').read_bytes(), b'original-b')

        # 4. Symlink loops must raise ReleaseError, never an unhandled RuntimeError.
        loop_tar = self.directory / 'loop.tar.gz'
        write_tar(loop_tar, [
            ('sym', 'a', 'b'),
            ('sym', 'b', 'a'),
            ('reg', 'a/x', b'boom'),
        ])
        with self.assertRaises(ReleaseError):
            verify.extract_archive(loop_tar, self.directory / 'out-loop')

        # 5. Valid in-tree relative symlinks and regular-file hardlinks extract cleanly.
        valid_tar = self.directory / 'valid.tar.gz'
        write_tar(valid_tar, [
            ('dir', 'TerminalX.app/Contents', ''),
            ('reg', 'TerminalX.app/Contents/file.bin', b'payload'),
            ('sym', 'TerminalX.app/Contents/link.bin', 'file.bin'),
            ('lnk', 'TerminalX.app/Contents/hard.bin', 'TerminalX.app/Contents/file.bin'),
        ])
        out_valid = self.directory / 'out-valid'
        out_valid.mkdir()
        verify.extract_archive(valid_tar, out_valid)
        self.assertEqual((out_valid / 'TerminalX.app/Contents/hard.bin').read_bytes(), b'payload')
        self.assertTrue((out_valid / 'TerminalX.app/Contents/link.bin').is_symlink())

    def test_verify_never_executes_extracted_binaries_before_cryptographic_checks_pass(self):
        plist = plistlib.dumps({'CFBundleShortVersionString': VERSION, 'CFBundleIdentifier': config.BUNDLE_IDENTIFIER})
        app_files = {
            'TerminalX.app/Contents/Info.plist': plist,
            'TerminalX.app/Contents/MacOS/terminalx': b'launcher',
            'TerminalX.app/Contents/MacOS/raccoon': b'main-bin',
            'TerminalX.app/Contents/MacOS/agent-browser': b'browser',
            'TerminalX.app/Contents/Resources/local-runtime/terminalx-serve': b'serve',
            'TerminalX.app/Contents/Resources/TerminalX Computer Use Helper.app/Contents/Info.plist': b'<plist/>',
        }
        for failure_label, failing_response in [
            ('codesign', (['codesign', '--verify'], Result(1, 'code object is not signed at all'))),
            ('updater_signature', (['node'], Result(1, 'Artifact signature is invalid'))),
        ]:
            with self.subTest(failure=failure_label):
                fixture = Fixture(self.directory / failure_label)
                release = fixture.release
                make_archive(release.built_archive, app_files)
                executed_extracted: list[list[str]] = []
                entitlements = plistlib.dumps({'com.apple.security.device.audio-input': True}).decode()
                sig_payload = json.dumps({'signatureVerified': True, 'sha256': sha256(release.built_archive)})
                runner = FakeRunner([
                    *git_responses(),
                    failing_response,
                    (['file'], Result(0, 'Mach-O 64-bit executable arm64')),
                    (['python3', 'scripts/verify_packaged_icons.py'], Result(0, '{"ok": true}')),
                    (['codesign', '--verify'], Result(0, '')),
                    (['codesign', '-dv'], Result(0, f'Authority={IDENTITY}\nTeamIdentifier=ABCDE12345')),
                    (['codesign', '-d', '--entitlements'], Result(0, entitlements)),
                    (['xcrun', 'stapler', 'validate'], Result(0, 'The validate action worked!')),
                    (['spctl'], Result(0, 'accepted\nsource=Notarized Developer ID')),
                    (['node'], Result(0, sig_payload)),
                    (['hdiutil', 'verify'], Result(0, 'verified')),
                ])

                def intercept(argv, *, cwd, env, log, timeout=None):
                    if argv and ('TerminalX.app' in str(argv[0]) or '--self-test' in argv):
                        executed_extracted.append(argv)
                        return Result(0, f'{VERSION} {{"pty":"ok"}}')
                    return FakeRunner.execute(runner, argv, cwd=cwd, env=env, log=log, timeout=timeout)

                runner.execute = intercept  # type: ignore[method-assign]
                with self.assertRaises(ReleaseError):
                    verify.verify(release, runner)
                self.assertEqual(executed_extracted, [], f'extracted binaries must not run when {failure_label} fails')


class VerifyUpdaterScriptTests(TempCase):
    def test_verify_updater_verifies_ed_and_pure_signatures_with_zero_node_modules_and_rejects_tampering(self):
        script = REPO_ROOT / 'scripts/release/verify-updater.mjs'
        (self.directory / 'src-tauri').mkdir()
        artifact = self.directory / 'TerminalX.app.tar.gz'
        # Exceed verify-updater.mjs's 1 MiB CHUNK_BYTES across multiple reads so both
        # streaming ('ED') and multi-chunk buffer copying ('Ed') are exercised.
        payload = os.urandom((2 << 20) + 137) + b'terminalx-updater-payload'
        artifact.write_bytes(payload)

        # Ensure the real committed updater public key in tauri.conf.json decodes into a valid Ed25519 SPKI key.
        check_real_key = (
            "import { readFileSync } from 'node:fs';"
            "import { createPublicKey } from 'node:crypto';"
            "const cfg = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));"
            "const lines = Buffer.from(cfg.plugins.updater.pubkey, 'base64').toString('utf8').trim().split('\\n');"
            "const pub = Buffer.from(lines[1], 'base64');"
            "const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub.subarray(10)]), format: 'der', type: 'spki' });"
            "if (key.asymmetricKeyType !== 'ed25519') throw new Error('bad key type');"
        )
        subprocess.run(['node', '--input-type=module', '-e', check_real_key], cwd=REPO_ROOT, check=True)

        for alg in ('ED', 'Ed'):
            with self.subTest(algorithm=alg):
                signer = (
                    "import { generateKeyPairSync, createHash, sign } from 'node:crypto';"
                    "import { readFileSync, writeFileSync } from 'node:fs';"
                    "const [artifact, alg] = [process.argv[1], process.argv[2]];"
                    "const { publicKey, privateKey } = generateKeyPairSync('ed25519');"
                    "const spki = publicKey.export({ format: 'der', type: 'spki' });"
                    "const rawPub = spki.subarray(spki.length - 32);"
                    "const keyId = Buffer.from('0102030405060708', 'hex');"
                    "const pubBin = Buffer.concat([Buffer.from('RW'), keyId, rawPub]);"
                    "const pubText = `untrusted comment: test pubkey\\n${pubBin.toString('base64')}\\n`;"
                    "writeFileSync('src-tauri/tauri.conf.json', JSON.stringify({ plugins: { updater: { pubkey: Buffer.from(pubText).toString('base64') } } }));"
                    "const data = readFileSync(artifact);"
                    "const msg = alg === 'ED' ? createHash('blake2b512').update(data).digest() : data;"
                    "const rawSig = sign(null, msg, privateKey);"
                    "const sigBin = Buffer.concat([Buffer.from(alg), keyId, rawSig]);"
                    "const comment = 'timestamp:1700000000\\tfile:TerminalX.app.tar.gz';"
                    "const gsig = sign(null, Buffer.concat([rawSig, Buffer.from(comment)]), privateKey);"
                    "const sigText = `untrusted comment: sig\\n${sigBin.toString('base64')}\\ntrusted comment: ${comment}\\n${gsig.toString('base64')}\\n`;"
                    "writeFileSync(`${artifact}.sig`, Buffer.from(sigText).toString('base64'));"
                )
                subprocess.run(['node', '--input-type=module', '-e', signer, str(artifact), alg], cwd=self.directory, check=True)
                # Run verify-updater.mjs directly from self.directory (which has ZERO node_modules).
                ok = subprocess.run(['node', str(script), str(artifact)], cwd=self.directory, capture_output=True, text=True, check=True)
                parsed = json.loads(ok.stdout)
                self.assertTrue(parsed['signatureVerified'])
                self.assertTrue(parsed['trustedCommentVerified'])
                self.assertEqual(parsed['algorithm'], alg)
                self.assertEqual(parsed['sha256'], sha256(artifact))

                # Flip one byte in the artifact: verification must fail.
                tampered = bytearray(payload)
                tampered[-1] ^= 0xFF
                artifact.write_bytes(bytes(tampered))
                bad = subprocess.run(['node', str(script), str(artifact)], cwd=self.directory, capture_output=True, text=True)
                self.assertNotEqual(bad.returncode, 0)
                self.assertIn('Artifact signature is invalid', bad.stderr)
                artifact.write_bytes(payload)

                # Tamper with the trusted comment: global signature verification must fail.
                import base64
                sig_path = Path(f'{artifact}.sig')
                orig_sig = sig_path.read_text()
                tampered_sig = base64.b64decode(orig_sig).decode('utf8').replace('timestamp:1700000000', 'timestamp:1700000001')
                sig_path.write_text(base64.b64encode(tampered_sig.encode('utf8')).decode('ascii'))
                bad_comment = subprocess.run(['node', str(script), str(artifact)], cwd=self.directory, capture_output=True, text=True)
                self.assertNotEqual(bad_comment.returncode, 0)
                self.assertIn('Trusted comment signature is invalid', bad_comment.stderr)
                sig_path.write_text(orig_sig)


class CommandLineTests(unittest.TestCase):
    def test_dry_run_is_only_for_publish(self):
        with contextlib.redirect_stderr(io.StringIO()) as printed:
            self.assertEqual(cli.main(['build', '--dry-run']), 1)
        self.assertIn('--dry-run applies to the publish step only', printed.getvalue())

    def test_resume_is_only_for_check_or_all(self):
        with contextlib.redirect_stderr(io.StringIO()) as printed:
            self.assertEqual(cli.main(['build', '--resume']), 1)
        self.assertIn('--resume applies to the check or all step only', printed.getvalue())

    def test_skip_tests_and_skip_checks_are_mutually_exclusive(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as exited:
                cli.main(['check', '--skip-tests', '--skip-checks'])
        self.assertEqual(exited.exception.code, 2)

    def test_skip_tests_runs_only_non_test_checks_and_gates_mandatory_steps(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            release = config.Release(root=root, version='9.8.7', out=root / 'out', target_dir=root / 'target')
            release.out.mkdir(parents=True)
            commit = 'a' * 40
            write_json(release.record('release-context.json'), {
                'version': '9.8.7', 'branch': 'release/9.8.7', 'baseMainCommit': 'b' * 40, 'sourceCommit': commit,
            })
            runner = FakeRunner([
                (['git', 'branch', '--show-current'], Result(0, 'release/9.8.7')),
                (['git', 'status', '--porcelain'], Result(0, '')),
                (['git', 'rev-parse', 'HEAD'], Result(0, commit)),
                ([], Result(0, 'ok')),
            ])
            report = source.check(release, runner, env={'PATH': ''}, skip_tests=True)
            self.assertTrue(report['passed'])
            ran_names = [step['name'] for step in report['steps']]
            self.assertEqual(ran_names, ['install', 'tsc', 'mobile-tsc', 'frontend', 'clippy'])
            self.assertIn('rust-doctests', report['skippedTests'])
            self.assertEqual(set(report['skippedTests']), source.TEST_STEPS)
            # Without skip_tests=True, skipped test steps must still fail the gate.
            with self.assertRaises(ReleaseError):
                source.require_checks_passed(release, commit, skip_tests=False)
            # With skip_tests=True, non-test checks passing satisfies the gate.
            source.require_checks_passed(release, commit, skip_tests=True)
            # Forging a non-test step into skippedTests must still be rejected.
            forged = dict(report, steps=[s for s in report['steps'] if s['name'] != 'clippy'],
                          skippedTests=[*report['skippedTests'], 'clippy'])
            write_json(release.record('release-checks.json'), forged)
            with self.assertRaisesRegex(ReleaseError, 'clippy'):
                source.require_checks_passed(release, commit, skip_tests=True)

    def test_the_committed_tooling_names_no_home_directory(self):
        home = str(Path.home())
        for path in Path(__file__).resolve().parent.rglob('*'):
            if path.is_file() and path.suffix in ('.py', '.mjs', '.sh') and len(home) > len('/Users/'):
                self.assertNotIn(home, path.read_text(), path.name)


if __name__ == '__main__':
    unittest.main()
