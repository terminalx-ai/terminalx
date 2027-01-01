#!/usr/bin/env python3
"""Sign a published TerminalX runtime release.

CI publishes runtime prereleases unsigned (.github/workflows/release-serve.yml):
the signing key never leaves the owner's machine, and nothing secret is on
GitHub. This script downloads a release's assets, checks every one against its
SHA256SUMS, signs SHA256SUMS as an SSH signature
(`ssh-keygen -Y sign -n terminalx-runtime`), checks the signature against
scripts/install/allowed_signers (the key the installer trusts), and uploads it
as SHA256SUMS.sig. scripts/install/install.sh only installs releases that carry
a signature that verifies.

    scripts/release/sign-runtime.py                 # the newest runtime release
    scripts/release/sign-runtime.py runtime-v0.2.27-20261115120000-abcdef0
    scripts/release/sign-runtime.py --dry-run       # sign and check, upload nothing

It needs `gh` (signed in, with write access to the repository) and
`ssh-keygen` (OpenSSH 8.1 or later). The key is read by ssh-keygen only; it
asks for the key's passphrase itself.

`--local-dir DIR` signs a release directory on disk instead (SHA256SUMS and
the assets it lists), with no GitHub access. scripts/install/test.sh uses it
with a throwaway key.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path

REPO = "terminalx-ai/terminalx"
DEFAULT_KEY = Path.home() / ".tauri" / "terminalx-runtime-signing"
ALLOWED_SIGNERS = Path(__file__).resolve().parent.parent / "install" / "allowed_signers"
NAMESPACE = "terminalx-runtime"
PRINCIPAL = "release@terminalx"
TAG_PATTERN = re.compile(r"^runtime-v(\d+\.\d+\.\d+)-(\d{14})-[0-9a-f]{7}$")
# What every runtime release carries, besides SHA256SUMS itself.
ASSETS = (
    "terminalx-serve-linux-x64",
    "terminalx-serve-linux-arm64",
    "terminalx-serve-macos-arm64",
    "terminalx-serve.json",
)
GH_API_TIMEOUT = 30.0
GH_TRANSFER_TIMEOUT = 300.0
GH_VERIFY_TIMEOUT = 60.0
GH_MAX_ATTEMPTS = 4
VERIFY_MAX_ATTEMPTS = 5
RETRY_BASE_DELAY = 1.0
MAX_RETRY_DELAY = 16.0
MAX_RELEASE_PAGES = 20


class SignError(Exception):
    pass


def default_cache_dir() -> Path:
    xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
    base = Path(xdg) if xdg else Path.home() / ".cache"
    return base / "terminalx-sign"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def hash_files(paths: dict[str, Path]) -> dict[str, str]:
    """Compute SHA-256 digests concurrently; hashlib releases the GIL on large reads."""
    if len(paths) <= 1:
        return {name: sha256(path) for name, path in paths.items()}
    workers = min(4, len(paths))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {name: pool.submit(sha256, path) for name, path in paths.items()}
        return {name: futures[name].result() for name in paths}


def read_sums(path: Path) -> dict[str, str]:
    sums: dict[str, str] = {}
    for number, line in enumerate(path.read_text().splitlines(), 1):
        if not line.strip():
            continue
        match = re.fullmatch(r"([0-9a-f]{64}) [ *](\S+)", line)
        if not match:
            raise SignError(f"SHA256SUMS line {number} is not '<sha256>  <name>': {line!r}")
        name = match.group(2)
        if name in sums:
            raise SignError(f"SHA256SUMS lists {name} twice")
        sums[name] = match.group(1)
    return sums


def validate_sums_entries(sums: dict[str, str]) -> None:
    missing = [name for name in ASSETS if name not in sums]
    if missing:
        raise SignError(f"SHA256SUMS does not list {', '.join(missing)}")
    extra = sorted(set(sums) - set(ASSETS))
    if extra:
        raise SignError(f"SHA256SUMS lists unexpected files: {', '.join(extra)}")


def check_release_dir(directory: Path, tag: str | None) -> None:
    """Every expected asset is listed in SHA256SUMS, present and matches."""
    sums = read_sums(directory / "SHA256SUMS")
    validate_sums_entries(sums)
    files: dict[str, Path] = {}
    for name in sums:
        path = directory / name
        if not path.is_file():
            raise SignError(f"{name} is listed in SHA256SUMS but missing")
        files[name] = path
    actuals = hash_files(files)
    for name, expected in sums.items():
        actual = actuals[name]
        if actual != expected:
            raise SignError(f"{name} does not match SHA256SUMS (listed {expected}, file {actual})")
    manifest = json.loads((directory / "terminalx-serve.json").read_text())
    version = manifest.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise SignError(f"terminalx-serve.json has no usable version: {version!r}")
    if tag is not None:
        match = TAG_PATTERN.match(tag)
        if not match:
            raise SignError(f"{tag} is not a runtime release tag")
        if match.group(1) != version:
            raise SignError(f"{tag} is tagged {match.group(1)} but terminalx-serve.json says {version}")
    print(f"Checked {len(sums)} files against SHA256SUMS (version {version}).")


def sign(directory: Path, key: Path, allowed_signers: Path) -> Path:
    if not key.is_file():
        raise SignError(f"no signing key at {key} (see docs/RELEASING.md, 'Signing runtime releases')")
    if not allowed_signers.is_file():
        raise SignError(f"no allowed_signers file at {allowed_signers}")
    sums = directory / "SHA256SUMS"
    signature = directory / "SHA256SUMS.sig"
    signature.unlink(missing_ok=True)
    # ssh-keygen reads the key itself and asks for its passphrase on the terminal.
    result = subprocess.run(["ssh-keygen", "-Y", "sign", "-f", str(key), "-n", NAMESPACE, str(sums)])
    if result.returncode != 0 or not signature.is_file():
        raise SignError("ssh-keygen could not sign SHA256SUMS")
    verify(directory, allowed_signers)
    return signature


def verify(directory: Path, allowed_signers: Path) -> None:
    """The signature verifies exactly as the installer checks it."""
    with (directory / "SHA256SUMS").open("rb") as message:
        result = subprocess.run(
            [
                "ssh-keygen", "-Y", "verify",
                "-f", str(allowed_signers),
                "-I", PRINCIPAL,
                "-n", NAMESPACE,
                "-s", str(directory / "SHA256SUMS.sig"),
            ],
            stdin=message,
            capture_output=True,
            text=True,
        )
    if result.returncode != 0:
        raise SignError(
            "the signature does not verify against "
            f"{allowed_signers}; is this the key the installer trusts?\n{result.stdout}{result.stderr}"
        )
    print(f"Signature verifies against {allowed_signers} as {PRINCIPAL}.")


def is_permanent_gh_error(stderr: str, *, retry_not_found: bool = False) -> bool:
    lower = stderr.lower()
    if "rate limit" in lower or "abuse detection" in lower:
        return False
    if any(token in lower for token in ("http 401", "not logged into", "authentication", "http 403", "http 422", "already exists")):
        return True
    if not retry_not_found and any(token in lower for token in ("http 404", "not found", "release not found")):
        return True
    return False


def backoff_delay(attempt: int) -> float:
    return min(RETRY_BASE_DELAY * (2 ** (attempt - 2)), MAX_RETRY_DELAY)


def gh(
    *args: str,
    timeout: float = GH_API_TIMEOUT,
    max_attempts: int = GH_MAX_ATTEMPTS,
    retry_not_found: bool = False,
    before_retry=None,
) -> str:
    if shutil.which("gh") is None:
        raise SignError("gh is required (https://cli.github.com), signed in with write access")
    last_error = f"gh {' '.join(args[:2])} failed"
    for attempt in range(1, max_attempts + 1):
        if attempt > 1:
            delay = backoff_delay(attempt)
            if delay > 0:
                time.sleep(delay)
            if before_retry is not None:
                before_retry()
        try:
            result = subprocess.run(["gh", *args], capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            last_error = f"gh {' '.join(args[:2])} timed out after {timeout:.0f}s"
            continue
        if result.returncode == 0:
            return result.stdout
        stderr = result.stderr.strip()
        last_error = f"gh {' '.join(args[:2])} failed: {stderr}"
        if is_permanent_gh_error(stderr, retry_not_found=retry_not_found):
            raise SignError(last_error)
    raise SignError(last_error)


def is_published_runtime_prerelease(release: dict) -> bool:
    return bool(
        isinstance(release, dict)
        and release.get("prerelease")
        and not release.get("draft")
        and isinstance(release.get("tag_name"), str)
        and TAG_PATTERN.match(release["tag_name"])
    )


def fetch_release_by_tag(repo: str, tag: str) -> dict:
    """Fetch one named release directly in O(1) instead of scanning release history."""
    if not TAG_PATTERN.match(tag):
        raise SignError(f"{tag} is not a published runtime prerelease of {repo}")
    quoted = urllib.parse.quote(tag, safe="")
    try:
        raw = gh("api", f"repos/{repo}/releases/tags/{quoted}", timeout=GH_API_TIMEOUT)
    except SignError as error:
        lower = str(error).lower()
        if "http 404" in lower or "not found" in lower:
            raise SignError(f"{tag} is not a published runtime prerelease of {repo}") from error
        raise
    release = json.loads(raw)
    if not is_published_runtime_prerelease(release) or release.get("tag_name") != tag:
        raise SignError(f"{tag} is not a published runtime prerelease of {repo}")
    return release


def runtime_releases(repo: str) -> list[dict]:
    """Published runtime prereleases, newest commit time first, stopping on the first matching page."""
    for page in range(1, MAX_RELEASE_PAGES + 1):
        items = json.loads(gh("api", f"repos/{repo}/releases?per_page=100&page={page}", timeout=GH_API_TIMEOUT))
        if not isinstance(items, list) or not items:
            break
        runtime = [release for release in items if is_published_runtime_prerelease(release)]
        if runtime:
            return sorted(
                runtime,
                key=lambda release: TAG_PATTERN.match(release["tag_name"]).group(2),
                reverse=True,
            )
        if len(items) < 100:
            break
    return []


def store_cached_assets(tag_cache: Path, directory: Path, names: list[str]) -> None:
    """Persist verified downloaded assets atomically so dry-run -> sign or retries avoid re-downloading."""
    try:
        tag_cache.mkdir(parents=True, exist_ok=True)
        os.chmod(tag_cache, 0o700)
        for name in names:
            src = directory / name
            fd, temp_name = tempfile.mkstemp(prefix=f".{name}.", dir=tag_cache)
            temp_path = Path(temp_name)
            try:
                os.chmod(temp_path, 0o600)
                with os.fdopen(fd, "wb") as dst, src.open("rb") as handle:
                    shutil.copyfileobj(handle, dst, length=1 << 20)
                os.replace(temp_path, tag_cache / name)
            except BaseException:
                temp_path.unlink(missing_ok=True)
                raise
    except OSError as error:
        print(f"warning: could not update signing cache {tag_cache}: {error}", file=sys.stderr)


def verify_uploaded_signature(tag: str, repo: str, check_dir: Path, expected: bytes) -> None:
    """Confirm GitHub serves the exact signature just uploaded, retrying through CDN propagation lag."""
    sig_path = check_dir / "SHA256SUMS.sig"
    last_error: SignError | None = None
    for attempt in range(1, VERIFY_MAX_ATTEMPTS + 1):
        if attempt > 1:
            delay = backoff_delay(attempt)
            if delay > 0:
                time.sleep(delay)
        sig_path.unlink(missing_ok=True)
        try:
            gh(
                "release", "download", tag, "--repo", repo,
                "--dir", str(check_dir), "--pattern", "SHA256SUMS.sig",
                timeout=GH_VERIFY_TIMEOUT,
                max_attempts=1,
                retry_not_found=True,
            )
        except SignError as error:
            last_error = error
            continue
        if sig_path.is_file() and sig_path.read_bytes() == expected:
            return
        last_error = None
    if last_error is not None:
        raise last_error
    raise SignError(f"the SHA256SUMS.sig {tag} now serves is not the one just made")


def sign_release(args: argparse.Namespace) -> int:
    if args.tag:
        chosen = fetch_release_by_tag(args.repo, args.tag)
    else:
        releases = runtime_releases(args.repo)
        if not releases:
            raise SignError(f"{args.repo} has no runtime prereleases")
        chosen = releases[0]
    tag = chosen["tag_name"]
    names = {asset["name"] for asset in chosen.get("assets", [])}
    if "SHA256SUMS.sig" in names and not args.resign:
        print(f"{tag} is already signed (pass --resign to replace its signature).")
        return 0
    missing = [name for name in (*ASSETS, "SHA256SUMS") if name not in names]
    if missing:
        raise SignError(f"{tag} lacks {', '.join(missing)}")
    print(f"Signing {tag} ({args.repo}).")
    cache_root = None if args.no_cache else (args.cache_dir if args.cache_dir is not None else default_cache_dir())
    tag_cache = (cache_root / tag) if cache_root is not None else None
    with tempfile.TemporaryDirectory(prefix="terminalx-sign-") as temp:
        directory = Path(temp)

        def clear_files(targets: tuple[str, ...] | list[str]) -> None:
            for item in targets:
                (directory / item).unlink(missing_ok=True)

        # Always download a fresh SHA256SUMS from GitHub; cached binaries are only
        # reused when their SHA-256 matches this freshly fetched manifest.
        gh(
            "release", "download", tag, "--repo", args.repo,
            "--dir", str(directory), "--pattern", "SHA256SUMS",
            timeout=GH_TRANSFER_TIMEOUT,
            before_retry=lambda: clear_files(("SHA256SUMS",)),
        )
        sums = read_sums(directory / "SHA256SUMS")
        validate_sums_entries(sums)

        to_download: list[str] = []
        reused: list[str] = []
        if tag_cache is not None and tag_cache.is_dir():
            candidates = {
                name: tag_cache / name
                for name in ASSETS
                if not (tag_cache / name).is_symlink() and (tag_cache / name).is_file()
            }
            cached_hashes = hash_files(candidates)
            for name in ASSETS:
                if name in cached_hashes and cached_hashes[name] == sums[name]:
                    shutil.copyfile(candidates[name], directory / name)
                    reused.append(name)
                else:
                    if name in candidates:
                        print(f"Cached {name} does not match fresh SHA256SUMS; re-downloading.")
                        candidates[name].unlink(missing_ok=True)
                    to_download.append(name)
        else:
            to_download = list(ASSETS)

        if reused:
            if to_download:
                print(f"Reused {len(reused)} verified cached assets; downloading {len(to_download)} missing or changed.")
            else:
                print(f"Reused all {len(reused)} verified cached assets from {tag_cache}.")

        if to_download:
            patterns = [arg for name in to_download for arg in ("--pattern", name)]
            gh(
                "release", "download", tag, "--repo", args.repo,
                "--dir", str(directory), *patterns,
                timeout=GH_TRANSFER_TIMEOUT,
                before_retry=lambda: clear_files(to_download),
            )

        check_release_dir(directory, tag)
        if tag_cache is not None and to_download:
            store_cached_assets(tag_cache, directory, to_download)

        signature = sign(directory, args.key, args.allowed_signers)
        if args.dry_run:
            print(f"Dry run: {tag} signed and verified; nothing uploaded.")
            return 0
        upload = ["release", "upload", tag, str(signature), "--repo", args.repo]
        if args.resign:
            upload.append("--clobber")
        gh(*upload, timeout=GH_TRANSFER_TIMEOUT)
        # What the installer will download is what was signed here.
        check = directory / "uploaded"
        check.mkdir()
        verify_uploaded_signature(tag, args.repo, check, signature.read_bytes())
    print(f"Uploaded SHA256SUMS.sig to {tag}; the installer now offers it.")
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Sign a published TerminalX runtime release (SHA256SUMS.sig).")
    parser.add_argument("tag", nargs="?", help="runtime release tag; default: the newest runtime prerelease")
    parser.add_argument("--key", type=Path, default=DEFAULT_KEY, help=f"the private signing key (default {DEFAULT_KEY})")
    parser.add_argument("--repo", default=REPO, help=f"GitHub repository (default {REPO})")
    parser.add_argument(
        "--allowed-signers",
        type=Path,
        default=ALLOWED_SIGNERS,
        help="allowed_signers the signature must verify against (default scripts/install/allowed_signers)",
    )
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=None,
        help="cache verified release assets per tag (default $XDG_CACHE_HOME/terminalx-sign or ~/.cache/terminalx-sign)",
    )
    parser.add_argument("--no-cache", action="store_true", help="disable local asset caching")
    parser.add_argument("--dry-run", action="store_true", help="sign and verify, but upload nothing")
    parser.add_argument("--resign", action="store_true", help="replace an existing SHA256SUMS.sig")
    parser.add_argument("--local-dir", type=Path, help="sign a release directory on disk instead of a GitHub release")
    args = parser.parse_args(argv)
    if shutil.which("ssh-keygen") is None:
        raise SignError("ssh-keygen (OpenSSH 8.1 or later) is required")
    if args.local_dir is not None:
        directory = args.local_dir
        if not (directory / "SHA256SUMS").is_file():
            raise SignError(f"{directory} has no SHA256SUMS")
        check_release_dir(directory, args.tag)
        signature = sign(directory, args.key, args.allowed_signers)
        print(f"Wrote {signature}.")
        return 0
    return sign_release(args)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except SignError as error:
        print(f"sign-runtime: {error}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
