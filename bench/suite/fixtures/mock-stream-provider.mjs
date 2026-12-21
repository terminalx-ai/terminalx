// SPDX-License-Identifier: MIT
// Deterministic mock stream-json provider fixture for first-word latency benchmarks.

import readline from 'node:readline';

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function parseBootDelayMs(argv) {
  const idx = argv.indexOf('--boot-delay-ms');
  if (idx !== -1 && argv[idx + 1]) {
    const parsed = Number.parseInt(argv[idx + 1], 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

const RESPONSE_TOKENS = ['Hello', ' from', ' TerminalX', ' stream', ' benchmark.'];

async function main() {
  const bootDelayMs = parseBootDelayMs(process.argv.slice(2));
  if (bootDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, bootDelayMs));
  }

  emit({ type: 'ready', pid: process.pid, protocol: 'stream-json-v1' });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      emit({ type: 'error', message: 'invalid_json' });
      return;
    }

    if (msg.type === 'shutdown') {
      rl.close();
      process.exit(0);
      return;
    }

    if (msg.type === 'prompt') {
      const id = msg.id ?? 'req-1';
      for (let i = 0; i < RESPONSE_TOKENS.length; i += 1) {
        emit({
          type: 'delta',
          id,
          seq: i + 1,
          text: RESPONSE_TOKENS[i],
        });
      }
      emit({
        type: 'done',
        id,
        tokens: RESPONSE_TOKENS.length,
      });
    }
  });

  rl.on('close', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
}

main().catch((err) => {
  process.stderr.write(`mock-stream-provider error: ${err.message}\n`);
  process.exit(1);
});
