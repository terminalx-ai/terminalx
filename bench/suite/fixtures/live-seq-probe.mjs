#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Live sequence continuity probe fixture for `bench/suite/scenarios/survival.mjs`.
//
// Emits contiguous JSON-lines `{"seq": N, ...}` frames across live daemon
// restart handovers using the suite's `TERMINALX_SURVIVAL_STATE_FILE` protocol,
// and exits cleanly with status 0 on `STOP\n`, stdin EOF, SIGTERM, or SIGINT.

import fs from 'node:fs';
import readline from 'node:readline';

const HELP_TEXT = `TerminalX Live Survival Sequence Probe

Usage:
  node bench/suite/fixtures/live-seq-probe.mjs [--interval-ms <n>] [--state-file <path>]

Environment:
  TERMINALX_SURVIVAL_STATE_FILE  JSON state file written by the survival harness
  TERMINALX_HOME                 Isolated temporary home for the current iteration
`;

function parseArgs(argv) {
  const opts = {
    help: false,
    intervalMs: 20,
    stateFile: process.env.TERMINALX_SURVIVAL_STATE_FILE || '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--interval-ms') {
      const val = Number.parseInt(argv[++i] ?? '', 10);
      if (!Number.isInteger(val) || val < 5) {
        throw new Error('--interval-ms must be an integer >= 5');
      }
      opts.intervalMs = val;
    } else if (arg === '--state-file') {
      opts.stateFile = argv[++i] ?? '';
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function readSurvivalState(stateFile) {
  if (!stateFile) {
    return { phase: 'unknown', gen: null, pid: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return {
      phase: typeof parsed?.phase === 'string' ? parsed.phase : 'unknown',
      gen: Number.isInteger(parsed?.gen) ? parsed.gen : null,
      pid: Number.isInteger(parsed?.pid) ? parsed.pid : null,
    };
  } catch {
    return { phase: 'unknown', gen: null, pid: null };
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  let seq = 0;
  let stopping = false;
  let timer = null;
  let rl = null;

  function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (rl) {
      try {
        rl.close();
      } catch {
        // Ignore.
      }
      rl = null;
    }
    process.exit(code);
  }

  process.stdin.on('error', () => {});
  process.stdout.on('error', () => shutdown(0));

  function emitFrame() {
    if (stopping) return;
    const state = readSurvivalState(opts.stateFile);
    seq += 1;
    const frame = {
      seq,
      phase: state.phase,
      gen: state.gen,
      targetPid: state.pid,
      targetAlive: state.pid ? isPidAlive(state.pid) : false,
      ts: Date.now(),
    };
    try {
      process.stdout.write(`${JSON.stringify(frame)}\n`);
    } catch {
      shutdown(0);
    }
  }

  emitFrame();
  timer = setInterval(emitFrame, opts.intervalMs);

  rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (line.trim() === 'STOP') {
      shutdown(0);
    }
  });
  rl.on('close', () => shutdown(0));

  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
}

try {
  main();
} catch (err) {
  process.stderr.write(`live-seq-probe error: ${err.message}\n`);
  process.exit(1);
}
