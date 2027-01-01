from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

SOURCE = Path(__file__).with_name("sign-runtime.py")
spec = importlib.util.spec_from_file_location("sign_runtime", SOURCE)
sign_runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sign_runtime)


def make_release_files(directory: Path, version: str = "0.2.50") -> dict[str, bytes]:
    """Create valid runtime release assets and SHA256SUMS on disk and return their bytes."""
    files: dict[str, bytes] = {}
    for name in sign_runtime.ASSETS:
        if name == "terminalx-serve.json":
            data = json.dumps({"version": version, "protocol": 4}).encode() + b"\n"
        else:
            data = f"binary-payload-{name}-{version}\n".encode() * 64
        files[name] = data
        (directory / name).write_bytes(data)
    lines = [f"{hashlib.sha256(files[name]).hexdigest()}  {name}" for name in sign_runtime.ASSETS]
    sums = ("\n".join(lines) + "\n").encode()
    files["SHA256SUMS"] = sums
    (directory / "SHA256SUMS").write_bytes(sums)
    return files


def make_keypair(directory: Path) -> tuple[Path, Path]:
    key = directory / "signing_key"
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
    pub = key.with_suffix(".pub").read_text().split()
    signers = directory / "allowed_signers"
    signers.write_text(f'{sign_runtime.PRINCIPAL} namespaces="{sign_runtime.NAMESPACE}" {pub[0]} {pub[1]}\n')
    return key, signers


def release_payload(tag: str, *, prerelease: bool = True, draft: bool = False, signed: bool = False) -> dict:
    asset_names = [*sign_runtime.ASSETS, "SHA256SUMS"]
    if signed:
        asset_names.append("SHA256SUMS.sig")
    return {
        "tag_name": tag,
        "prerelease": prerelease,
        "draft": draft,
        "assets": [{"name": name} for name in asset_names],
    }


class FakeGitHub:
    """In-memory fake for `gh` subprocess invocations used by sign-runtime.py."""

    def __init__(self, releases_by_tag: dict[str, dict], files_by_tag: dict[str, dict[str, bytes]], pages: list[list[dict]] | None = None):
        self.releases_by_tag = releases_by_tag
        self.files_by_tag = files_by_tag
        self.pages = pages or [list(releases_by_tag.values())]
        self.calls: list[list[str]] = []
        self.downloaded_patterns: list[tuple[str, ...]] = []
        self.uploaded_sig: dict[str, bytes] = {}
        self.download_failures: list[Exception | subprocess.CompletedProcess] = []
        self.upload_failures: list[Exception | subprocess.CompletedProcess] = []
        self.verify_responses: list[bytes | subprocess.CompletedProcess] = []

    def __call__(self, cmd, *, capture_output=False, text=False, timeout=None, **kwargs):
        if cmd[0] != "gh":
            return real_subprocess_run(cmd, capture_output=capture_output, text=text, timeout=timeout, **kwargs)
        args = list(cmd[1:])
        self.calls.append(args)
        if args[0] == "api":
            endpoint = args[-1]
            if "/releases/tags/" in endpoint:
                tag = endpoint.rsplit("/releases/tags/", 1)[1]
                if tag not in self.releases_by_tag:
                    return subprocess.CompletedProcess(cmd, 1, "", "gh: Not Found (HTTP 404)")
                return subprocess.CompletedProcess(cmd, 0, json.dumps(self.releases_by_tag[tag]), "")
            if "/releases?per_page=100&page=" in endpoint:
                page_num = int(endpoint.rsplit("page=", 1)[1])
                page = self.pages[page_num - 1] if 1 <= page_num <= len(self.pages) else []
                return subprocess.CompletedProcess(cmd, 0, json.dumps(page), "")
            return subprocess.CompletedProcess(cmd, 1, "", f"unexpected api endpoint: {endpoint}")

        if args[:2] == ["release", "download"]:
            tag = args[2]
            out_dir = Path(args[args.index("--dir") + 1])
            patterns = tuple(args[i + 1] for i, token in enumerate(args) if token == "--pattern")
            self.downloaded_patterns.append(patterns)
            if patterns == ("SHA256SUMS.sig",):
                if self.verify_responses:
                    response = self.verify_responses.pop(0)
                    if isinstance(response, subprocess.CompletedProcess):
                        return response
                    (out_dir / "SHA256SUMS.sig").write_bytes(response)
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if tag not in self.uploaded_sig:
                    return subprocess.CompletedProcess(cmd, 1, "", "no assets match (HTTP 404)")
                (out_dir / "SHA256SUMS.sig").write_bytes(self.uploaded_sig[tag])
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if self.download_failures:
                failure = self.download_failures.pop(0)
                # Simulate a partial file left behind before the transient drop.
                if patterns:
                    (out_dir / patterns[0]).write_bytes(b"partial-corrupt")
                if isinstance(failure, Exception):
                    raise failure
                return failure
            for name in patterns:
                if name not in self.files_by_tag[tag]:
                    return subprocess.CompletedProcess(cmd, 1, "", f"asset {name} not found (HTTP 404)")
                dest = out_dir / name
                if dest.exists():
                    return subprocess.CompletedProcess(cmd, 1, "", f"file already exists: {dest}")
                dest.write_bytes(self.files_by_tag[tag][name])
            return subprocess.CompletedProcess(cmd, 0, "", "")

        if args[:2] == ["release", "upload"]:
            tag = args[2]
            sig_file = Path(args[3])
            if self.upload_failures:
                failure = self.upload_failures.pop(0)
                if isinstance(failure, Exception):
                    raise failure
                return failure
            self.uploaded_sig[tag] = sig_file.read_bytes()
            return subprocess.CompletedProcess(cmd, 0, "", "")

        return subprocess.CompletedProcess(cmd, 1, "", f"unexpected gh command: {args}")


real_subprocess_run = subprocess.run
real_shutil_which = shutil.which


class SignRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.key, self.signers = make_keypair(self.root)
        self.tag = "runtime-v0.2.50-20261115120000-abcdef0"
        self.src_dir = self.root / "release"
        self.src_dir.mkdir()
        self.files = make_release_files(self.src_dir, "0.2.50")

    def tearDown(self):
        self.temp.cleanup()

    def run_with_fake_gh(self, fake: FakeGitHub, argv: list[str]) -> int:
        with (
            mock.patch.object(sign_runtime, "RETRY_BASE_DELAY", 0.0),
            mock.patch.object(sign_runtime.shutil, "which", side_effect=lambda name: "/usr/bin/gh" if name == "gh" else real_shutil_which(name)),
            mock.patch.object(sign_runtime.subprocess, "run", side_effect=fake),
        ):
            return sign_runtime.main(argv)

    def test_explicit_tag_uses_direct_tag_endpoint_instead_of_paginated_listing(self):
        fake = FakeGitHub({self.tag: release_payload(self.tag)}, {self.tag: self.files})
        cache_dir = self.root / "cache"
        rc = self.run_with_fake_gh(
            fake,
            [
                self.tag, "--repo", "org/repo",
                "--key", str(self.key), "--allowed-signers", str(self.signers),
                "--cache-dir", str(cache_dir), "--dry-run",
            ],
        )
        self.assertEqual(rc, 0)
        api_calls = [call for call in fake.calls if call[0] == "api"]
        self.assertEqual(api_calls, [["api", f"repos/org/repo/releases/tags/{self.tag}"]])

    def test_explicit_tag_rejects_invalid_draft_non_prerelease_and_missing_tags(self):
        draft_tag = "runtime-v0.2.50-20261115120001-abcdef1"
        non_pre_tag = "runtime-v0.2.50-20261115120002-abcdef2"
        missing_tag = "runtime-v0.2.50-20261115120003-abcdef3"
        fake = FakeGitHub(
            {
                draft_tag: release_payload(draft_tag, prerelease=True, draft=True),
                non_pre_tag: release_payload(non_pre_tag, prerelease=False, draft=False),
            },
            {},
        )
        base = ["--repo", "org/repo", "--key", str(self.key), "--allowed-signers", str(self.signers), "--no-cache"]
        with self.assertRaises(sign_runtime.SignError):
            self.run_with_fake_gh(fake, ["v0.2.50", *base])
        self.assertEqual(fake.calls, [], "invalid tag format must fail before calling gh")
        for bad_tag in (draft_tag, non_pre_tag, missing_tag):
            with self.subTest(tag=bad_tag), self.assertRaises(sign_runtime.SignError):
                self.run_with_fake_gh(fake, [bad_tag, *base])

    def test_omitted_tag_stops_after_page_one_when_runtime_prerelease_is_present(self):
        page1 = [
            {"tag_name": "v0.2.50", "prerelease": False, "draft": False, "assets": []},
            release_payload(self.tag),
        ] + [{"tag_name": f"v0.1.{i}", "prerelease": False, "draft": False, "assets": []} for i in range(98)]
        page2 = [release_payload("runtime-v0.2.49-20261114120000-1111111")]
        fake = FakeGitHub({self.tag: release_payload(self.tag)}, {self.tag: self.files}, pages=[page1, page2])
        rc = self.run_with_fake_gh(
            fake,
            [
                "--repo", "org/repo",
                "--key", str(self.key), "--allowed-signers", str(self.signers),
                "--no-cache", "--dry-run",
            ],
        )
        self.assertEqual(rc, 0)
        api_calls = [call for call in fake.calls if call[0] == "api"]
        self.assertEqual(api_calls, [["api", "repos/org/repo/releases?per_page=100&page=1"]])

    def test_omitted_tag_paginates_to_page_two_when_page_one_has_no_runtime_prerelease(self):
        page1 = [{"tag_name": f"v0.2.{i}", "prerelease": False, "draft": False, "assets": []} for i in range(100)]
        page2 = [release_payload(self.tag)]
        fake = FakeGitHub({self.tag: release_payload(self.tag)}, {self.tag: self.files}, pages=[page1, page2])
        rc = self.run_with_fake_gh(
            fake,
            [
                "--repo", "org/repo",
                "--key", str(self.key), "--allowed-signers", str(self.signers),
                "--no-cache", "--dry-run",
            ],
        )
        self.assertEqual(rc, 0)
        api_calls = [call for call in fake.calls if call[0] == "api"]
        self.assertEqual(
            api_calls,
            [
                ["api", "repos/org/repo/releases?per_page=100&page=1"],
                ["api", "repos/org/repo/releases?per_page=100&page=2"],
            ],
        )

    def test_dry_run_then_real_sign_reuses_verified_cache_and_always_fetches_fresh_sums(self):
        fake = FakeGitHub({self.tag: release_payload(self.tag)}, {self.tag: self.files})
        cache_dir = self.root / "cache"
        common = [
            self.tag, "--repo", "org/repo",
            "--key", str(self.key), "--allowed-signers", str(self.signers),
            "--cache-dir", str(cache_dir),
        ]
        self.assertEqual(self.run_with_fake_gh(fake, [*common, "--dry-run"]), 0)
        self.assertEqual(fake.downloaded_patterns, [("SHA256SUMS",), sign_runtime.ASSETS])
        self.assertEqual(fake.uploaded_sig, {})

        fake.downloaded_patterns.clear()
        self.assertEqual(self.run_with_fake_gh(fake, common), 0)
        # Second run fetches only fresh SHA256SUMS and post-upload SHA256SUMS.sig verification; zero binary downloads.
        self.assertEqual(fake.downloaded_patterns, [("SHA256SUMS",), ("SHA256SUMS.sig",)])
        self.assertIn(self.tag, fake.uploaded_sig)

    def test_tampered_cached_binary_is_detected_and_redownloaded_fresh(self):
        fake = FakeGitHub({self.tag: release_payload(self.tag)}, {self.tag: self.files})
        cache_dir = self.root / "cache"
        common = [
            self.tag, "--repo", "org/repo",
            "--key", str(self.key), "--allowed-signers", str(self.signers),
            "--cache-dir", str(cache_dir),
        ]
        self.assertEqual(self.run_with_fake_gh(fake, [*common, "--dry-run"]), 0)
        # Corrupt one cached binary on disk.
        tampered = cache_dir / self.tag / "terminalx-serve-linux-x64"
        tampered.write_bytes(b"tampered-bytes")

        fake.downloaded_patterns.clear()
        self.assertEqual(self.run_with_fake_gh(fake, common), 0)
        # Only the tampered binary is re-downloaded (alongside fresh SHA256SUMS and upload check).
        self.assertEqual(
            fake.downloaded_patterns,
            [("SHA256SUMS",), ("terminalx-serve-linux-x64",), ("SHA256SUMS.sig",)],
        )
        self.assertEqual(tampered.read_bytes(), self.files["terminalx-serve-linux-x64"])

    def test_no_cache_flag_always_redownloads_assets(self):
        fake = FakeGitHub({self.tag: release_payload(self.tag)}, {self.tag: self.files})
        cache_dir = self.root / "cache"
        common = [
            self.tag, "--repo", "org/repo",
            "--key", str(self.key), "--allowed-signers", str(self.signers),
            "--cache-dir", str(cache_dir), "--no-cache", "--dry-run",
        ]
        self.assertEqual(self.run_with_fake_gh(fake, common), 0)
        self.assertEqual(self.run_with_fake_gh(fake, common), 0)
        self.assertEqual(
            fake.downloaded_patterns,
            [("SHA256SUMS",), sign_runtime.ASSETS, ("SHA256SUMS",), sign_runtime.ASSETS],
        )
        self.assertFalse(cache_dir.exists())

    def test_transient_download_timeout_and_upload_errors_recover_on_retry(self):
        fake = FakeGitHub({self.tag: release_payload(self.tag)}, {self.tag: self.files})
        fake.download_failures = [
            subprocess.TimeoutExpired(["gh", "release", "download"], 300),
            subprocess.CompletedProcess(["gh"], 1, "", "connection reset by peer"),
        ]
        fake.upload_failures = [
            subprocess.CompletedProcess(["gh"], 1, "", "HTTP 502 Bad Gateway"),
        ]
        rc = self.run_with_fake_gh(
            fake,
            [
                self.tag, "--repo", "org/repo",
                "--key", str(self.key), "--allowed-signers", str(self.signers),
                "--no-cache",
            ],
        )
        self.assertEqual(rc, 0)
        self.assertIn(self.tag, fake.uploaded_sig)

    def test_post_upload_verification_retries_through_cdn_404_and_stale_bytes(self):
        fake = FakeGitHub({self.tag: release_payload(self.tag)}, {self.tag: self.files})
        fake.verify_responses = [
            subprocess.CompletedProcess(["gh"], 1, "", "no assets match (HTTP 404)"),
            b"stale-old-signature-bytes",
        ]
        rc = self.run_with_fake_gh(
            fake,
            [
                self.tag, "--repo", "org/repo",
                "--key", str(self.key), "--allowed-signers", str(self.signers),
                "--no-cache",
            ],
        )
        self.assertEqual(rc, 0)
        verify_downloads = [p for p in fake.downloaded_patterns if p == ("SHA256SUMS.sig",)]
        self.assertEqual(len(verify_downloads), 3)

    def test_post_upload_verification_fails_when_mismatch_persists(self):
        fake = FakeGitHub({self.tag: release_payload(self.tag)}, {self.tag: self.files})
        fake.verify_responses = [b"wrong-sig"] * sign_runtime.VERIFY_MAX_ATTEMPTS
        with self.assertRaisesRegex(sign_runtime.SignError, "is not the one just made"):
            self.run_with_fake_gh(
                fake,
                [
                    self.tag, "--repo", "org/repo",
                    "--key", str(self.key), "--allowed-signers", str(self.signers),
                    "--no-cache",
                ],
            )

    def test_check_release_dir_hashes_concurrently_and_detects_tampering(self):
        sign_runtime.check_release_dir(self.src_dir, self.tag)
        (self.src_dir / "terminalx-serve-macos-arm64").write_bytes(b"corrupted")
        with self.assertRaisesRegex(sign_runtime.SignError, "does not match SHA256SUMS"):
            sign_runtime.check_release_dir(self.src_dir, self.tag)


if __name__ == "__main__":
    unittest.main()
