// SPDX-License-Identifier: MIT
// Automated self-test for the TerminalX Open Reproducible Benchmark Suite.

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  attachBoundedLineParser,
  buildSanitizedProbeEnv,
  isProcessAlive,
  isProcessGroupAlive,
  removeDirSafe,
  spawnAndWaitForReady,
  terminateProcessGroup,
  tokenizeCommandArgs,
  waitForChildExit,
} from './lib/process.mjs';
import {
  compareResults,
  renderComparisonMarkdown,
  renderMarkdownReport,
} from './report.mjs';
import { ALL_SCENARIO_IDS, parseCliArgs, resolveScenarioIds } from './run.mjs';
import {
  generateSyntheticDiff,
  parseAndIndexDiff,
  sliceVirtualWindow,
} from './scenarios/diff-render.mjs';
import {
  createSequenceCollector,
  runScenario as runSurvivalScenario,
} from './scenarios/survival.mjs';
import {
  collectEnvironment,
  compareMetric,
  percentile,
  summarizeSamples,
} from './stats.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_MJS = path.join(__dirname, 'run.mjs');
const LIVE_SEQ_PROBE = path.join(__dirname, 'fixtures', 'live-seq-probe.mjs');

describe('stats.mjs', () => {
  it('computes exact linear-interpolated percentiles', () => {
    assert.equal(percentile([], 50), 0);
    assert.equal(percentile([42], 50), 42);
    assert.equal(percentile([42], 99), 42);

    const sorted = [10, 20, 30, 40, 50];
    assert.equal(percentile(sorted, 0), 10);
    assert.equal(percentile(sorted, 50), 30);
    assert.equal(percentile(sorted, 95), 48);
    assert.equal(percentile(sorted, 99), 49.6);
    assert.equal(percentile(sorted, 100), 50);

    const even = [1, 2, 3, 4];
    assert.equal(percentile(even, 50), 2.5);
  });

  it('summarizes samples and excludes warmup runs from statistics', () => {
    const summary = summarizeSamples([10, 20, 30, 40, 50], {
      warmupSamples: [999],
      unit: 'ms',
      direction: 'lower_is_better',
    });

    assert.equal(summary.count, 5);
    assert.equal(summary.min, 10);
    assert.equal(summary.max, 50);
    assert.equal(summary.mean, 30);
    assert.equal(summary.p50, 30);
    assert.equal(summary.p95, 48);
    assert.equal(summary.p99, 49.6);
    assert.ok(Math.abs(summary.stddev - 15.811) < 0.01);
    assert.deepEqual(summary.warmupSamples, [999]);
  });

  it('compares lower_is_better and higher_is_better metrics accurately', () => {
    const faster = compareMetric(
      { p50: 100, p95: 120, unit: 'ms', direction: 'lower_is_better' },
      { p50: 80, p95: 95, unit: 'ms', direction: 'lower_is_better' },
    );
    assert.equal(faster.status, 'improved');
    assert.equal(faster.pctChange, -20);
    assert.equal(faster.improvementPct, 20);

    const slower = compareMetric(
      { p50: 100, p95: 120, unit: 'ms', direction: 'lower_is_better' },
      { p50: 115, p95: 140, unit: 'ms', direction: 'lower_is_better' },
    );
    assert.equal(slower.status, 'regressed');
    assert.equal(slower.pctChange, 15);
    assert.equal(slower.improvementPct, -15);

    const higherThroughput = compareMetric(
      { p50: 100000, p95: 110000, unit: 'lines/s', direction: 'higher_is_better' },
      { p50: 125000, p95: 130000, unit: 'lines/s', direction: 'higher_is_better' },
    );
    assert.equal(higherThroughput.status, 'improved');
    assert.equal(higherThroughput.pctChange, 25);
    assert.equal(higherThroughput.improvementPct, 25);

    const withinNoise = compareMetric(
      { p50: 100, p95: 110, unit: 'ms', direction: 'lower_is_better' },
      { p50: 101, p95: 111, unit: 'ms', direction: 'lower_is_better' },
      { thresholdPct: 2 },
    );
    assert.equal(withinNoise.status, 'neutral');
  });

  it('collects privacy-safe environment fingerprint', () => {
    const env = collectEnvironment(process.cwd());
    assert.equal(env.platform, os.platform());
    assert.equal(env.arch, os.arch());
    assert.ok(env.cpuCount >= 1);
    assert.ok(env.totalMemoryMb > 0);
    assert.equal(env.nodeVersion, process.version);
    assert.ok(Date.parse(env.timestamp) > 0);

    const serialized = JSON.stringify(env);
    assert.ok(!serialized.includes(os.homedir()), 'environment must not leak home directory');
  });
});

describe('report.mjs', () => {
  const baseline = {
    schemaVersion: '1.0.0',
    environment: {
      platform: 'linux',
      release: '6.8.0',
      arch: 'x64',
      cpuModel: 'Test CPU',
      cpuCount: 8,
      totalMemoryMb: 16384,
      nodeVersion: 'v22.0.0',
      gitShortSha: 'aaaaaaaaaaaa',
      timestamp: '2026-01-01T00:00:00.000Z',
    },
    config: { mode: 'synthetic', runs: 5, warmup: 1, scenarios: ['cold-start', 'diff-render'] },
    scenarios: {
      'cold-start': {
        id: 'cold-start',
        name: 'Cold Start Latency',
        metrics: {
          cold_start_ms: {
            unit: 'ms',
            direction: 'lower_is_better',
            min: 45,
            p50: 50,
            p95: 60,
            p99: 65,
            mean: 51,
            stddev: 4,
          },
        },
        checks: [{ name: 'Zero orphan processes', passed: true, detail: '0 orphans' }],
      },
      'diff-render': {
        id: 'diff-render',
        name: 'Diff Render',
        metrics: {
          throughput_lines_per_sec: {
            unit: 'lines/s',
            direction: 'higher_is_better',
            min: 450000,
            p50: 500000,
            p95: 550000,
            p99: 560000,
            mean: 500000,
            stddev: 20000,
          },
        },
        checks: [{ name: 'Within 60 fps budget', passed: true, detail: '0.1 ms' }],
      },
    },
  };

  const current = structuredClone(baseline);
  current.environment.gitShortSha = 'bbbbbbbbbbbb';
  current.scenarios['cold-start'].metrics.cold_start_ms.p50 = 40;
  current.scenarios['cold-start'].metrics.cold_start_ms.p95 = 48;
  current.scenarios['diff-render'].metrics.throughput_lines_per_sec.p50 = 400000;
  current.scenarios['diff-render'].metrics.throughput_lines_per_sec.p95 = 420000;

  it('renders valid Markdown summary report', () => {
    const md = renderMarkdownReport(baseline);
    assert.match(md, /# TerminalX Benchmark Suite Report/);
    assert.match(md, /`cold-start`/);
    assert.match(md, /`cold_start_ms`/);
    assert.match(md, /PASS/);
    assert.match(md, /node bench\/suite\/run\.mjs/);
  });

  it('compares baseline vs current and renders comparison Markdown', () => {
    const cmp = compareResults(baseline, current, { thresholdPct: 2 });
    assert.equal(cmp.summary.totalMetrics, 2);
    assert.equal(cmp.summary.improved, 1);
    assert.equal(cmp.summary.regressed, 1);

    const md = renderComparisonMarkdown(cmp);
    assert.match(md, /# TerminalX Benchmark Comparison/);
    assert.match(md, /\*\*IMPROVED\*\*/);
    assert.match(md, /\*\*REGRESSED\*\*/);
    assert.match(md, /-20\.00%/);
  });
});

describe('diff-render generator and parser', () => {
  it('generates deterministic multi-file diffs and slices virtual viewports', () => {
    const diffA = generateSyntheticDiff(10, 500, 12345);
    const diffB = generateSyntheticDiff(10, 500, 12345);
    assert.equal(diffA, diffB);

    const parsed = parseAndIndexDiff(diffA);
    assert.equal(parsed.files.length, 10);
    assert.equal(parsed.changedLines, 500);
    assert.ok(parsed.hunks.length >= 50);

    const slice = sliceVirtualWindow(parsed, Math.floor(parsed.totalRows / 2), 60);
    assert.equal(slice.visibleCount, 60);
    assert.ok(slice.stickyFilePath.startsWith('packages/module-'));
  });
});

describe('CLI argument parsing', () => {
  it('parses flags and validates scenario names', () => {
    const opts = parseCliArgs([
      '--scenario',
      'cold-start,survival',
      '--runs',
      '3',
      '--warmup',
      '1',
      '--mode',
      'synthetic',
    ]);
    assert.equal(opts.runs, 3);
    assert.equal(opts.warmup, 1);
    assert.deepEqual(resolveScenarioIds(opts.scenario), ['cold-start', 'survival']);
    assert.deepEqual(resolveScenarioIds('all'), ALL_SCENARIO_IDS);

    const aliasOpts = parseCliArgs([
      '--iterations',
      '7',
      '--warmup',
      '2',
      '--output',
      'bench/results/out.json',
      '--markdown',
      'bench/results/out.md',
      '--probe-cmd',
      'node probe.mjs',
    ]);
    assert.equal(aliasOpts.runs, 7);
    assert.equal(aliasOpts.warmup, 2);
    assert.equal(aliasOpts.output, 'bench/results/out.json');
    assert.equal(aliasOpts.markdown, 'bench/results/out.md');
    assert.equal(aliasOpts.probeCmd, 'node probe.mjs');

    assert.throws(() => resolveScenarioIds('unknown-scenario'));
    assert.throws(() => parseCliArgs(['--runs', '0']));
    assert.throws(() => parseCliArgs(['--iterations', '0']));
    assert.throws(() => parseCliArgs(['--mode', 'invalid']));
  });
});

describe('CLI end-to-end execution', () => {
  it('runs all 5 scenarios in synthetic mode, verifies output files, and leaves zero orphan PIDs', async () => {
    const tmpOut = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-bench-test-e2e-'));
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [RUN_MJS, '--scenario', 'all', '--mode', 'synthetic', '--runs', '2', '--out', tmpOut],
        { encoding: 'utf8', timeout: 60000 },
      );

      assert.equal(stderr.trim(), '');
      assert.match(stdout, /# TerminalX Benchmark Suite Report/);

      const resultsRaw = await fs.readFile(path.join(tmpOut, 'results.json'), 'utf8');
      const reportRaw = await fs.readFile(path.join(tmpOut, 'report.md'), 'utf8');
      const results = JSON.parse(resultsRaw);

      assert.equal(results.schemaVersion, '1.0.0');
      assert.equal(results.config.mode, 'synthetic');
      assert.equal(results.config.runs, 2);
      assert.equal(results.config.warmup, 1);
      assert.equal(results.allChecksPassed, true);

      // Verify all 5 required scenarios ran cleanly.
      for (const scenarioId of ALL_SCENARIO_IDS) {
        const scenario = results.scenarios[scenarioId];
        assert.ok(scenario, `missing scenario ${scenarioId}`);
        assert.ok(Object.keys(scenario.metrics).length > 0);
        for (const check of scenario.checks) {
          assert.equal(check.passed, true, `check failed in ${scenarioId}: ${check.name} (${check.detail})`);
        }
      }

      // Verify statistical structure and warmup exclusion.
      assert.equal(results.scenarios['cold-start'].metrics.cold_start_ms.count, 2);
      assert.equal(results.scenarios['cold-start'].metrics.cold_start_ms.warmupSamples.length, 1);
      assert.ok(results.scenarios['memory'].metrics.active_rss_mb.p50 > 0);
      assert.ok(
        results.scenarios['first-word'].metrics.warm_first_word_ms.p50 <
          results.scenarios['first-word'].metrics.cold_first_word_ms.p50,
      );
      assert.ok(results.scenarios['diff-render'].metrics.virtual_frame_p95_ms.p95 <= 16.67);
      assert.equal(results.scenarios['survival'].metrics.dropped_sequences.max, 0);
      assert.equal(results.scenarios['survival'].metrics.orphan_pids.max, 0);

      // Verify zero orphan processes across every tracked PID in all scenarios.
      for (const scenarioId of ALL_SCENARIO_IDS) {
        const tracked = results.scenarios[scenarioId].metadata?.trackedPids ?? [];
        for (const pid of tracked) {
          assert.equal(
            isProcessAlive(pid),
            false,
            `orphan process still alive for scenario ${scenarioId}: pid=${pid}`,
          );
        }
      }

      // Privacy check: zero home directory or hostname leaks in generated artifacts.
      const homeDir = os.homedir();
      const hostName = os.hostname();
      assert.ok(!resultsRaw.includes(homeDir), 'results.json must not contain user home path');
      assert.ok(!reportRaw.includes(homeDir), 'report.md must not contain user home path');
      if (hostName && hostName.length > 3) {
        assert.ok(!resultsRaw.includes(hostName), 'results.json must not contain hostname');
        assert.ok(!reportRaw.includes(hostName), 'report.md must not contain hostname');
      }

      // Exercise --compare CLI mode using the generated results.json + a modified copy.
      const baselinePath = path.join(tmpOut, 'results.json');
      const currentCopy = structuredClone(results);
      currentCopy.scenarios['cold-start'].metrics.cold_start_ms.p50 =
        results.scenarios['cold-start'].metrics.cold_start_ms.p50 * 0.8;
      const currentPath = path.join(tmpOut, 'current.json');
      await fs.writeFile(currentPath, JSON.stringify(currentCopy, null, 2), 'utf8');

      const cmpOutDir = path.join(tmpOut, 'cmp');
      const cmpRun = await execFileAsync(
        process.execPath,
        [RUN_MJS, '--compare', baselinePath, currentPath, '--out', cmpOutDir],
        { encoding: 'utf8', timeout: 15000 },
      );

      assert.match(cmpRun.stdout, /# TerminalX Benchmark Comparison/);
      assert.match(cmpRun.stdout, /IMPROVED/);

      const cmpJson = JSON.parse(await fs.readFile(path.join(cmpOutDir, 'comparison.json'), 'utf8'));
      const cmpMd = await fs.readFile(path.join(cmpOutDir, 'comparison.md'), 'utf8');
      assert.ok(cmpJson.summary.improved >= 1);
      assert.match(cmpMd, /`cold_start_ms`/);
    } finally {
      await removeDirSafe(tmpOut);
    }
  });
});

describe('process.mjs readiness timeout cleanup', () => {
  it('terminates and reaps child processes on 70ms readiness timeout leaving 0 live orphans', async () => {
    let spawnedPid = null;
    await assert.rejects(
      () =>
        spawnAndWaitForReady(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
          readyPattern: /NEVER_MATCH_READY/,
          timeoutMs: 70,
          terminateGraceMs: 150,
          onSpawn: (child) => {
            spawnedPid = child.pid ?? null;
          },
        }),
      /Timed out after 70ms/,
    );

    assert.ok(Number.isInteger(spawnedPid) && spawnedPid > 0, 'expected spawned child PID');
    assert.equal(
      isProcessAlive(spawnedPid),
      false,
      `timed-out child process leaked and is still alive: pid=${spawnedPid}`,
    );

    // Also verify SIGKILL escalation when the child ignores SIGTERM.
    let stubbornPid = null;
    await assert.rejects(
      () =>
        spawnAndWaitForReady(
          process.execPath,
          ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 10000);'],
          {
            readyPattern: /NEVER_MATCH_READY/,
            timeoutMs: 70,
            terminateGraceMs: 100,
            onSpawn: (child) => {
              stubbornPid = child.pid ?? null;
            },
          },
        ),
      /Timed out after 70ms/,
    );

    assert.ok(Number.isInteger(stubbornPid) && stubbornPid > 0, 'expected stubborn child PID');
    assert.equal(
      isProcessAlive(stubbornPid),
      false,
      `SIGTERM-ignoring child leaked after readiness timeout: pid=${stubbornPid}`,
    );
  });
});

describe('survival.mjs live mode honesty', () => {
  it('marks live stream-continuity check unsupported instead of reporting an unmeasured pass', async () => {
    const result = await runSurvivalScenario({
      mode: 'live',
      runtime: process.execPath,
      extraArgs: ['-e', 'console.log("TERMINALX_READY"); setInterval(() => {}, 10000);'],
      runs: 1,
      warmup: 0,
      timeoutMs: 5000,
    });

    const seqCheck = result.checks.find((c) =>
      c.name.includes('Zero dropped or duplicate sequence numbers'),
    );
    assert.ok(seqCheck, 'expected sequence continuity check entry');
    assert.equal(seqCheck.supported, false);
    assert.notEqual(seqCheck.passed, true);
    assert.equal(seqCheck.reason, 'live stream continuity requires sequence probe');
    assert.equal(result.metrics.dropped_sequences, undefined);
    assert.equal(result.metadata.framesObserved, 0);
    assert.equal(result.metadata.totalDroppedSequences, null);
    assert.deepEqual(result.metadata.sequenceContinuity, {
      supported: false,
      reason: 'live stream continuity requires sequence probe',
    });

    // Verify zero orphan processes after live survival test.
    for (const pid of result.metadata.trackedPids) {
      assert.equal(isProcessAlive(pid), false, `orphan PID left alive: ${pid}`);
    }

    // Markdown report must render UNSUPPORTED, not PASS.
    const md = renderMarkdownReport({
      schemaVersion: '1.0.0',
      environment: { timestamp: '2026-01-01T00:00:00.000Z' },
      config: { mode: 'live', runs: 1, warmup: 0, scenarios: ['survival'] },
      scenarios: { survival: result },
    });
    assert.match(md, /Zero dropped or duplicate sequence numbers \| UNSUPPORTED \| live stream continuity requires sequence probe/);
  });

  it('measures real live stream continuity with --probe-cmd and passes when contiguous across restart', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-survival-probe-ok-'));
    const probeScript = path.join(tmpDir, 'probe-ok.mjs');
    await fs.writeFile(
      probeScript,
      `
import fs from 'node:fs';
import readline from 'node:readline';

let seq = 0;
function emit() {
  seq += 1;
  let phase = 'unknown';
  try {
    const st = JSON.parse(fs.readFileSync(process.env.TERMINALX_SURVIVAL_STATE_FILE, 'utf8'));
    phase = st.phase || 'unknown';
  } catch {}
  process.stdout.write(JSON.stringify({ seq, phase }) + '\\n');
}

emit();
const timer = setInterval(emit, 15);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim() === 'STOP') {
    clearInterval(timer);
    rl.close();
    process.exit(0);
  }
});
rl.on('close', () => {
  clearInterval(timer);
  process.exit(0);
});
`,
      'utf8',
    );

    try {
      const result = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: ['-e', 'console.log("TERMINALX_READY"); setInterval(() => {}, 10000);'],
        probeCmd: [process.execPath, probeScript],
        runs: 2,
        warmup: 0,
        timeoutMs: 5000,
      });

      const seqCheck = result.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.ok(seqCheck, 'expected sequence continuity check entry');
      assert.equal(seqCheck.supported, true);
      assert.equal(seqCheck.passed, true);
      assert.ok(result.metadata.framesObserved > 0, 'expected framesObserved > 0');
      assert.equal(result.metadata.droppedSequences, 0);
      assert.equal(result.metadata.duplicateSequences, 0);
      assert.equal(result.metadata.totalDroppedSequences, 0);
      assert.equal(result.metadata.totalDuplicateSequences, 0);
      assert.deepEqual(result.metadata.sequenceContinuity, {
        supported: true,
        source: 'probe-cmd',
      });
      assert.equal(result.metrics.dropped_sequences.max, 0);
      assert.equal(result.metrics.duplicate_sequences.max, 0);
      assert.equal(result.metadata.totalOrphanPids, 0);

      for (const pid of result.metadata.trackedPids) {
        assert.equal(isProcessAlive(pid), false, `orphan PID left alive: ${pid}`);
      }

      const md = renderMarkdownReport({
        schemaVersion: '1.0.0',
        environment: { timestamp: '2026-01-01T00:00:00.000Z' },
        config: {
          mode: 'live',
          runs: 2,
          warmup: 0,
          scenarios: ['survival'],
          hasSequenceProbe: true,
        },
        scenarios: { survival: result },
      });
      assert.match(md, /Zero dropped or duplicate sequence numbers \| PASS \| 0 dropped, 0 duplicate/);
      assert.match(md, /--probe-cmd "<sequence-probe-cmd>"/);
    } finally {
      await removeDirSafe(tmpDir);
    }
  });

  it('catches a simulated sequence gap via TERMINALX_SURVIVAL_PROBE_CMD and fails continuity check', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-survival-probe-gap-'));
    const probeScript = path.join(tmpDir, 'probe-gap.mjs');
    await fs.writeFile(
      probeScript,
      `
import fs from 'node:fs';
import readline from 'node:readline';

let seq = 0;
let gapped = false;
function emit() {
  let phase = 'unknown';
  try {
    const st = JSON.parse(fs.readFileSync(process.env.TERMINALX_SURVIVAL_STATE_FILE, 'utf8'));
    phase = st.phase || 'unknown';
  } catch {}
  if (phase === 'gen2_ready' && !gapped) {
    gapped = true;
    seq += 3; // Simulate 2 dropped sequence numbers across handover
  } else {
    seq += 1;
  }
  process.stdout.write(JSON.stringify({ seq, phase }) + '\\n');
}

emit();
const timer = setInterval(emit, 15);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim() === 'STOP') {
    clearInterval(timer);
    rl.close();
    process.exit(0);
  }
});
rl.on('close', () => {
  clearInterval(timer);
  process.exit(0);
});
`,
      'utf8',
    );

    const prevEnv = process.env.TERMINALX_SURVIVAL_PROBE_CMD;
    process.env.TERMINALX_SURVIVAL_PROBE_CMD = `"${process.execPath}" "${probeScript}"`;
    try {
      const result = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: ['-e', 'console.log("TERMINALX_READY"); setInterval(() => {}, 10000);'],
        runs: 1,
        warmup: 0,
        timeoutMs: 5000,
      });

      const seqCheck = result.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.ok(seqCheck, 'expected sequence continuity check entry');
      assert.equal(seqCheck.supported, true);
      assert.equal(seqCheck.passed, false);
      assert.ok(result.metadata.framesObserved > 0);
      assert.ok(result.metadata.droppedSequences >= 2, `expected >= 2 dropped sequences, got ${result.metadata.droppedSequences}`);
      assert.equal(result.metadata.duplicateSequences, 0);
      assert.equal(result.metadata.totalOrphanPids, 0);

      for (const pid of result.metadata.trackedPids) {
        assert.equal(isProcessAlive(pid), false, `orphan PID left alive: ${pid}`);
      }

      const md = renderMarkdownReport({
        schemaVersion: '1.0.0',
        environment: { timestamp: '2026-01-01T00:00:00.000Z' },
        config: { mode: 'live', runs: 1, warmup: 0, scenarios: ['survival'] },
        scenarios: { survival: result },
      });
      assert.match(md, /Zero dropped or duplicate sequence numbers \| FAIL \|/);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.TERMINALX_SURVIVAL_PROBE_CMD;
      } else {
        process.env.TERMINALX_SURVIVAL_PROBE_CMD = prevEnv;
      }
      await removeDirSafe(tmpDir);
    }
  });

  it('catches duplicate sequence numbers and zero-frame probe output in live mode', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-survival-probe-dup-'));
    const dupScript = path.join(tmpDir, 'probe-dup.mjs');
    const emptyScript = path.join(tmpDir, 'probe-empty.mjs');
    await fs.writeFile(
      dupScript,
      `
process.stdout.write(JSON.stringify({ seq: 1 }) + '\\n');
process.stdout.write(JSON.stringify({ seq: 2 }) + '\\n');
process.stdout.write(JSON.stringify({ seq: 2 }) + '\\n');
process.stdout.write(JSON.stringify({ seq: 3 }) + '\\n');
`,
      'utf8',
    );
    await fs.writeFile(emptyScript, `process.stdout.write('non-json status\\n');\n`, 'utf8');

    try {
      const dupRes = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: ['-e', 'console.log("TERMINALX_READY"); setInterval(() => {}, 10000);'],
        probeCmd: [process.execPath, dupScript],
        runs: 1,
        warmup: 0,
        timeoutMs: 5000,
      });

      const dupCheck = dupRes.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.equal(dupCheck.supported, true);
      assert.equal(dupCheck.passed, false);
      assert.equal(dupRes.metadata.framesObserved, 4);
      assert.equal(dupRes.metadata.droppedSequences, 0);
      assert.equal(dupRes.metadata.duplicateSequences, 1);

      const emptyRes = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: ['-e', 'console.log("TERMINALX_READY"); setInterval(() => {}, 10000);'],
        probeCmd: [process.execPath, emptyScript],
        runs: 1,
        warmup: 0,
        timeoutMs: 5000,
      });

      const emptyCheck = emptyRes.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.equal(emptyCheck.supported, true);
      assert.equal(emptyCheck.passed, false);
      assert.equal(emptyRes.metadata.framesObserved, 0);
    } finally {
      await removeDirSafe(tmpDir);
    }
  });

  it('measures continuity when live daemon itself emits JSON-lines {"seq": N} across restart', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-survival-daemon-seq-'));
    const daemonScript = path.join(tmpDir, 'seq-daemon.mjs');
    await fs.writeFile(
      daemonScript,
      `
import fs from 'node:fs';
import path from 'node:path';

const home = process.env.TERMINALX_HOME;
const seqFile = path.join(home, 'last-seq.txt');
let seq = 0;
try {
  seq = Number.parseInt(fs.readFileSync(seqFile, 'utf8').trim(), 10) || 0;
} catch {}

process.stdout.write('TERMINALX_READY\\n');
function emit() {
  seq += 1;
  fs.writeFileSync(seqFile, String(seq), 'utf8');
  process.stdout.write(JSON.stringify({ seq }) + '\\n');
}
emit();
const timer = setInterval(emit, 15);
process.on('SIGTERM', () => {
  clearInterval(timer);
  process.exit(0);
});
`,
      'utf8',
    );

    try {
      const result = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: [daemonScript],
        runs: 1,
        warmup: 0,
        timeoutMs: 5000,
      });

      const seqCheck = result.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.equal(seqCheck.supported, true);
      assert.equal(seqCheck.passed, true);
      assert.ok(result.metadata.framesObserved >= 2);
      assert.equal(result.metadata.droppedSequences, 0);
      assert.equal(result.metadata.duplicateSequences, 0);
      assert.deepEqual(result.metadata.sequenceContinuity, {
        supported: true,
        source: 'daemon-stream',
      });
    } finally {
      await removeDirSafe(tmpDir);
    }
  });

  it('supports --iterations, --output, and --markdown CLI flags end-to-end', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-bench-cli-flags-'));
    const jsonOut = path.join(tmpDir, 'nested', 'baseline.json');
    const mdOut = path.join(tmpDir, 'nested', 'baseline.md');
    try {
      await execFileAsync(
        process.execPath,
        [
          RUN_MJS,
          '--scenario',
          'diff-render',
          '--iterations',
          '2',
          '--warmup',
          '1',
          '--output',
          jsonOut,
          '--markdown',
          mdOut,
        ],
        { encoding: 'utf8', timeout: 30000 },
      );

      const jsonRaw = await fs.readFile(jsonOut, 'utf8');
      const mdRaw = await fs.readFile(mdOut, 'utf8');
      const parsed = JSON.parse(jsonRaw);
      assert.equal(parsed.config.runs, 2);
      assert.equal(parsed.config.warmup, 1);
      assert.equal(parsed.allChecksPassed, true);
      assert.match(mdRaw, /# TerminalX Benchmark Suite Report/);
    } finally {
      await removeDirSafe(tmpDir);
    }
  });
});

describe('process.mjs process-group cleanup and bounded parsers', () => {
  it('reaps surviving descendants in a detached process group even after leader exits (#7)', async () => {
    if (process.platform === 'win32') return;

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-pgid-reap-'));
    const parentScript = path.join(tmpDir, 'spawn-and-exit.mjs');
    await fs.writeFile(
      parentScript,
      `
import { spawn } from 'node:child_process';
const child = spawn(
  process.execPath,
  ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 10000);'],
  { stdio: 'ignore' },
);
process.stdout.write(JSON.stringify({ grandchildPid: child.pid }) + '\\n');
child.unref();
process.exit(0);
`,
      'utf8',
    );

    let parent = null;
    let grandchildPid = null;
    try {
      parent = spawn(process.execPath, [parentScript], {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      parent.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      await waitForChildExit(parent, 3000);
      const parsed = JSON.parse(stdout.trim());
      grandchildPid = parsed.grandchildPid;

      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      assert.equal(isProcessAlive(parent.pid), false, 'leader should have already exited');
      assert.equal(isProcessAlive(grandchildPid), true, 'descendant should still be running');
      assert.equal(isProcessGroupAlive(parent.pid), true, 'process group should still be alive');

      const reaped = await terminateProcessGroup(parent, 150);
      assert.equal(reaped, true, 'terminateProcessGroup must reap the entire process group');
      assert.equal(isProcessAlive(grandchildPid), false, 'descendant must be dead after cleanup');
      assert.equal(isProcessGroupAlive(parent.pid), false, 'process group must return ESRCH');
    } finally {
      if (parent) {
        await terminateProcessGroup(parent, 50);
      }
      if (grandchildPid && isProcessAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // Ignore.
        }
      }
      await removeDirSafe(tmpDir);
    }
  });

  it('tokenizes probe commands safely without a shell and sanitizes probe env (#29)', () => {
    assert.deepEqual(
      tokenizeCommandArgs(`node "bench/suite/fixtures/live-seq-probe.mjs" --interval-ms '25'`),
      ['node', 'bench/suite/fixtures/live-seq-probe.mjs', '--interval-ms', '25'],
    );
    assert.deepEqual(
      tokenizeCommandArgs(`"/path/with spaces/node" --arg "$(echo nope); touch /tmp/x"`),
      ['/path/with spaces/node', '--arg', '$(echo nope); touch /tmp/x'],
    );
    assert.throws(() => tokenizeCommandArgs(''), /empty/i);
    assert.throws(() => tokenizeCommandArgs('node "unterminated'), /Unterminated double quote/);
    assert.throws(() => tokenizeCommandArgs("node 'unterminated"), /Unterminated single quote/);

    const sanitized = buildSanitizedProbeEnv(
      { TERMINALX_HOME: '/tmp/home', TERMINALX_SURVIVAL_STATE_FILE: '/tmp/state.json' },
      {
        PATH: '/usr/bin',
        HOME: '/home/test',
        TMPDIR: '/tmp',
        TERM: 'xterm-256color',
        NODE_ENV: 'test',
        GITHUB_TOKEN: 'ghp_secret',
        OPENAI_API_KEY: 'sk-secret',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        NODE_OPTIONS: '--require=/tmp/evil.js',
      },
      'linux',
    );

    assert.equal(sanitized.PATH, '/usr/bin');
    assert.equal(sanitized.TERMINALX_HOME, '/tmp/home');
    assert.equal(sanitized.TERMINALX_SURVIVAL_STATE_FILE, '/tmp/state.json');
    assert.equal(sanitized.GITHUB_TOKEN, undefined);
    assert.equal(sanitized.OPENAI_API_KEY, undefined);
    assert.equal(sanitized.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(sanitized.NODE_OPTIONS, undefined);
  });

  it('enforces bounded line parsing and O(1) sequence collector memory (#37)', async () => {
    const stream = new PassThrough();
    const received = [];
    let overflows = 0;

    const parser = attachBoundedLineParser(stream, {
      maxLineBytes: 64,
      onLine: (line) => received.push(line),
      onOverflow: () => {
        overflows += 1;
      },
    });

    stream.write('{"seq":1}\n');
    stream.write(`${'x'.repeat(200)}\n`);
    stream.write('{"seq":2}'); // trailing frame without newline flushed on end
    stream.end();
    await parser.done;

    assert.equal(overflows, 1);
    assert.deepEqual(received, ['{"seq":1}', '{"seq":2}']);

    const collector = createSequenceCollector();
    for (let i = 1; i <= 5000; i += 1) {
      collector.pushLine(JSON.stringify({ seq: i }));
    }
    const stats = collector.getStats();
    assert.equal(stats.framesObserved, 5000);
    assert.equal(stats.droppedSequences, 0);
    assert.equal(stats.duplicateSequences, 0);
    assert.ok(stats.sampleHead.length <= 8);
    assert.ok(stats.sampleTail.length <= 8);
    assert.equal(stats.sampleTail[stats.sampleTail.length - 1], 5000);
  });
});

describe('survival.mjs adversarial regression coverage (#27, #28, #29, #37, #39)', () => {
  it('preserves {"seq": N} frames split across the readiness chunk boundary with 0 lost frames (#28)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-survival-split-frame-'));
    const daemonScript = path.join(tmpDir, 'split-daemon.mjs');
    await fs.writeFile(
      daemonScript,
      `
import fs from 'node:fs';
import path from 'node:path';

const home = process.env.TERMINALX_HOME;
const genFile = path.join(home, 'gen.txt');
let gen = 1;
try {
  gen = Number.parseInt(fs.readFileSync(genFile, 'utf8').trim(), 10) + 1;
} catch {}
fs.writeFileSync(genFile, String(gen), 'utf8');

const firstSeq = gen === 1 ? 1 : 3;
const secondSeq = gen === 1 ? 2 : 4;

// Split the first JSON frame right across the readiness chunk boundary!
process.stdout.write('TERMINALX_READY\\n{"se');
setTimeout(() => {
  // Also omit trailing newline on gen 1 second frame to verify EOF flush!
  const tail = gen === 1
    ? \`q": \${firstSeq}}\\n{"seq": \${secondSeq}}\`
    : \`q": \${firstSeq}}\\n{"seq": \${secondSeq}}\\n\`;
  process.stdout.write(tail);
}, 15);

process.on('SIGTERM', () => {
  process.exit(0);
});
setInterval(() => {}, 10000);
`,
      'utf8',
    );

    try {
      const result = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: [daemonScript],
        runs: 1,
        warmup: 0,
        timeoutMs: 5000,
      });

      const seqCheck = result.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.equal(seqCheck.supported, true);
      assert.equal(seqCheck.passed, true, `expected pass, got: ${seqCheck.detail}`);
      assert.equal(result.metadata.framesObserved, 4);
      assert.equal(result.metadata.framesBeforeRestart, 2);
      assert.equal(result.metadata.framesAfterRestart, 2);
      assert.equal(result.metadata.droppedSequences, 0);
      assert.equal(result.metadata.duplicateSequences, 0);
    } finally {
      await removeDirSafe(tmpDir);
    }
  });

  it('fails continuity when frames occur only before restart or probe exits non-zero (#27)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-survival-continuity-'));
    const preOnlyProbe = path.join(tmpDir, 'pre-only.mjs');
    const nonZeroExitProbe = path.join(tmpDir, 'nonzero-probe.mjs');

    await fs.writeFile(
      preOnlyProbe,
      `
process.stdout.write(JSON.stringify({ seq: 1 }) + '\\n');
process.stdout.write(JSON.stringify({ seq: 2 }) + '\\n');
process.exit(0);
`,
      'utf8',
    );

    await fs.writeFile(
      nonZeroExitProbe,
      `
import fs from 'node:fs';
import readline from 'node:readline';

let seq = 0;
function emit() {
  seq += 1;
  process.stdout.write(JSON.stringify({ seq }) + '\\n');
}
emit();
const timer = setInterval(emit, 15);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim() === 'STOP') {
    clearInterval(timer);
    rl.close();
    process.exit(2);
  }
});
`,
      'utf8',
    );

    try {
      const preOnlyRes = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: ['-e', 'console.log("TERMINALX_READY"); setInterval(() => {}, 10000);'],
        probeCmd: [process.execPath, preOnlyProbe],
        runs: 1,
        warmup: 0,
        timeoutMs: 5000,
      });

      const preOnlyCheck = preOnlyRes.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.equal(preOnlyCheck.supported, true);
      assert.equal(preOnlyCheck.passed, false);
      assert.equal(preOnlyRes.metadata.framesObserved, 2);
      assert.ok(preOnlyRes.metadata.framesBeforeRestart >= 1);
      assert.equal(preOnlyRes.metadata.framesAfterRestart, 0);
      assert.match(preOnlyCheck.detail, /no frames observed after restart/);

      const nonZeroRes = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: ['-e', 'console.log("TERMINALX_READY"); setInterval(() => {}, 10000);'],
        probeCmd: [process.execPath, nonZeroExitProbe],
        runs: 1,
        warmup: 0,
        timeoutMs: 5000,
      });

      const nonZeroCheck = nonZeroRes.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.equal(nonZeroCheck.supported, true);
      assert.equal(nonZeroCheck.passed, false);
      assert.match(nonZeroCheck.detail, /non-zero code 2/);

      // Also verify failing when probe emits frames ONLY after restart (0 before restart).
      const postOnlyDaemon = path.join(tmpDir, 'post-only-daemon.mjs');
      const genCounter = path.join(tmpDir, 'post-only-gen.txt');
      await fs.writeFile(
        postOnlyDaemon,
        `
import fs from 'node:fs';
const f = ${JSON.stringify(genCounter)};
let g = 0;
try { g = Number.parseInt(fs.readFileSync(f, 'utf8').trim(), 10) || 0; } catch {}
g += 1;
fs.writeFileSync(f, String(g), 'utf8');
process.stdout.write('TERMINALX_READY\\n');
if (g >= 2) {
  process.stdout.write(JSON.stringify({ seq: 1 }) + '\\n');
  process.stdout.write(JSON.stringify({ seq: 2 }) + '\\n');
}
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 10000);
`,
        'utf8',
      );
      const postOnlyRes = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: [postOnlyDaemon],
        runs: 1,
        warmup: 0,
        timeoutMs: 5000,
      });
      const postOnlyCheck = postOnlyRes.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.equal(postOnlyCheck.supported, true);
      assert.equal(postOnlyCheck.passed, false);
      assert.equal(postOnlyRes.metadata.framesBeforeRestart, 0);
      assert.equal(postOnlyRes.metadata.framesAfterRestart, 2);
      assert.match(postOnlyCheck.detail, /no frames observed before restart/);
    } finally {
      await removeDirSafe(tmpDir);
    }
  });

  it('never lets an UNSUPPORTED iteration overwrite a FAIL iteration across multi-run aggregation (#27)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-survival-mixed-runs-'));
    const counterFile = path.join(tmpDir, 'spawn-count.txt');
    const mixedDaemon = path.join(tmpDir, 'mixed-daemon.mjs');

    // Run 1 (spawns 1 & 2): emits a sequence gap (FAIL).
    // Run 2 (spawns 3 & 4): emits no sequence frames at all (UNSUPPORTED).
    await fs.writeFile(
      mixedDaemon,
      `
import fs from 'node:fs';
const counterFile = ${JSON.stringify(counterFile)};
let count = 0;
try {
  count = Number.parseInt(fs.readFileSync(counterFile, 'utf8').trim(), 10) || 0;
} catch {}
count += 1;
fs.writeFileSync(counterFile, String(count), 'utf8');

process.stdout.write('TERMINALX_READY\\n');
if (count === 1) {
  process.stdout.write(JSON.stringify({ seq: 1 }) + '\\n');
} else if (count === 2) {
  process.stdout.write(JSON.stringify({ seq: 5 }) + '\\n');
}
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 10000);
`,
      'utf8',
    );

    try {
      const result = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: [mixedDaemon],
        runs: 2,
        warmup: 0,
        timeoutMs: 5000,
      });

      const seqCheck = result.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.equal(seqCheck.supported, true, 'FAIL must never be downgraded to UNSUPPORTED');
      assert.equal(seqCheck.passed, false);
      assert.ok(result.metadata.droppedSequences >= 3);
      assert.equal(result.metadata.supportedIterations, 1);
      assert.equal(result.metadata.unsupportedIterations, 1);
    } finally {
      await removeDirSafe(tmpDir);
    }
  });

  it('sanitizes probe environment, handles noisy stderr without deadlock, and avoids shell execution (#29, #37)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-survival-env-io-'));
    const probeScript = path.join(tmpDir, 'env-stderr-probe.mjs');
    const envDumpFile = path.join(tmpDir, 'env-dump.json');
    const markerFile = path.join(tmpDir, 'shell-should-not-create');

    await fs.writeFile(
      probeScript,
      `
import fs from 'node:fs';
import readline from 'node:readline';

fs.writeFileSync(
  ${JSON.stringify(envDumpFile)},
  JSON.stringify({
    argv: process.argv.slice(2),
    hasPath: Boolean(process.env.PATH),
    hasHome: Boolean(process.env.TERMINALX_HOME),
    hasStateFile: Boolean(process.env.TERMINALX_SURVIVAL_STATE_FILE),
    githubToken: process.env.GITHUB_TOKEN ?? null,
    openaiKey: process.env.OPENAI_API_KEY ?? null,
    awsSecret: process.env.AWS_SECRET_ACCESS_KEY ?? null,
  }),
  'utf8',
);

// Flood stderr with > 128 KiB to prove bounded draining prevents pipe deadlock.
process.stderr.write('E'.repeat(140 * 1024) + '\\n');

let seq = 0;
function emit() {
  seq += 1;
  process.stdout.write(JSON.stringify({ seq }) + '\\n');
}
emit();
const timer = setInterval(emit, 15);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim() === 'STOP') {
    clearInterval(timer);
    rl.close();
    process.exit(0);
  }
});
`,
      'utf8',
    );

    const prevGh = process.env.GITHUB_TOKEN;
    const prevOai = process.env.OPENAI_API_KEY;
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.GITHUB_TOKEN = 'secret-gh-token';
    process.env.OPENAI_API_KEY = 'secret-openai-key';
    process.env.AWS_SECRET_ACCESS_KEY = 'secret-aws-key';

    try {
      const result = await runSurvivalScenario({
        mode: 'live',
        runtime: process.execPath,
        extraArgs: ['-e', 'console.log("TERMINALX_READY"); setInterval(() => {}, 10000);'],
        probeCmd: `"${process.execPath}" "${probeScript}" "; touch ${markerFile}"`,
        runs: 1,
        warmup: 0,
        timeoutMs: 5000,
      });

      const seqCheck = result.checks.find((c) =>
        c.name.includes('Zero dropped or duplicate sequence numbers'),
      );
      assert.equal(seqCheck.supported, true);
      assert.equal(seqCheck.passed, true, `expected pass, got: ${seqCheck.detail}`);

      const dumped = JSON.parse(await fs.readFile(envDumpFile, 'utf8'));
      assert.equal(dumped.hasPath, true);
      assert.equal(dumped.hasHome, true);
      assert.equal(dumped.hasStateFile, true);
      assert.equal(dumped.githubToken, null, 'GITHUB_TOKEN must not leak to probe');
      assert.equal(dumped.openaiKey, null, 'OPENAI_API_KEY must not leak to probe');
      assert.equal(dumped.awsSecret, null, 'AWS_SECRET_ACCESS_KEY must not leak to probe');
      assert.deepEqual(dumped.argv, [`; touch ${markerFile}`]);

      let markerExists = false;
      try {
        await fs.access(markerFile);
        markerExists = true;
      } catch {
        markerExists = false;
      }
      assert.equal(markerExists, false, 'shell metacharacters must never execute');
    } finally {
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
      if (prevOai === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOai;
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
      await removeDirSafe(tmpDir);
    }
  });

  it('works end-to-end with the shipped live-seq-probe.mjs fixture, --probe-bin/--probe-arg, and emits complete live reproduction command (#29, #39)', async () => {
    const cliOpts = parseCliArgs([
      '--scenario',
      'survival',
      '--mode',
      'live',
      '--binary',
      '/tmp/fake-bin',
      '--probe-bin',
      process.execPath,
      '--probe-arg',
      LIVE_SEQ_PROBE,
      '--probe-arg',
      '--interval-ms',
      '--probe-arg',
      '15',
    ]);
    assert.equal(cliOpts.binary, '/tmp/fake-bin');
    assert.equal(cliOpts.probeBin, process.execPath);
    assert.deepEqual(cliOpts.probeArgs, [LIVE_SEQ_PROBE, '--interval-ms', '15']);
    assert.throws(() => parseCliArgs(['--probe-bin', 'node', '--probe-cmd', 'node x.mjs']));
    assert.throws(() => parseCliArgs(['--probe-arg', 'x.mjs']));

    const result = await runSurvivalScenario({
      mode: 'live',
      runtime: process.execPath,
      extraArgs: ['-e', 'console.log("TERMINALX_READY"); setInterval(() => {}, 10000);'],
      probeCmd: [process.execPath, LIVE_SEQ_PROBE, '--interval-ms', '15'],
      runs: 1,
      warmup: 0,
      timeoutMs: 5000,
    });

    const seqCheck = result.checks.find((c) =>
      c.name.includes('Zero dropped or duplicate sequence numbers'),
    );
    assert.equal(seqCheck.supported, true);
    assert.equal(seqCheck.passed, true, `expected pass, got: ${seqCheck.detail}`);
    assert.ok(result.metadata.framesBeforeRestart > 0);
    assert.ok(result.metadata.framesAfterRestart > 0);
    assert.equal(result.metadata.droppedSequences, 0);
    assert.equal(result.metadata.totalOrphanPids, 0);

    const mdBinary = renderMarkdownReport({
      schemaVersion: '1.0.0',
      environment: { timestamp: '2026-01-01T00:00:00.000Z' },
      config: {
        mode: 'live',
        runs: 3,
        warmup: 1,
        scenarios: ['survival'],
        targetType: 'binary',
        hasReadyMarker: true,
        hasExtraArgs: true,
        hasSequenceProbe: true,
        probeFlagStyle: 'probe-bin',
      },
      scenarios: { survival: result },
    });
    assert.match(
      mdBinary,
      /--mode live --binary "<path-to-binary>" --ready-marker "<ready-marker-regex>" --args "<target-args>" --probe-bin "<probe-bin>" --probe-arg "<probe-arg>" --runs 3 --warmup 1/,
    );
  });
});
