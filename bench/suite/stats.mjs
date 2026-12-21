// SPDX-License-Identifier: MIT
// Statistical aggregation, environment fingerprinting, and comparison math.

import { execFileSync } from 'node:child_process';
import os from 'node:os';

/**
 * Compute an exact linear-interpolated percentile (NIST / R-7 method) on a
 * pre-sorted ascending array of finite numbers.
 *
 * @param {number[]} sorted
 * @param {number} p Percentile in [0, 100]
 * @returns {number}
 */
export function percentile(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) {
    return 0;
  }
  if (p <= 0) return sorted[0];
  if (p >= 100) return sorted[sorted.length - 1];
  if (sorted.length === 1) return sorted[0];

  const rank = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) {
    return sorted[lower];
  }
  const weight = rank - lower;
  return sorted[lower] + (sorted[upper] - sorted[lower]) * weight;
}

/**
 * Round a floating-point number to fixed decimal places without stringifying.
 *
 * @param {number} value
 * @param {number} [decimals=3]
 * @returns {number}
 */
export function round(value, decimals = 3) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Summarize an array of numeric samples (with warmup already excluded).
 *
 * @param {number[]} samples
 * @param {object} [options]
 * @param {number[]} [options.warmupSamples]
 * @param {string} [options.unit]
 * @param {'lower_is_better'|'higher_is_better'} [options.direction]
 * @param {number} [options.decimals]
 */
export function summarizeSamples(samples, options = {}) {
  const {
    warmupSamples = [],
    unit = 'ms',
    direction = 'lower_is_better',
    decimals = 3,
  } = options;

  const clean = samples.filter((n) => typeof n === 'number' && Number.isFinite(n));
  const sorted = [...clean].sort((a, b) => a - b);
  const count = sorted.length;

  if (count === 0) {
    return {
      unit,
      direction,
      count: 0,
      min: 0,
      max: 0,
      mean: 0,
      stddev: 0,
      p50: 0,
      p95: 0,
      p99: 0,
      samples: [],
      warmupSamples: warmupSamples.map((n) => round(n, decimals)),
    };
  }

  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / count;
  const variance =
    count > 1
      ? sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (count - 1)
      : 0;
  const stddev = Math.sqrt(variance);

  return {
    unit,
    direction,
    count,
    min: round(sorted[0], decimals),
    max: round(sorted[count - 1], decimals),
    mean: round(mean, decimals),
    stddev: round(stddev, decimals),
    p50: round(percentile(sorted, 50), decimals),
    p95: round(percentile(sorted, 95), decimals),
    p99: round(percentile(sorted, 99), decimals),
    samples: clean.map((n) => round(n, decimals)),
    warmupSamples: warmupSamples.map((n) => round(n, decimals)),
  };
}

/**
 * Compare a baseline metric summary against a current metric summary.
 * Positive `improvementPct` always means better performance regardless of
 * whether the metric is `lower_is_better` or `higher_is_better`.
 *
 * @param {object} baseline
 * @param {object} current
 * @param {object} [options]
 * @param {number} [options.thresholdPct=2]
 * @param {'p50'|'p95'|'mean'} [options.stat='p50']
 */
export function compareMetric(baseline, current, options = {}) {
  const { thresholdPct = 2, stat = 'p50' } = options;
  const direction = current?.direction ?? baseline?.direction ?? 'lower_is_better';
  const unit = current?.unit ?? baseline?.unit ?? '';

  const baseVal = baseline?.[stat];
  const currVal = current?.[stat];

  if (typeof baseVal !== 'number' || typeof currVal !== 'number') {
    return {
      unit,
      direction,
      stat,
      baseline: baseVal ?? null,
      current: currVal ?? null,
      delta: null,
      pctChange: null,
      improvementPct: null,
      status: baseVal == null ? 'new' : 'removed',
    };
  }

  const delta = round(currVal - baseVal, 3);
  const pctChange =
    baseVal === 0 ? (currVal === 0 ? 0 : 100) : round(((currVal - baseVal) / Math.abs(baseVal)) * 100, 2);

  // Positive improvementPct = faster / less memory / higher throughput.
  const improvementPct =
    direction === 'higher_is_better' ? pctChange : round(-pctChange, 2);

  let status = 'neutral';
  if (Math.abs(improvementPct) >= thresholdPct) {
    status = improvementPct > 0 ? 'improved' : 'regressed';
  }

  return {
    unit,
    direction,
    stat,
    baseline: round(baseVal, 3),
    current: round(currVal, 3),
    baselineP95: typeof baseline?.p95 === 'number' ? round(baseline.p95, 3) : null,
    currentP95: typeof current?.p95 === 'number' ? round(current.p95, 3) : null,
    delta,
    pctChange,
    improvementPct,
    status,
  };
}

/**
 * Resolve the current git commit SHA if running inside a git repository.
 * Returns null cleanly when git is unavailable or outside a repo.
 *
 * @param {string} [cwd]
 * @returns {{ sha: string, shortSha: string, dirty: boolean } | null}
 */
export function resolveGitInfo(cwd = process.cwd()) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    if (!sha) return null;
    let dirty = false;
    try {
      const status = execFileSync('git', ['status', '--porcelain'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      }).trim();
      dirty = status.length > 0;
    } catch {
      // Ignore dirty check errors.
    }
    return {
      sha,
      shortSha: sha.slice(0, 12),
      dirty,
    };
  } catch {
    return null;
  }
}

/**
 * Collect a privacy-safe hardware & software environment fingerprint.
 * Intentionally excludes hostnames, usernames, IP addresses, and absolute
 * user directory paths so published results are clean and reproducible.
 *
 * @param {string} [cwd]
 */
export function collectEnvironment(cwd = process.cwd()) {
  const cpus = os.cpus() || [];
  const cpuModel = cpus[0]?.model ? cpus[0].model.trim() : 'unknown';
  const cpuCount = cpus.length || 1;
  const totalMemoryMb = Math.round(os.totalmem() / (1024 * 1024));
  const git = resolveGitInfo(cwd);

  return {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cpuModel,
    cpuCount,
    totalMemoryMb,
    nodeVersion: process.version,
    gitSha: git?.sha ?? null,
    gitShortSha: git?.shortSha ?? null,
    gitDirty: git?.dirty ?? null,
    timestamp: new Date().toISOString(),
  };
}
