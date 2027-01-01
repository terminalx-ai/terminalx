"""Running commands, and the JSON records each step leaves in the release directory."""
from __future__ import annotations

import datetime
import hashlib
import json
import os
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import IO, Mapping, Sequence

from .config import ReleaseError

DETACH_RETRY_DELAYS: tuple[float, ...] = (1.0, 2.0, 4.0)


def _decode_stream(data: str | bytes | None) -> str:
    if data is None:
        return ''
    if isinstance(data, bytes):
        return data.decode('utf-8', 'replace').strip()
    return data.strip()


def _combine_output(stdout: str, stderr: str) -> str:
    if stdout and stderr:
        return f'{stdout}\n{stderr}'
    return stdout or stderr


@dataclass
class Result:
    code: int
    output: str
    stdout: str = ''
    stderr: str = ''

    def __post_init__(self) -> None:
        # Fake runners in tests often construct Result(code, output) positionally.
        # When stdout and stderr are not provided separately, mirror output into stdout so
        # JSON callers preferring result.stdout work identically with real and fake runners.
        if not self.stdout and not self.stderr and self.output:
            self.stdout = self.output


@dataclass
class Runner:
    """Runs commands. A command marked ``mutates`` changes something outside this machine (a tag,
    a push, a GitHub release); in a dry run it is printed and not run, and reports success."""

    dry_run: bool = False
    mutations: list[list[str]] = field(default_factory=list)
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False, repr=False, compare=False)

    def run(self, args: Sequence[object], *, cwd: Path | None = None, env: Mapping[str, str] | None = None,
            check: bool = True, mutates: bool = False, log: IO[str] | None = None,
            timeout: float | None = None) -> Result:
        argv = [str(a) for a in args]
        if mutates:
            with self._lock:
                self.mutations.append(argv)
            if self.dry_run:
                print('[dry run] would run: ' + ' '.join(argv), flush=True)
                return Result(0, '')
        if timeout is None:
            result = self.execute(argv, cwd=cwd, env=env, log=log)
        else:
            result = self.execute(argv, cwd=cwd, env=env, log=log, timeout=timeout)
        if check and result.code:
            raise ReleaseError(f'{" ".join(argv[:2])} exited {result.code}: {result.output[-2000:]}')
        return result

    def execute(self, argv: list[str], *, cwd: Path | None, env: Mapping[str, str] | None,
                log: IO[str] | None, timeout: float | None = None) -> Result:
        try:
            if log is not None:
                completed = subprocess.run(argv, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT,
                                           text=True, timeout=timeout)
                return Result(completed.returncode, '')
            completed = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired as error:
            stdout = _decode_stream(error.stdout)
            stderr = _decode_stream(error.stderr)
            note = f'timed out after {timeout:g}s' if timeout is not None else 'timed out'
            stderr = _combine_output(stderr, note)
            return Result(124, _combine_output(stdout, stderr), stdout=stdout, stderr=stderr)
        stdout = completed.stdout.strip()
        stderr = completed.stderr.strip()
        return Result(completed.returncode, _combine_output(stdout, stderr), stdout=stdout, stderr=stderr)

    def out(self, *args: object, **kwargs) -> str:
        return self.run(args, **kwargs).output

    def capture(self, args: Sequence[object], *, cwd: Path | None = None, input: bytes = b'',
                timeout: float | None = None) -> bytes:
        """A read-only command's standard output as bytes (file contents, binary or not)."""
        argv = [str(a) for a in args]
        if timeout is None:
            code, output, errors = self.execute_bytes(argv, cwd=cwd, input=input)
        else:
            code, output, errors = self.execute_bytes(argv, cwd=cwd, input=input, timeout=timeout)
        if code:
            raise ReleaseError(f'{" ".join(argv[:2])} exited {code}: {errors[-2000:]}')
        return output

    def execute_bytes(self, argv: list[str], *, cwd: Path | None, input: bytes,
                      timeout: float | None = None) -> tuple[int, bytes, str]:
        try:
            completed = subprocess.run(argv, cwd=cwd, input=input, capture_output=True, timeout=timeout)
        except subprocess.TimeoutExpired as error:
            stderr = _decode_stream(error.stderr)
            note = f'timed out after {timeout:g}s' if timeout is not None else 'timed out'
            return 124, b'', _combine_output(stderr, note)
        return completed.returncode, completed.stdout, completed.stderr.decode('utf-8', 'replace').strip()


def now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def tail_lines(path: Path, count: int) -> str:
    """Return at most the last ``count`` lines of ``path`` by seeking backwards from EOF so
    multi-megabyte build or test logs are never loaded completely into memory."""
    if count <= 0:
        return ''
    chunk_size = 8192
    with path.open('rb') as handle:
        handle.seek(0, os.SEEK_END)
        position = handle.tell()
        if position == 0:
            return ''
        chunks: list[bytes] = []
        newlines = 0
        while position > 0 and newlines <= count:
            read_size = min(chunk_size, position)
            position -= read_size
            handle.seek(position)
            chunk = handle.read(read_size)
            chunks.append(chunk)
            newlines += chunk.count(b'\n')
    text = b''.join(reversed(chunks)).decode('utf-8', 'replace')
    return '\n'.join(text.splitlines()[-count:])


def detach_dmg(runner: Runner, mount: Path, *, delays: Sequence[float] | None = None) -> None:
    """Detach a mounted DMG, retrying transient Spotlight or Finder busy errors before forcing."""
    retry_delays = DETACH_RETRY_DELAYS if delays is None else tuple(delays)
    result = runner.run(['hdiutil', 'detach', mount], check=False, timeout=60)
    if result.code == 0:
        return
    for wait in retry_delays:
        if wait > 0:
            time.sleep(wait)
        result = runner.run(['hdiutil', 'detach', mount], check=False, timeout=60)
        if result.code == 0:
            return
    runner.run(['hdiutil', 'detach', '-force', mount], check=True, timeout=60)


def write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + '\n')


def read_record(path: Path, step: str) -> dict:
    """A record another step wrote. Missing means that step has not run (or not passed)."""
    if not path.is_file():
        raise ReleaseError(f'{path.name} is missing: run the {step} step first')
    return json.loads(path.read_text())


def require(condition: object, message: str) -> None:
    if not condition:
        raise ReleaseError(message)
