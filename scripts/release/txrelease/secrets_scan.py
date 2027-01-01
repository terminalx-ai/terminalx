"""The scan step: refuse to publish if anything secret is in what goes to GitHub.

The repository is public. This scans what a release publishes: every object the push adds on top
of main (each file version in every pushed commit, binary or not, and the commit messages), the
release notes, and every release asset (the updater archive and everything in it, the DMG and every
file in it mounted, the signature, latest.json and SHA256SUMS). content.Inspector searches each file
byte for byte and opens the containers it can read; a file it cannot look inside is itself a
finding unless its format is in content.ALLOWED_OPAQUE. It looks for this machine's own secrets,
read at run time and never printed (credentials.local_secrets), for the current user's home
directory path in the commits and notes, and for common credential patterns. It reports only where
a match is and which kind it is, never the value. secret-scan.json records the result; publish
refuses a scan that found something, did not cover the assets, or is older than them.
"""
from __future__ import annotations

import re
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path, PurePath
from typing import Callable, Iterator

from .config import ARCHIVE, Release
from .content import Hit, Inspector, compile_patterns
from .proc import Runner, now, read_record, require, sha256, write_json

PATTERNS = {
    'private key block': rb'-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----',
    'GitHub token pattern': rb'\bgh[pousr]_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{60,}',
    'Linear key pattern': rb'\blin_api_[A-Za-z0-9]{30,}',
    'Anthropic or OpenAI key pattern': rb'\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}',
    'AWS access key pattern': rb'\bAKIA[0-9A-Z]{16}\b',
    # A real Slack token has a numeric workspace ID after its prefix (xoxb-1234567890-...). The bare
    # prefixes are in the app on purpose: transcription refuses to learn words that start with them.
    'Slack token pattern': rb'\bxox[abposr]-[0-9]{6,}-[A-Za-z0-9-]{6,}',
}
NOTES = ['notes.md']
_OBJECT = re.compile(rb'^([0-9a-f]{40,64}) (\S+) (\d+)$')
# Bound each git cat-file --batch chunk so wide commit ranges stay flat in memory without spawning
# a subprocess per blob.
_CAT_FILE_BATCH_BYTES = 16 << 20
_CAT_FILE_BATCH_COUNT = 512
# Brief backoff before forcing hdiutil detach when macOS Spotlight holds a mounted volume busy.
_DETACH_RETRY_DELAYS = (0.2, 0.5, 1.0)


@dataclass
class Scanner:
    needles: dict[str, bytes]
    patterns: dict[str, bytes] = field(default_factory=lambda: dict(PATTERNS))
    findings: list[dict] = field(default_factory=list)
    files: int = 0
    bytes: int = 0
    _seen_findings: set[tuple[str, str]] = field(default_factory=set, repr=False, compare=False)
    _clean_digests: dict[tuple[bytes, bool, tuple[tuple[str, tuple[bytes, ...]], ...]], tuple[int, int, int]] = field(
        default_factory=dict, repr=False, compare=False)
    _cache_signature: tuple[tuple[tuple[str, bytes], ...], tuple[tuple[str, bytes], ...]] | None = field(
        default=None, repr=False, compare=False)
    _compiled_patterns: tuple | None = field(default=None, repr=False, compare=False)

    def __post_init__(self) -> None:
        self._seen_findings = {(f['where'], f['what']) for f in self.findings}
        self._sync_cache()

    def _sync_cache(self) -> None:
        signature = (tuple(self.needles.items()), tuple(self.patterns.items()))
        if signature != self._cache_signature:
            self._compiled_patterns = compile_patterns(self.patterns)
            self._clean_digests.clear()
            self._cache_signature = signature

    def _inspector(self) -> Inspector:
        self._sync_cache()
        return Inspector(self.needles, self.patterns, _compiled_patterns=self._compiled_patterns,
                         _clean_digests=self._clean_digests)

    def known_matches(self, data: bytes, extra: dict[str, tuple[bytes, ...]] | None = None) -> frozenset[tuple[str, bytes | None]]:
        """Return non-always ``(what, match)`` pairs already present in ``data``."""
        before = self._inspector()
        before.inspect('', data, extra=extra)
        return frozenset((h.what, h.match) for h in before.hits if not h.always)

    def _keep(self, inspector: Inspector, hits: list[Hit]) -> None:
        self.files += inspector.files
        self.bytes += inspector.bytes
        for hit in hits:
            key = (hit.where, hit.what)
            if key not in self._seen_findings:
                self._seen_findings.add(key)
                self.findings.append(hit.finding())

    def scan(self, where: str, data: bytes, extra: dict[str, tuple[bytes, ...]] | None = None, *,
             published: bytes | None = None,
             known_published: Callable[[], frozenset[tuple[str, bytes | None]]] | None = None,
             open_containers: bool = True) -> None:
        """Scan ``data``, binary or not, and everything inside it. ``published`` is the same file as it
        already is on main: a pattern or home-path match it already holds is not new and is not
        reported (this machine's own secrets and unreadable content always are)."""
        inspector = self._inspector()
        inspector.inspect(where, data, extra=extra, open_containers=open_containers)
        hits = inspector.hits
        # Only inspect the baseline file on main when the scanned version has at least one
        # suppressible hit (a pattern or home-path match); clean files skip baseline work entirely.
        if any(not h.always for h in hits):
            if published is not None:
                known = self.known_matches(published, extra)
                hits = [h for h in hits if h.always or (h.what, h.match) not in known]
            elif known_published is not None:
                known = known_published()
                hits = [h for h in hits if h.always or (h.what, h.match) not in known]
        self._keep(inspector, hits)

    def scan_tree(self, prefix: str, base: Path) -> None:
        for path in sorted(p for p in base.rglob('*') if p.is_file() and not p.is_symlink()):
            self.scan(f'{prefix} {path.relative_to(base)}', path.read_bytes())


def home_needles(home: PurePath) -> dict[str, tuple[bytes, ...]]:
    """The home directory, for text a person wrote. Built binaries legitimately embed build paths,
    so this is not looked for inside the assets. A Windows home is written with either separator;
    on macOS and Linux both forms are the same path."""
    text = str(home)
    forms = dict.fromkeys((text, home.as_posix()))
    return {'home directory path': tuple(form.encode() for form in forms)} if len(text) > len('/Users/') else {}


def _iter_objects(runner: Runner, root: Path, names: list[bytes]) -> Iterator[tuple[str, bytes] | None]:
    if not names:
        return
    output = runner.capture(['git', 'cat-file', '--batch'], cwd=root, input=b''.join(n + b'\n' for n in names))
    position = 0
    for _ in names:
        end = output.index(b'\n', position)
        header = output[position:end]
        match = _OBJECT.match(header)
        if not match:
            # "<name> missing" or "<name> ambiguous"
            yield None
            position = end + 1
            continue
        size = int(match.group(3))
        start = end + 1
        yield (match.group(2).decode(), output[start:start + size])
        position = start + size + 1


def read_objects(runner: Runner, root: Path, names: list[bytes]) -> list[tuple[str, bytes] | None]:
    """``git cat-file --batch`` for each name (an object ID or ``<rev>:<path>``): its type and
    content, or None when there is no such object."""
    return list(_iter_objects(runner, root, names))


def _chunk_blobs(blobs: list[tuple[bytes, bytes, int]]) -> Iterator[list[tuple[bytes, bytes, int]]]:
    batch: list[tuple[bytes, bytes, int]] = []
    batch_bytes = 0
    for entry in blobs:
        size = entry[2]
        if batch and (batch_bytes + size > _CAT_FILE_BATCH_BYTES or len(batch) >= _CAT_FILE_BATCH_COUNT):
            yield batch
            batch = []
            batch_bytes = 0
        batch.append(entry)
        batch_bytes += size
    if batch:
        yield batch


def scan_commits(scanner: Scanner, runner: Runner, root: Path, base: str, home: PurePath) -> None:
    """Every file version the pushed commits add, binary or not, including ones a later commit
    removes again (the push publishes them all), and the commit messages."""
    extra = home_needles(home)
    listing = runner.capture(['git', 'rev-list', '--objects', f'{base}..HEAD'], cwd=root)
    scanner.scan(f'git object names {base[:8]}..HEAD', listing, extra)
    entries: list[tuple[bytes, bytes]] = []
    for line in listing.splitlines():
        sha, _, path = line.partition(b' ')
        if sha:
            entries.append((sha, path))
    blobs: list[tuple[bytes, bytes, int]] = []
    if entries:
        # Filter to blobs and read their sizes first so commits and trees are never loaded.
        metadata = runner.capture(
            ['git', 'cat-file', '--batch-check=%(objecttype) %(objectsize)'],
            cwd=root,
            input=b''.join(sha + b'\n' for sha, _ in entries),
        )
        for (sha, path), line in zip(entries, metadata.splitlines()):
            kind, _, size_text = line.partition(b' ')
            if kind == b'blob' and size_text.isdigit():
                blobs.append((sha, path, int(size_text)))

    published_known: dict[bytes, frozenset[tuple[str, bytes | None]]] = {}
    base_prefix = base.encode() + b':'

    def known_on_base(path: bytes) -> frozenset[tuple[str, bytes | None]]:
        cached = published_known.get(path)
        if cached is not None:
            return cached
        before = read_objects(runner, root, [base_prefix + path])[0]
        known = scanner.known_matches(before[1], extra) if before and before[0] == 'blob' else frozenset()
        published_known[path] = known
        return known

    for batch in _chunk_blobs(blobs):
        shas = [sha for sha, _, _ in batch]
        for (sha, path, _), obj in zip(batch, _iter_objects(runner, root, shas)):
            if obj is None or obj[0] != 'blob':
                continue
            where = f'git {path.decode("utf-8", "replace")} ({sha[:8].decode()})'
            scanner.scan(where, obj[1], extra, known_published=lambda p=path: known_on_base(p))
    messages = runner.run(['git', 'log', '--format=%B', f'{base}..HEAD'], cwd=root).output.encode()
    scanner.scan(f'git log {base[:8]}..HEAD (messages)', messages, extra)


def _detach_dmg(runner: Runner, mount: Path) -> None:
    """Detach a mounted DMG, retrying briefly if macOS Spotlight holds it busy before forcing."""
    if runner.run(['hdiutil', 'detach', mount], check=False).code == 0:
        return
    for delay in _DETACH_RETRY_DELAYS:
        time.sleep(delay)
        if runner.run(['hdiutil', 'detach', mount], check=False).code == 0:
            return
    runner.run(['hdiutil', 'detach', '-force', mount])


def scan_assets(scanner: Scanner, runner: Runner, release: Release, assets: Path) -> None:
    seen: dict[str, str] = {}
    for path in sorted(assets.iterdir()):
        digest = sha256(path)
        if digest in seen:
            # TerminalX-latest-aarch64.dmg is the versioned DMG byte for byte; scanning it once covers both.
            scanner.scan(f'asset {path.name} (identical to {seen[digest]})', b'')
            continue
        seen[digest] = path.name
        if path.suffix == '.dmg':
            # The image itself is compressed; its bytes are searched, and its files are read mounted.
            scanner.scan(f'asset {path.name} (image)', path.read_bytes(), open_containers=False)
            with tempfile.TemporaryDirectory(prefix='tx-scan-dmg-') as mount_dir:
                mount = Path(mount_dir)
                runner.run(['hdiutil', 'attach', '-readonly', '-nobrowse', '-noverify', '-mountpoint', mount, path])
                try:
                    scanner.scan_tree(f'dmg {path.name}', mount)
                finally:
                    _detach_dmg(runner, mount)
        else:
            # The updater archive is opened in memory (gzip, then tar, then every file in the app);
            # nothing is extracted to disk.
            label = f'asset {path.name}' + (' (archive)' if path.name == ARCHIVE else '')
            scanner.scan(label, path.read_bytes())


def scan(release: Release, runner: Runner, needles: dict[str, str], home: PurePath, *, base: str | None = None,
         include_assets: bool = True) -> dict:
    """Scan, write secret-scan.json, and return its contents. ``base`` defaults to the main commit
    prepare recorded; ``include_assets=False`` scans only the commits (for a branch, before a build)."""
    if base is None:
        base = read_record(release.record('release-context.json'), 'prepare')['baseMainCommit']
    scanner = Scanner({label: value.encode() for label, value in needles.items()})
    scan_commits(scanner, runner, release.root, base, home)
    extra = home_needles(home)
    for name in NOTES:
        if release.record(name).exists():
            scanner.scan(name, release.record(name).read_bytes(), extra)
    if include_assets:
        require(release.assets.is_dir(), 'there are no assets to scan; run the assemble step first')
        scan_assets(scanner, runner, release, release.assets)
    result = {
        'clean': not scanner.findings,
        'findings': scanner.findings,
        'scanned': {'files': scanner.files, 'bytes': scanner.bytes},
        'base': base,
        'head': runner.out('git', 'rev-parse', 'HEAD', cwd=release.root),
        'secretsChecked': sorted(scanner.needles) + sorted(extra),
        'patternsChecked': sorted(scanner.patterns),
        'assetsScanned': include_assets,
        'scannedAt': now(),
    }
    release.out.mkdir(parents=True, exist_ok=True)
    write_json(release.record('secret-scan.json'), result)
    return result


def require_clean_scan(release: Release, source: str, published: list[Path]) -> dict:
    record = release.record('secret-scan.json')
    result = read_record(record, 'scan')
    require(result.get('clean') is True, 'the secret scan found something: ' + ', '.join(f'{f["what"]} in {f["where"]}' for f in result.get('findings', [])))
    require(result.get('assetsScanned') is True, 'the secret scan did not cover the release assets; run the scan step after assemble')
    require(result.get('head') == source, 'the secret scan ran on a different commit; run the scan step again')
    # The scan must cover every commit this release pushes: from the main commit prepare recorded.
    base = read_record(release.record('release-context.json'), 'prepare')['baseMainCommit']
    require(result.get('base') == base, f'the secret scan did not start at {base[:8]}, the origin/main prepare recorded; run the scan step without --base')
    stale = [p.name for p in published if p.stat().st_mtime >= record.stat().st_mtime]
    require(not stale, f'the secret scan is older than {", ".join(stale)}; run the scan step again')
    return result
