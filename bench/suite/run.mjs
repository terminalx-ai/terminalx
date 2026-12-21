#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// TerminalX Open Reproducible Benchmark Suite — CLI Entrypoint.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareResults,
  renderComparisonMarkdown,
  renderMarkdownReport,
} from './report.mjs';
import * as coldStart from './scenarios/cold-start.mjs';
import * as diffRender from './scenarios/diff-render.mjs';
import * as firstWord from './scenarios/first-word.mjs';
import * as memory from './scenarios/memory.mjs';
import * as survival from './scenarios/survival.mjs';
import { collectEnvironment, round } from './stats.mjs';

export const SCHEMA_VERSION = '1.0.0';

export const SCENARIO_REGISTRY = new Map([
  [coldStart.id, coldStart],
  [memory.id, memory],
  [firstWord.id, firstWord],
  [diffRender.id, diffRender],
  [survival.id, survival],
]);

export const ALL_SCENARIO_IDS = [...SCENARIO_REGISTRY.keys()];

const HELP_TEXT = `TerminalX Open Reproducible Benchmark Suite

Usage:
  node bench/suite/run.mjs [options]
  node bench/suite/run.mjs --compare <baseline.json> <current.json> [--out <dir>]

Options:
  --scenario <list>      all | cold-start | memory | first-word | diff-render | survival
                         Comma-separated lists are supported (default: all)
  --runs <n>             Measured iterations per scenario, excluding warmup (default: 5)
  --iterations <n>       Alias for --runs
  --warmup <n>           Warmup iterations excluded from stats (default: 1)
  --mode <mode>          synthetic | live (default: synthetic)
  --binary <path>        Path to TerminalX desktop/CLI binary for --mode live
  --runtime <path>       Path to TerminalX daemon/runtime binary for --mode live
  --ready-marker <re>    Custom ready-marker regex for --mode live
  --probe-cmd <cmd>      Sequence probe command (parsed directly without a shell) emitting
                         JSON-lines {"seq": N} for live survival
                         (also configurable via TERMINALX_SURVIVAL_PROBE_CMD)
  --probe-bin <path>     Executable path for live survival sequence probe (no shell)
  --probe-arg <arg>      Repeatable argument passed to --probe-bin
  --args <str>           Extra space-separated arguments for live target
  --timeout-ms <n>       Per-iteration timeout in ms (default: 15000)
  --out <dir>            Output directory for results.json and report.md
  --output <file>        Explicit output file path for JSON results
  --markdown <file>      Explicit output file path for Markdown report
  --compare <a> <b>      Compare baseline.json against current.json
  --threshold <pct>      Noise threshold % for --compare status (default: 2)
  -h, --help             Show this help message
`;

/**
 * Parse CLI argv into a normalized options object.
 *
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const opts = {
    help: false,
    scenario: 'all',
    runs: 5,
    warmup: 1,
    mode: 'synthetic',
    binary: null,
    runtime: null,
    readyMarker: null,
    probeCmd: null,
    probeBin: null,
    probeArgs: [],
    extraArgs: [],
    timeoutMs: 15000,
    out: null,
    output: null,
    markdown: null,
    compare: null,
    thresholdPct: 2,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--scenario') {
      opts.scenario = argv[++i] ?? '';
    } else if (arg === '--runs' || arg === '--iterations') {
      const val = Number.parseInt(argv[++i] ?? '', 10);
      if (!Number.isInteger(val) || val < 1) {
        throw new Error(`${arg} must be an integer >= 1`);
      }
      opts.runs = val;
    } else if (arg === '--warmup') {
      const val = Number.parseInt(argv[++i] ?? '', 10);
      if (!Number.isInteger(val) || val < 0) {
        throw new Error('--warmup must be an integer >= 0');
      }
      opts.warmup = val;
    } else if (arg === '--mode') {
      const mode = argv[++i] ?? '';
      if (mode !== 'synthetic' && mode !== 'live') {
        throw new Error(`--mode must be "synthetic" or "live" (got "${mode}")`);
      }
      opts.mode = mode;
    } else if (arg === '--binary' || arg === '--bin') {
      opts.binary = argv[++i] ?? null;
    } else if (arg === '--runtime') {
      opts.runtime = argv[++i] ?? null;
    } else if (arg === '--ready-marker') {
      opts.readyMarker = argv[++i] ?? null;
    } else if (arg === '--probe-cmd') {
      opts.probeCmd = argv[++i] ?? null;
    } else if (arg === '--probe-bin') {
      opts.probeBin = argv[++i] ?? null;
    } else if (arg === '--probe-arg') {
      const val = argv[++i];
      if (val === undefined) {
        throw new Error('--probe-arg requires a value');
      }
      opts.probeArgs.push(val);
    } else if (arg === '--args') {
      const raw = argv[++i] ?? '';
      opts.extraArgs = raw.trim() ? raw.trim().split(/\s+/) : [];
    } else if (arg === '--timeout-ms') {
      const val = Number.parseInt(argv[++i] ?? '', 10);
      if (!Number.isInteger(val) || val < 500) {
        throw new Error('--timeout-ms must be an integer >= 500');
      }
      opts.timeoutMs = val;
    } else if (arg === '--out') {
      opts.out = argv[++i] ?? null;
    } else if (arg === '--output') {
      opts.output = argv[++i] ?? null;
    } else if (arg === '--markdown') {
      opts.markdown = argv[++i] ?? null;
    } else if (arg === '--compare') {
      const baselinePath = argv[++i];
      const currentPath = argv[++i];
      if (!baselinePath || !currentPath) {
        throw new Error('--compare requires two file paths: --compare <baseline.json> <current.json>');
      }
      opts.compare = { baselinePath, currentPath };
    } else if (arg === '--threshold') {
      const val = Number.parseFloat(argv[++i] ?? '');
      if (!Number.isFinite(val) || val < 0) {
        throw new Error('--threshold must be a non-negative number');
      }
      opts.thresholdPct = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.probeBin && opts.probeCmd) {
    throw new Error('--probe-bin and --probe-cmd are mutually exclusive');
  }
  if (opts.probeArgs.length > 0 && !opts.probeBin) {
    throw new Error('--probe-arg requires --probe-bin');
  }

  return opts;
}

/**
 * Resolve scenario selector string into ordered scenario IDs.
 *
 * @param {string} selector
 * @returns {string[]}
 */
export function resolveScenarioIds(selector) {
  if (!selector || selector === 'all') {
    return [...ALL_SCENARIO_IDS];
  }
  const parts = selector
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error('--scenario cannot be empty');
  }
  const unique = [];
  for (const part of parts) {
    if (part === 'all') return [...ALL_SCENARIO_IDS];
    if (!SCENARIO_REGISTRY.has(part)) {
      throw new Error(
        `Unknown scenario "${part}". Valid values: all, ${ALL_SCENARIO_IDS.join(', ')}`,
      );
    }
    if (!unique.includes(part)) unique.push(part);
  }
  return unique;
}

/**
 * Execute the selected benchmark scenarios and optionally write `results.json`
 * and `report.md` into `opts.out`.
 *
 * @param {ReturnType<typeof parseCliArgs>} opts
 */
export async function runSuite(opts) {
  const scenarioIds = resolveScenarioIds(opts.scenario);

  if (opts.mode === 'live' && !opts.binary && !opts.runtime) {
    throw new Error(
      'Live mode requires --binary <path> or --runtime <path> (or omit --mode to use synthetic mode).',
    );
  }

  const suiteStart = process.hrtime.bigint();
  const environment = collectEnvironment(process.cwd());
  const scenarios = {};
  let allChecksPassed = true;

  const effectiveProbeCmd = opts.probeBin
    ? [opts.probeBin, ...opts.probeArgs]
    : opts.probeCmd;

  for (const scenarioId of scenarioIds) {
    const mod = SCENARIO_REGISTRY.get(scenarioId);
    const scenarioResult = await mod.runScenario({
      mode: opts.mode,
      runs: opts.runs,
      warmup: opts.warmup,
      binary: opts.binary,
      runtime: opts.runtime,
      extraArgs: opts.extraArgs,
      readyMarker: opts.readyMarker,
      probeCmd: effectiveProbeCmd,
      timeoutMs: opts.timeoutMs,
    });
    scenarios[scenarioId] = scenarioResult;
    for (const check of scenarioResult.checks ?? []) {
      if (check.supported === false) {
        continue;
      }
      if (!check.passed) {
        allChecksPassed = false;
      }
    }
  }

  const totalDurationMs = round(Number(process.hrtime.bigint() - suiteStart) / 1e6, 2);

  const hasSequenceProbe = Boolean(
    opts.probeBin ||
      opts.probeCmd ||
      (typeof process.env.TERMINALX_SURVIVAL_PROBE_CMD === 'string' &&
        process.env.TERMINALX_SURVIVAL_PROBE_CMD.trim().length > 0),
  );

  const targetType =
    opts.binary && opts.runtime
      ? 'both'
      : opts.binary
        ? 'binary'
        : opts.runtime
          ? 'runtime'
          : null;

  const results = {
    schemaVersion: SCHEMA_VERSION,
    suite: 'terminalx-benchmark-suite',
    environment,
    config: {
      mode: opts.mode,
      runs: opts.runs,
      warmup: opts.warmup,
      scenarios: scenarioIds,
      hasCustomTarget: Boolean(opts.binary || opts.runtime),
      targetType,
      hasReadyMarker: Boolean(opts.readyMarker),
      hasExtraArgs: opts.extraArgs.length > 0,
      hasSequenceProbe,
      probeFlagStyle: opts.probeBin ? 'probe-bin' : hasSequenceProbe ? 'probe-cmd' : null,
    },
    durationMs: totalDurationMs,
    allChecksPassed,
    scenarios,
  };

  const reportMarkdown = renderMarkdownReport(results);
  const serializedJson = `${JSON.stringify(results, null, 2)}\n`;

  if (opts.out) {
    await fs.mkdir(opts.out, { recursive: true });
    await fs.writeFile(path.join(opts.out, 'results.json'), serializedJson, 'utf8');
    await fs.writeFile(path.join(opts.out, 'report.md'), reportMarkdown, 'utf8');
  }

  if (opts.output) {
    await fs.mkdir(path.dirname(path.resolve(opts.output)), { recursive: true });
    await fs.writeFile(opts.output, serializedJson, 'utf8');
  }

  if (opts.markdown) {
    await fs.mkdir(path.dirname(path.resolve(opts.markdown)), { recursive: true });
    await fs.writeFile(opts.markdown, reportMarkdown, 'utf8');
  }

  return { results, reportMarkdown };
}

/**
 * Compare two saved `results.json` files and optionally write comparison artifacts.
 *
 * @param {string} baselinePath
 * @param {string} currentPath
 * @param {object} [options]
 * @param {number} [options.thresholdPct=2]
 * @param {string|null} [options.out=null]
 */
export async function runCompare(baselinePath, currentPath, options = {}) {
  const { thresholdPct = 2, out = null } = options;
  const baseline = JSON.parse(await fs.readFile(baselinePath, 'utf8'));
  const current = JSON.parse(await fs.readFile(currentPath, 'utf8'));

  const comparison = compareResults(baseline, current, { thresholdPct });
  const markdown = renderComparisonMarkdown(comparison);

  if (out) {
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(
      path.join(out, 'comparison.json'),
      `${JSON.stringify(comparison, null, 2)}\n`,
      'utf8',
    );
    await fs.writeFile(path.join(out, 'comparison.md'), markdown, 'utf8');
  }

  return { comparison, markdown };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (opts.compare) {
    const { markdown } = await runCompare(
      opts.compare.baselinePath,
      opts.compare.currentPath,
      { thresholdPct: opts.thresholdPct, out: opts.out },
    );
    process.stdout.write(markdown);
    return;
  }

  const { results, reportMarkdown } = await runSuite(opts);
  process.stdout.write(reportMarkdown);

  if (!results.allChecksPassed) {
    process.stderr.write('One or more benchmark verification checks failed.\n');
    process.exitCode = 1;
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err) => {
    process.stderr.write(`Benchmark suite error: ${err.message}\n`);
    process.exit(1);
  });
}
