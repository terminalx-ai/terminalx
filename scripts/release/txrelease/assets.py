"""The assemble step, and the checks every copy of the release assets must pass.

A release publishes six files: the versioned DMG, the same DMG under the fixed name
TerminalX-latest-aarch64.dmg (so /releases/latest/download/TerminalX-latest-aarch64.dmg is always
the newest build), the updater archive and its signature, latest.json and SHA256SUMS.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Mapping, Sequence

from .config import ARCHIVE, CHECKSUMS, LATEST_DMG, MANIFEST, PLATFORM, SIGNATURE, Release, asset_names
from .notarize import require_notarized
from .proc import Runner, now, require, sha256
from .source import pinned_source
from .verify import require_verified


def manifest(release: Release, signature: str, notes: str, pub_date: str) -> dict:
    return {
        'version': release.version,
        'notes': notes,
        'pub_date': pub_date,
        'platforms': {PLATFORM: {'signature': signature, 'url': release.archive_url}},
    }


def copy_file(src: Path, dst: Path) -> None:
    """Copy a release artifact using APFS copy-on-write clonefile on macOS when available so large
    DMG and archive copies are instant and independent, falling back to shutil.copy2 elsewhere."""
    if sys.platform == 'darwin':
        cloned = subprocess.run(['cp', '-c', str(src), str(dst)], check=False, capture_output=True)
        if cloned.returncode == 0:
            return
        dst.unlink(missing_ok=True)
    shutil.copy2(src, dst)


def _hash_files(directory: Path, names: Sequence[str]) -> dict[str, str]:
    ordered = list(names)
    if len(ordered) <= 1:
        return {name: sha256(directory / name) for name in ordered}
    with ThreadPoolExecutor(max_workers=min(4, len(ordered))) as pool:
        return dict(pool.map(lambda name: (name, sha256(directory / name)), ordered))


def write_checksums(directory: Path, names: list[str], digests: Mapping[str, str] | None = None) -> str:
    provided = digests or {}
    missing = [name for name in names if name not in provided]
    computed = _hash_files(directory, missing) if missing else {}
    text = ''.join(f'{provided[name] if name in provided else computed[name]}  {name}\n' for name in names)
    (directory / CHECKSUMS).write_text(text)
    return text


def copy_assets(release: Release, assets: Path, notes: str, pub_date: str | None = None) -> dict[str, str]:
    """Write the six assets into ``assets`` from the build output and return their SHA-256 digests."""
    if assets.exists():
        shutil.rmtree(assets)
    assets.mkdir(parents=True)
    dmg_path = assets / release.dmg_name
    copy_file(release.built_dmg, dmg_path)
    copy_file(dmg_path, assets / LATEST_DMG)
    copy_file(release.built_archive, assets / ARCHIVE)
    copy_file(release.built_archive.with_name(SIGNATURE), assets / SIGNATURE)
    signature = (assets / SIGNATURE).read_text().strip()
    document = manifest(release, signature, notes, pub_date or now())
    (assets / MANIFEST).write_text(json.dumps(document, indent=2) + '\n')
    # Hash the DMG once and reuse that digest for the identical LATEST_DMG copy.
    digests = _hash_files(assets, [release.dmg_name, ARCHIVE, SIGNATURE, MANIFEST])
    digests[LATEST_DMG] = digests[release.dmg_name]
    write_checksums(assets, [release.dmg_name, LATEST_DMG, ARCHIVE, SIGNATURE, MANIFEST], digests=digests)
    digests[CHECKSUMS] = sha256(assets / CHECKSUMS)
    return digests


def check_assets(release: Release, assets: Path, *, known_digests: Mapping[str, str] | None = None) -> dict[str, str]:
    """Everything that must hold for a set of release assets, wherever they came from. Returns each
    file's SHA-256."""
    names = {p.name for p in assets.iterdir()}
    expected = asset_names(release.version)
    require(names == expected, f'{assets.name} holds {sorted(names)}, expected {sorted(expected)}')
    if known_digests is not None and set(known_digests) == expected:
        digests = dict(known_digests)
        require((assets / LATEST_DMG).stat().st_size == (assets / release.dmg_name).stat().st_size,
                f'{LATEST_DMG} is not byte-identical to {release.dmg_name}')
    else:
        digests = _hash_files(assets, sorted(expected))
    require(digests[LATEST_DMG] == digests[release.dmg_name], f'{LATEST_DMG} is not byte-identical to {release.dmg_name}')
    listed: dict[str, str] = {}
    for line in (assets / CHECKSUMS).read_text().splitlines():
        digest, _, name = line.partition('  ')
        require(name not in listed, f'{CHECKSUMS} lists {name} twice')
        listed[name] = digest
    require(set(listed) == expected - {CHECKSUMS}, f'{CHECKSUMS} lists {sorted(listed)}, expected every asset but itself')
    for name, digest in listed.items():
        require(digests[name] == digest, f'{name} does not match its {CHECKSUMS} line')
    document = json.loads((assets / MANIFEST).read_text())
    require(document.get('version') == release.version, f'{MANIFEST} says version {document.get("version")}')
    platform = document.get('platforms', {}).get(PLATFORM, {})
    require(platform.get('url') == release.archive_url, f'{MANIFEST} points the updater at {platform.get("url")}, not {release.archive_url}')
    require(platform.get('signature') == (assets / SIGNATURE).read_text().strip(), f'{MANIFEST} signature differs from {SIGNATURE}')
    return digests


def assemble(release: Release, runner: Runner, notes: str | None = None) -> dict[str, str]:
    source = pinned_source(release, runner)
    require_notarized(release, source, release.built_dmg)
    require_verified(release, source)
    copied = copy_assets(release, release.assets, notes or f'TerminalX {release.version}')
    digests = check_assets(release, release.assets, known_digests=copied)
    for name in sorted(digests):
        print(f'{digests[name]}  {name}')
    return digests
