"""Tests for the secret scanner performance optimizations and safety invariants.

    python3 -m unittest discover -s scripts/release -p 'test_*.py'
"""
from __future__ import annotations

import gzip
import io
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path, PurePath

sys.path.insert(0, str(Path(__file__).resolve().parent))

from txrelease import config, content, secrets_scan  # noqa: E402
from txrelease.config import ReleaseError  # noqa: E402
from txrelease.proc import Result, Runner  # noqa: E402

GIT = ['git', '-c', 'user.name=Release Test', '-c', 'user.email=release-test@example.invalid', '-c', 'commit.gpgsign=false',
       '-c', 'core.hooksPath=/dev/null', '-c', 'init.defaultBranch=main']

# Credential-shaped test tokens are built at run time so this public test file never embeds
# literal matches that a future release scan would flag.
GHP_TOKEN = 'ghp_' + 'A' * 36
GHO_TOKEN = 'gho_' + 'B' * 36
GH_PAT = 'github_pat_' + 'C' * 60
LIN_TOKEN = 'lin_api_' + 'D' * 30
SK_TOKEN = 'sk-' + 'E' * 32
SK_ANT_TOKEN = 'sk-ant-' + 'F' * 32
AWS_TOKEN = 'AKIA' + 'G' * 16
SLACK_TOKEN = 'xoxb' + '-1234567890-abcdef12'
PEM_HEADER = '-----BEGIN ' + 'RSA PRIVATE KEY-----'
PEM_PLAIN_HEADER = '-----BEGIN ' + 'PRIVATE KEY-----'


class TempCase(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix='tx-scan-perf-test-'))
        self.addCleanup(shutil.rmtree, self.directory, True)


class RecordingGitRunner(Runner):
    """Runs git for real while recording every command; answers non-git commands from a callback."""

    def __init__(self, handler=None):
        super().__init__()
        self.handler = handler
        self.calls: list[list[str]] = []
        self.capture_inputs: list[tuple[list[str], bytes]] = []

    def execute(self, argv, *, cwd, env, log):
        self.calls.append(argv)
        if argv[0] == 'git':
            return super().execute(argv, cwd=cwd, env=env, log=log)
        if self.handler is not None:
            return self.handler(argv)
        raise AssertionError(f'unexpected command: {argv}')

    def execute_bytes(self, argv, *, cwd, input):
        self.calls.append(argv)
        self.capture_inputs.append((argv, input))
        if argv[0] == 'git':
            return super().execute_bytes(argv, cwd=cwd, input=input)
        raise AssertionError(f'unexpected byte command: {argv}')


def make_tar_bytes(members: dict[str, bytes], *, links: dict[str, str] | None = None,
                   uname: str = '', gname: str = '', pax_headers: dict[str, str] | None = None,
                   global_pax: dict[str, str] | None = None) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:', format=tarfile.PAX_FORMAT, pax_headers=global_pax or {}) as archive:
        for name, data in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.uname = uname
            info.gname = gname
            if pax_headers:
                info.pax_headers = dict(pax_headers)
            archive.addfile(info, io.BytesIO(data))
        for name, target in (links or {}).items():
            info = tarfile.TarInfo(name)
            info.type = tarfile.SYMTYPE
            info.linkname = target
            archive.addfile(info)
    return buf.getvalue()


def make_zip_bytes(members: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name, data in members.items():
            archive.writestr(name, data)
    return buf.getvalue()


class PatternCompilationTests(unittest.TestCase):
    def test_public_pattern_keys_are_preserved_and_compiled_without_leading_word_boundaries(self):
        expected_keys = {
            'private key block',
            'GitHub token pattern',
            'Linear key pattern',
            'Anthropic or OpenAI key pattern',
            'AWS access key pattern',
            'Slack token pattern',
        }
        self.assertEqual(set(secrets_scan.PATTERNS), expected_keys)
        for name, raw in secrets_scan.PATTERNS.items():
            steps = content.compile_pattern(raw)
            self.assertTrue(steps, name)
            for regex, _ in steps:
                self.assertFalse(regex.pattern.startswith(rb'\b'), f'{name} still starts with \\b')

        # The legacy grouped GitHub alternation form also compiles into split literal-prefix steps.
        legacy_github = rb'\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{60,}'
        legacy_steps = content.compile_pattern(legacy_github)
        self.assertEqual(len(legacy_steps), 2)
        self.assertTrue(all(boundary for _, boundary in legacy_steps))

    def test_boundary_adjacent_secrets_match_exact_word_boundary_semantics(self):
        cases = [
            ('GitHub token pattern', GHP_TOKEN, True),
            ('GitHub token pattern', GHO_TOKEN, True),
            ('GitHub token pattern', GH_PAT, False),
            ('Linear key pattern', LIN_TOKEN, False),
            ('Anthropic or OpenAI key pattern', SK_TOKEN, False),
            ('Anthropic or OpenAI key pattern', SK_ANT_TOKEN, False),
            ('AWS access key pattern', AWS_TOKEN, True),
            ('Slack token pattern', SLACK_TOKEN, False),
        ]
        for expected_what, token, has_trailing_boundary in cases:
            for label, payload in [
                ('byte0', token.encode()),
                ('space', f' {token} '.encode()),
                ('quotes', f'"{token}"'.encode()),
                ('dash', f'-{token}-'.encode()),
                ('utf8-emdash', f'—{token}—'.encode('utf-8')),
            ]:
                with self.subTest(pattern=expected_what, pos=label):
                    scanner = secrets_scan.Scanner({})
                    scanner.scan('fixture', payload)
                    self.assertEqual([f['what'] for f in scanner.findings], [expected_what])

            for prefix in ('x', '9', '_'):
                with self.subTest(pattern=expected_what, bad_prefix=prefix):
                    scanner = secrets_scan.Scanner({})
                    scanner.scan('fixture', f'{prefix}{token}'.encode())
                    self.assertEqual(scanner.findings, [])

            if has_trailing_boundary:
                for suffix in ('Z', '0', '_'):
                    with self.subTest(pattern=expected_what, bad_suffix=suffix):
                        scanner = secrets_scan.Scanner({})
                        scanner.scan('fixture', f'{token}{suffix}'.encode())
                        self.assertEqual(scanner.findings, [])

        scanner = secrets_scan.Scanner({})
        scanner.scan('fixture', f'prefix{PEM_HEADER}suffix'.encode())
        self.assertEqual([f['what'] for f in scanner.findings], ['private key block'])

    def test_rejected_leading_boundary_span_does_not_shadow_later_valid_token(self):
        # '-' is allowed inside the Anthropic/OpenAI and Slack bodies, so a rejected span starting
        # after an ASCII word byte must step by 1 byte rather than skipping to m.end().
        sk_payload = f'x{SK_TOKEN}-{SK_ANT_TOKEN}'.encode()
        slack_payload = f'a{SLACK_TOKEN}-{SLACK_TOKEN}'.encode()

        for expected_what, raw_pattern, payload, expected_match in [
            ('Anthropic or OpenAI key pattern', secrets_scan.PATTERNS['Anthropic or OpenAI key pattern'],
             sk_payload, SK_ANT_TOKEN.encode()),
            ('Slack token pattern', secrets_scan.PATTERNS['Slack token pattern'],
             slack_payload, SLACK_TOKEN.encode()),
        ]:
            compiled = content.compile_pattern(raw_pattern)
            actual = content._iter_pattern_matches(compiled, payload)
            reference = {m.group(0) for m in re.finditer(raw_pattern, payload)}
            self.assertEqual(actual, reference, expected_what)
            self.assertEqual(actual, {expected_match}, expected_what)

    def test_compiled_patterns_match_reference_finditer_on_tricky_buffers(self):
        corpus = b'\n'.join([
            f'{GHP_TOKEN} x{GHP_TOKEN} {GHP_TOKEN}Z {GH_PAT} _{GH_PAT}'.encode(),
            f'a{SK_TOKEN}-{SK_TOKEN} {SK_ANT_TOKEN} 9{SK_ANT_TOKEN}'.encode(),
            f'{AWS_TOKEN} Q{AWS_TOKEN} {AWS_TOKEN}9 "{AWS_TOKEN}"'.encode(),
            f'1{LIN_TOKEN} ={LIN_TOKEN}; {LIN_TOKEN}'.encode(),
            f'x{SLACK_TOKEN}-{SLACK_TOKEN} xoxb-not-a-token {SLACK_TOKEN}'.encode(),
            f'{PEM_HEADER} {PEM_PLAIN_HEADER}'.encode(),
        ])
        for name, raw in secrets_scan.PATTERNS.items():
            actual = content._iter_pattern_matches(content.compile_pattern(raw), corpus)
            expected = {m.group(0) for m in re.finditer(raw, corpus)}
            self.assertEqual(actual, expected, name)

    def test_custom_caller_patterns_keep_exact_regex_semantics(self):
        custom = {
            'boundary custom': rb'\bmy_tok_[0-9]{8}',
            'overlapping alt': rb'foo|foobar',
            'case insensitive': rb'(?i)\bcustom_key_[0-9]{4}',
            'class with pipe': rb'[]|a]+_tok',
            'optional first byte': rb'\ba?opt_[0-9]{4}',
            'optional leading group': rb'\b(?:foo|bar)?baz',
            'repeated leading group': rb'\b(?:ghp|gho)+_test',
            'zero-or-more leading group': rb'\b(?:ghp|gho)*_ztest',
            'counted leading group': rb'\b(?:ghp|gho){2}_ctest',
        }
        sample = (
            b'xmy_tok_12345678 my_tok_87654321 foobar CUSTOM_KEY_1234 ]|_tok opt_9999 xopt_8888 '
            b'baz foobaz barbaz fobaz xbaz '
            b'ghpgho_test ghp_test ghppp_test _ztest ghoghp_ztest ghpg_ztest '
            b'ghpgho_ctest ghp_ctest ghppp_ctest'
        )
        inspector = content.Inspector({}, custom)
        inspector.inspect('custom', sample)
        got = {(h.what, h.match) for h in inspector.hits}
        expected = set()
        for what, raw in custom.items():
            for match in re.finditer(raw, sample):
                expected.add((what, match.group(0)))
        self.assertEqual(got, expected)
        self.assertIn(('optional leading group', b'baz'), got)
        self.assertNotIn(('optional leading group', b'fobaz'), got)
        self.assertIn(('repeated leading group', b'ghpgho_test'), got)
        self.assertNotIn(('repeated leading group', b'ghppp_test'), got)

    def test_mutating_scanner_patterns_or_needles_invalidates_caches(self):
        payload = (b'clean line without tokens\n' * 3000) + b'custom_secret_marker_123456\n'
        scanner = secrets_scan.Scanner({})
        scanner.scan('first', payload)
        self.assertEqual(scanner.findings, [])

        scanner.patterns['custom marker'] = rb'\bcustom_secret_marker_[0-9]{6}'
        scanner.scan('second', payload)
        self.assertEqual(scanner.findings, [{'where': 'second', 'what': 'custom marker'}])


class EntropyGuardTests(unittest.TestCase):
    def test_plain_ascii_and_utf8_punctuation_files_skip_counter_via_shannon_guard(self):
        ascii_max = bytes(range(128)) * 1000  # 128 KiB, exact entropy 7.0 bits/byte
        utf8_text = (
            'TerminalX runs coding agents side by side — each session works in its own git worktree, '
            'keeping builds fast, clean, and reliable.\n' * 1200
        ).encode('utf-8')
        high_bytes_only = bytes(range(128, 256)) * 1000  # 100% non-ASCII, exact entropy 7.0 bits/byte
        self.assertGreater(len(utf8_text), 100_000)

        calls = 0
        original_entropy = content.entropy

        def spy_entropy(data: bytes) -> float:
            nonlocal calls
            calls += 1
            return original_entropy(data)

        content.entropy = spy_entropy
        self.addCleanup(setattr, content, 'entropy', original_entropy)

        for label, payload in [('ascii-7.0', ascii_max), ('utf8-prose', utf8_text), ('non-ascii-7.0', high_bytes_only)]:
            with self.subTest(case=label):
                inspector = content.Inspector({}, dict(secrets_scan.PATTERNS))
                inspector.inspect(label, payload)
                self.assertEqual(inspector.hits, [])
        self.assertEqual(calls, 0, 'Shannon grouping guard should skip Counter on files bounded <= 7.5')

    def test_shannon_guard_has_zero_false_negatives_at_the_mathematical_boundary(self):
        # Uniform distribution over 128 ASCII values (88% of bytes) and 128 non-ASCII values (12%
        # of bytes) has exact entropy 7.0 + H_2(0.12) = 7.5293 > 7.5 and MUST be flagged.
        ascii_block = bytes(range(128))
        high_block = bytes(range(128, 256))
        just_above = (ascii_block * 88) + (high_block * 12)
        self.assertGreater(content.entropy(just_above), content.OPAQUE_ENTROPY)
        self.assertTrue(content._exceeds_opaque_entropy(just_above))

        # 89% ASCII / 11% non-ASCII has exact entropy 7.0 + H_2(0.11) = 7.49996 < 7.5.
        just_below = (ascii_block * 89) + (high_block * 11)
        self.assertLess(content.entropy(just_below), content.OPAQUE_ENTROPY)
        self.assertFalse(content._exceeds_opaque_entropy(just_below))

    def test_large_opaque_random_payload_is_caught(self):
        data = os.urandom(2 << 20)
        scanner = secrets_scan.Scanner({})
        scanner.scan('opaque.bin', data)
        self.assertEqual(len(scanner.findings), 1)
        self.assertIn('compressed or encrypted data', scanner.findings[0]['what'])

    def test_lowering_opaque_entropy_threshold_below_seven_still_catches_ascii_payloads(self):
        ascii_max = bytes(range(128)) * 64
        original = content.OPAQUE_ENTROPY
        content.OPAQUE_ENTROPY = 6.5
        self.addCleanup(setattr, content, 'OPAQUE_ENTROPY', original)
        self.assertTrue(content._exceeds_opaque_entropy(ascii_max))


class ScanCommitsOptimizationTests(TempCase):
    def setUp(self):
        super().setUp()
        self.root = self.directory / 'repo'
        self.root.mkdir()
        self.git('init', '-q')
        self.commit({'README.md': b'hello\n', 'existing.md': f'published: {AWS_TOKEN}\n'.encode()}, 'Initial main')
        self.base = self.git('rev-parse', 'HEAD')

    def git(self, *args: str) -> str:
        return subprocess.run([*GIT, *args], cwd=self.root, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, files: dict[str, bytes], message: str) -> str:
        for name, data in files.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        self.git('add', '-A')
        self.git('commit', '-q', '-m', message)
        return self.git('rev-parse', 'HEAD')

    def test_clean_commits_filter_out_trees_and_skip_all_base_lookups(self):
        self.commit({'src/a.txt': b'clean a\n', 'src/b.txt': b'clean b\n'}, 'Add clean files')
        self.commit({'src/a.txt': b'clean a v2\n'}, 'Edit clean file')

        runner = RecordingGitRunner()
        scanner = secrets_scan.Scanner({'local secret': b'tx-local-secret-value'})
        secrets_scan.scan_commits(scanner, runner, self.root, self.base, PurePath('/Users/example-person'))

        self.assertEqual(scanner.findings, [])
        batch_checks = [c for c in runner.calls if c[:2] == ['git', 'cat-file'] and any(a.startswith('--batch-check') for a in c)]
        self.assertEqual(len(batch_checks), 1)
        batch_inputs = [inp for argv, inp in runner.capture_inputs if argv[:3] == ['git', 'cat-file', '--batch']]
        self.assertEqual(len(batch_inputs), 1, 'all 3 small blobs fit in one cat-file --batch call with zero base:<path> calls')
        self.assertNotIn(self.base.encode() + b':', batch_inputs[0])
        # Exactly 3 blob SHAs were fetched (commits and trees were excluded).
        self.assertEqual(len(batch_inputs[0].splitlines()), 3)

    def test_lazy_published_lookup_is_memoized_across_multiple_commits_to_the_same_path(self):
        self.commit({'existing.md': f'published: {AWS_TOKEN}\nedit 1\n'.encode()}, 'Edit 1')
        self.commit({'existing.md': f'published: {AWS_TOKEN}\nedit 2\n'.encode()}, 'Edit 2')
        self.commit({'existing.md': f'published: {AWS_TOKEN}\nedit 3\n'.encode()}, 'Edit 3')

        runner = RecordingGitRunner()
        scanner = secrets_scan.Scanner({})
        secrets_scan.scan_commits(scanner, runner, self.root, self.base, PurePath('/Users/example-person'))

        self.assertEqual(scanner.findings, [])
        base_fetches = [inp for argv, inp in runner.capture_inputs
                        if argv[:3] == ['git', 'cat-file', '--batch'] and (self.base.encode() + b':') in inp]
        self.assertEqual(len(base_fetches), 1, 'base:existing.md should be fetched once and memoized across commits')

    def test_chunked_blob_reading_preserves_counts_and_findings(self):
        self.commit({
            'f1.txt': b'clean 1\n',
            'f2.txt': b'clean 2\n',
            'f3.txt': f'new leak {LIN_TOKEN}\n'.encode(),
            'f4.txt': b'clean 4\n',
            'f5.txt': b'clean 5\n',
        }, 'Add five files')

        original_count = secrets_scan._CAT_FILE_BATCH_COUNT
        secrets_scan._CAT_FILE_BATCH_COUNT = 2
        self.addCleanup(setattr, secrets_scan, '_CAT_FILE_BATCH_COUNT', original_count)

        runner = RecordingGitRunner()
        scanner = secrets_scan.Scanner({})
        secrets_scan.scan_commits(scanner, runner, self.root, self.base, PurePath('/Users/example-person'))

        self.assertEqual(len(scanner.findings), 1)
        self.assertEqual(scanner.findings[0]['what'], 'Linear key pattern')
        self.assertEqual(scanner.files, 7)  # listing + 5 blobs + messages
        blob_batches = [inp for argv, inp in runner.capture_inputs
                        if argv[:3] == ['git', 'cat-file', '--batch'] and (self.base.encode() + b':') not in inp]
        self.assertEqual(len(blob_batches), 3, '5 blobs at batch size 2 should execute 3 bounded batches')


class StreamingArchiveTests(unittest.TestCase):
    def test_streaming_tar_gz_catches_member_link_metadata_trailing_and_concatenated_secrets(self):
        tar1 = make_tar_bytes(
            {
                'app/config.json': f'{{"k": "{AWS_TOKEN}"}}'.encode(),
                f'app/{LIN_TOKEN}.txt': b'plain body',
            },
            links={'app/link': f'/tmp/{SLACK_TOKEN}'},
            pax_headers={'comment': GHP_TOKEN},
            global_pax={'global_note': SK_TOKEN},
        )
        # Append trailing secret bytes after tar EOF blocks inside member 0, plus a second gzip member.
        trailing = b'\x00' * 1024 + f'trailing {PEM_HEADER}'.encode()
        stream = gzip.compress(tar1 + trailing) + gzip.compress(f'member2 {GH_PAT}'.encode())

        scanner = secrets_scan.Scanner({})
        scanner.scan('archive.tar.gz', stream)
        self.assertIn({'where': 'archive.tar.gz!gunzip!app/config.json', 'what': 'AWS access key pattern'}, scanner.findings)
        self.assertIn({'where': 'archive.tar.gz!gunzip!app/link (link)', 'what': 'Slack token pattern'}, scanner.findings)
        self.assertIn({'where': 'archive.tar.gz!gunzip', 'what': 'Linear key pattern'}, scanner.findings)
        self.assertIn({'where': 'archive.tar.gz!gunzip', 'what': 'GitHub token pattern'}, scanner.findings)
        self.assertIn({'where': 'archive.tar.gz!gunzip', 'what': 'Anthropic or OpenAI key pattern'}, scanner.findings)
        self.assertIn({'where': 'archive.tar.gz!gunzip', 'what': 'private key block'}, scanner.findings)
        self.assertIn({'where': 'archive.tar.gz!gunzip#1', 'what': 'GitHub token pattern'}, scanner.findings)

    def test_tar_gz_expansion_budget_is_not_double_counted(self):
        # 80 KiB payload in tar.gz sits comfortably under a 120 KiB MAX_EXPANDED budget once gzip
        # and tar no longer charge the same bytes twice (previously 80 + 80 = 160 KiB failed).
        small_tar_gz = gzip.compress(make_tar_bytes({'a.txt': b'A' * (80 << 10)}))
        large_tar_gz = gzip.compress(make_tar_bytes({'b.txt': b'B' * (200 << 10)}))

        original = content.MAX_EXPANDED
        content.MAX_EXPANDED = 120 << 10
        self.addCleanup(setattr, content, 'MAX_EXPANDED', original)

        ok_scanner = secrets_scan.Scanner({})
        ok_scanner.scan('ok.tar.gz', small_tar_gz)
        self.assertEqual(ok_scanner.findings, [])

        boom_scanner = secrets_scan.Scanner({})
        boom_scanner.scan('boom.tar.gz', large_tar_gz)
        self.assertTrue(any('expands past' in f['what'] for f in boom_scanner.findings), boom_scanner.findings)

    def test_truncated_tar_gz_and_corrupt_tar_inside_gzip_both_fail(self):
        raw_tar = make_tar_bytes({'a.txt': os.urandom(32 << 10)})
        valid_tar_gz = gzip.compress(raw_tar)
        truncated_gz = valid_tar_gz[:len(valid_tar_gz) // 2]
        corrupt_tar_inside_valid_gz = gzip.compress(raw_tar[:700])  # valid gzip, truncated tar payload

        sc1 = secrets_scan.Scanner({})
        sc1.scan('cut.tar.gz', truncated_gz)
        self.assertTrue(any(f['where'] == 'cut.tar.gz' and f['what'].startswith('unreadable gzip stream')
                            for f in sc1.findings), sc1.findings)

        sc2 = secrets_scan.Scanner({})
        sc2.scan('badtar.tar.gz', corrupt_tar_inside_valid_gz)
        self.assertTrue(any(f['where'] == 'badtar.tar.gz!gunzip' and f['what'].startswith('unreadable tar archive')
                            for f in sc2.findings), sc2.findings)


class CleanDigestDedupTests(TempCase):
    def test_identical_large_files_deduplicate_while_a_one_bit_tamper_is_always_caught(self):
        clean_blob = (b'clean application payload line 0123456789\n' * 3000)  # ~120 KiB >= 64 KiB
        tampered = bytearray(clean_blob)
        # Flip one bit in a byte to prove SHA-256 misses on any 1-bit change, and embed a secret.
        tampered[100] ^= 0x01
        token_bytes = b' ' + AWS_TOKEN.encode() + b' '
        tampered[50000:50000 + len(token_bytes)] = token_bytes
        tampered_blob = bytes(tampered)

        # Order 1: clean tar.gz first, tampered DMG copy second.
        scanner = secrets_scan.Scanner({})
        scanner.scan('asset TerminalX.app.tar.gz (archive)', gzip.compress(make_tar_bytes({'app/bundle.js': clean_blob})))
        self.assertEqual(scanner.findings, [])
        self.assertTrue(scanner._clean_digests, 'clean >= 64 KiB tar member should be recorded')

        # Identical copy reuses the clean cache without false positives.
        bytes_before = scanner.bytes
        scanner.scan('dmg copy clean', clean_blob)
        self.assertEqual(scanner.findings, [])
        self.assertEqual(scanner.bytes - bytes_before, len(clean_blob))

        # 1-bit tampered copy MUST miss the cache and catch the secret.
        scanner.scan('dmg copy tampered', tampered_blob)
        self.assertEqual(scanner.findings, [{'where': 'dmg copy tampered', 'what': 'AWS access key pattern'}])

    def test_dedup_never_skips_when_extra_needles_or_open_containers_or_findings_differ(self):
        home_payload = (b'readme line\n' * 6000) + b'/Users/example-person/secret-dir\n'
        scanner = secrets_scan.Scanner({})
        # Without home needles, payload is clean and cached under extra=().
        scanner.scan('asset-no-home', home_payload)
        self.assertEqual(scanner.findings, [])
        # With home needles, cache key differs so the home path MUST still be caught.
        scanner.scan('commit-with-home', home_payload, extra={'home directory path': (b'/Users/example-person',)})
        self.assertEqual(scanner.findings, [{'where': 'commit-with-home', 'what': 'home directory path'}])

        # A >= 64 KiB zip whose compressed bytes look clean with open_containers=False must still be
        # opened and fail when scanned with open_containers=True.
        hidden_zip = make_zip_bytes({'secret.txt': (b'padding ' * 20000) + AWS_TOKEN.encode()})
        # Ensure zip itself is >= 64 KiB using incompressible-ish non-secret padding.
        big_zip = make_zip_bytes({'pad.txt': os.urandom(70 << 10), 'secret.txt': AWS_TOKEN.encode()})
        self.assertGreaterEqual(len(big_zip), content.DEDUP_MIN_BYTES)
        zscanner = secrets_scan.Scanner({})
        zscanner.scan('raw-zip-closed', big_zip, open_containers=False)
        self.assertEqual(zscanner.findings, [])
        zscanner.scan('raw-zip-opened', big_zip, open_containers=True)
        self.assertTrue(any(f['what'] == 'AWS access key pattern' for f in zscanner.findings), zscanner.findings)
        del hidden_zip

        # A file whose pattern hit was suppressed by ``published`` must NOT be cached as clean.
        pub_payload = (b'doc line\n' * 8000) + AWS_TOKEN.encode()
        pscanner = secrets_scan.Scanner({})
        pscanner.scan('existing-file', pub_payload, published=pub_payload)
        self.assertEqual(pscanner.findings, [])
        pscanner.scan('new-file-same-bytes', pub_payload)
        self.assertEqual(pscanner.findings, [{'where': 'new-file-same-bytes', 'what': 'AWS access key pattern'}])

    def test_cached_clean_container_still_enforces_depth_and_budget_limits(self):
        # Build a clean >= 64 KiB zip containing 200 KiB of compressible text.
        big_clean_zip = make_zip_bytes({'pad.bin': bytes(range(128)) * 520, 'text.txt': b'hello world\n' * 18000})
        # Make sure the compressed zip itself is >= 64 KiB by adding a 66 KiB JPEG (allowed opaque).
        big_clean_zip = make_zip_bytes({
            'photo.jpg': b'\xff\xd8\xff\xe0' + os.urandom(66 << 10),
            'text.txt': b'hello world\n' * 18000,
        })
        self.assertGreaterEqual(len(big_clean_zip), content.DEDUP_MIN_BYTES)

        scanner = secrets_scan.Scanner({})
        scanner.scan('top.zip', big_clean_zip)
        self.assertEqual(scanner.findings, [])

        # Nesting the exact same clean zip 8 levels deep must still fail the depth limit.
        nested = big_clean_zip
        for _ in range(content.MAX_DEPTH):
            nested = gzip.compress(nested)
        scanner.scan('deep.zip', nested)
        self.assertTrue(any('nested more than' in f['what'] for f in scanner.findings), scanner.findings)

        # Scanning the cached clean zip under a tighter MAX_EXPANDED budget must still fail.
        original = content.MAX_EXPANDED
        content.MAX_EXPANDED = 100 << 10
        self.addCleanup(setattr, content, 'MAX_EXPANDED', original)
        budget_scanner = secrets_scan.Scanner({})
        budget_scanner._clean_digests.update(scanner._clean_digests)
        budget_scanner.scan('over-budget.zip', big_clean_zip)
        self.assertTrue(any('expands past' in f['what'] for f in budget_scanner.findings), budget_scanner.findings)


class DmgMountSafetyTests(TempCase):
    def setUp(self):
        super().setUp()
        self.release = config.Release(root=self.directory, version='9.8.7', out=self.directory / 'out',
                                      target_dir=self.directory / 'target')
        self.release.out.mkdir(parents=True)
        self.assets = self.directory / 'assets'
        self.assets.mkdir()
        (self.assets / 'TerminalX_9.8.7_aarch64.dmg').write_bytes(b'dmg-fixture-bytes')

    def test_scan_assets_uses_unique_temp_mountpoint_with_noverify_and_retries_busy_detach(self):
        original_delays = secrets_scan._DETACH_RETRY_DELAYS
        secrets_scan._DETACH_RETRY_DELAYS = (0.0, 0.0)
        self.addCleanup(setattr, secrets_scan, '_DETACH_RETRY_DELAYS', original_delays)

        # Case 1: busy once, succeeds on second gentle detach without -force.
        attach_calls: list[list[str]] = []
        detach_calls: list[list[str]] = []

        def handle_busy_once(argv: list[str]) -> Result:
            if argv[:2] == ['hdiutil', 'attach']:
                attach_calls.append(argv)
                mount = Path(argv[argv.index('-mountpoint') + 1])
                (mount / 'app.txt').write_bytes(b'clean')
                return Result(0, '')
            if argv[:2] == ['hdiutil', 'detach']:
                detach_calls.append(argv)
                if len(detach_calls) == 1:
                    return Result(16, 'hdiutil: detach failed - Resource busy')
                return Result(0, '')
            raise AssertionError(f'unexpected: {argv}')

        scanner = secrets_scan.Scanner({})
        secrets_scan.scan_assets(scanner, RecordingGitRunner(handle_busy_once), self.release, self.assets)
        self.assertEqual(scanner.findings, [])
        self.assertEqual(len(attach_calls), 1)
        self.assertIn('-noverify', attach_calls[0])
        mount_used = Path(attach_calls[0][attach_calls[0].index('-mountpoint') + 1])
        self.assertTrue(mount_used.name.startswith('tx-scan-dmg-'))
        self.assertFalse(mount_used.exists(), 'temporary mount directory should be removed after detach')
        self.assertFalse(self.release.record('scan-mounted').exists())
        self.assertEqual(len(detach_calls), 2)
        self.assertNotIn('-force', detach_calls[-1])

        # Case 2: busy on every gentle attempt, falls back to -force and succeeds.
        force_calls: list[list[str]] = []

        def handle_always_busy_until_force(argv: list[str]) -> Result:
            if argv[:2] == ['hdiutil', 'attach']:
                return Result(0, '')
            if argv[:2] == ['hdiutil', 'detach']:
                force_calls.append(argv)
                if '-force' in argv:
                    return Result(0, '')
                return Result(16, 'hdiutil: detach failed - Resource busy')
            raise AssertionError(f'unexpected: {argv}')

        secrets_scan.scan_assets(secrets_scan.Scanner({}), RecordingGitRunner(handle_always_busy_until_force),
                                 self.release, self.assets)
        self.assertEqual(len(force_calls), 4)  # initial + 2 retries + 1 force
        self.assertIn('-force', force_calls[-1])

        # Case 3: if even -force fails, ReleaseError is raised.
        def handle_force_failure(argv: list[str]) -> Result:
            if argv[:2] == ['hdiutil', 'attach']:
                return Result(0, '')
            return Result(16, 'hdiutil: detach failed')

        with self.assertRaises(ReleaseError):
            secrets_scan.scan_assets(secrets_scan.Scanner({}), RecordingGitRunner(handle_force_failure),
                                     self.release, self.assets)


if __name__ == '__main__':
    unittest.main()
