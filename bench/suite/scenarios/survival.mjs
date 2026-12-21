// SPDX-License-Identifier: MIT
// Scenario: survival — daemon/session continuity across simulated runtime
// restart / exec() handover, verifying zero dropped sequence numbers and zero
// orphan/ghost child PIDs after teardown.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachBoundedLineParser,
  attachBoundedRingBuffer,
  buildSanitizedProbeEnv,
  createIsolatedHome,
  DEFAULT_MAX_LINE_BYTES,
  DEFAULT_MAX_STDERR_BYTES,
  elapsedMs,
  forceKillProcessGroup,
  isProcessAlive,
  isProcessGroupAlive,
  removeDirSafe,
  sleep,
  spawnAndWaitForReady,
  terminateProcessGroup,
  tokenizeCommandArgs,
  waitForChildExit,
  waitForPidDead,
  waitForProcessGroupDead,
} from '../lib/process.mjs';
import { summarizeSamples } from '../stats.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SURVIVAL_DAEMON = path.resolve(__dirname, '..', 'fixtures', 'survival-daemon.mjs');

const MAX_ANOMALIES = 32;
const MAX_SAMPLE_EDGE = 8;

export const id = 'survival';
export const name = 'Daemon Restart & Session Survival';
export const description =
  'Verifies session stream continuity across a runtime restart / exec() handover, measuring handoff duration while asserting zero dropped sequence numbers and zero orphan child PIDs after teardown.';

/**
 * Parse a single JSON-lines frame containing an integer `seq` field.
 *
 * @param {string} line
 * @returns {{ seq: number, [key: string]: unknown } | null}
 */
export function parseSequenceLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== '{') return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.seq === 'number' &&
      Number.isInteger(parsed.seq)
    ) {
      return parsed;
    }
  } catch {
    // Ignore non-JSON lines.
  }
  return null;
}

/**
 * Compute sequence continuity metrics across an ordered list of observed frames.
 *
 * @param {Array<{ seq: number }>} frames
 * @param {object} [options]
 * @param {boolean} [options.expectStartAtOne=false]
 */
export function analyzeSequenceStream(frames, options = {}) {
  const { expectStartAtOne = false } = options;
  const validFrames = frames.filter(
    (f) => f && typeof f.seq === 'number' && Number.isInteger(f.seq),
  );
  const framesObserved = validFrames.length;
  let droppedSequences = 0;
  let duplicateSequences = 0;

  if (framesObserved === 0) {
    return {
      framesObserved: 0,
      droppedSequences: expectStartAtOne ? 1 : 0,
      duplicateSequences: 0,
    };
  }

  if (expectStartAtOne && validFrames[0].seq !== 1) {
    droppedSequences += Math.max(1, validFrames[0].seq - 1);
  }

  for (let i = 1; i < framesObserved; i += 1) {
    const diff = validFrames[i].seq - validFrames[i - 1].seq;
    if (diff > 1) {
      droppedSequences += diff - 1;
    } else if (diff <= 0) {
      duplicateSequences += 1;
    }
  }

  return {
    framesObserved,
    droppedSequences,
    duplicateSequences,
  };
}

async function writeJsonAtomic(filePath, payload) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function readStreamFrames(streamPath) {
  try {
    const raw = await fs.readFile(streamPath, 'utf8');
    const frames = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        frames.push(JSON.parse(trimmed));
      } catch {
        // Skip incomplete trailing line if mid-write.
      }
    }
    return frames;
  } catch {
    return [];
  }
}

async function waitForJsonFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return JSON.parse(raw);
    } catch {
      // Not ready yet.
    }
    await sleep(10);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${path.basename(filePath)}`);
}

async function waitForFramesCondition(streamPath, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const frames = await readStreamFrames(streamPath);
    if (predicate(frames)) {
      return frames;
    }
    await sleep(8);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for expected stream frames`);
}

async function waitWithTimeout(promise, timeoutMs) {
  if (!promise) return;
  let timer = null;
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function forceKillIfAlive(pid) {
  if (!pid || !isProcessAlive(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Ignore.
  }
}

/**
 * Count orphan PIDs and process groups after teardown.
 * Checks POSIX process group liveness (`process.kill(-pgid, 0)`) for every
 * spawned process group as well as individual tracked PIDs.
 *
 * @param {number[]} trackedPids
 * @param {number[]} trackedProcessGroups
 * @param {number} [timeoutMs=2000]
 * @returns {Promise<number>}
 */
async function countOrphans(trackedPids, trackedProcessGroups, timeoutMs = 2000) {
  let orphanCount = 0;
  const checkedGroupLeaders = new Set();

  for (const pgid of trackedProcessGroups) {
    if (!Number.isInteger(pgid) || pgid <= 0 || checkedGroupLeaders.has(pgid)) continue;
    checkedGroupLeaders.add(pgid);
    const dead = await waitForProcessGroupDead(pgid, timeoutMs);
    if (!dead || isProcessGroupAlive(pgid) || isProcessAlive(pgid)) {
      orphanCount += 1;
    }
  }

  for (const pid of trackedPids) {
    if (!Number.isInteger(pid) || pid <= 0 || checkedGroupLeaders.has(pid)) continue;
    const dead = await waitForPidDead(pid, timeoutMs);
    if (!dead || isProcessAlive(pid)) {
      orphanCount += 1;
    }
  }

  return orphanCount;
}

async function runSyntheticSurvivalIteration(timeoutMs) {
  const tempHome = await createIsolatedHome('txb-s-');
  const streamPath = path.join(tempHome, 'stream.ndjson');
  const iterationPids = [];
  const trackedProcessGroups = [];
  let gen1Proc = null;

  try {
    const { child, line: readyLine } = await spawnAndWaitForReady(
      process.execPath,
      [SURVIVAL_DAEMON, '--home', tempHome, '--gen', '1'],
      {
        readyPattern: /"event"\s*:\s*"daemon_ready"/,
        timeoutMs,
        detached: process.platform !== 'win32',
      },
    );
    gen1Proc = child;
    const gen1Info = JSON.parse(readyLine);
    iterationPids.push(gen1Info.pid, gen1Info.childPid);
    trackedProcessGroups.push(gen1Info.pid);

    // Wait for at least 5 live frames from generation 1.
    await waitForFramesCondition(
      streamPath,
      (frames) => frames.filter((f) => f.gen === 1).length >= 5,
      timeoutMs,
    );

    // Trigger simulated runtime restart / exec() handover.
    const handoffStartNs = process.hrtime.bigint();
    await writeJsonAtomic(path.join(tempHome, 'cmd-gen-1.json'), { cmd: 'handover' });

    // Wait for first post-handover frame emitted by generation 2.
    await waitForFramesCondition(
      streamPath,
      (frames) => frames.some((f) => f.gen === 2),
      timeoutMs,
    );
    const handoffMs = elapsedMs(handoffStartNs);

    const handoverReply = await waitForJsonFile(
      path.join(tempHome, 'handover-gen-1.json'),
      timeoutMs,
    );
    iterationPids.push(handoverReply.nextPid, handoverReply.nextChildPid);
    trackedProcessGroups.push(handoverReply.nextPid);

    // Collect at least 5 frames from generation 2 after handover.
    await waitForFramesCondition(
      streamPath,
      (frames) => frames.filter((f) => f.gen === 2).length >= 5,
      timeoutMs,
    );

    // Request clean teardown of generation 2 and its child worker.
    await writeJsonAtomic(path.join(tempHome, 'cmd-gen-2.json'), { cmd: 'shutdown' });
    await waitForJsonFile(path.join(tempHome, 'shutdown-gen-2.json'), timeoutMs);

    // Verify all 4 PIDs AND both daemon process groups exited cleanly.
    const orphanPids = await countOrphans(iterationPids, trackedProcessGroups, 2000);

    // Validate complete sequence continuity across both sides of the handover.
    const allFrames = await readStreamFrames(streamPath);
    const framesBeforeRestart = allFrames.filter((f) => f.gen === 1).length;
    const framesAfterRestart = allFrames.filter((f) => f.gen === 2).length;
    const { framesObserved, droppedSequences, duplicateSequences } = analyzeSequenceStream(
      allFrames,
      { expectStartAtOne: true },
    );

    const failureReasons = [];
    if (framesBeforeRestart <= 0) failureReasons.push('no frames observed before restart');
    if (framesAfterRestart <= 0) failureReasons.push('no frames observed after restart');
    if (droppedSequences > 0) failureReasons.push(`${droppedSequences} dropped sequence(s)`);
    if (duplicateSequences > 0) failureReasons.push(`${duplicateSequences} duplicate sequence(s)`);

    return {
      handoffMs,
      droppedSequences,
      duplicateSequences,
      orphanPids,
      generationTransitioned: framesBeforeRestart > 0 && framesAfterRestart > 0,
      totalFrames: framesObserved,
      framesBeforeRestart,
      framesAfterRestart,
      sequenceProbeSupported: true,
      continuityPassed: failureReasons.length === 0,
      failureReasons,
      probeSource: 'synthetic-daemon',
      trackedPids: iterationPids,
      trackedProcessGroups,
    };
  } finally {
    if (gen1Proc) {
      await terminateProcessGroup(gen1Proc, 1000);
    }
    for (const pgid of trackedProcessGroups) {
      await forceKillProcessGroup(pgid, 300);
    }
    for (const pid of iterationPids) {
      forceKillIfAlive(pid);
    }
    await removeDirSafe(tempHome);
  }
}

/**
 * O(1)-memory streaming JSON-lines sequence collector with bounded anomaly and
 * sample tracking. Never stores unlimited frames in memory.
 *
 * @param {object} [options]
 * @param {boolean} [options.expectStartAtOne=false]
 * @param {number} [options.maxLineBytes=65536]
 * @param {number} [options.maxAnomalies=32]
 */
export function createSequenceCollector(options = {}) {
  const {
    expectStartAtOne = false,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    maxAnomalies = MAX_ANOMALIES,
  } = options;

  let framesObserved = 0;
  let firstSeq = null;
  let lastSeq = null;
  let droppedSequences = 0;
  let duplicateSequences = 0;
  let overflowCount = 0;
  const anomalies = [];
  const sampleHead = [];
  const sampleTail = [];
  const waiters = new Set();

  function recordAnomaly(entry) {
    if (anomalies.length < maxAnomalies) {
      anomalies.push(entry);
    }
  }

  function notify() {
    for (const waiter of waiters) {
      waiter();
    }
  }

  function pushLine(line) {
    const parsed = parseSequenceLine(line);
    if (!parsed) return;

    const seq = parsed.seq;
    framesObserved += 1;

    if (lastSeq === null) {
      firstSeq = seq;
      if (expectStartAtOne && seq !== 1) {
        const dropped = Math.max(1, seq - 1);
        droppedSequences += dropped;
        recordAnomaly({ type: 'start_gap', expected: 1, seq, dropped });
      }
    } else {
      const diff = seq - lastSeq;
      if (diff > 1) {
        const dropped = diff - 1;
        droppedSequences += dropped;
        recordAnomaly({ type: 'gap', prevSeq: lastSeq, seq, dropped });
      } else if (diff <= 0) {
        duplicateSequences += 1;
        recordAnomaly({ type: 'duplicate', prevSeq: lastSeq, seq });
      }
    }

    lastSeq = seq;

    if (sampleHead.length < MAX_SAMPLE_EDGE) {
      sampleHead.push(seq);
    }
    sampleTail.push(seq);
    if (sampleTail.length > MAX_SAMPLE_EDGE) {
      sampleTail.shift();
    }

    notify();
  }

  function recordOverflow(streamName = 'stdout') {
    overflowCount += 1;
    recordAnomaly({ type: 'line_overflow', stream: streamName, maxLineBytes });
    notify();
  }

  function attachStream(stream) {
    return attachBoundedLineParser(stream, {
      maxLineBytes,
      onLine: pushLine,
      onOverflow: () => recordOverflow('stdout'),
      onEnd: notify,
    });
  }

  function getCount() {
    return framesObserved;
  }

  function getStats() {
    return {
      framesObserved,
      firstSeq,
      lastSeq,
      droppedSequences:
        framesObserved === 0 && expectStartAtOne ? 1 : droppedSequences,
      duplicateSequences,
      overflowCount,
      anomalies: [...anomalies],
      sampleHead: [...sampleHead],
      sampleTail: [...sampleTail],
    };
  }

  function waitForCount(targetCount, maxWaitMs, exitSignal) {
    if (framesObserved >= targetCount || exitSignal?.exited) {
      return Promise.resolve(framesObserved);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(framesObserved);
      };
      const check = () => {
        if (framesObserved >= targetCount || exitSignal?.exited) {
          done();
        }
      };
      const timer = setTimeout(done, maxWaitMs);
      timer.unref?.();
      waiters.add(check);
      exitSignal?.promise?.then(done);
    });
  }

  return {
    pushLine,
    recordOverflow,
    attachStream,
    getCount,
    getStats,
    waitForCount,
    notify,
  };
}

/**
 * Resolve a probe command (string or argv array) into a direct `[bin, ...args]`
 * array without ever invoking a shell.
 *
 * @param {string | string[] | null | undefined} probeCmd
 * @returns {string[] | null}
 */
export function resolveProbeArgv(probeCmd) {
  if (probeCmd === undefined || probeCmd === null) return null;
  if (Array.isArray(probeCmd)) {
    if (probeCmd.length === 0) return null;
    if (typeof probeCmd[0] !== 'string' || probeCmd[0].trim().length === 0) {
      throw new Error('Probe command executable must be a non-empty string');
    }
    return probeCmd.map((part) => String(part));
  }
  if (typeof probeCmd === 'string') {
    const trimmed = probeCmd.trim();
    if (!trimmed) return null;
    return tokenizeCommandArgs(trimmed);
  }
  throw new Error('Probe command must be a string or string array');
}

function spawnProbeProcess(probeArgv, probeEnv) {
  const child = spawn(probeArgv[0], probeArgv.slice(1), {
    env: probeEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
    shell: false,
  });
  // Guard against unhandled async EPIPE / broken-pipe errors on probe stdio.
  child.stdin?.on('error', () => {});
  child.stdout?.on('error', () => {});
  child.stderr?.on('error', () => {});
  return child;
}

/**
 * Gracefully stop the probe process after post-restart collection, escalating
 * through STOP -> SIGTERM -> SIGKILL across the entire process group / tree,
 * while recording whether termination was clean.
 */
async function stopProbeProcess(probeProc, probeState) {
  if (!probeProc) return;
  probeState.stopRequested = true;

  const pid = probeProc.pid;
  const alreadyExited =
    probeState.exited || probeProc.exitCode !== null || probeProc.signalCode !== null;

  if (!alreadyExited) {
    try {
      if (probeProc.stdin && !probeProc.stdin.destroyed && probeProc.stdin.writable) {
        probeProc.stdin.write('STOP\n');
        probeProc.stdin.end();
      }
    } catch {
      // Ignore already-closed stdin.
    }

    const stoppedGracefully = await waitForChildExit(probeProc, 500);
    if (stoppedGracefully.exited) {
      probeState.exitedAfterStop = true;
    } else if (pid) {
      // Escalate to SIGTERM on the process group and wait for clean shutdown.
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          // Ignore ESRCH.
        }
      }
      try {
        probeProc.kill('SIGTERM');
      } catch {
        // Ignore already exited.
      }

      const deadline = Date.now() + 900;
      const termExit = await waitForChildExit(probeProc, 900);
      const remaining = Math.max(0, deadline - Date.now());
      const groupDeadAfterTerm =
        process.platform === 'win32'
          ? termExit.exited
          : await waitForProcessGroupDead(pid, remaining);

      if (termExit.exited && groupDeadAfterTerm) {
        probeState.terminatedBySigterm = true;
      } else {
        probeState.requiredSigkill = true;
        await terminateProcessGroup(probeProc, 0);
      }
    }
  }

  // Always ensure the entire process group / Windows tree is reaped even if
  // the leader process exited early or cleanly while leaving descendants alive.
  if (pid) {
    if (process.platform === 'win32' || isProcessGroupAlive(pid) || isProcessAlive(pid)) {
      const descendantsRemained =
        process.platform !== 'win32' && isProcessGroupAlive(pid);
      await terminateProcessGroup(probeProc, 500);
      if (descendantsRemained && isProcessGroupAlive(pid)) {
        probeState.requiredSigkill = true;
      }
    }
  }
}

function evaluateProbeExit(probeState, stderrTail) {
  const stderrHint = stderrTail.trim()
    ? ` (stderr: ${stderrTail.trim().slice(-200)})`
    : '';

  if (probeState.spawnError) {
    return {
      ok: false,
      reason: `probe spawn failed: ${probeState.spawnError.message}`,
    };
  }
  if (!probeState.exited) {
    return {
      ok: false,
      reason: `probe did not exit cleanly during teardown${stderrHint}`,
    };
  }
  if (probeState.requiredSigkill) {
    return {
      ok: false,
      reason: `probe ignored STOP/SIGTERM and required SIGKILL${stderrHint}`,
    };
  }
  if (probeState.code !== null) {
    if (probeState.code === 0) {
      return { ok: true, reason: null };
    }
    return {
      ok: false,
      reason: `probe exited with non-zero code ${probeState.code}${stderrHint}`,
    };
  }
  if (probeState.signal !== null) {
    if (probeState.stopRequested && probeState.signal === 'SIGTERM') {
      return { ok: true, reason: null };
    }
    return {
      ok: false,
      reason: `probe terminated by unexpected signal ${probeState.signal}${stderrHint}`,
    };
  }
  return {
    ok: false,
    reason: `probe exited in unknown state${stderrHint}`,
  };
}

async function runLiveSurvivalIteration({
  command,
  extraArgs,
  readyMarker,
  timeoutMs,
  probeArgv,
}) {
  const tempHome = await createIsolatedHome('txb-sl-');
  const stateFile = path.join(tempHome, 'survival-state.json');
  const trackedPids = [];
  const trackedProcessGroups = [];
  let proc1 = null;
  let proc2 = null;
  let probeProc = null;
  let firstHandle = null;
  let secondHandle = null;
  let probeStdoutParser = null;
  let probeStderrRing = null;

  try {
    const daemonEnv = {
      ...process.env,
      TERMINALX_HOME: tempHome,
      TERMINALX_SURVIVAL_STATE_FILE: stateFile,
    };
    const readyPattern = readyMarker
      ? new RegExp(readyMarker)
      : /TERMINALX_READY|ready|listening/i;

    const daemonCollector = createSequenceCollector({
      maxLineBytes: DEFAULT_MAX_LINE_BYTES,
    });
    const probeCollector = createSequenceCollector({
      maxLineBytes: DEFAULT_MAX_LINE_BYTES,
    });

    // Single continuous UTF-8 line parser from spawn through stream end/close:
    // never detach/re-attach at the readiness boundary!
    firstHandle = await spawnAndWaitForReady(command, extraArgs, {
      readyPattern,
      timeoutMs,
      env: daemonEnv,
      matchStderr: true,
      detached: process.platform !== 'win32',
      maxLineBytes: DEFAULT_MAX_LINE_BYTES,
      maxStderrBytes: DEFAULT_MAX_STDERR_BYTES,
      onLine: (line, stream) => {
        if (stream === 'stdout') daemonCollector.pushLine(line);
      },
      onOverflow: (stream) => {
        if (stream === 'stdout') daemonCollector.recordOverflow(stream);
      },
      onEnd: (stream) => {
        if (stream === 'stdout') daemonCollector.notify();
      },
    });
    proc1 = firstHandle.child;
    if (proc1.pid) {
      trackedPids.push(proc1.pid);
      trackedProcessGroups.push(proc1.pid);
    }

    await writeJsonAtomic(stateFile, {
      phase: 'gen1_ready',
      gen: 1,
      pid: proc1.pid ?? null,
    });

    const probeState = {
      exited: false,
      code: null,
      signal: null,
      spawnError: null,
      stopRequested: false,
      exitedAfterStop: false,
      terminatedBySigterm: false,
      requiredSigkill: false,
      promise: Promise.resolve(),
    };
    let probeFramesBeforeRestart = 0;
    const probeWaitBudget = Math.min(timeoutMs, 1500);

    if (probeArgv) {
      const sanitizedProbeEnv = buildSanitizedProbeEnv({
        TERMINALX_HOME: tempHome,
        TERMINALX_SURVIVAL_STATE_FILE: stateFile,
        TERMINALX_SURVIVAL_GEN1_PID: String(proc1.pid ?? ''),
      });

      probeProc = spawnProbeProcess(probeArgv, sanitizedProbeEnv);
      if (probeProc.pid) {
        trackedPids.push(probeProc.pid);
        trackedProcessGroups.push(probeProc.pid);
      }
      probeStdoutParser = probeCollector.attachStream(probeProc.stdout);
      probeStderrRing = attachBoundedRingBuffer(probeProc.stderr, DEFAULT_MAX_STDERR_BYTES);

      probeState.promise = new Promise((resolve) => {
        let resolved = false;
        const settle = () => {
          if (resolved) return;
          resolved = true;
          probeCollector.notify();
          resolve();
        };
        probeProc.once('exit', (code, signal) => {
          probeState.exited = true;
          probeState.code = code;
          probeState.signal = signal;
          settle();
        });
        probeProc.once('error', (err) => {
          probeState.exited = true;
          probeState.spawnError = err;
          settle();
        });
      });

      await probeCollector.waitForCount(1, probeWaitBudget, probeState);
      probeFramesBeforeRestart = probeCollector.getCount();
    } else if (daemonCollector.getCount() === 0) {
      // Brief non-blocking yield so a live daemon streaming JSON-lines {"seq": N}
      // immediately after its ready marker can emit an initial frame.
      await daemonCollector.waitForCount(1, 50);
    }

    await writeJsonAtomic(stateFile, {
      phase: 'restarting',
      gen: 1,
      pid: proc1.pid ?? null,
    });

    const restartStart = process.hrtime.bigint();
    await terminateProcessGroup(proc1, 2000);
    await waitWithTimeout(firstHandle.stdoutDone, 500);
    const daemonFramesBeforeRestart = daemonCollector.getCount();

    secondHandle = await spawnAndWaitForReady(command, extraArgs, {
      readyPattern,
      timeoutMs,
      env: daemonEnv,
      matchStderr: true,
      detached: process.platform !== 'win32',
      maxLineBytes: DEFAULT_MAX_LINE_BYTES,
      maxStderrBytes: DEFAULT_MAX_STDERR_BYTES,
      onLine: (line, stream) => {
        if (stream === 'stdout') daemonCollector.pushLine(line);
      },
      onOverflow: (stream) => {
        if (stream === 'stdout') daemonCollector.recordOverflow(stream);
      },
      onEnd: (stream) => {
        if (stream === 'stdout') daemonCollector.notify();
      },
    });
    proc2 = secondHandle.child;
    if (proc2.pid) {
      trackedPids.push(proc2.pid);
      trackedProcessGroups.push(proc2.pid);
    }
    const handoffMs = elapsedMs(restartStart);

    const probeCountAtGen2Ready = probeCollector.getCount();

    await writeJsonAtomic(stateFile, {
      phase: 'gen2_ready',
      gen: 2,
      pid: proc2.pid ?? null,
    });

    if (probeProc) {
      if (!probeState.exited) {
        await probeCollector.waitForCount(
          probeCountAtGen2Ready + 2,
          probeWaitBudget,
          probeState,
        );
      }
      await stopProbeProcess(probeProc, probeState);
      await waitWithTimeout(probeState.promise, 500);
      await waitWithTimeout(probeStdoutParser?.done, 500);
      await waitWithTimeout(probeStderrRing?.done, 200);
    } else if (daemonFramesBeforeRestart > 0 || daemonCollector.getCount() > daemonFramesBeforeRestart) {
      if (daemonCollector.getCount() === daemonFramesBeforeRestart) {
        await daemonCollector.waitForCount(
          daemonFramesBeforeRestart + 1,
          Math.min(timeoutMs, 500),
        );
      } else {
        await daemonCollector.waitForCount(
          daemonCollector.getCount() + 1,
          Math.min(timeoutMs, 100),
        );
      }
    }

    await terminateProcessGroup(proc2, 2000);
    await waitWithTimeout(secondHandle.stdoutDone, 500);

    const orphanPids = await countOrphans(trackedPids, trackedProcessGroups, 2000);

    const generationTransitioned =
      Boolean(proc1?.pid && proc2?.pid) && proc1.pid !== proc2.pid;

    if (probeArgv) {
      const seqStats = probeCollector.getStats();
      const framesBeforeRestart = probeFramesBeforeRestart;
      const framesAfterRestart = Math.max(0, seqStats.framesObserved - probeCountAtGen2Ready);
      const exitEval = evaluateProbeExit(probeState, probeStderrRing?.getText() ?? '');
      const failureReasons = [];

      if (!exitEval.ok && exitEval.reason) {
        failureReasons.push(exitEval.reason);
      }
      if (seqStats.overflowCount > 0) {
        failureReasons.push(`probe stdout exceeded ${DEFAULT_MAX_LINE_BYTES}-byte line limit`);
      }
      if (framesBeforeRestart <= 0) {
        failureReasons.push('no frames observed before restart');
      }
      if (framesAfterRestart <= 0) {
        failureReasons.push('no frames observed after restart');
      }
      if (seqStats.droppedSequences > 0) {
        failureReasons.push(`${seqStats.droppedSequences} dropped sequence(s)`);
      }
      if (seqStats.duplicateSequences > 0) {
        failureReasons.push(`${seqStats.duplicateSequences} duplicate sequence(s)`);
      }

      return {
        handoffMs,
        droppedSequences: seqStats.droppedSequences,
        duplicateSequences: seqStats.duplicateSequences,
        orphanPids,
        generationTransitioned,
        totalFrames: seqStats.framesObserved,
        framesBeforeRestart,
        framesAfterRestart,
        sequenceProbeSupported: true,
        continuityPassed: failureReasons.length === 0,
        failureReasons,
        probeExitOk: exitEval.ok,
        probeExitCode: probeState.code,
        probeSignal: probeState.signal,
        probeSource: 'probe-cmd',
        trackedPids,
        trackedProcessGroups,
      };
    }

    const daemonStats = daemonCollector.getStats();
    if (daemonStats.framesObserved > 0 || daemonStats.overflowCount > 0) {
      const framesBeforeRestart = daemonFramesBeforeRestart;
      const framesAfterRestart = Math.max(
        0,
        daemonStats.framesObserved - daemonFramesBeforeRestart,
      );
      const failureReasons = [];

      if (daemonStats.overflowCount > 0) {
        failureReasons.push(`daemon stdout exceeded ${DEFAULT_MAX_LINE_BYTES}-byte line limit`);
      }
      if (framesBeforeRestart <= 0) {
        failureReasons.push('no frames observed before restart');
      }
      if (framesAfterRestart <= 0) {
        failureReasons.push('no frames observed after restart');
      }
      if (daemonStats.droppedSequences > 0) {
        failureReasons.push(`${daemonStats.droppedSequences} dropped sequence(s)`);
      }
      if (daemonStats.duplicateSequences > 0) {
        failureReasons.push(`${daemonStats.duplicateSequences} duplicate sequence(s)`);
      }

      return {
        handoffMs,
        droppedSequences: daemonStats.droppedSequences,
        duplicateSequences: daemonStats.duplicateSequences,
        orphanPids,
        generationTransitioned,
        totalFrames: daemonStats.framesObserved,
        framesBeforeRestart,
        framesAfterRestart,
        sequenceProbeSupported: true,
        continuityPassed: failureReasons.length === 0,
        failureReasons,
        probeSource: 'daemon-stream',
        trackedPids,
        trackedProcessGroups,
      };
    }

    return {
      handoffMs,
      droppedSequences: null,
      duplicateSequences: null,
      orphanPids,
      generationTransitioned,
      totalFrames: 0,
      framesBeforeRestart: 0,
      framesAfterRestart: 0,
      sequenceProbeSupported: false,
      continuityPassed: null,
      failureReasons: [],
      probeSource: null,
      trackedPids,
      trackedProcessGroups,
    };
  } finally {
    firstHandle?.detachStreams?.();
    secondHandle?.detachStreams?.();
    probeStdoutParser?.detach?.();
    probeStderrRing?.detach?.();
    if (probeProc) await terminateProcessGroup(probeProc, 1000);
    if (proc1) await terminateProcessGroup(proc1, 1000);
    if (proc2) await terminateProcessGroup(proc2, 1000);
    for (const pgid of trackedProcessGroups) {
      await forceKillProcessGroup(pgid, 300);
    }
    await removeDirSafe(tempHome);
  }
}

export async function runScenario(ctx) {
  const {
    mode = 'synthetic',
    runs = 5,
    warmup = 1,
    runtime = null,
    binary = null,
    extraArgs = [],
    readyMarker = null,
    timeoutMs = 15000,
    probeCmd = undefined,
  } = ctx;

  if (mode === 'live' && !(runtime || binary)) {
    throw new Error('survival live mode requires --runtime <path> or --binary <path>');
  }

  const rawProbeCmd =
    probeCmd !== undefined && probeCmd !== null
      ? probeCmd
      : process.env.TERMINALX_SURVIVAL_PROBE_CMD;
  const effectiveProbeArgv = resolveProbeArgv(rawProbeCmd);

  const totalIterations = warmup + runs;
  const handoffSamples = [];
  const warmupHandoff = [];
  const droppedSamples = [];
  const duplicateSamples = [];
  const orphanSamples = [];
  const allTrackedPids = [];
  const allTrackedProcessGroups = [];
  const probeSources = new Set();
  const failedIterationDetails = [];

  let totalDropped = 0;
  let totalDuplicates = 0;
  let totalOrphans = 0;
  let totalFramesObserved = 0;
  let totalFramesBeforeRestart = 0;
  let totalFramesAfterRestart = 0;
  let minFramesBeforeRestart = Infinity;
  let minFramesAfterRestart = Infinity;
  let supportedIterations = 0;
  let unsupportedIterations = 0;
  let anyIterationFailed = false;
  let allTransitioned = true;

  for (let i = 0; i < totalIterations; i += 1) {
    const res =
      mode === 'live'
        ? await runLiveSurvivalIteration({
            command: runtime || binary,
            extraArgs,
            readyMarker,
            timeoutMs,
            probeArgv: effectiveProbeArgv,
          })
        : await runSyntheticSurvivalIteration(timeoutMs);

    allTrackedPids.push(...res.trackedPids);
    allTrackedProcessGroups.push(...(res.trackedProcessGroups ?? []));
    totalOrphans += res.orphanPids;
    totalFramesObserved += res.totalFrames;

    if (res.sequenceProbeSupported) {
      supportedIterations += 1;
      totalDropped += res.droppedSequences;
      totalDuplicates += res.duplicateSequences;
      totalFramesBeforeRestart += res.framesBeforeRestart;
      totalFramesAfterRestart += res.framesAfterRestart;
      if (res.framesBeforeRestart < minFramesBeforeRestart) {
        minFramesBeforeRestart = res.framesBeforeRestart;
      }
      if (res.framesAfterRestart < minFramesAfterRestart) {
        minFramesAfterRestart = res.framesAfterRestart;
      }
      if (res.probeSource) probeSources.add(res.probeSource);
      if (!res.continuityPassed) {
        anyIterationFailed = true;
        if (failedIterationDetails.length < 10) {
          const reasonText =
            res.failureReasons?.length > 0
              ? res.failureReasons.join('; ')
              : 'continuity check failed';
          failedIterationDetails.push(`run ${i + 1}: ${reasonText}`);
        }
      }
    } else {
      unsupportedIterations += 1;
    }

    if (!res.generationTransitioned) allTransitioned = false;

    if (i < warmup) {
      warmupHandoff.push(res.handoffMs);
    } else {
      handoffSamples.push(res.handoffMs);
      if (res.sequenceProbeSupported) {
        droppedSamples.push(res.droppedSequences);
        duplicateSamples.push(res.duplicateSequences);
      }
      orphanSamples.push(res.orphanPids);
    }
  }

  const handoffSummary = summarizeSamples(handoffSamples, {
    warmupSamples: warmupHandoff,
    unit: 'ms',
    direction: 'lower_is_better',
  });
  const orphanSummary = summarizeSamples(orphanSamples, {
    unit: 'count',
    direction: 'lower_is_better',
    decimals: 0,
  });

  // Never let an UNSUPPORTED iteration suppress or overwrite a FAIL iteration!
  // Only report UNSUPPORTED when zero iterations produced sequence evidence and
  // zero iterations failed.
  const sequenceProbed = supportedIterations > 0 || anyIterationFailed;
  const allSequenceProbed = supportedIterations === totalIterations && unsupportedIterations === 0;

  const metrics = {
    handoff_ms: handoffSummary,
    ...(sequenceProbed
      ? {
          dropped_sequences: summarizeSamples(droppedSamples, {
            unit: 'count',
            direction: 'lower_is_better',
            decimals: 0,
          }),
          duplicate_sequences: summarizeSamples(duplicateSamples, {
            unit: 'count',
            direction: 'lower_is_better',
            decimals: 0,
          }),
        }
      : {}),
    orphan_pids: orphanSummary,
  };

  let sequenceCheck;
  if (!sequenceProbed) {
    sequenceCheck = {
      name: 'Zero dropped or duplicate sequence numbers',
      supported: false,
      passed: null,
      reason: 'live stream continuity requires sequence probe',
      detail: 'live stream continuity requires sequence probe',
    };
  } else {
    const continuityPassed =
      !anyIterationFailed &&
      allSequenceProbed &&
      totalFramesObserved > 0 &&
      minFramesBeforeRestart > 0 &&
      minFramesAfterRestart > 0 &&
      totalDropped === 0 &&
      totalDuplicates === 0;

    const baseDetail = `${totalDropped} dropped, ${totalDuplicates} duplicate across ${totalFramesObserved} frames (${totalFramesBeforeRestart} pre-restart, ${totalFramesAfterRestart} post-restart) in ${totalIterations} handovers`;
    const extraNotes = [];
    if (unsupportedIterations > 0) {
      extraNotes.push(`${unsupportedIterations} unprobed iteration(s)`);
    }
    if (failedIterationDetails.length > 0) {
      extraNotes.push(failedIterationDetails.join(' | '));
    }

    sequenceCheck = {
      name: 'Zero dropped or duplicate sequence numbers',
      supported: true,
      passed: continuityPassed,
      detail: extraNotes.length > 0 ? `${baseDetail}; ${extraNotes.join('; ')}` : baseDetail,
    };
  }

  const resolvedProbeSource =
    probeSources.size === 1
      ? [...probeSources][0]
      : probeSources.size > 1
        ? [...probeSources].join('+')
        : null;

  return {
    id,
    name,
    description,
    mode,
    metrics,
    checks: [
      sequenceCheck,
      {
        name: 'Zero orphan/ghost child PIDs after teardown',
        passed: totalOrphans === 0,
        detail: `${totalOrphans} orphan PID(s)/process group(s) out of ${allTrackedPids.length} spawned processes`,
      },
      {
        name: 'Daemon generation transitioned cleanly',
        passed: allTransitioned,
        detail: allTransitioned
          ? 'gen 1 -> gen 2 verified on every run'
          : 'missing generation transition',
      },
    ],
    highlights: [
      sequenceProbed
        ? `Handover p50: ${handoffSummary.p50.toFixed(2)} ms (p95: ${handoffSummary.p95.toFixed(2)} ms) with ${totalDropped} dropped / ${totalDuplicates} duplicate frames across ${totalFramesObserved} observed frames and ${totalOrphans} orphan PIDs`
        : `Handover p50: ${handoffSummary.p50.toFixed(2)} ms (p95: ${handoffSummary.p95.toFixed(2)} ms) with ${totalOrphans} orphan PIDs (stream continuity unsupported in live mode without sequence probe)`,
    ],
    metadata: {
      sequenceContinuity: sequenceProbed
        ? { supported: true, source: resolvedProbeSource }
        : { supported: false, reason: 'live stream continuity requires sequence probe' },
      framesObserved: totalFramesObserved,
      framesBeforeRestart: sequenceProbed ? totalFramesBeforeRestart : 0,
      framesAfterRestart: sequenceProbed ? totalFramesAfterRestart : 0,
      droppedSequences: sequenceProbed ? totalDropped : null,
      duplicateSequences: sequenceProbed ? totalDuplicates : null,
      totalDroppedSequences: sequenceProbed ? totalDropped : null,
      totalDuplicateSequences: sequenceProbed ? totalDuplicates : null,
      supportedIterations,
      unsupportedIterations,
      failedIterations: failedIterationDetails,
      totalOrphanPids: totalOrphans,
      trackedPids: allTrackedPids,
      trackedProcessGroups: allTrackedProcessGroups,
    },
  };
}
