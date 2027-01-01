"""Tests for scripts/release/desktop-feed.py, the Windows and Linux update feeds.

    python3 -m unittest discover -s scripts/release -p 'test_*.py'
"""
from __future__ import annotations

import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_SPEC = importlib.util.spec_from_file_location('desktop_feed', Path(__file__).resolve().parent / 'desktop-feed.py')
feed = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(feed)

VERSION = '9.8.7'
REPO = 'example/terminalx'
WHEN = '2026-11-26T10:00:00Z'
WINDOWS = f'TerminalX_{VERSION}_x64-setup.exe'
LINUX = [f'TerminalX_{VERSION}_amd64.AppImage', f'TerminalX_{VERSION}_amd64.deb', f'TerminalX-{VERSION}-1.x86_64.rpm']


class DesktopFeed(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def add(self, *names: str, signed: bool = True):
        for name in names:
            (self.dir / name).write_bytes(name.encode())
            if signed:
                (self.dir / f'{name}.sig').write_text(f'sig of {name}\n')

    def test_windows_and_linux_feeds_list_each_installer_under_its_keys(self):
        self.add(WINDOWS, *LINUX)
        uploads = feed.write(self.dir, REPO, VERSION, pub_date=WHEN)
        windows = json.loads((self.dir / 'latest-windows.json').read_text())
        self.assertEqual(windows['version'], VERSION)
        self.assertEqual(windows['notes'], f'TerminalX {VERSION}')
        self.assertEqual(windows['pub_date'], WHEN)
        self.assertEqual(sorted(windows['platforms']), ['windows-x86_64', 'windows-x86_64-nsis'])
        nsis = windows['platforms']['windows-x86_64-nsis']
        self.assertEqual(nsis, {'signature': f'sig of {WINDOWS}', 'url': f'https://github.com/{REPO}/releases/download/v{VERSION}/{WINDOWS}'})
        linux = json.loads((self.dir / 'latest-linux.json').read_text())
        self.assertEqual(sorted(linux['platforms']), ['linux-x86_64', 'linux-x86_64-appimage', 'linux-x86_64-deb', 'linux-x86_64-rpm'])
        # An install the updater cannot tell gets the AppImage.
        self.assertEqual(linux['platforms']['linux-x86_64'], linux['platforms']['linux-x86_64-appimage'])
        self.assertTrue(linux['platforms']['linux-x86_64-rpm']['url'].endswith(f'/v{VERSION}/{LINUX[2]}'))
        # Feeds last, after everything they name.
        self.assertEqual(sorted(uploads[-2:]), ['latest-linux.json', 'latest-windows.json'])
        self.assertIn('TerminalX-latest-x64-setup.exe', uploads)
        self.assertEqual((self.dir / 'TerminalX-latest-x64-setup.exe').read_bytes(), (self.dir / WINDOWS).read_bytes())

    def test_the_checksums_cover_every_upload_but_themselves(self):
        self.add(WINDOWS)
        uploads = feed.write(self.dir, REPO, VERSION, pub_date=WHEN)
        listed = [line.split('  ', 1)[1] for line in (self.dir / feed.CHECKSUMS).read_text().splitlines()]
        self.assertEqual(sorted(listed), sorted(name for name in uploads if name != feed.CHECKSUMS))
        self.assertFalse((self.dir / 'latest-linux.json').exists(), 'a Windows-only folder writes no Linux feed')

    def test_an_installer_without_its_signature_is_refused(self):
        self.add(WINDOWS, signed=False)
        with self.assertRaisesRegex(feed.FeedError, 'no updater signature'):
            feed.write(self.dir, REPO, VERSION)
        self.assertFalse((self.dir / 'latest-windows.json').exists())

    def test_a_system_with_only_some_of_its_installers_is_refused(self):
        self.add(LINUX[0], LINUX[1])
        with self.assertRaisesRegex(feed.FeedError, 'no rpm installer'):
            feed.write(self.dir, REPO, VERSION)

    def test_two_installers_of_one_kind_are_refused(self):
        self.add(WINDOWS, f'TerminalX_1.0.0_x64-setup.exe')
        with self.assertRaisesRegex(feed.FeedError, 'more than one nsis'):
            feed.write(self.dir, REPO, VERSION)

    def test_a_folder_without_installers_is_an_error_from_the_command_line(self):
        self.assertEqual(feed.main(['--version', VERSION, '--repo', REPO, '--dir', str(self.dir)]), 1)

    def test_names_with_spaces_are_quoted_in_urls(self):
        self.assertEqual(feed.release_url(REPO, VERSION, 'Terminal X_x64-setup.exe'), f'https://github.com/{REPO}/releases/download/v{VERSION}/Terminal%20X_x64-setup.exe')

    def test_no_copies_and_materialize_copies_match_default_write_byte_for_byte(self):
        default_dir = self.dir / 'default'
        deferred_dir = self.dir / 'deferred'
        default_dir.mkdir()
        deferred_dir.mkdir()
        for folder in (default_dir, deferred_dir):
            for name in (WINDOWS, *LINUX):
                (folder / name).write_bytes(f'payload-bytes-for-{name}'.encode() * 64)
                (folder / f'{name}.sig').write_text(f'sig of {name}\n')

        default_uploads = feed.write(default_dir, REPO, VERSION, pub_date=WHEN)
        deferred_uploads = feed.write(deferred_dir, REPO, VERSION, pub_date=WHEN, copy_latest=False)
        self.assertEqual(deferred_uploads, default_uploads)

        # --no-copies writes identical feeds and SHA256SUMS-desktop without duplicating installers on disk.
        for alias in (kind[3] for kind in feed.KINDS.values()):
            self.assertFalse((deferred_dir / alias).exists(), f'{alias} should not be copied when copy_latest=False')
        for meta in ('latest-windows.json', 'latest-linux.json', feed.CHECKSUMS):
            self.assertEqual((deferred_dir / meta).read_bytes(), (default_dir / meta).read_bytes(), meta)

        # --materialize-copies creates hardlinked aliases matching the default output byte for byte.
        self.assertEqual(feed.main(['--materialize-copies', '--dir', str(deferred_dir)]), 0)
        self.assertEqual(sorted(p.name for p in deferred_dir.iterdir()), sorted(p.name for p in default_dir.iterdir()))
        for name in (p.name for p in default_dir.iterdir()):
            self.assertEqual((deferred_dir / name).read_bytes(), (default_dir / name).read_bytes(), name)
        # Hardlinks share the same inode as the versioned installer.
        self.assertEqual(
            os.stat(deferred_dir / 'TerminalX-latest-x64-setup.exe').st_ino,
            os.stat(deferred_dir / WINDOWS).st_ino,
        )

    def test_materialize_copies_falls_back_to_copy_when_hardlinks_fail(self):
        self.add(WINDOWS)
        with mock.patch.object(feed.os, 'link', side_effect=OSError('cross-device link')):
            created = feed.materialize_copies(self.dir)
        self.assertEqual(created, ['TerminalX-latest-x64-setup.exe'])
        self.assertEqual((self.dir / 'TerminalX-latest-x64-setup.exe').read_bytes(), (self.dir / WINDOWS).read_bytes())

    def test_materialize_copies_rejects_empty_or_incomplete_directories(self):
        self.assertEqual(feed.main(['--materialize-copies', '--dir', str(self.dir)]), 1)
        self.add(LINUX[0], LINUX[1])
        with self.assertRaisesRegex(feed.FeedError, 'no rpm installer'):
            feed.materialize_copies(self.dir)

    def test_cli_no_copies_writes_feeds_without_latest_aliases(self):
        self.add(WINDOWS)
        self.assertEqual(feed.main(['--version', VERSION, '--repo', REPO, '--dir', str(self.dir), '--no-copies']), 0)
        self.assertTrue((self.dir / 'latest-windows.json').is_file())
        self.assertTrue((self.dir / feed.CHECKSUMS).is_file())
        self.assertFalse((self.dir / 'TerminalX-latest-x64-setup.exe').exists())


if __name__ == '__main__':
    unittest.main()
