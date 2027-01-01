"""Looking inside what a release publishes, binary or not.

Every file is searched byte for byte, whatever it is. Containers the scan can open are opened in
memory and their members searched the same way, as deep as they nest: zip, tar, gzip, bzip2 and xz,
PNG (its compressed text chunks and image stream) and icns (the images inside an icon). Nothing is
extracted to disk, so no member name can write outside the scan.

What cannot be opened cannot be searched, so it is not treated as clean. A file in a compressed or
encoded format the scan does not open (7z, RAR, zstd, an Apple disk image, ...) or any other
high-entropy data is a finding, unless its format is in ALLOWED_OPAQUE, which names each format
deliberately left closed (images, video, executables) and why. A container that is corrupt,
encrypted, nested too deep or would expand too far is a finding too.
"""
from __future__ import annotations

import bz2
import collections
import functools
import hashlib
import io
import lzma
import math
import re
import struct
import tarfile
import zipfile
import zlib
from dataclasses import dataclass, field
from typing import Iterator

# Formats the scan deliberately does not open, and why that hides nothing a person could read back.
# A format that is not here and cannot be opened fails the scan.
ALLOWED_OPAQUE = {
    'JPEG image': 'its entropy-coded data holds only pixel samples; comment, EXIF and XMP segments are '
                  'stored as plain bytes, and the whole file is searched byte for byte',
    'GIF image': 'its LZW data holds only pixel indices; comment and application extensions are stored as '
                 'plain bytes, and the whole file is searched byte for byte',
    'WebP image': 'its VP8/VP8L data holds only pixel samples; EXIF and XMP chunks are stored as plain bytes, '
                  'and the whole file is searched byte for byte',
    'JPEG 2000 image': 'its wavelet-coded data holds only pixel samples (macOS stores some icon sizes this way); '
                       'XML and UUID boxes are stored as plain bytes, and the whole file is searched byte for byte',
    'ISO media file': 'MP4, QuickTime, HEIC and AVIF hold coded video, audio and pixel samples; their metadata boxes '
                      '(udta, meta, XMP) are stored as plain bytes, and the whole file is searched byte for byte',
    'Matroska or WebM video': 'its blocks hold coded video and audio samples; tags and attachments are stored as plain '
                              'bytes, and the whole file is searched byte for byte',
    'Mach-O executable': 'machine code, symbol and string tables, embedded plists and the code signature are stored as '
                         'plain bytes, and the whole file is searched byte for byte. The main executable also carries '
                         'the frontend, which Tauri compresses into it (the whole file measures about 7.3 bits per '
                         'byte); that is built from '
                         "this repository's source and its locked packages, which are public, so no build-time "
                         'secret may ever be given to it (docs/RELEASING.md)',
    'ELF executable': 'machine code, symbol and string tables are stored as plain bytes, and the whole file is '
                      'searched byte for byte',
}

MAX_DEPTH = 8
# The most one top-level file may expand to across all of its nested members.
MAX_EXPANDED = 2 << 30
# Below this size, entropy says little; such a file is still searched byte for byte.
ENTROPY_MIN_BYTES = 4096
# Bits per byte above which data is taken to be compressed or encrypted (machine code and text sit
# well below; deflate, LZMA and ciphertext sit at ~7.9-8.0).
OPAQUE_ENTROPY = 7.5
# Clean payloads of at least this size can be deduplicated across containers and mounted images by
# SHA-256 without hashing tiny files.
DEDUP_MIN_BYTES = 64 << 10

_ASCII_BYTES = bytes(range(128))
_WORD_BYTES = frozenset(b'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_')
_REGEX_META = frozenset(b'\\^$.*+?{}[]|()')
_ZERO_QUANT = frozenset(b'*?{')
_ENTROPY_CHUNK_BYTES = 256 << 10
_GZIP_IN_CHUNK_BYTES = 256 << 10
_GZIP_OUT_CHUNK_BYTES = 256 << 10
_TAR_STREAM_BUFSIZE = 64 << 10


@dataclass(frozen=True)
class Hit:
    where: str
    what: str
    # The matched bytes for a pattern or the home path, so that matches already published can be told
    # from new ones. None for this machine's own secrets (always reported) and for unopened content.
    match: bytes | None = None
    always: bool = True

    def finding(self) -> dict:
        return {'where': self.where, 'what': self.what}


class Unreadable(Exception):
    """A container that claims a format but cannot be read in full."""


class _GzipUnreadable(Unreadable):
    """A gzip stream failure raised while streaming into an inner tar reader."""


def sniff(data: bytes) -> str | None:
    """The format of ``data`` by its magic bytes, or None for no format the scan knows."""
    if data.startswith(b'PK\x03\x04') or data.startswith(b'PK\x05\x06'):
        return 'zip archive'
    if data.startswith(b'\x1f\x8b'):
        return 'gzip stream'
    if data.startswith(b'BZh') and data[3:4] in b'123456789' and data[4:10] == b'1AY&SY':
        return 'bzip2 stream'
    if data.startswith(b'\xfd7zXZ\x00'):
        return 'xz stream'
    if data[257:262] == b'ustar':
        return 'tar archive'
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'PNG image'
    if data.startswith(b'icns') and len(data) >= 8 and struct.unpack('>I', data[4:8])[0] == len(data):
        return 'icns icon'
    if data.startswith(b'\xff\xd8\xff'):
        return 'JPEG image'
    if data.startswith(b'GIF87a') or data.startswith(b'GIF89a'):
        return 'GIF image'
    if data.startswith(b'RIFF') and data[8:12] == b'WEBP':
        return 'WebP image'
    if data.startswith(b'\x00\x00\x00\x0cjP  \r\n\x87\n') or data.startswith(b'\xff\x4f\xff\x51'):
        return 'JPEG 2000 image'
    if data.startswith(b"7z\xbc\xaf'\x1c"):
        return '7z archive'
    if data.startswith(b'Rar!\x1a\x07'):
        return 'RAR archive'
    if data.startswith(b'\x28\xb5\x2f\xfd'):
        return 'zstd stream'
    if data.startswith(b'\x04\x22\x4d\x18'):
        return 'LZ4 stream'
    if data.startswith(b'xar!'):
        return 'xar archive'
    if data.startswith(b'bvx2') or data.startswith(b'bvxn') or data.startswith(b'bvx-') or data.startswith(b'bvx1'):
        return 'LZFSE stream'
    if data.startswith(b'wOF2'):
        return 'WOFF2 font'
    if len(data) >= 512 and data[-512:-508] == b'koly':
        return 'Apple disk image'
    if _iso_media(data):
        return 'ISO media file'
    if data.startswith(b'\x1a\x45\xdf\xa3'):
        return 'Matroska or WebM video'
    if _mach_o(data):
        return 'Mach-O executable'
    if data.startswith(b'\x7fELF') and data[4:5] in (b'\x01', b'\x02') and data[5:6] in (b'\x01', b'\x02'):
        return 'ELF executable'
    return None


def _iso_media(data: bytes) -> bool:
    # The first box: a 32-bit size, then its type. ftyp names MP4, HEIC and AVIF; an older QuickTime
    # file may start straight at its movie or media data.
    if len(data) < 16 or data[4:8] not in (b'ftyp', b'moov', b'mdat', b'wide'):
        return False
    size = struct.unpack('>I', data[:4])[0]
    return size == 1 or 8 <= size <= len(data)


def _mach_o(data: bytes) -> bool:
    """A thin Mach-O whose load commands fit in the file, or a universal binary whose slices do."""
    if data[:4] in (b'\xcf\xfa\xed\xfe', b'\xce\xfa\xed\xfe'):
        if len(data) < 28:
            return False
        filetype, ncmds, sizeofcmds = struct.unpack('<III', data[12:24])
        header = 32 if data[0] == 0xcf else 28
        return 1 <= filetype <= 12 and ncmds > 0 and header + sizeofcmds <= len(data)
    if data[:4] in (b'\xca\xfe\xba\xbe', b'\xca\xfe\xba\xbf'):
        # The same magic opens a Java class file, whose next four bytes are a version (45 or more);
        # a universal binary has a handful of slices.
        count = struct.unpack('>I', data[4:8])[0] if len(data) >= 8 else 0
        wide = data[3] == 0xbf
        entry = 32 if wide else 20
        if not 1 <= count <= 16 or 8 + count * entry > len(data):
            return False
        for index in range(count):
            at = 8 + index * entry
            if wide:
                offset, size = struct.unpack('>QQ', data[at + 8:at + 24])
            else:
                offset, size = struct.unpack('>II', data[at + 8:at + 16])
            if offset + size > len(data):
                return False
        return True
    return False


def entropy(data: bytes) -> float:
    counts = collections.Counter(data)
    total = len(data)
    return -sum(n / total * math.log2(n / total) for n in counts.values())


def _binary_entropy(p: float) -> float:
    return -p * math.log2(p) - (1.0 - p) * math.log2(1.0 - p)


def _exceeds_opaque_entropy(data: bytes) -> bool:
    """Exact check for ``entropy(data) > OPAQUE_ENTROPY`` with a fast Shannon grouping guard.

    Partitioning byte values into ASCII (128 values) and non-ASCII (128 values) gives the exact
    bound H(X) <= 7.0 + H_2(p), where p is the non-ASCII byte fraction. Pure ASCII (p = 0) never
    exceeds 7.0, and for OPAQUE_ENTROPY = 7.5, H(X) > 7.5 requires 0.11002... < p < 0.88997...,
    so p <= 0.11 or p >= 0.89 rules out opaque entropy in C without running Counter(data).
    """
    threshold = OPAQUE_ENTROPY
    if threshold >= 7.0:
        if data.isascii():
            return False
        total = len(data)
        if total <= _ENTROPY_CHUNK_BYTES:
            non_ascii = len(data.translate(None, _ASCII_BYTES))
        else:
            # Stop counting chunks once both halves exceed the threshold margin so large random
            # binaries fall straight through to Counter(data) without scanning the whole buffer.
            early_stop = int(total * 0.11) if threshold == 7.5 else None
            non_ascii = 0
            seen = 0
            for offset in range(0, total, _ENTROPY_CHUNK_BYTES):
                piece = data[offset:offset + _ENTROPY_CHUNK_BYTES]
                non_ascii += len(piece.translate(None, _ASCII_BYTES))
                seen += len(piece)
                if early_stop is not None and non_ascii > early_stop and (seen - non_ascii) > early_stop:
                    return entropy(data) > threshold
        if non_ascii == 0 or non_ascii == total:
            return False
        p = non_ascii / total
        if threshold == 7.5 and (p <= 0.11 or p >= 0.89):
            return False
        if 7.0 + _binary_entropy(p) <= threshold - 1e-9:
            return False
    return entropy(data) > threshold


def _split_top_level_alternation(raw: bytes) -> list[bytes]:
    branches: list[bytes] = []
    start = 0
    depth = 0
    in_class = False
    class_start = -1
    escaped = False
    for index, byte in enumerate(raw):
        if escaped:
            escaped = False
            continue
        if byte == ord('\\'):
            escaped = True
            continue
        if in_class:
            # In Python regex syntax, a ']' immediately after '[' or '[^' is a literal character,
            # not the closing delimiter of the character class.
            if byte == ord(']') and index > class_start and not (index == class_start + 1 and raw[class_start] == ord('^')):
                in_class = False
            continue
        if byte == ord('['):
            in_class = True
            class_start = index + 1
        elif byte == ord('('):
            depth += 1
        elif byte == ord(')'):
            depth = max(0, depth - 1)
        elif byte == ord('|') and depth == 0:
            branches.append(raw[start:index])
            start = index + 1
    branches.append(raw[start:])
    return branches


def _strip_leading_word_boundary(branch: bytes) -> tuple[bytes, bool]:
    # A leading \b right before a mandatory ASCII word byte is identical to checking that the
    # preceding byte is absent or not in _WORD_BYTES, while letting SRE skip by literal prefix.
    if branch.startswith(b'\\b') and len(branch) >= 3 and branch[2] in _WORD_BYTES:
        if len(branch) == 3 or branch[3] not in _ZERO_QUANT:
            return branch[2:], True
    return branch, False


def _expand_leading_group(branch: bytes) -> list[bytes]:
    if not branch.startswith(b'\\b(?:'):
        return [branch]
    close = branch.find(b')', 5)
    if close == -1:
        return [branch]
    inner = branch[5:close]
    if any(c in b'([\\' for c in inner):
        return [branch]
    alts = inner.split(b'|')
    if len(alts) < 2 or any(not alt or any(c not in _WORD_BYTES for c in alt) for alt in alts):
        return [branch]
    tail = branch[close + 1:]
    # Do not distribute a group when a quantifier applies to the group itself (`?`, `*`, `+`, `{`).
    if tail[:1] in b'*?+{':
        return [branch]
    # Collapse equal-length word prefixes that differ only in their last byte (such as
    # ghp|gho|ghu|ghs|ghr -> gh[pousr]) into one pass instead of five memory scans.
    length = len(alts[0])
    if length >= 2 and all(len(alt) == length and alt[:-1] == alts[0][:-1] for alt in alts):
        suffix_chars = bytes(dict.fromkeys(alt[-1] for alt in alts))
        return [b'\\b' + alts[0][:-1] + b'[' + suffix_chars + b']' + tail]
    return [b'\\b' + alt + tail for alt in alts]


def _literal_prefix(body: bytes) -> bytes:
    out = bytearray()
    n = len(body)
    for i, byte in enumerate(body):
        if byte in _REGEX_META:
            break
        if i + 1 < n and body[i + 1] in _ZERO_QUANT:
            break
        out.append(byte)
    return bytes(out)


def _is_word_only_pattern(body: bytes) -> bool:
    """Return True only when every byte matched by ``body`` is guaranteed to be in _WORD_BYTES."""
    i = 0
    n = len(body)
    while i < n:
        byte = body[i]
        if byte == ord('\\'):
            if i + 1 >= n or body[i + 1] not in (ord('b'), ord('w'), ord('d')):
                return False
            i += 2
        elif byte == ord('['):
            i += 1
            if i >= n or body[i] == ord('^'):
                return False
            while i < n and body[i] != ord(']'):
                c = body[i]
                if c == ord('\\'):
                    return False
                if i + 2 < n and body[i + 1] == ord('-') and body[i + 2] != ord(']'):
                    lo, hi = c, body[i + 2]
                    if lo > hi or any(code not in _WORD_BYTES for code in range(lo, hi + 1)):
                        return False
                    i += 3
                else:
                    if c not in _WORD_BYTES:
                        return False
                    i += 1
            if i >= n:
                return False
            i += 1
        elif byte == ord('{'):
            end = body.find(b'}', i + 1)
            if end == -1:
                return False
            inner = body[i + 1:end]
            if not inner or any(c not in b'0123456789,' for c in inner):
                return False
            i = end + 1
        elif byte in (ord('*'), ord('+'), ord('?'), ord(')'), ord('|')):
            i += 1
        elif byte == ord('('):
            if body[i:i + 3] != b'(?:':
                return False
            i += 3
        elif byte in _WORD_BYTES:
            i += 1
        else:
            return False
    return True


def _prefixes_disjoint(prefixes: list[bytes]) -> bool:
    if any(not prefix for prefix in prefixes):
        return False
    ordered = sorted(prefixes)
    return all(not ordered[i + 1].startswith(ordered[i]) for i in range(len(ordered) - 1))


@functools.lru_cache(maxsize=256)
def compile_pattern(raw: bytes) -> tuple[tuple[re.Pattern[bytes], bool], ...]:
    """Compile a bytes regex into ``(regex, require_leading_word_boundary)`` steps.

    Removing leading ``\\b`` lets CPython's SRE engine skip non-matching regions using its C-level
    literal-prefix scan; the exact ASCII word-boundary check runs on each candidate match. Top-level
    alternations are only split when every branch is word-only and pairwise prefix-free, so custom
    caller regexes preserve exact ``re.finditer`` semantics.
    """
    if isinstance(raw, re.Pattern):
        return ((raw, False),)
    full = re.compile(raw)
    if (full.flags & ~re.ASCII) != 0:
        return ((full, False),)
    raw_branches = _split_top_level_alternation(raw)
    if len(raw_branches) == 1:
        stripped, boundary = _strip_leading_word_boundary(raw)
        if boundary:
            return ((re.compile(stripped), True),)
        expanded = _expand_leading_group(raw)
        if len(expanded) == 1 and expanded[0] != raw:
            stripped, boundary = _strip_leading_word_boundary(expanded[0])
            if boundary:
                return ((re.compile(stripped), True),)
        elif len(expanded) > 1:
            parts = [_strip_leading_word_boundary(branch) for branch in expanded]
            if (all(flag for _, flag in parts)
                    and all(_is_word_only_pattern(body) for body, _ in parts)
                    and _prefixes_disjoint([_literal_prefix(body) for body, _ in parts])):
                return tuple((re.compile(body), True) for body, _ in parts)
        return ((full, False),)

    expanded_branches: list[bytes] = []
    for branch in raw_branches:
        expanded_branches.extend(_expand_leading_group(branch))
    parts = [_strip_leading_word_boundary(branch) for branch in expanded_branches]
    if (all(flag for _, flag in parts)
            and all(_is_word_only_pattern(body) for body, _ in parts)
            and _prefixes_disjoint([_literal_prefix(body) for body, _ in parts])):
        return tuple((re.compile(body), True) for body, _ in parts)
    return ((full, False),)


def compile_patterns(patterns: dict[str, bytes]) -> tuple[tuple[str, tuple[tuple[re.Pattern[bytes], bool], ...]], ...]:
    return tuple((what, compile_pattern(pattern)) for what, pattern in patterns.items())


def _iter_pattern_matches(compiled: tuple[tuple[re.Pattern[bytes], bool], ...], data: bytes) -> set[bytes]:
    matches: set[bytes] = set()
    for regex, leading_word_boundary in compiled:
        if not leading_word_boundary:
            for match in regex.finditer(data):
                matches.add(match.group(0))
            continue
        pos = 0
        while True:
            match = regex.search(data, pos)
            if match is None:
                break
            start = match.start()
            if start == 0 or data[start - 1] not in _WORD_BYTES:
                matches.add(match.group(0))
                pos = match.end()
            else:
                # A real boundary match can still start after a non-word byte (such as '-') inside
                # the rejected span, so step past only the rejected start position.
                pos = start + 1
    return matches


@dataclass
class Inspector:
    needles: dict[str, bytes]
    patterns: dict[str, bytes]
    hits: list[Hit] = field(default_factory=list)
    files: int = 0
    bytes: int = 0
    _compiled_patterns: tuple[tuple[str, tuple[tuple[re.Pattern[bytes], bool], ...]], ...] | None = field(
        default=None, repr=False, compare=False)
    _clean_digests: dict[tuple[bytes, bool, tuple[tuple[str, tuple[bytes, ...]], ...]], tuple[int, int, int]] | None = field(
        default=None, repr=False, compare=False)

    def __post_init__(self) -> None:
        if self._compiled_patterns is None:
            self._compiled_patterns = compile_patterns(self.patterns)

    def inspect(self, where: str, data: bytes, *, extra: dict[str, tuple[bytes, ...]] | None = None, open_containers: bool = True) -> None:
        """Search ``data`` and, unless told not to, everything inside it."""
        self.files += 1
        budget = [MAX_EXPANDED]
        self._inspect(where, data, extra or {}, 0, budget, open_containers)

    def _search(self, where: str, data: bytes, extra: dict[str, tuple[bytes, ...]]) -> None:
        self.bytes += len(data)
        for what, value in self.needles.items():
            if value in data:
                self.hits.append(Hit(where, what))
        for what, values in extra.items():
            for value in values:
                if value in data:
                    self.hits.append(Hit(where, what, value, always=False))
        compiled = self._compiled_patterns if self._compiled_patterns is not None else compile_patterns(self.patterns)
        for what, steps in compiled:
            for match in _iter_pattern_matches(steps, data):
                self.hits.append(Hit(where, what, match, always=False))

    def _inspect(self, where: str, data: bytes, extra: dict[str, tuple[bytes, ...]], depth: int, budget: list[int], open_containers: bool) -> int:
        cache_key = None
        if self._clean_digests is not None and len(data) >= DEDUP_MIN_BYTES:
            extra_key = tuple(sorted(extra.items())) if extra else ()
            cache_key = (hashlib.sha256(data).digest(), open_containers, extra_key)
            cached = self._clean_digests.get(cache_key)
            if cached is not None:
                cached_bytes, subdepth, budget_used = cached
                if (subdepth == 0 or depth + subdepth <= MAX_DEPTH) and budget[0] >= budget_used:
                    budget[0] -= budget_used
                    self.bytes += cached_bytes
                    return depth + subdepth

        hits_before = len(self.hits)
        bytes_before = self.bytes
        budget_before = budget[0]
        max_depth = depth

        self._search(where, data, extra)
        if open_containers:
            kind = sniff(data)
            if kind == 'gzip stream':
                max_depth = self._inspect_gzip(where, data, extra, depth, budget)
            else:
                opener = OPENERS.get(kind) if kind else None
                if opener is not None:
                    if depth >= MAX_DEPTH:
                        self.hits.append(Hit(where, f'{kind} nested more than {MAX_DEPTH} deep; the scan cannot look inside it'))
                    else:
                        max_depth = depth + 1
                        try:
                            for name, member in opener(data, budget):
                                child_depth = self._inspect(f'{where}!{name}', member, extra, depth + 1, budget, True)
                                if child_depth > max_depth:
                                    max_depth = child_depth
                        except Unreadable as error:
                            self.hits.append(Hit(where, f'unreadable {kind} ({error}); the scan cannot look inside it'))
                elif kind in ALLOWED_OPAQUE:
                    pass
                elif kind is not None:
                    self.hits.append(Hit(where, f'{kind} the scan cannot open; add it to ALLOWED_OPAQUE with a reason, or do not publish it'))
                elif len(data) >= ENTROPY_MIN_BYTES and _exceeds_opaque_entropy(data):
                    self.hits.append(Hit(where, 'compressed or encrypted data in no format the scan knows; recognise its format in '
                                                'content.sniff() and either open it (OPENERS) or name it in ALLOWED_OPAQUE with a '
                                                'reason, or do not publish it'))

        if cache_key is not None and len(self.hits) == hits_before:
            self._clean_digests[cache_key] = (
                self.bytes - bytes_before,
                max_depth - depth,
                budget_before - budget[0],
            )
        return max_depth

    def _inspect_gzip(self, where: str, data: bytes, extra: dict[str, tuple[bytes, ...]], depth: int, budget: list[int]) -> int:
        if depth >= MAX_DEPTH:
            self.hits.append(Hit(where, f'gzip stream nested more than {MAX_DEPTH} deep; the scan cannot look inside it'))
            return depth
        max_depth = depth + 1
        mv = memoryview(data)
        offset = 0
        index = 0
        try:
            while offset < len(mv):
                member_name = f'gunzip#{index}' if index else 'gunzip'
                gunzip_where = f'{where}!{member_name}'
                reader = _BoundedGzipReader(mv, offset, budget)
                head = reader.peek(512)
                if head[257:262] == b'ustar' and depth + 1 < MAX_DEPTH:
                    child_depth = self._inspect_gzip_tar(gunzip_where, reader, extra, depth + 1, budget)
                else:
                    payload = reader.read()
                    child_depth = self._inspect(gunzip_where, payload, extra, depth + 1, budget, True)
                if child_depth > max_depth:
                    max_depth = child_depth
                offset = reader.next_offset
                index += 1
        except _GzipUnreadable as error:
            self.hits.append(Hit(where, f'unreadable gzip stream ({error}); the scan cannot look inside it'))
        return max_depth

    def _inspect_gzip_tar(self, gunzip_where: str, reader: _BoundedGzipReader, extra: dict[str, tuple[bytes, ...]],
                          tar_depth: int, budget: list[int]) -> int:
        """Stream a tar archive directly out of a gzip member without buffering the full tar."""
        max_depth = tar_depth + 1
        meta_parts: list[bytes] = []
        tar_end_offset = 0
        try:
            with tarfile.open(fileobj=reader, mode='r|', bufsize=_TAR_STREAM_BUFSIZE) as archive:
                for key, value in archive.pax_headers.items():
                    meta_parts.append(f'{key}={value}'.encode('utf-8', 'surrogateescape'))
                while True:
                    member = archive.next()
                    if member is None:
                        break
                    meta_parts.append(_tar_member_metadata(member))
                    if member.issym() or member.islnk():
                        child_depth = self._inspect(f'{gunzip_where}!{member.name} (link)', member.linkname.encode(),
                                                    extra, tar_depth + 1, budget, True)
                        if child_depth > max_depth:
                            max_depth = child_depth
                    elif member.isfile():
                        handle = archive.extractfile(member)
                        body = _read_tar_member(handle, member.issparse(), budget) if handle else b''
                        child_depth = self._inspect(f'{gunzip_where}!{member.name}', body, extra, tar_depth + 1, budget, True)
                        if child_depth > max_depth:
                            max_depth = child_depth
                    archive.members.clear()
                tar_end_offset = archive.offset
        except _GzipUnreadable:
            raise
        except (tarfile.TarError, Unreadable) as error:
            self.hits.append(Hit(gunzip_where, f'unreadable tar archive ({error}); the scan cannot look inside it'))
        if meta_parts:
            self._search(gunzip_where, b'\x00'.join(meta_parts), extra)
        # tarfile buffers up to _TAR_STREAM_BUFSIZE ahead of archive.offset and stops at the two
        # 512-byte zero EOF blocks; scan both those buffered bytes and any remaining gzip bytes so
        # trailing data after tar EOF is never missed and zlib verifies the gzip CRC32 trailer.
        pending = reader.tail_bytes(max(0, reader.bytes_returned - tar_end_offset))
        while True:
            trailing = reader.read(STEP)
            if not trailing:
                if pending:
                    self._search(gunzip_where, pending, extra)
                break
            if pending:
                trailing = pending + trailing
                pending = b''
            self._search(gunzip_where, trailing, extra)
        return max_depth


def _take(budget: list[int], size: int) -> None:
    budget[0] -= size
    if budget[0] < 0:
        raise Unreadable(f'it expands past {MAX_EXPANDED >> 30} GiB')


STEP = 1 << 24


def _inflate(decompressor, data: bytes, budget: list[int]) -> bytes:
    """Run a zlib decompressor over ``data`` to the end of its stream, within the budget."""
    out = []
    try:
        chunk = decompressor.decompress(data, STEP)
        while True:
            _take(budget, len(chunk))
            out.append(chunk)
            if decompressor.eof:
                break
            tail = decompressor.unconsumed_tail
            chunk = decompressor.decompress(tail, STEP)
            if not chunk and not tail:
                break
    except zlib.error as error:
        raise Unreadable(str(error)) from None
    if not decompressor.eof:
        raise Unreadable('the stream is truncated')
    return b''.join(out)


def _unpack(decompressor, data: bytes, budget: list[int]) -> bytes:
    """Run a bz2 or lzma decompressor over ``data`` to the end of its stream, within the budget."""
    out = []
    try:
        chunk = decompressor.decompress(data, STEP)
        while True:
            _take(budget, len(chunk))
            out.append(chunk)
            if decompressor.eof or decompressor.needs_input:
                break
            chunk = decompressor.decompress(b'', STEP)
    except (OSError, EOFError, ValueError, lzma.LZMAError) as error:
        raise Unreadable(str(error) or type(error).__name__) from None
    if not decompressor.eof:
        raise Unreadable('the stream is truncated')
    return b''.join(out)


def _gzip(data: bytes, budget: list[int]) -> Iterator[tuple[str, bytes]]:
    # A gzip file may hold several members back to back; each one is decompressed in turn.
    index = 0
    while data:
        decompressor = zlib.decompressobj(31)
        yield (f'gunzip#{index}' if index else 'gunzip'), _inflate(decompressor, data, budget)
        data = decompressor.unused_data.lstrip(b'\x00')
        index += 1


def _bzip2(data: bytes, budget: list[int]) -> Iterator[tuple[str, bytes]]:
    yield 'bunzip2', _unpack(bz2.BZ2Decompressor(), data, budget)


def _xz(data: bytes, budget: list[int]) -> Iterator[tuple[str, bytes]]:
    yield 'unxz', _unpack(lzma.LZMADecompressor(), data, budget)


class _BoundedGzipReader:
    """Streams one gzip member out of ``mv[start:]`` in bounded chunks while enforcing ``budget``."""

    def __init__(self, mv: memoryview, start: int, budget: list[int]) -> None:
        self._mv = mv
        self._pos = start
        self._budget = budget
        self._decompressor = zlib.decompressobj(31)
        self._buf = bytearray()
        self._recent = bytearray()
        self._tail_limit = _TAR_STREAM_BUFSIZE * 2
        self._eof = False
        self.bytes_returned = 0
        self.next_offset = start

    def _record_returned(self, out: bytes) -> bytes:
        n = len(out)
        if not n:
            return out
        self.bytes_returned += n
        if n >= self._tail_limit:
            self._recent = bytearray(out[-self._tail_limit:])
        else:
            self._recent.extend(out)
            if len(self._recent) > self._tail_limit:
                del self._recent[:-self._tail_limit]
        return out

    def tail_bytes(self, count: int) -> bytes:
        if count <= 0:
            return b''
        return bytes(self._recent[-count:])

    def _fill(self, target: int) -> None:
        while len(self._buf) < target and not self._eof:
            if self._decompressor.unconsumed_tail:
                src = self._decompressor.unconsumed_tail
            elif self._pos < len(self._mv):
                end = min(self._pos + _GZIP_IN_CHUNK_BYTES, len(self._mv))
                src = self._mv[self._pos:end]
                self._pos = end
            else:
                raise _GzipUnreadable('the stream is truncated')
            out_limit = min(STEP, max(target - len(self._buf), _GZIP_OUT_CHUNK_BYTES))
            try:
                out = self._decompressor.decompress(src, out_limit)
            except zlib.error as error:
                raise _GzipUnreadable(str(error)) from None
            if out:
                try:
                    _take(self._budget, len(out))
                except Unreadable as error:
                    raise _GzipUnreadable(str(error)) from None
                self._buf.extend(out)
            if self._decompressor.eof:
                self._eof = True
                unused = len(self._decompressor.unused_data)
                next_pos = self._pos - unused
                while next_pos < len(self._mv) and self._mv[next_pos] == 0:
                    next_pos += 1
                self.next_offset = next_pos
                break

    def peek(self, size: int) -> bytes:
        if len(self._buf) < size and not self._eof:
            self._fill(size)
        return bytes(self._buf[:size])

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            chunks = []
            if self._buf:
                chunks.append(bytes(self._buf))
                self._buf.clear()
            while not self._eof:
                self._fill(1)
                if self._buf:
                    chunks.append(bytes(self._buf))
                    self._buf.clear()
            return self._record_returned(b''.join(chunks))
        if size == 0:
            return b''
        if len(self._buf) < size and not self._eof:
            self._fill(size)
        if not self._buf:
            return b''
        if len(self._buf) <= size:
            out = bytes(self._buf)
            self._buf.clear()
            return self._record_returned(out)
        out = bytes(self._buf[:size])
        del self._buf[:size]
        return self._record_returned(out)


def _tar_member_metadata(member: tarfile.TarInfo) -> bytes:
    parts = [member.name.encode('utf-8', 'surrogateescape')]
    if member.linkname:
        parts.append(member.linkname.encode('utf-8', 'surrogateescape'))
    if member.uname:
        parts.append(member.uname.encode('utf-8', 'surrogateescape'))
    if member.gname:
        parts.append(member.gname.encode('utf-8', 'surrogateescape'))
    for key, value in member.pax_headers.items():
        parts.append(f'{key}={value}'.encode('utf-8', 'surrogateescape'))
    return b'\x00'.join(parts)


def _read_tar_member(handle, is_sparse: bool, budget: list[int]) -> bytes:
    chunks: list[bytes] = []
    while True:
        piece = handle.read(STEP)
        if not piece:
            break
        if is_sparse:
            # Sparse tar holes materialize zero bytes that did not come from the enclosing stream.
            _take(budget, len(piece))
        chunks.append(piece)
    return chunks[0] if len(chunks) == 1 else b''.join(chunks)


def _tar(data: bytes, budget: list[int]) -> Iterator[tuple[str, bytes]]:
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:') as archive:
            while True:
                member = archive.next()
                if member is None:
                    break
                if member.issym() or member.islnk():
                    # A link holds no data of its own, only its target's name.
                    yield f'{member.name} (link)', member.linkname.encode()
                elif member.isfile():
                    # Non-sparse members are already present verbatim in ``data`` (already budgeted
                    # by any enclosing decompressor); only sparse holes expand beyond ``data``.
                    handle = archive.extractfile(member)
                    yield member.name, _read_tar_member(handle, member.issparse(), budget) if handle else b''
                archive.members.clear()
    except tarfile.TarError as error:
        raise Unreadable(str(error)) from None


def _zip(data: bytes, budget: list[int]) -> Iterator[tuple[str, bytes]]:
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            for info in archive.infolist():
                if info.is_dir():
                    continue
                if info.flag_bits & 0x1:
                    raise Unreadable(f'{info.filename} is encrypted')
                _take(budget, info.file_size)
                yield info.filename, archive.read(info)
    except (zipfile.BadZipFile, zipfile.LargeZipFile, NotImplementedError, zlib.error, EOFError, OSError) as error:
        raise Unreadable(str(error) or type(error).__name__) from None


def _png(data: bytes, budget: list[int]) -> Iterator[tuple[str, bytes]]:
    position, image = 8, []
    while position + 8 <= len(data):
        length, kind = struct.unpack('>I4s', data[position:position + 8])
        body = data[position + 8:position + 8 + length]
        if len(body) != length:
            raise Unreadable(f'the {kind!r} chunk is truncated')
        position += 12 + length
        if kind == b'IDAT':
            image.append(body)
        elif kind == b'zTXt':
            keyword, _, rest = body.partition(b'\x00')
            yield f'zTXt {keyword.decode("latin-1")}', _inflate(zlib.decompressobj(), rest[1:], budget)
        elif kind == b'iTXt':
            keyword, _, rest = body.partition(b'\x00')
            if rest[:1] == b'\x01':
                text = rest[2:].split(b'\x00', 2)[-1]
                yield f'iTXt {keyword.decode("latin-1")}', _inflate(zlib.decompressobj(), text, budget)
        elif kind == b'IEND':
            break
    if image:
        yield 'image data', _inflate(zlib.decompressobj(), b''.join(image), budget)


def _icns(data: bytes, budget: list[int]) -> Iterator[tuple[str, bytes]]:
    total = min(struct.unpack('>I', data[4:8])[0], len(data))
    position = 8
    while position + 8 <= total:
        kind, length = struct.unpack('>4sI', data[position:position + 8])
        if length < 8 or position + length > total:
            raise Unreadable(f'the {kind!r} entry has a bad length')
        yield kind.decode('latin-1'), data[position + 8:position + length]
        position += length


OPENERS = {
    'zip archive': _zip,
    'gzip stream': _gzip,
    'bzip2 stream': _bzip2,
    'xz stream': _xz,
    'tar archive': _tar,
    'PNG image': _png,
    'icns icon': _icns,
}
