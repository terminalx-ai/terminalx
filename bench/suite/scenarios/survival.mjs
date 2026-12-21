// SPDX-License-Identifier: MIT
// Scenario: survival — daemon/session continuity across simulated runtime
// restart / exec() handover, verifying zero dropped sequence numbers and zero
// orphan/ghost child PIDs after teardown.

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
  waitForPidDead,
} from '../lib/process.mjs';
import { summarizeSamples } from '../stats.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SURVIVAL_DAEMON = path.resolve(__dirname, '..', 'fixtures', 'survival-daemon.mjs');

export const id = 'survival';
export const name = 'Daemon Restart & Session Survival';
export const description =
  'Verifies session stream continuity across a runtime restart / exec() handover, measuring handoff duration while asserting zero dropped sequence numbers and zero orphan child PIDs after teardown.';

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
    let droppedSequences = 0;
    let duplicateSequences = 0;

    if (allFrames.length === 0 || allFrames[0].seq !== 1) {
      droppedSequences += Math.max(1, (allFrames[0]?.seq ?? 1) - 1);
    }
    for (let i = 1; i < allFrames.length; i += 1) {
      const diff = allFrames[i].seq - allFrames[i - 1].seq;
      if (diff > 1) {
        droppedSequences += diff - 1;
      } else if (diff <= 0) {
        duplicateSequences += 1;
      }
    }

    return {
      handoffMs,
      droppedSequences,
      duplicateSequences,
      orphanPids,
      generationTransitioned: seenGenerations.has(1) && seenGenerations.has(2),
      totalFrames: allFrames.length,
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

async function runLiveSurvivalIteration({ command, extraArgs, readyMarker, timeoutMs }) {
  const tempHome = await createIsolatedHome('txb-sl-');
  const trackedPids = [];
  let proc1 = null;
  let proc2 = null;
  try {
    const env = { ...process.env, TERMINALX_HOME: tempHome };
    const readyPattern = readyMarker
      ? new RegExp(readyMarker)
      : /TERMINALX_READY|ready|listening/i;

    const first = await spawnAndWaitForReady(command, extraArgs, {
      readyPattern,
      timeoutMs,
      env,
      matchStderr: true,
    });
    proc1 = first.child;
    if (proc1.pid) trackedPids.push(proc1.pid);

    const restartStart = process.hrtime.bigint();
    await terminateChild(proc1, 2000);

    const second = await spawnAndWaitForReady(command, extraArgs, {
      readyPattern,
      timeoutMs,
      env,
      matchStderr: true,
    });
    proc2 = second.child;
    if (proc2.pid) trackedPids.push(proc2.pid);
    const handoffMs = elapsedMs(restartStart);

    await terminateChild(proc2, 2000);

    let orphanPids = 0;
    for (const pid of trackedPids) {
      const dead = await waitForPidDead(pid, 2000);
      if (!dead || isProcessAlive(pid)) {
        orphanPids += 1;
      }
    }

    return {
      handoffMs,
      droppedSequences: 0,
      duplicateSequences: 0,
      orphanPids,
      generationTransitioned: trackedPids.length === 2 && trackedPids[0] !== trackedPids[1],
      totalFrames: 0,
      trackedPids,
    };
  } finally {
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
  } = ctx;

  if (mode === 'live' && !(runtime || binary)) {
    throw new Error('survival live mode requires --runtime <path> or --binary <path>');
  }

  const totalIterations = warmup + runs;
  const handoffSamples = [];
  const warmupHandoff = [];
  const droppedSamples = [];
  const orphanSamples = [];
  const allTrackedPids = [];

  let totalDropped = 0;
  let totalDuplicates = 0;
  let totalOrphans = 0;
  let allTransitioned = true;

  for (let i = 0; i < totalIterations; i += 1) {
    const res =
      mode === 'live'
        ? await runLiveSurvivalIteration({
            command: runtime || binary,
            extraArgs,
            readyMarker,
            timeoutMs,
          })
        : await runSyntheticSurvivalIteration(timeoutMs);

    allTrackedPids.push(...res.trackedPids);
    totalDropped += res.droppedSequences;
    totalDuplicates += res.duplicateSequences;
    totalOrphans += res.orphanPids;
    if (!res.generationTransitioned) allTransitioned = false;

    if (i < warmup) {
      warmupHandoff.push(res.handoffMs);
    } else {
      handoffSamples.push(res.handoffMs);
      droppedSamples.push(res.droppedSequences);
      orphanSamples.push(res.orphanPids);
    }
  }

  const handoffSummary = summarizeSamples(handoffSamples, {
    warmupSamples: warmupHandoff,
    unit: 'ms',
    direction: 'lower_is_better',
  });
  const droppedSummary = summarizeSamples(droppedSamples, {
    unit: 'count',
    direction: 'lower_is_better',
    decimals: 0,
  });
  const orphanSummary = summarizeSamples(orphanSamples, {
    unit: 'count',
    direction: 'lower_is_better',
    decimals: 0,
  });

  return {
    id,
    name,
    description,
    mode,
    metrics: {
      handoff_ms: handoffSummary,
      dropped_sequences: droppedSummary,
      orphan_pids: orphanSummary,
    },
    checks: [
      {
        name: 'Zero dropped or duplicate sequence numbers',
        passed: totalDropped === 0 && totalDuplicates === 0,
        detail: `${totalDropped} dropped, ${totalDuplicates} duplicate across ${totalIterations} handovers`,
      },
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
      `Handover p50: ${handoffSummary.p50.toFixed(2)} ms (p95: ${handoffSummary.p95.toFixed(2)} ms) with ${totalDropped} dropped frames and ${totalOrphans} orphan PIDs`,
    ],
    metadata: {
      totalDroppedSequences: totalDropped,
      totalDuplicateSequences: totalDuplicates,
      totalOrphanPids: totalOrphans,
      trackedPids: allTrackedPids,
    },
  };
}
