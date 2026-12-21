// SPDX-License-Identifier: MIT
// Lightweight managed child worker owned by survival-daemon.mjs.

import readline from 'node:readline';

process.stdout.write(`${JSON.stringify({ event: 'child_ready', pid: process.pid })}\n`);

// Keep event loop alive until told to stop or parent closes stdin.
const keepalive = setInterval(() => {}, 10000);

function shutdown() {
  clearInterval(keepalive);
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim() === 'STOP') {
    rl.close();
    shutdown();
  }
});
rl.on('close', shutdown);

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
