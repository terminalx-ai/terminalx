// SPDX-License-Identifier: MIT
// Scenario: cold-start — process spawn -> ready-marker / first-frame latency.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createIsolatedHome,
  isProcessAlive,
  removeDirSafe,
  spawnAndWaitForReady,
  terminateChild,
  waitForPidDead,
} from '../lib/process.mjs';
import { summarizeSamples } from '../stats.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYNTHETIC_WORKER = path.resolve(__dirname, '..', 'fixtures', 'cold-start-worker.mjs');

export const id = 'cold-start';
export const name = 'Cold Start Latency';
export const description =
  'Measures cold process spawn to ready-marker latency with an isolated temporary TERMINALX_HOME per iteration.';

/**
 * Run the cold-start benchmark scenario.
 *
 * @param {object} ctx
 * @param {'synthetic'|'live'} ctx.mode
 * @param {number} ctx.runs
 * @param {number} ctx.warmup
 * @param {string|null} [ctx.binary]
 * @param {string|null} [ctx.runtime]
 * @param {string[]} [ctx.extraArgs]
 * @param {string|null} [ctx.readyMarker]
 * @param {number} [ctx.timeoutMs]
 */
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
  } = ctx;

  const totalIterations = warmup + runs;
  const samples = [];
  const warmupSamples = [];
  const trackedPids = [];
  let orphanCount = 0;

  const targetCommand =
    mode === 'live' ? (binary || runtime) : process.execPath;
  const targetArgs =
    mode === 'live' ? extraArgs : [SYNTHETIC_WORKER];
  const readyPattern = readyMarker
    ? new RegExp(readyMarker)
    : mode === 'live'
      ? /TERMINALX_READY|ready|listening/i
      : /TERMINALX_READY/;

  if (mode === 'live' && !targetCommand) {
    throw new Error('cold-start live mode requires --binary <path> or --runtime <path>');
  }

  for (let i = 0; i < totalIterations; i += 1) {
    const tempHome = await createIsolatedHome('tx-bench-cold-');
    let child = null;
    try {
      const env = {
        ...process.env,
        TERMINALX_HOME: tempHome,
        TERMINALX_BENCH_MODE: mode,
      };
      const { child: spawned, readyMs } = await spawnAndWaitForReady(
        targetCommand,
        targetArgs,
        {
          readyPattern,
          timeoutMs,
          env,
          matchStderr: mode === 'live',
          onSpawn: (c) => {
            child = c;
          },
        },
      );
      child = spawned;
      if (child.pid) {
        trackedPids.push(child.pid);
      }

      if (i < warmup) {
        warmupSamples.push(readyMs);
      } else {
        samples.push(readyMs);
      }

      // Ask synthetic worker to exit cleanly before falling back to signals.
      if (mode === 'synthetic' && child.stdin && !child.stdin.destroyed) {
        child.stdin.write('QUIT\n');
        child.stdin.end();
      }
      await terminateChild(child, 1500);
      if (child.pid) {
        const dead = await waitForPidDead(child.pid, 1500);
        if (!dead || isProcessAlive(child.pid)) {
          orphanCount += 1;
        }
      }
    } finally {
      if (child) {
        await terminateChild(child, 1000);
      }
      await removeDirSafe(tempHome);
    }
  }

  const coldStartSummary = summarizeSamples(samples, {
    warmupSamples,
    unit: 'ms',
    direction: 'lower_is_better',
  });

  return {
    id,
    name,
    description,
    mode,
    metrics: {
      cold_start_ms: coldStartSummary,
    },
    checks: [
      {
        name: 'Zero orphan processes after teardown',
        passed: orphanCount === 0,
        detail: `${orphanCount} orphan PID(s) across ${totalIterations} cold starts`,
      },
    ],
    highlights: [
      `p50 cold start: ${coldStartSummary.p50.toFixed(2)} ms (p95: ${coldStartSummary.p95.toFixed(2)} ms, min: ${coldStartSummary.min.toFixed(2)} ms)`,
    ],
    metadata: {
      isolatedHomePerRun: true,
      trackedPidsCount: trackedPids.length,
      trackedPids,
      orphanPids: orphanCount,
    },
  };
}
