// SPDX-License-Identifier: MIT
// Scenario: memory — idle RSS vs active-load RSS across macOS, Linux, and Windows.

import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  createIsolatedHome,
  isProcessAlive,
  removeDirSafe,
  sampleProcessRssKb,
  sleep,
  spawnAndWaitForReady,
  terminateChild,
  waitForPidDead,
} from '../lib/process.mjs';
import { round, summarizeSamples } from '../stats.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEMORY_WORKER = path.resolve(__dirname, '..', 'fixtures', 'memory-worker.mjs');

export const id = 'memory';
export const name = 'Memory Footprint (Idle vs Active RSS)';
export const description =
  'Samples OS Resident Set Size (RSS) via /proc/<pid>/status (Linux), ps (macOS), or PowerShell/WMI (Windows), alongside Node heap/RSS breakdown in synthetic mode.';

function bytesToMb(bytes) {
  return bytes / (1024 * 1024);
}

function kbToMb(kb) {
  return kb / 1024;
}

/**
 * Helper to read the next JSON event line from a readline interface.
 */
function nextJsonEvent(queue, waiters, timeoutMs = 8000) {
  if (queue.length > 0) {
    return Promise.resolve(queue.shift());
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = waiters.indexOf(entry);
      if (idx !== -1) waiters.splice(idx, 1);
      reject(new Error(`Timed out waiting for memory-worker JSON event (${timeoutMs}ms)`));
    }, timeoutMs);
    const entry = {
      resolve: (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    };
    waiters.push(entry);
  });
}

async function runSyntheticIteration({ sampleCount, sampleIntervalMs, loadMb }) {
  const tempHome = await createIsolatedHome('tx-bench-mem-');
  let child = null;
  let rl = null;
  try {
    const env = { ...process.env, TERMINALX_HOME: tempHome };
    const { child: spawned, line: readyLine } = await spawnAndWaitForReady(
      process.execPath,
      [MEMORY_WORKER],
      {
        readyPattern: /"event"\s*:\s*"idle_ready"/,
        timeoutMs: 10000,
        env,
      },
    );
    child = spawned;
    const readyEvt = JSON.parse(readyLine);

    const queue = [];
    const waiters = [];
    rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed);
        if (waiters.length > 0) {
          waiters.shift().resolve(parsed);
        } else {
          queue.push(parsed);
        }
      } catch {
        // Ignore non-JSON lines.
      }
    });

    const idleOsSamples = [];
    const idleNodeRss = [bytesToMb(readyEvt.memory.rssBytes)];
    const idleHeapUsed = [bytesToMb(readyEvt.memory.heapUsedBytes)];

    for (let s = 0; s < sampleCount; s += 1) {
      const osKb = await sampleProcessRssKb(child.pid);
      if (osKb !== null) {
        idleOsSamples.push(kbToMb(osKb));
      }
      child.stdin.write('SAMPLE\n');
      const evt = await nextJsonEvent(queue, waiters);
      if (evt.memory) {
        idleNodeRss.push(bytesToMb(evt.memory.rssBytes));
        idleHeapUsed.push(bytesToMb(evt.memory.heapUsedBytes));
      }
      if (s + 1 < sampleCount && sampleIntervalMs > 0) {
        await sleep(sampleIntervalMs);
      }
    }

    // Trigger deterministic active workload.
    child.stdin.write(`LOAD ${loadMb}\n`);
    const loadEvt = await nextJsonEvent(queue, waiters);

    const activeOsSamples = [];
    const activeNodeRss = [bytesToMb(loadEvt.memory.rssBytes)];
    const activeHeapUsed = [bytesToMb(loadEvt.memory.heapUsedBytes)];

    for (let s = 0; s < sampleCount; s += 1) {
      const osKb = await sampleProcessRssKb(child.pid);
      if (osKb !== null) {
        activeOsSamples.push(kbToMb(osKb));
      }
      child.stdin.write('SAMPLE\n');
      const evt = await nextJsonEvent(queue, waiters);
      if (evt.memory) {
        activeNodeRss.push(bytesToMb(evt.memory.rssBytes));
        activeHeapUsed.push(bytesToMb(evt.memory.heapUsedBytes));
      }
      if (s + 1 < sampleCount && sampleIntervalMs > 0) {
        await sleep(sampleIntervalMs);
      }
    }

    child.stdin.write('QUIT\n');
    child.stdin.end();
    rl.close();
    await terminateChild(child, 1500);
    const dead = child.pid ? await waitForPidDead(child.pid, 1500) : true;

    const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
    const idleMb = idleOsSamples.length > 0 ? avg(idleOsSamples) : avg(idleNodeRss);
    const activeMb = activeOsSamples.length > 0 ? avg(activeOsSamples) : avg(activeNodeRss);
    const peakMb = Math.max(
      ...(activeOsSamples.length > 0 ? activeOsSamples : activeNodeRss),
      ...(idleOsSamples.length > 0 ? idleOsSamples : idleNodeRss),
    );

    return {
      pid: child.pid,
      orphan: !dead || (child.pid ? isProcessAlive(child.pid) : false),
      usedOsSampler: idleOsSamples.length > 0 && activeOsSamples.length > 0,
      idleRssMb: idleMb,
      activeRssMb: activeMb,
      rssDeltaMb: activeMb - idleMb,
      peakRssMb: peakMb,
      nodeBreakdown: {
        idleRssMb: round(avg(idleNodeRss), 2),
        idleHeapUsedMb: round(avg(idleHeapUsed), 2),
        activeRssMb: round(avg(activeNodeRss), 2),
        activeHeapUsedMb: round(avg(activeHeapUsed), 2),
      },
    };
  } finally {
    if (rl) rl.close();
    if (child) await terminateChild(child, 1000);
    await removeDirSafe(tempHome);
  }
}

async function runLiveIteration({
  command,
  extraArgs,
  readyMarker,
  timeoutMs,
  sampleCount,
  sampleIntervalMs,
}) {
  const tempHome = await createIsolatedHome('tx-bench-mem-live-');
  let child = null;
  try {
    const env = { ...process.env, TERMINALX_HOME: tempHome };
    const readyPattern = readyMarker
      ? new RegExp(readyMarker)
      : /TERMINALX_READY|ready|listening/i;
    const { child: spawned } = await spawnAndWaitForReady(command, extraArgs, {
      readyPattern,
      timeoutMs,
      env,
      matchStderr: true,
    });
    child = spawned;

    const idleSamples = [];
    for (let s = 0; s < sampleCount; s += 1) {
      const kb = await sampleProcessRssKb(child.pid);
      if (kb !== null) idleSamples.push(kbToMb(kb));
      if (s + 1 < sampleCount) await sleep(sampleIntervalMs);
    }

    // Active observation window after initial settle.
    await sleep(Math.max(100, sampleIntervalMs));
    const activeSamples = [];
    for (let s = 0; s < sampleCount; s += 1) {
      const kb = await sampleProcessRssKb(child.pid);
      if (kb !== null) activeSamples.push(kbToMb(kb));
      if (s + 1 < sampleCount) await sleep(sampleIntervalMs);
    }

    await terminateChild(child, 2000);
    const dead = child.pid ? await waitForPidDead(child.pid, 1500) : true;

    const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
    const idleMb = avg(idleSamples);
    const activeMb = avg(activeSamples);
    const peakMb = Math.max(...idleSamples, ...activeSamples, 0);

    return {
      pid: child.pid,
      orphan: !dead || (child.pid ? isProcessAlive(child.pid) : false),
      usedOsSampler: idleSamples.length > 0,
      idleRssMb: idleMb,
      activeRssMb: activeMb,
      rssDeltaMb: activeMb - idleMb,
      peakRssMb: peakMb,
      nodeBreakdown: null,
    };
  } finally {
    if (child) await terminateChild(child, 1000);
    await removeDirSafe(tempHome);
  }
}

export async function runScenario(ctx) {
  const {
    mode = 'synthetic',
    runs = 5,
    warmup = 1,
    binary = null,
    runtime = null,
    extraArgs = [],
    readyMarker = null,
    timeoutMs = 15000,
    sampleCount = mode === 'live' ? 5 : 3,
    sampleIntervalMs = mode === 'live' ? 200 : 25,
    loadMb = 16,
  } = ctx;

  if (mode === 'live' && !(binary || runtime)) {
    throw new Error('memory live mode requires --binary <path> or --runtime <path>');
  }

  const totalIterations = warmup + runs;
  const idleSamples = [];
  const activeSamples = [];
  const deltaSamples = [];
  const peakSamples = [];
  const warmupIdle = [];
  const warmupActive = [];
  const trackedPids = [];
  let orphanCount = 0;
  let osSamplerUsed = true;
  let lastBreakdown = null;

  for (let i = 0; i < totalIterations; i += 1) {
    const res =
      mode === 'live'
        ? await runLiveIteration({
            command: binary || runtime,
            extraArgs,
            readyMarker,
            timeoutMs,
            sampleCount,
            sampleIntervalMs,
          })
        : await runSyntheticIteration({ sampleCount, sampleIntervalMs, loadMb });

    if (res.pid) trackedPids.push(res.pid);
    if (res.orphan) orphanCount += 1;
    if (!res.usedOsSampler) osSamplerUsed = false;
    if (res.nodeBreakdown) lastBreakdown = res.nodeBreakdown;

    if (i < warmup) {
      warmupIdle.push(res.idleRssMb);
      warmupActive.push(res.activeRssMb);
    } else {
      idleSamples.push(res.idleRssMb);
      activeSamples.push(res.activeRssMb);
      deltaSamples.push(res.rssDeltaMb);
      peakSamples.push(res.peakRssMb);
    }
  }

  const idleSummary = summarizeSamples(idleSamples, {
    warmupSamples: warmupIdle,
    unit: 'MB',
    direction: 'lower_is_better',
    decimals: 2,
  });
  const activeSummary = summarizeSamples(activeSamples, {
    warmupSamples: warmupActive,
    unit: 'MB',
    direction: 'lower_is_better',
    decimals: 2,
  });
  const deltaSummary = summarizeSamples(deltaSamples, {
    unit: 'MB',
    direction: 'lower_is_better',
    decimals: 2,
  });
  const peakSummary = summarizeSamples(peakSamples, {
    unit: 'MB',
    direction: 'lower_is_better',
    decimals: 2,
  });

  const highlights = [
    `Idle RSS p50: ${idleSummary.p50.toFixed(2)} MB | Active RSS p50: ${activeSummary.p50.toFixed(2)} MB (delta: +${deltaSummary.p50.toFixed(2)} MB)`,
  ];
  if (lastBreakdown) {
    highlights.push(
      `Node breakdown (latest run): idle heap ${lastBreakdown.idleHeapUsedMb} MB -> active heap ${lastBreakdown.activeHeapUsedMb} MB`,
    );
  }

  const rssSource = osSamplerUsed
    ? process.platform === 'linux'
      ? '/proc/<pid>/status'
      : process.platform === 'darwin'
        ? 'ps -o rss='
        : 'powershell/WorkingSet64'
    : 'process.memoryUsage().rss (libuv kernel RSS fallback)';

  const rssCheckPassed =
    mode === 'live'
      ? osSamplerUsed && idleSummary.p50 > 0
      : idleSummary.p50 > 0 && activeSummary.p50 > idleSummary.p50;

  return {
    id,
    name,
    description,
    mode,
    metrics: {
      idle_rss_mb: idleSummary,
      active_rss_mb: activeSummary,
      rss_delta_mb: deltaSummary,
      peak_rss_mb: peakSummary,
    },
    checks: [
      {
        name: 'RSS sampling valid (active load measurable)',
        passed: rssCheckPassed,
        detail: `Platform ${process.platform}, source: ${rssSource}, idle=${idleSummary.p50.toFixed(2)} MB -> active=${activeSummary.p50.toFixed(2)} MB`,
      },
      {
        name: 'Zero orphan processes after teardown',
        passed: orphanCount === 0,
        detail: `${orphanCount} orphan PID(s) across ${totalIterations} runs`,
      },
    ],
    highlights,
    metadata: {
      sampleCount,
      sampleIntervalMs,
      rssSource,
      syntheticLoadMb: mode === 'synthetic' ? loadMb : null,
      nodeMemoryBreakdown: lastBreakdown,
      trackedPids,
      orphanPids: orphanCount,
    },
  };
}
