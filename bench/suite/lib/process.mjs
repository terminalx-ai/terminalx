// SPDX-License-Identifier: MIT
// Cross-platform process lifecycle, isolated temp homes, and OS RSS sampling.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_LINE_BYTES = 64 * 1024;
export const DEFAULT_MAX_STDERR_BYTES = 8 * 1024;

const SANITIZED_BASE_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TERM',
  'NODE_ENV',
  'LANG',
  'LC_ALL',
  'TZ',
];

const SANITIZED_WIN32_ENV_KEYS = [
  'SystemRoot',
  'SYSTEMROOT',
  'ComSpec',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'WINDIR',
];

/**
 * High-resolution elapsed time in milliseconds from a `process.hrtime.bigint()` start.
 *
 * @param {bigint} startNs
 * @returns {number}
 */
export function elapsedMs(startNs) {
  return Number(process.hrtime.bigint() - startNs) / 1e6;
}

/**
 * Sleep for `ms` milliseconds.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create an isolated temporary TERMINALX_HOME directory.
 *
 * @param {string} [prefix='terminalx-bench-']
 * @returns {Promise<string>}
 */
export async function createIsolatedHome(prefix = 'terminalx-bench-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * Best-effort recursive removal of a temporary directory.
 *
 * @param {string} dirPath
 */
export async function removeDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    await fs.rm(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Best-effort cleanup on Windows file locks or already-deleted dirs.
  }
}

/**
 * Tokenize a command string into argv (`[bin, ...args]`) supporting single and
 * double quotes without invoking a shell (`/bin/sh` or `cmd.exe`).
 *
 * @param {string} commandLine
 * @param {string} [platform=process.platform]
 * @returns {string[]}
 */
export function tokenizeCommandArgs(commandLine, platform = process.platform) {
  if (typeof commandLine !== 'string') {
    throw new Error('Command must be a non-empty string');
  }

  const tokens = [];
  let current = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < commandLine.length) {
        const next = commandLine[i + 1];
        if (next === '"' || (platform !== 'win32' && (next === '\\' || next === '$' || next === '`'))) {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\\' && platform !== 'win32') {
      if (i + 1 >= commandLine.length) {
        throw new Error('Unterminated escape sequence in command string');
      }
      current += commandLine[i + 1];
      i += 1;
      inToken = true;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    throw new Error(`Unterminated ${quote === "'" ? 'single' : 'double'} quote in command string`);
  }

  if (inToken) {
    tokens.push(current);
  }

  if (tokens.length === 0 || !tokens[0]) {
    throw new Error('Command string cannot be empty');
  }

  return tokens;
}

/**
 * Construct a minimal sanitized environment for spawning probe processes.
 * Only explicitly allowlisted base variables are inherited so credentials
 * (e.g. GITHUB_TOKEN, OPENAI_API_KEY, AWS_*) are never leaked.
 *
 * @param {Record<string, string | undefined | null>} [extraEnv={}]
 * @param {NodeJS.ProcessEnv} [baseEnv=process.env]
 * @param {string} [platform=process.platform]
 * @returns {Record<string, string>}
 */
export function buildSanitizedProbeEnv(
  extraEnv = {},
  baseEnv = process.env,
  platform = process.platform,
) {
  const sanitized = {};
  const allowlist =
    platform === 'win32'
      ? [...SANITIZED_BASE_ENV_KEYS, ...SANITIZED_WIN32_ENV_KEYS]
      : SANITIZED_BASE_ENV_KEYS;

  for (const key of allowlist) {
    const val = baseEnv?.[key];
    if (typeof val === 'string') {
      sanitized[key] = val;
    }
  }

  for (const [key, val] of Object.entries(extraEnv ?? {})) {
    if (typeof val === 'string') {
      sanitized[key] = val;
    }
  }

  return sanitized;
}

/**
 * Attach a single continuous, bounded UTF-8 line parser to a Readable stream.
 * Uses `StringDecoder('utf8')` so multi-byte characters split across chunks are
 * decoded cleanly, enforces `maxLineBytes` per line to bound memory, and flushes
 * any remaining non-empty trailing buffer on `end`.
 *
 * @param {import('node:stream').Readable | null | undefined} stream
 * @param {object} [options]
 * @param {number} [options.maxLineBytes=65536]
 * @param {(line: string) => void} [options.onLine]
 * @param {() => void} [options.onOverflow]
 * @param {() => void} [options.onEnd]
 * @returns {{ done: Promise<void>, detach: () => void }}
 */
export function attachBoundedLineParser(stream, options = {}) {
  const {
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    onLine,
    onOverflow,
    onEnd,
  } = options;

  if (!stream) {
    return { done: Promise.resolve(), detach: () => {} };
  }

  const decoder = new StringDecoder('utf8');
  let lineBuf = '';
  let lineBytes = 0;
  let overflowing = false;
  let finished = false;
  let detached = false;
  let resolveDone;

  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  function appendSegment(segment) {
    if (overflowing || segment.length === 0) return;
    const segBytes = Buffer.byteLength(segment, 'utf8');
    if (lineBytes + segBytes > maxLineBytes) {
      overflowing = true;
      lineBuf = '';
      lineBytes = 0;
      onOverflow?.();
      return;
    }
    lineBuf += segment;
    lineBytes += segBytes;
  }

  function emitLine() {
    if (!overflowing) {
      const line = lineBuf.endsWith('\r') ? lineBuf.slice(0, -1) : lineBuf;
      lineBuf = '';
      lineBytes = 0;
      onLine?.(line);
    } else {
      lineBuf = '';
      lineBytes = 0;
      overflowing = false;
    }
  }

  function consumeText(text) {
    if (!text || detached) return;
    let start = 0;
    while (start < text.length && !detached) {
      const nlIdx = text.indexOf('\n', start);
      if (nlIdx === -1) {
        appendSegment(text.slice(start));
        break;
      }
      appendSegment(text.slice(start, nlIdx));
      emitLine();
      start = nlIdx + 1;
    }
  }

  function finish(flushTrailing) {
    if (finished) return;
    finished = true;
    if (flushTrailing && !detached) {
      const tail = decoder.end();
      if (tail) consumeText(tail);
      if (!overflowing && lineBuf.length > 0) {
        emitLine();
      }
    }
    lineBuf = '';
    lineBytes = 0;
    overflowing = false;
    stream.off('data', onData);
    stream.off('end', handleEnd);
    stream.off('close', handleClose);
    if (!detached) {
      onEnd?.();
    }
    resolveDone();
  }

  function onData(chunk) {
    if (detached || finished) return;
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    consumeText(text);
  }

  function handleEnd() {
    finish(true);
  }

  function handleClose() {
    finish(true);
  }

  function onStreamError() {
    finish(false);
  }

  stream.on('error', onStreamError);
  stream.on('data', onData);
  stream.once('end', handleEnd);
  stream.once('close', handleClose);

  function detach() {
    if (detached) return;
    detached = true;
    stream.off('data', onData);
    stream.off('end', handleEnd);
    stream.off('close', handleClose);
    lineBuf = '';
    lineBytes = 0;
    overflowing = false;
    if (!finished) {
      finished = true;
      resolveDone();
    }
  }

  return { done, detach };
}

/**
 * Drain a Readable stream (typically `stderr`) into a bounded UTF-8 ring buffer
 * so the child process can never deadlock on a full OS pipe buffer.
 *
 * @param {import('node:stream').Readable | null | undefined} stream
 * @param {number} [maxBytes=8192]
 * @returns {{ getText: () => string, done: Promise<void>, detach: () => void }}
 */
export function attachBoundedRingBuffer(stream, maxBytes = DEFAULT_MAX_STDERR_BYTES) {
  if (!stream) {
    return { getText: () => '', done: Promise.resolve(), detach: () => {} };
  }

  const decoder = new StringDecoder('utf8');
  let buf = '';
  let finished = false;
  let resolveDone;

  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  function pushText(text) {
    if (!text) return;
    buf += text;
    if (buf.length > maxBytes) {
      buf = buf.slice(-maxBytes);
    }
  }

  function finish() {
    if (finished) return;
    finished = true;
    const tail = decoder.end();
    if (tail) pushText(tail);
    stream.off('data', onData);
    stream.off('end', finish);
    stream.off('close', finish);
    resolveDone();
  }

  function onData(chunk) {
    if (finished) return;
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    pushText(text);
  }

  stream.on('error', finish);
  stream.on('data', onData);
  stream.once('end', finish);
  stream.once('close', finish);

  return {
    getText: () => buf,
    done,
    detach: () => {
      stream.off('data', onData);
      stream.off('end', finish);
      stream.off('close', finish);
      if (!finished) {
        finished = true;
        resolveDone();
      }
    },
  };
}

/**
 * Check whether an OS process with the given PID is currently alive.
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists even though we cannot signal it.
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

/**
 * Check whether any process in the given POSIX process group (`-pgid`) is still
 * alive. Falls back to `isProcessAlive(pgid)` on Windows.
 *
 * @param {number} pgid
 * @returns {boolean}
 */
export function isProcessGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  if (process.platform === 'win32') {
    return isProcessAlive(pgid);
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

/**
 * Wait until a PID is no longer alive (polling briefly).
 *
 * @param {number} pid
 * @param {number} [timeoutMs=1500]
 * @returns {Promise<boolean>} true if dead before timeout
 */
export async function waitForPidDead(pid, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(25);
  }
  return !isProcessAlive(pid);
}

/**
 * Wait until an entire POSIX process group (`-pgid`) and its leader PID are no
 * longer alive (`ESRCH`). Falls back to `waitForPidDead` on Windows.
 *
 * @param {number} pgid
 * @param {number} [timeoutMs=1500]
 * @returns {Promise<boolean>} true if the entire process group is gone
 */
export async function waitForProcessGroupDead(pgid, timeoutMs = 1500) {
  if (!Number.isInteger(pgid) || pgid <= 0) return true;
  if (process.platform === 'win32') {
    return waitForPidDead(pgid, timeoutMs);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid) && !isProcessAlive(pgid)) return true;
    await sleep(25);
  }
  return !isProcessGroupAlive(pgid) && !isProcessAlive(pgid);
}

/**
 * Wait until a process exits or the timeout elapses.
 *
 * @param {import('node:child_process').ChildProcess} child
 * @param {number} [timeoutMs=3000]
 * @returns {Promise<{ exited: boolean, code: number | null, signal: NodeJS.Signals | null }>}
 */
export function waitForChildExit(child, timeoutMs = 3000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      exited: true,
      code: child.exitCode,
      signal: child.signalCode,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off('exit', onExit);
      resolve({ exited: false, code: child.exitCode, signal: child.signalCode });
    }, timeoutMs);
    timer.unref?.();

    function onExit(code, signal) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exited: true, code, signal });
    }

    child.once('exit', onExit);
  });
}

/**
 * Gracefully terminate a child process, escalating to SIGKILL if needed,
 * and verify the process is gone.
 *
 * @param {import('node:child_process').ChildProcess} child
 * @param {number} [graceMs=1500]
 * @returns {Promise<boolean>} true if process is confirmed terminated
 */
export async function terminateChild(child, graceMs = 1500) {
  if (!child) return true;
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // Already dead.
  }

  const graceful = await waitForChildExit(child, graceMs);
  if (graceful.exited) return true;

  try {
    child.kill('SIGKILL');
  } catch {
    // Already dead.
  }

  const forced = await waitForChildExit(child, 1500);
  if (forced.exited) return true;
  return child.pid ? !isProcessAlive(child.pid) : true;
}

/**
 * Terminate a detached child process and its entire process group (POSIX `-pid`
 * checked until `ESRCH`, escalating `SIGTERM` -> `SIGKILL`) or process tree
 * (Windows `taskkill /PID <pid> /T /F` always invoked even if the leader exited).
 *
 * @param {import('node:child_process').ChildProcess} child
 * @param {number} [graceMs=1500]
 * @returns {Promise<boolean>} true if the entire process group/tree is confirmed terminated
 */
export async function terminateProcessGroup(child, graceMs = 1500) {
  if (!child) return true;
  const pid = child.pid;

  if (!pid) {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    const res = await waitForChildExit(child, graceMs);
    return res.exited;
  }

  if (process.platform === 'win32') {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already dead.
      }
      await waitForChildExit(child, graceMs);
    }

    // Always reap the entire process tree on Windows even if the leader exited.
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        timeout: 3000,
      });
    } catch {
      // Tree may already be gone; fall through to final verification.
    }

    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already dead.
      }
      await waitForChildExit(child, 1500);
    }

    return waitForPidDead(pid, 1500);
  }

  // POSIX: never bail early on leader exit alone; descendants in `-pid` may still run.
  const leaderRunning = () => child.exitCode === null && child.signalCode === null;
  if (!leaderRunning() && !isProcessGroupAlive(pid) && !isProcessAlive(pid)) {
    return true;
  }

  const signalGroup = (sig) => {
    try {
      process.kill(-pid, sig);
    } catch {
      // Group may already be gone or not a group leader.
    }
    if (leaderRunning() || isProcessAlive(pid)) {
      try {
        child.kill(sig);
      } catch {
        // Already dead.
      }
    }
  };

  if (graceMs > 0) {
    signalGroup('SIGTERM');
    const deadline = Date.now() + graceMs;
    if (leaderRunning()) {
      await waitForChildExit(child, graceMs);
    }
    const remaining = Math.max(0, deadline - Date.now());
    const groupDead = await waitForProcessGroupDead(pid, remaining);
    if (groupDead && !leaderRunning()) {
      return true;
    }
  }

  signalGroup('SIGKILL');
  if (leaderRunning()) {
    await waitForChildExit(child, 1500);
  }
  return waitForProcessGroupDead(pid, 1500);
}

/**
 * Terminate a process group by PGID (without a ChildProcess handle), escalating
 * from SIGTERM to SIGKILL on POSIX or running `taskkill /PID <pgid> /T /F` on Windows.
 *
 * @param {number} pgid
 * @param {number} [graceMs=500]
 * @returns {Promise<boolean>}
 */
export async function forceKillProcessGroup(pgid, graceMs = 500) {
  if (!Number.isInteger(pgid) || pgid <= 0) return true;

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(pgid), '/T', '/F'], {
        timeout: 3000,
      });
    } catch {
      // Ignore if already gone.
    }
    return waitForPidDead(pgid, 1500);
  }

  if (!isProcessGroupAlive(pgid) && !isProcessAlive(pgid)) return true;

  const signalBoth = (sig) => {
    try {
      process.kill(-pgid, sig);
    } catch {
      // Ignore ESRCH.
    }
    try {
      process.kill(pgid, sig);
    } catch {
      // Ignore ESRCH.
    }
  };

  if (graceMs > 0) {
    signalBoth('SIGTERM');
    if (await waitForProcessGroupDead(pgid, graceMs)) {
      return true;
    }
  }

  signalBoth('SIGKILL');
  return waitForProcessGroupDead(pgid, 1500);
}

/**
 * Sample Resident Set Size (RSS) in kilobytes for an arbitrary PID across
 * Linux (`/proc/<pid>/status`), macOS (`ps -o rss=`), and Windows (PowerShell).
 *
 * @param {number} pid
 * @returns {Promise<number | null>} RSS in KiB, or null if unavailable
 */
export async function sampleProcessRssKb(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;

  const platform = process.platform;

  if (platform === 'linux') {
    try {
      const content = await fs.readFile(`/proc/${pid}/status`, 'utf8');
      const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(content);
      if (match) {
        return Number.parseInt(match[1], 10);
      }
    } catch {
      return null;
    }
    return null;
  }

  if (platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('ps', ['-o', 'rss=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2000,
      });
      const val = Number.parseInt(stdout.trim(), 10);
      return Number.isFinite(val) && val > 0 ? val : null;
    } catch {
      return null;
    }
  }

  if (platform === 'win32') {
    try {
      const psCmd = `(Get-Process -Id ${pid} -ErrorAction Stop).WorkingSet64`;
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psCmd],
        { encoding: 'utf8', timeout: 3000 },
      );
      const bytes = Number.parseInt(stdout.trim(), 10);
      if (Number.isFinite(bytes) && bytes > 0) {
        return Math.round(bytes / 1024);
      }
    } catch {
      try {
        const wmiCmd = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").WorkingSetSize`;
        const { stdout } = await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', wmiCmd],
          { encoding: 'utf8', timeout: 3000 },
        );
        const bytes = Number.parseInt(stdout.trim(), 10);
        if (Number.isFinite(bytes) && bytes > 0) {
          return Math.round(bytes / 1024);
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  return null;
}

/**
 * Spawn a process and wait for a line matching `readyPattern` on stdout (or stderr
 * if `matchStderr` is true). Returns timing, child handle, and matched line.
 *
 * When `onLine` is provided, ONE single continuous bounded UTF-8 line parser stays
 * attached to stdout (and stderr when `matchStderr` is true) from spawn through
 * stream `end`/`close` without ever detaching/re-attaching at the readiness boundary,
 * ensuring zero dropped frames and flushing trailing partial lines on `end`.
 *
 * On readiness timeout, the spawned child process (or its process group when
 * `detached` is true) is immediately terminated (`SIGTERM` -> `SIGKILL`) and
 * reaped before rejecting the promise so no live or orphan processes leak.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {object} options
 * @param {RegExp} options.readyPattern
 * @param {number} [options.timeoutMs=15000]
 * @param {number} [options.terminateGraceMs=500]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.cwd]
 * @param {boolean} [options.matchStderr=false]
 * @param {boolean} [options.detached=false]
 * @param {number} [options.maxLineBytes=65536]
 * @param {number} [options.maxStderrBytes=8192]
 * @param {(child: import('node:child_process').ChildProcess) => void} [options.onSpawn]
 * @param {(line: string, stream: 'stdout' | 'stderr') => void} [options.onLine]
 * @param {(stream: 'stdout' | 'stderr') => void} [options.onOverflow]
 * @param {(stream: 'stdout' | 'stderr') => void} [options.onEnd]
 */
export function spawnAndWaitForReady(command, args, options) {
  const {
    readyPattern,
    timeoutMs = 15000,
    terminateGraceMs = 500,
    env = process.env,
    cwd = process.cwd(),
    matchStderr = false,
    detached = false,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
    onSpawn,
    onLine,
    onOverflow,
    onEnd,
  } = options;

  const keepContinuousParser = typeof onLine === 'function';
  const startNs = process.hrtime.bigint();
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached,
    windowsHide: true,
    shell: false,
  });
  child.stdin?.on('error', () => {});
  onSpawn?.(child);

  const terminateSpawned = () =>
    detached
      ? terminateProcessGroup(child, terminateGraceMs)
      : terminateChild(child, terminateGraceMs);

  return new Promise((resolve, reject) => {
    let settled = false;
    let stderrTail = '';

    function appendStderrTail(text) {
      if (!text) return;
      stderrTail += text;
      if (stderrTail.length > maxStderrBytes) {
        stderrTail = stderrTail.slice(-maxStderrBytes);
      }
    }

    function destroyStdio() {
      try {
        child.stdin?.destroy();
      } catch {
        // Ignore.
      }
      try {
        child.stdout?.destroy();
      } catch {
        // Ignore.
      }
      try {
        child.stderr?.destroy();
      } catch {
        // Ignore.
      }
    }

    function handleParsedLine(line, streamName) {
      if (streamName === 'stderr') {
        appendStderrTail(`${line}\n`);
      }
      onLine?.(line, streamName);
      if (!settled && (streamName === 'stdout' || matchStderr) && readyPattern.test(line)) {
        settled = true;
        const readyMs = elapsedMs(startNs);
        cleanupReadinessHandlers();
        if (!keepContinuousParser) {
          detachStreams();
        }
        resolve({
          child,
          readyMs,
          line,
          stream: streamName,
          stdoutDone: stdoutParser.done,
          stderrDone: stderrHandle.done,
          getStderrTail: () => (stderrRing ? stderrRing.getText() : stderrTail),
          detachStreams,
        });
      }
    }

    const stdoutParser = attachBoundedLineParser(child.stdout, {
      maxLineBytes,
      onLine: (line) => handleParsedLine(line, 'stdout'),
      onOverflow: () => onOverflow?.('stdout'),
      onEnd: () => onEnd?.('stdout'),
    });

    let stderrRing = null;
    const stderrHandle =
      matchStderr || keepContinuousParser
        ? attachBoundedLineParser(child.stderr, {
            maxLineBytes,
            onLine: (line) => handleParsedLine(line, 'stderr'),
            onOverflow: () => onOverflow?.('stderr'),
            onEnd: () => onEnd?.('stderr'),
          })
        : (stderrRing = attachBoundedRingBuffer(child.stderr, maxStderrBytes));

    function detachStreams() {
      stdoutParser.detach();
      stderrHandle.detach();
    }

    function cleanupReadinessHandlers() {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onExit);
    }

    function getStderrSnippet() {
      const text = stderrRing ? stderrRing.getText() : stderrTail;
      return text.slice(-400);
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupReadinessHandlers();
      detachStreams();
      destroyStdio();
      const timeoutErr = new Error(
        `Timed out after ${timeoutMs}ms waiting for ready marker ${readyPattern}. stderr: ${getStderrSnippet()}`,
      );
      if (child.pid) {
        timeoutErr.pid = child.pid;
      }
      void terminateSpawned()
        .catch(() => {})
        .finally(() => {
          reject(timeoutErr);
        });
    }, timeoutMs);

    function onError(err) {
      if (settled) return;
      settled = true;
      cleanupReadinessHandlers();
      detachStreams();
      destroyStdio();
      if (child.pid && (child.exitCode === null && child.signalCode === null)) {
        void terminateSpawned()
          .catch(() => {})
          .finally(() => {
            reject(err);
          });
      } else {
        reject(err);
      }
    }

    function onExit(code, signal) {
      if (settled) return;
      settled = true;
      cleanupReadinessHandlers();
      detachStreams();
      reject(
        new Error(
          `Process exited before ready (code=${code}, signal=${signal}). stderr: ${getStderrSnippet()}`,
        ),
      );
    }

    child.once('error', onError);
    child.once('exit', onExit);
  });
}
