// SPDX-License-Identifier: MIT
// Scenario: first-word — prompt submit -> first streamed token delta latency
// comparing cold provider launch vs standby pre-warmed provider launch.

import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  createIsolatedHome,
  elapsedMs,
  isProcessAlive,
  removeDirSafe,
  sleep,
  terminateChild,
  waitForPidDead,
} from '../lib/process.mjs';
import { summarizeSamples } from '../stats.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_PROVIDER = path.resolve(__dirname, '..', 'fixtures', 'mock-stream-provider.mjs');

export const id = 'first-word';
export const name = 'First-Word Streaming Latency (Cold vs Standby)';
export const description =
  'Compares prompt submit -> first streamed token delta latency for a cold provider launch versus a standby pre-warmed provider using a deterministic stream-json protocol.';

function spawnProvider(command, args, env) {
  return spawn(command, args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function waitForJsonMatch(rl, predicate, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rl.off('line', onLine);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for stream-json event`));
    }, timeoutMs);

    function onLine(line) {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (predicate(parsed)) {
        settled = true;
        clearTimeout(timer);
        rl.off('line', onLine);
        resolve(parsed);
      }
    }

    rl.on('line', onLine);
  });
}

async function measureColdFirstWord(command, args, env, requestId, timeoutMs) {
  const startNs = process.hrtime.bigint();
  const child = spawnProvider(command, args, env);
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    await waitForJsonMatch(rl, (msg) => msg.type === 'ready', timeoutMs);
    const deltaPromise = waitForJsonMatch(
      rl,
      (msg) => msg.type === 'delta' && (!msg.id || msg.id === requestId),
      timeoutMs,
    );
    child.stdin.write(
      `${JSON.stringify({ type: 'prompt', id: requestId, text: 'Report workspace readiness.' })}\n`,
    );
    await deltaPromise;
    const latencyMs = elapsedMs(startNs);

    child.stdin.write(`${JSON.stringify({ type: 'shutdown' })}\n`);
    child.stdin.end();
    rl.close();
    await terminateChild(child, 1500);
    const dead = child.pid ? await waitForPidDead(child.pid, 1500) : true;
    return {
      latencyMs,
      pid: child.pid,
      orphan: !dead || (child.pid ? isProcessAlive(child.pid) : false),
    };
  } finally {
    rl.close();
    await terminateChild(child, 1000);
  }
}

async function measureWarmFirstWord(command, args, env, requestId, timeoutMs) {
  const child = spawnProvider(command, args, env);
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    // Standby pre-warm phase (excluded from submit->first-word latency).
    await waitForJsonMatch(rl, (msg) => msg.type === 'ready', timeoutMs);
    await sleep(5);

    const deltaPromise = waitForJsonMatch(
      rl,
      (msg) => msg.type === 'delta' && (!msg.id || msg.id === requestId),
      timeoutMs,
    );
    const startNs = process.hrtime.bigint();
    child.stdin.write(
      `${JSON.stringify({ type: 'prompt', id: requestId, text: 'Report workspace readiness.' })}\n`,
    );
    await deltaPromise;
    const latencyMs = elapsedMs(startNs);

    child.stdin.write(`${JSON.stringify({ type: 'shutdown' })}\n`);
    child.stdin.end();
    rl.close();
    await terminateChild(child, 1500);
    const dead = child.pid ? await waitForPidDead(child.pid, 1500) : true;
    return {
      latencyMs,
      pid: child.pid,
      orphan: !dead || (child.pid ? isProcessAlive(child.pid) : false),
    };
  } finally {
    rl.close();
    await terminateChild(child, 1000);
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
    timeoutMs = 15000,
  } = ctx;

  const useLiveProvider = mode === 'live' && Boolean(runtime || binary);
  const command = useLiveProvider ? (runtime || binary) : process.execPath;
  const args = useLiveProvider ? extraArgs : [MOCK_PROVIDER];

  if (mode === 'live' && !useLiveProvider) {
    throw new Error('first-word live mode requires --runtime <path> or --binary <path>');
  }

  const totalIterations = warmup + runs;
  const coldSamples = [];
  const warmSamples = [];
  const speedupMsSamples = [];
  const speedupRatioSamples = [];
  const warmupCold = [];
  const warmupWarm = [];
  const trackedPids = [];
  let orphanCount = 0;

  for (let i = 0; i < totalIterations; i += 1) {
    const tempHome = await createIsolatedHome('tx-bench-fw-');
    try {
      const env = { ...process.env, TERMINALX_HOME: tempHome };
      const cold = await measureColdFirstWord(command, args, env, `cold-${i}`, timeoutMs);
      const warm = await measureWarmFirstWord(command, args, env, `warm-${i}`, timeoutMs);

      if (cold.pid) trackedPids.push(cold.pid);
      if (warm.pid) trackedPids.push(warm.pid);
      if (cold.orphan) orphanCount += 1;
      if (warm.orphan) orphanCount += 1;

      const deltaMs = cold.latencyMs - warm.latencyMs;
      const ratio = warm.latencyMs > 0 ? cold.latencyMs / warm.latencyMs : 1;

      if (i < warmup) {
        warmupCold.push(cold.latencyMs);
        warmupWarm.push(warm.latencyMs);
      } else {
        coldSamples.push(cold.latencyMs);
        warmSamples.push(warm.latencyMs);
        speedupMsSamples.push(deltaMs);
        speedupRatioSamples.push(ratio);
      }
    } finally {
      await removeDirSafe(tempHome);
    }
  }

  const coldSummary = summarizeSamples(coldSamples, {
    warmupSamples: warmupCold,
    unit: 'ms',
    direction: 'lower_is_better',
  });
  const warmSummary = summarizeSamples(warmSamples, {
    warmupSamples: warmupWarm,
    unit: 'ms',
    direction: 'lower_is_better',
  });
  const speedupMsSummary = summarizeSamples(speedupMsSamples, {
    unit: 'ms',
    direction: 'higher_is_better',
  });
  const speedupRatioSummary = summarizeSamples(speedupRatioSamples, {
    unit: 'x',
    direction: 'higher_is_better',
    decimals: 2,
  });

  return {
    id,
    name,
    description,
    mode,
    metrics: {
      cold_first_word_ms: coldSummary,
      warm_first_word_ms: warmSummary,
      standby_speedup_ms: speedupMsSummary,
      standby_speedup_ratio: speedupRatioSummary,
    },
    checks: [
      {
        name: 'Standby pre-warm faster than cold launch',
        passed: warmSummary.p50 < coldSummary.p50,
        detail: `warm p50=${warmSummary.p50.toFixed(2)} ms vs cold p50=${coldSummary.p50.toFixed(2)} ms (${speedupRatioSummary.p50.toFixed(1)}x faster)`,
      },
      {
        name: 'Zero orphan provider processes',
        passed: orphanCount === 0,
        detail: `${orphanCount} orphan PID(s) across ${trackedPids.length} provider spawns`,
      },
    ],
    highlights: [
      `Cold launch p50: ${coldSummary.p50.toFixed(2)} ms -> Standby pre-warm p50: ${warmSummary.p50.toFixed(2)} ms (${speedupRatioSummary.p50.toFixed(1)}x speedup, -${speedupMsSummary.p50.toFixed(2)} ms)`,
    ],
    metadata: {
      protocol: 'stream-json-v1',
      trackedPids,
      orphanPids: orphanCount,
    },
  };
}
