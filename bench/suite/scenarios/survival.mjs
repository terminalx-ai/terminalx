// SPDX-License-Identifier: MIT
// Scenario: survival — daemon/session continuity across simulated runtime
// restart / exec() handover, verifying zero dropped sequence numbers and zero
// orphan/ghost child PIDs after teardown.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createIsolatedHome,
  elapsedMs,
  isProcessAlive,
  removeDirSafe,
  sleep,
  spawnAndWaitForReady,
  terminateChild,
  terminateProcessGroup,
  waitForChildExit,
  waitForPidDead,
} from '../lib/process.mjs';
import { summarizeSamples } from '../stats.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SURVIVAL_DAEMON = path.resolve(__dirname, '..', 'fixtures', 'survival-daemon.mjs');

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

function forceKillIfAlive(pid) {
  if (!pid || !isProcessAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Ignore.
  }
}

async function runSyntheticSurvivalIteration(timeoutMs) {
  const tempHome = await createIsolatedHome('txb-s-');
  const streamPath = path.join(tempHome, 'stream.ndjson');
  const iterationPids = [];
  let gen1Proc = null;

  try {
    const { child, line: readyLine } = await spawnAndWaitForReady(
      process.execPath,
      [SURVIVAL_DAEMON, '--home', tempHome, '--gen', '1'],
      {
        readyPattern: /"event"\s*:\s*"daemon_ready"/,
        timeoutMs,
      },
    );
    gen1Proc = child;
    const gen1Info = JSON.parse(readyLine);
    iterationPids.push(gen1Info.pid, gen1Info.childPid);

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

    // Collect at least 5 frames from generation 2 after handover.
    await waitForFramesCondition(
      streamPath,
      (frames) => frames.filter((f) => f.gen === 2).length >= 5,
      timeoutMs,
    );

    // Request clean teardown of generation 2 and its child worker.
    await writeJsonAtomic(path.join(tempHome, 'cmd-gen-2.json'), { cmd: 'shutdown' });
    await waitForJsonFile(path.join(tempHome, 'shutdown-gen-2.json'), timeoutMs);

    // Verify all 4 PIDs (gen1 daemon, gen1 child, gen2 daemon, gen2 child) exited cleanly.
    let orphanPids = 0;
    for (const pid of iterationPids) {
      const dead = await waitForPidDead(pid, 2000);
      if (!dead || isProcessAlive(pid)) {
        orphanPids += 1;
      }
    }

    // Validate complete sequence continuity across the entire stream journal.
    const allFrames = await readStreamFrames(streamPath);
    const seenGenerations = new Set(allFrames.map((f) => f.gen));
    const { framesObserved, droppedSequences, duplicateSequences } = analyzeSequenceStream(
      allFrames,
      { expectStartAtOne: true },
    );

    return {
      handoffMs,
      droppedSequences,
      duplicateSequences,
      orphanPids,
      generationTransitioned: seenGenerations.has(1) && seenGenerations.has(2),
      totalFrames: framesObserved,
      sequenceProbeSupported: true,
      probeSource: 'synthetic-daemon',
      trackedPids: iterationPids,
    };
  } finally {
    if (gen1Proc) {
      await terminateChild(gen1Proc, 1000);
    }
    for (const pid of iterationPids) {
      forceKillIfAlive(pid);
    }
    await removeDirSafe(tempHome);
  }
}

/**
 * Attach a stdout JSON-lines sequence collector to a running child process.
 */
function createSequenceCollector() {
  const frames = [];
  const waiters = new Set();

  function notify() {
    for (const waiter of waiters) {
      waiter();
    }
  }

  function pushLine(line) {
    const parsed = parseSequenceLine(line);
    if (parsed) {
      frames.push(parsed);
      notify();
    }
  }

  function attachStream(stream) {
    if (!stream) return () => {};
    let remainder = '';
    const onData = (chunk) => {
      remainder += chunk.toString('utf8');
      const lines = remainder.split(/\r?\n/);
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        pushLine(line);
      }
    };
    const onEnd = () => {
      if (remainder.trim()) {
        pushLine(remainder);
        remainder = '';
      }
      notify();
    };
    stream.on('data', onData);
    stream.once('end', onEnd);
    return () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
    };
  }

  function waitForCount(targetCount, maxWaitMs, exitSignal) {
    if (frames.length >= targetCount || exitSignal?.exited) {
      return Promise.resolve(frames.length);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(frames.length);
      };
      const check = () => {
        if (frames.length >= targetCount || exitSignal?.exited) {
          done();
        }
      };
      const timer = setTimeout(done, maxWaitMs);
      timer.unref?.();
      waiters.add(check);
      exitSignal?.promise?.then(done);
    });
  }

  return { frames, pushLine, attachStream, waitForCount, notify };
}

function spawnProbeProcess(probeCmd, env) {
  const spawnOpts = {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  };
  if (Array.isArray(probeCmd)) {
    return spawn(probeCmd[0], probeCmd.slice(1), spawnOpts);
  }
  return spawn(probeCmd, { ...spawnOpts, shell: true });
}

async function stopProbeProcess(probeProc) {
  if (!probeProc) return;
  if (probeProc.exitCode !== null || probeProc.signalCode !== null) return;
  try {
    if (probeProc.stdin && !probeProc.stdin.destroyed) {
      probeProc.stdin.write('STOP\n');
      probeProc.stdin.end();
    }
  } catch {
    // Ignore closed stdin.
  }
  const exitedGracefully = await waitForChildExit(probeProc, 400);
  if (!exitedGracefully.exited) {
    await terminateProcessGroup(probeProc, 1000);
  }
}

async function runLiveSurvivalIteration({
  command,
  extraArgs,
  readyMarker,
  timeoutMs,
  probeCmd,
}) {
  const tempHome = await createIsolatedHome('txb-sl-');
  const stateFile = path.join(tempHome, 'survival-state.json');
  const trackedPids = [];
  let proc1 = null;
  let proc2 = null;
  let probeProc = null;
  let detachProc1 = null;
  let detachProc2 = null;
  let detachProbe = null;

  try {
    const env = {
      ...process.env,
      TERMINALX_HOME: tempHome,
      TERMINALX_SURVIVAL_STATE_FILE: stateFile,
    };
    const readyPattern = readyMarker
      ? new RegExp(readyMarker)
      : /TERMINALX_READY|ready|listening/i;

    const daemonCollector = createSequenceCollector();
    const probeCollector = createSequenceCollector();

    const first = await spawnAndWaitForReady(command, extraArgs, {
      readyPattern,
      timeoutMs,
      env,
      matchStderr: true,
      onLine: (line, stream) => {
        if (stream === 'stdout') daemonCollector.pushLine(line);
      },
    });
    proc1 = first.child;
    detachProc1 = daemonCollector.attachStream(proc1.stdout);
    if (proc1.pid) trackedPids.push(proc1.pid);

    await writeJsonAtomic(stateFile, {
      phase: 'gen1_ready',
      gen: 1,
      pid: proc1.pid ?? null,
    });

    const probeExitSignal = { exited: false, promise: Promise.resolve() };
    let preHandoverProbeCount = 0;
    const probeWaitBudget = Math.min(timeoutMs, 1500);

    if (probeCmd) {
      probeProc = spawnProbeProcess(probeCmd, {
        ...env,
        TERMINALX_SURVIVAL_GEN1_PID: String(proc1.pid ?? ''),
      });
      if (probeProc.pid) trackedPids.push(probeProc.pid);
      detachProbe = probeCollector.attachStream(probeProc.stdout);
      probeExitSignal.promise = new Promise((resolve) => {
        probeProc.once('exit', () => {
          probeExitSignal.exited = true;
          probeCollector.notify();
          resolve();
        });
        probeProc.once('error', () => {
          probeExitSignal.exited = true;
          probeCollector.notify();
          resolve();
        });
      });

      await probeCollector.waitForCount(1, probeWaitBudget, probeExitSignal);
      preHandoverProbeCount = probeCollector.frames.length;
    } else if (daemonCollector.frames.length === 0) {
      // Brief non-blocking yield so a live daemon streaming JSON-lines {"seq": N}
      // immediately after its ready marker can emit an initial frame.
      await daemonCollector.waitForCount(1, 25);
    }

    const preHandoverDaemonCount = daemonCollector.frames.length;

    await writeJsonAtomic(stateFile, {
      phase: 'restarting',
      gen: 1,
      pid: proc1.pid ?? null,
    });

    const restartStart = process.hrtime.bigint();
    await terminateChild(proc1, 2000);
    detachProc1?.();

    const second = await spawnAndWaitForReady(command, extraArgs, {
      readyPattern,
      timeoutMs,
      env,
      matchStderr: true,
      onLine: (line, stream) => {
        if (stream === 'stdout') daemonCollector.pushLine(line);
      },
    });
    proc2 = second.child;
    detachProc2 = daemonCollector.attachStream(proc2.stdout);
    if (proc2.pid) trackedPids.push(proc2.pid);
    const handoffMs = elapsedMs(restartStart);

    await writeJsonAtomic(stateFile, {
      phase: 'gen2_ready',
      gen: 2,
      pid: proc2.pid ?? null,
    });

    if (probeProc) {
      if (!probeExitSignal.exited) {
        const postReadyBaseline = probeCollector.frames.length;
        await probeCollector.waitForCount(
          Math.max(preHandoverProbeCount + 2, postReadyBaseline + 2),
          probeWaitBudget,
          probeExitSignal,
        );
      }
      await stopProbeProcess(probeProc);
      detachProbe?.();
    } else if (preHandoverDaemonCount > 0 || daemonCollector.frames.length > 0) {
      const postReadyDaemonBaseline = daemonCollector.frames.length;
      await daemonCollector.waitForCount(
        Math.max(preHandoverDaemonCount + 1, postReadyDaemonBaseline + 1),
        Math.min(timeoutMs, 500),
      );
    }

    await terminateChild(proc2, 2000);
    detachProc2?.();

    let orphanPids = 0;
    for (const pid of trackedPids) {
      const dead = await waitForPidDead(pid, 2000);
      if (!dead || isProcessAlive(pid)) {
        orphanPids += 1;
      }
    }

    const generationTransitioned =
      Boolean(proc1?.pid && proc2?.pid) && proc1.pid !== proc2.pid;

    if (probeCmd) {
      const seqStats = analyzeSequenceStream(probeCollector.frames, {
        expectStartAtOne: false,
      });
      return {
        handoffMs,
        droppedSequences: seqStats.droppedSequences,
        duplicateSequences: seqStats.duplicateSequences,
        orphanPids,
        generationTransitioned,
        totalFrames: seqStats.framesObserved,
        sequenceProbeSupported: true,
        probeSource: 'probe-cmd',
        trackedPids,
      };
    }

    if (daemonCollector.frames.length > 0) {
      const seqStats = analyzeSequenceStream(daemonCollector.frames, {
        expectStartAtOne: false,
      });
      return {
        handoffMs,
        droppedSequences: seqStats.droppedSequences,
        duplicateSequences: seqStats.duplicateSequences,
        orphanPids,
        generationTransitioned,
        totalFrames: seqStats.framesObserved,
        sequenceProbeSupported: true,
        probeSource: 'daemon-stream',
        trackedPids,
      };
    }

    return {
      handoffMs,
      droppedSequences: null,
      duplicateSequences: null,
      orphanPids,
      generationTransitioned,
      totalFrames: 0,
      sequenceProbeSupported: false,
      probeSource: null,
      trackedPids,
    };
  } finally {
    detachProc1?.();
    detachProc2?.();
    detachProbe?.();
    if (probeProc) await terminateProcessGroup(probeProc, 1000);
    if (proc1) await terminateChild(proc1, 1000);
    if (proc2) await terminateChild(proc2, 1000);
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
  const effectiveProbeCmd = Array.isArray(rawProbeCmd)
    ? rawProbeCmd.length > 0
      ? rawProbeCmd
      : null
    : typeof rawProbeCmd === 'string' && rawProbeCmd.trim().length > 0
      ? rawProbeCmd.trim()
      : null;

  const totalIterations = warmup + runs;
  const handoffSamples = [];
  const warmupHandoff = [];
  const droppedSamples = [];
  const duplicateSamples = [];
  const orphanSamples = [];
  const allTrackedPids = [];
  const probeSources = new Set();

  let totalDropped = 0;
  let totalDuplicates = 0;
  let totalOrphans = 0;
  let totalFramesObserved = 0;
  let minFramesObserved = Infinity;
  let allSequenceProbed = true;
  let allTransitioned = true;

  for (let i = 0; i < totalIterations; i += 1) {
    const res =
      mode === 'live'
        ? await runLiveSurvivalIteration({
            command: runtime || binary,
            extraArgs,
            readyMarker,
            timeoutMs,
            probeCmd: effectiveProbeCmd,
          })
        : await runSyntheticSurvivalIteration(timeoutMs);

    allTrackedPids.push(...res.trackedPids);
    totalOrphans += res.orphanPids;
    totalFramesObserved += res.totalFrames;
    if (res.totalFrames < minFramesObserved) {
      minFramesObserved = res.totalFrames;
    }
    if (!res.sequenceProbeSupported) {
      allSequenceProbed = false;
    } else {
      totalDropped += res.droppedSequences;
      totalDuplicates += res.duplicateSequences;
      if (res.probeSource) probeSources.add(res.probeSource);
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

  const metrics = {
    handoff_ms: handoffSummary,
    ...(allSequenceProbed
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

  const sequenceCheck = allSequenceProbed
    ? {
        name: 'Zero dropped or duplicate sequence numbers',
        supported: true,
        passed:
          totalFramesObserved > 0 &&
          minFramesObserved > 0 &&
          totalDropped === 0 &&
          totalDuplicates === 0,
        detail: `${totalDropped} dropped, ${totalDuplicates} duplicate across ${totalFramesObserved} frames in ${totalIterations} handovers`,
      }
    : {
        name: 'Zero dropped or duplicate sequence numbers',
        supported: false,
        passed: null,
        reason: 'live stream continuity requires sequence probe',
        detail: 'live stream continuity requires sequence probe',
      };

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
        detail: `${totalOrphans} orphan PID(s) out of ${allTrackedPids.length} spawned processes`,
      },
      {
        name: 'Daemon generation transitioned cleanly',
        passed: allTransitioned,
        detail: allTransitioned ? 'gen 1 -> gen 2 verified on every run' : 'missing generation transition',
      },
    ],
    highlights: [
      allSequenceProbed
        ? `Handover p50: ${handoffSummary.p50.toFixed(2)} ms (p95: ${handoffSummary.p95.toFixed(2)} ms) with ${totalDropped} dropped / ${totalDuplicates} duplicate frames across ${totalFramesObserved} observed frames and ${totalOrphans} orphan PIDs`
        : `Handover p50: ${handoffSummary.p50.toFixed(2)} ms (p95: ${handoffSummary.p95.toFixed(2)} ms) with ${totalOrphans} orphan PIDs (stream continuity unsupported in live mode without sequence probe)`,
    ],
    metadata: {
      sequenceContinuity: allSequenceProbed
        ? { supported: true, source: resolvedProbeSource }
        : { supported: false, reason: 'live stream continuity requires sequence probe' },
      framesObserved: totalFramesObserved,
      droppedSequences: allSequenceProbed ? totalDropped : null,
      duplicateSequences: allSequenceProbed ? totalDuplicates : null,
      totalDroppedSequences: allSequenceProbed ? totalDropped : null,
      totalDuplicateSequences: allSequenceProbed ? totalDuplicates : null,
      totalOrphanPids: totalOrphans,
      trackedPids: allTrackedPids,
    },
  };
}
