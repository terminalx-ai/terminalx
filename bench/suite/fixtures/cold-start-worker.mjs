// SPDX-License-Identifier: MIT
// Synthetic cold-start fixture simulating isolated TERMINALX_HOME initialization.

import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

async function main() {
  const home = process.env.TERMINALX_HOME;
  if (home) {
    await fs.mkdir(home, { recursive: true });
    const manifestPath = path.join(home, 'runtime-state.json');
    const state = {
      schemaVersion: 1,
      initializedAt: Date.now(),
      pid: process.pid,
      workspaces: [],
      sessions: [],
    };
    await fs.writeFile(manifestPath, JSON.stringify(state), 'utf8');
    // Verify read-back of persisted configuration.
    JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  }

  process.stdout.write(`TERMINALX_READY pid=${process.pid}\n`);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (line.trim() === 'QUIT') {
      rl.close();
      process.exit(0);
    }
  });
  rl.on('close', () => {
    process.exit(0);
  });

  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
}

main().catch((err) => {
  process.stderr.write(`cold-start-worker error: ${err.message}\n`);
  process.exit(1);
});
