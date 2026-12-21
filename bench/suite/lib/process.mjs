// SPDX-License-Identifier: MIT
// Cross-platform process lifecycle, isolated temp homes, and OS RSS sampling.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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
 * Terminate a detached child process and its entire process group (if detached
 * on Unix, or process tree on Windows), escalating to SIGKILL if needed.
 *
 * @param {import('node:child_process').ChildProcess} child
 * @param {number} [graceMs=1500]
 * @returns {Promise<boolean>} true if process is confirmed terminated
 */
export async function terminateProcessGroup(child, graceMs = 1500) {
  if (!child) return true;
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }

  const pid = child.pid;
  const signalGroup = (sig) => {
    if (process.platform !== 'win32' && pid) {
      try {
        process.kill(-pid, sig);
      } catch {
        // Fallback to direct child signal if not a process group leader.
      }
    }
    try {
      child.kill(sig);
    } catch {
      // Already dead.
    }
  };

  signalGroup('SIGTERM');
  const graceful = await waitForChildExit(child, graceMs);
  if (graceful.exited) return true;

  if (process.platform === 'win32' && pid) {
    try {
      await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        timeout: 3000,
      });
    } catch {
      // Fallback to SIGKILL below.
    }
  }

  signalGroup('SIGKILL');
  const forced = await waitForChildExit(child, 1500);
  if (forced.exited) return true;
  return pid ? !isProcessAlive(pid) : true;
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
 * On readiness timeout, the spawned child process is immediately terminated
 * (`SIGTERM` -> `SIGKILL`) and reaped before rejecting the promise so no live
 * or orphan child processes leak.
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
 * @param {(child: import('node:child_process').ChildProcess) => void} [options.onSpawn]
 * @param {(line: string, stream: 'stdout' | 'stderr') => void} [options.onLine]
 */
export function spawnAndWaitForReady(command, args, options) {
  const {
    readyPattern,
    timeoutMs = 15000,
    terminateGraceMs = 500,
    env = process.env,
    cwd = process.cwd(),
    matchStderr = false,
    onSpawn,
    onLine,
  } = options;

  const startNs = process.hrtime.bigint();
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  onSpawn?.(child);

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';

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

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyStdio();
      const timeoutErr = new Error(
        `Timed out after ${timeoutMs}ms waiting for ready marker ${readyPattern}. stderr: ${stderrBuf.slice(-400)}`,
      );
      if (child.pid) {
        timeoutErr.pid = child.pid;
      }
      void terminateChild(child, terminateGraceMs)
        .catch(() => {})
        .finally(() => {
          reject(timeoutErr);
        });
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('error', onError);
      child.off('exit', onExit);
    }

    function checkLines(buf, isErr) {
      const lines = buf.split(/\r?\n/);
      const remainder = lines.pop() ?? '';
      const streamName = isErr ? 'stderr' : 'stdout';
      let matchedLine = null;
      for (const line of lines) {
        onLine?.(line, streamName);
        if (matchedLine === null && readyPattern.test(line)) {
          matchedLine = line;
        }
      }
      if (matchedLine !== null && !settled) {
        settled = true;
        const readyMs = elapsedMs(startNs);
        cleanup();
        resolve({ child, readyMs, line: matchedLine, stream: streamName });
      }
      return remainder;
    }

    function onStdout(chunk) {
      stdoutBuf += chunk.toString('utf8');
      stdoutBuf = checkLines(stdoutBuf, false);
    }

    function onStderr(chunk) {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      if (matchStderr) {
        stderrBuf = checkLines(stderrBuf, true);
      }
    }

    function onError(err) {
      if (settled) return;
      settled = true;
      cleanup();
      destroyStdio();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        void terminateChild(child, terminateGraceMs)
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
      cleanup();
      reject(
        new Error(
          `Process exited before ready (code=${code}, signal=${signal}). stderr: ${stderrBuf.slice(-400)}`,
        ),
      );
    }

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}
