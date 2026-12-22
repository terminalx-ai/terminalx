// SPDX-License-Identifier: MIT
// Publication-ready Markdown report generator and baseline/current comparator.

import { compareMetric, round } from './stats.mjs';

/**
 * Format a numeric metric value cleanly for Markdown tables.
 *
 * @param {number | null | undefined} value
 * @param {number} [decimals=2]
 * @returns {string}
 */
function fmt(value, decimals = 2) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  if (Math.abs(value) >= 1000) {
    return value.toLocaleString('en-US', {
      minimumFractionDigits: 0,
      maximumFractionDigits: Math.min(decimals, 1),
    });
  }
  if (value !== 0 && Math.abs(value) < 0.05) {
    return value.toFixed(4);
  }
  return value.toFixed(decimals);
}

/**
 * Format a signed percentage string.
 *
 * @param {number | null | undefined} pct
 * @returns {string}
 */
function fmtPct(pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'n/a';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(2)}%`;
}

/**
 * Format a status badge string for comparison tables.
 *
 * @param {string} status
 * @returns {string}
 */
function statusLabel(status) {
  switch (status) {
    case 'improved':
      return 'IMPROVED';
    case 'regressed':
      return 'REGRESSED';
    case 'neutral':
      return 'NEUTRAL';
    case 'new':
      return 'NEW';
    case 'removed':
      return 'REMOVED';
    default:
      return String(status || 'UNKNOWN').toUpperCase();
  }
}

/**
 * Render a full benchmark run (`results.json` payload) as a publication-ready
 * Markdown report.
 *
 * @param {object} results
 * @returns {string}
 */
export function renderMarkdownReport(results) {
  const lines = [];
  const env = results.environment ?? {};
  const cfg = results.config ?? {};
  const scenarios = results.scenarios ?? {};

  lines.push('# TerminalX Benchmark Suite Report');
  lines.push('');
  lines.push(
    `Generated \`${env.timestamp ?? 'unknown'}\` | Mode: \`${cfg.mode ?? 'synthetic'}\` | Runs: \`${cfg.runs ?? 0}\` (+ \`${cfg.warmup ?? 0}\` warmup excluded)`,
  );
  lines.push('');

  lines.push('## Environment');
  lines.push('');
  lines.push('| Field | Value |');
  lines.push('| :--- | :--- |');
  lines.push(`| OS | \`${env.platform ?? 'unknown'} ${env.release ?? ''}\` (\`${env.arch ?? 'unknown'}\`) |`);
  lines.push(`| CPU | ${env.cpuModel ?? 'unknown'} (${env.cpuCount ?? '?'} logical cores) |`);
  lines.push(`| Memory | ${env.totalMemoryMb ?? '?'} MB |`);
  lines.push(`| Runtime | Node.js \`${env.nodeVersion ?? 'unknown'}\` |`);
  if (env.gitShortSha) {
    const dirtySuffix = env.gitDirty ? ' (dirty)' : '';
    lines.push(`| Git Commit | \`${env.gitShortSha}\`${dirtySuffix} |`);
  }
  lines.push(`| Suite Schema | \`${results.schemaVersion ?? '1.0.0'}\` |`);
  lines.push('');

  lines.push('## Summary');
  lines.push('');
  lines.push('| Scenario | Metric | Unit | Min | p50 | p95 | p99 | Mean | StdDev |');
  lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |');

  for (const [scenarioId, scenario] of Object.entries(scenarios)) {
    const metrics = scenario.metrics ?? {};
    for (const [metricKey, summary] of Object.entries(metrics)) {
      lines.push(
        `| \`${scenarioId}\` | \`${metricKey}\` | ${summary.unit ?? ''} | ${fmt(summary.min)} | **${fmt(summary.p50)}** | ${fmt(summary.p95)} | ${fmt(summary.p99)} | ${fmt(summary.mean)} | ${fmt(summary.stddev)} |`,
      );
    }
  }
  lines.push('');

  lines.push('## Scenario Details & Verification Checks');
  lines.push('');

  for (const [scenarioId, scenario] of Object.entries(scenarios)) {
    lines.push(`### ${scenario.name ?? scenarioId} (\`${scenarioId}\`)`);
    lines.push('');
    if (scenario.description) {
      lines.push(scenario.description);
      lines.push('');
    }

    const checks = scenario.checks ?? [];
    if (checks.length > 0) {
      lines.push('| Check | Status | Details |');
      lines.push('| :--- | :--- | :--- |');
      for (const check of checks) {
        const status =
          check.supported === false
            ? 'UNSUPPORTED'
            : check.passed
              ? 'PASS'
              : 'FAIL';
        const detail =
          check.supported === false
            ? (check.reason ?? check.detail ?? 'unsupported')
            : (check.detail ?? '');
        lines.push(`| ${check.name} | ${status} | ${detail} |`);
      }
      lines.push('');
    }

    const highlights = scenario.highlights ?? [];
    if (highlights.length > 0) {
      for (const item of highlights) {
        lines.push(`- ${item}`);
      }
      lines.push('');
    }
  }

  lines.push('## Reproduction');
  lines.push('');
  lines.push('```bash');
  const scenarioArg = Array.isArray(cfg.scenarios) && cfg.scenarios.length === 5
    ? 'all'
    : (cfg.scenarios ?? ['all']).join(',');
  const reproParts = [
    'node bench/suite/run.mjs',
    `--scenario ${scenarioArg}`,
    `--mode ${cfg.mode ?? 'synthetic'}`,
  ];
  if (cfg.mode === 'live') {
    if (cfg.targetType === 'binary') {
      reproParts.push('--binary "<path-to-binary>"');
    } else if (cfg.targetType === 'both') {
      reproParts.push('--binary "<path-to-binary>"', '--runtime "<path-to-runtime>"');
    } else {
      reproParts.push('--runtime "<path-to-runtime>"');
    }
    if (cfg.hasReadyMarker) {
      reproParts.push('--ready-marker "<ready-marker-regex>"');
    }
    if (cfg.hasExtraArgs) {
      reproParts.push('--args "<target-args>"');
    }
    if (cfg.hasSequenceProbe) {
      if (cfg.probeFlagStyle === 'probe-bin') {
        reproParts.push('--probe-bin "<probe-bin>" --probe-arg "<probe-arg>"');
      } else {
        reproParts.push('--probe-cmd "<sequence-probe-cmd>"');
      }
    }
  }
  reproParts.push(
    `--runs ${cfg.runs ?? 5}`,
    `--warmup ${cfg.warmup ?? 1}`,
    '--out ./bench-out',
  );
  lines.push(reproParts.join(' '));
  lines.push('```');
  lines.push('');

  return lines.join('\n');
}

/**
 * Compare two `results.json` objects across all scenarios and metrics.
 *
 * @param {object} baseline
 * @param {object} current
 * @param {object} [options]
 * @param {number} [options.thresholdPct=2]
 */
export function compareResults(baseline, current, options = {}) {
  const { thresholdPct = 2 } = options;
  const scenarioIds = new Set([
    ...Object.keys(baseline?.scenarios ?? {}),
    ...Object.keys(current?.scenarios ?? {}),
  ]);

  const rows = [];
  let improvedCount = 0;
  let regressedCount = 0;
  let neutralCount = 0;

  for (const scenarioId of scenarioIds) {
    const baseScenario = baseline?.scenarios?.[scenarioId];
    const currScenario = current?.scenarios?.[scenarioId];
    const metricKeys = new Set([
      ...Object.keys(baseScenario?.metrics ?? {}),
      ...Object.keys(currScenario?.metrics ?? {}),
    ]);

    for (const metricKey of metricKeys) {
      const baseMetric = baseScenario?.metrics?.[metricKey] ?? null;
      const currMetric = currScenario?.metrics?.[metricKey] ?? null;
      const cmp = compareMetric(baseMetric, currMetric, { thresholdPct, stat: 'p50' });
      const cmpP95 = compareMetric(baseMetric, currMetric, { thresholdPct, stat: 'p95' });

      if (cmp.status === 'improved') improvedCount += 1;
      else if (cmp.status === 'regressed') regressedCount += 1;
      else if (cmp.status === 'neutral') neutralCount += 1;

      rows.push({
        scenario: scenarioId,
        metric: metricKey,
        unit: cmp.unit,
        direction: cmp.direction,
        baselineP50: cmp.baseline,
        currentP50: cmp.current,
        deltaP50: cmp.delta,
        pctChangeP50: cmp.pctChange,
        improvementPctP50: cmp.improvementPct,
        baselineP95: cmpP95.baseline,
        currentP95: cmpP95.current,
        pctChangeP95: cmpP95.pctChange,
        status: cmp.status,
      });
    }
  }

  return {
    schemaVersion: '1.0.0',
    thresholdPct,
    baseline: {
      timestamp: baseline?.environment?.timestamp ?? null,
      gitShortSha: baseline?.environment?.gitShortSha ?? null,
      mode: baseline?.config?.mode ?? null,
      platform: baseline?.environment?.platform ?? null,
      arch: baseline?.environment?.arch ?? null,
    },
    current: {
      timestamp: current?.environment?.timestamp ?? null,
      gitShortSha: current?.environment?.gitShortSha ?? null,
      mode: current?.config?.mode ?? null,
      platform: current?.environment?.platform ?? null,
      arch: current?.environment?.arch ?? null,
    },
    summary: {
      totalMetrics: rows.length,
      improved: improvedCount,
      regressed: regressedCount,
      neutral: neutralCount,
      netScore: round(improvedCount - regressedCount, 0),
    },
    rows,
  };
}

/**
 * Render a comparison object as a clean Markdown report.
 *
 * @param {object} comparison
 * @returns {string}
 */
export function renderComparisonMarkdown(comparison) {
  const lines = [];
  const base = comparison.baseline ?? {};
  const curr = comparison.current ?? {};
  const sum = comparison.summary ?? {};

  lines.push('# TerminalX Benchmark Comparison');
  lines.push('');
  lines.push(
    `- **Baseline**: commit \`${base.gitShortSha ?? 'n/a'}\` | mode \`${base.mode ?? 'n/a'}\` | \`${base.platform ?? '?'}/${base.arch ?? '?'}\` | \`${base.timestamp ?? 'n/a'}\``,
  );
  lines.push(
    `- **Current**: commit \`${curr.gitShortSha ?? 'n/a'}\` | mode \`${curr.mode ?? 'n/a'}\` | \`${curr.platform ?? '?'}/${curr.arch ?? '?'}\` | \`${curr.timestamp ?? 'n/a'}\``,
  );
  lines.push(
    `- **Summary** (threshold +/-${comparison.thresholdPct ?? 2}%): ${sum.improved ?? 0} improved, ${sum.regressed ?? 0} regressed, ${sum.neutral ?? 0} neutral (${sum.totalMetrics ?? 0} metrics)`,
  );
  lines.push('');
  lines.push(
    '| Scenario | Metric | Unit | Baseline p50 | Current p50 | Delta % (p50) | Baseline p95 | Current p95 | Status |',
  );
  lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |');

  for (const row of comparison.rows ?? []) {
    lines.push(
      `| \`${row.scenario}\` | \`${row.metric}\` | ${row.unit} | ${fmt(row.baselineP50)} | ${fmt(row.currentP50)} | ${fmtPct(row.pctChangeP50)} | ${fmt(row.baselineP95)} | ${fmt(row.currentP95)} | **${statusLabel(row.status)}** |`,
    );
  }
  lines.push('');

  return lines.join('\n');
}
