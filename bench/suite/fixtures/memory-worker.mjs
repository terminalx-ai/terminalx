// SPDX-License-Identifier: MIT
// Synthetic memory workload fixture for idle vs active-load RSS sampling.

import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

let activeBuffers = [];
let activeTranscript = [];

function snapshotMemory() {
  const mem = process.memoryUsage();
  return {
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    heapTotalBytes: mem.heapTotal,
    externalBytes: mem.external,
    arrayBuffersBytes: mem.arrayBuffers,
  };
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function allocateLoad(targetMb) {
  activeBuffers = [];
  activeTranscript = [];

  const mb = Math.max(1, Math.min(256, Number(targetMb) || 16));
  const chunkSize = 1024 * 1024;

  // Allocate and touch every 4 KiB page so OS resident memory reflects the load.
  for (let i = 0; i < mb; i += 1) {
    const buf = Buffer.allocUnsafe(chunkSize);
    for (let offset = 0; offset < chunkSize; offset += 4096) {
      buf[offset] = (i + offset) & 0xff;
    }
    activeBuffers.push(buf);
  }

  // Also allocate structured session transcript objects in V8 heap.
  for (let i = 0; i < 2000; i += 1) {
    activeTranscript.push({
      id: `msg-${i}`,
      seq: i + 1,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `Synthetic session turn payload ${i} `.repeat(8),
    });
  }
}

async function main() {
  const home = process.env.TERMINALX_HOME;
  if (home) {
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(home, 'memory-session.json'), JSON.stringify({ pid: process.pid }), 'utf8');
  }

  emit({ event: 'idle_ready', pid: process.pid, memory: snapshotMemory() });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (raw) => {
    const line = raw.trim();
    if (!line) return;
    const [cmd, arg] = line.split(/\s+/);

    if (cmd === 'SAMPLE') {
      emit({ event: 'sample', pid: process.pid, memory: snapshotMemory() });
    } else if (cmd === 'LOAD') {
      const targetMb = Number.parseInt(arg ?? '16', 10);
      allocateLoad(targetMb);
      emit({
        event: 'load_ready',
        pid: process.pid,
        allocatedMb: targetMb,
        transcriptItems: activeTranscript.length,
        memory: snapshotMemory(),
      });
    } else if (cmd === 'UNLOAD') {
      activeBuffers = [];
      activeTranscript = [];
      emit({ event: 'unloaded', pid: process.pid, memory: snapshotMemory() });
    } else if (cmd === 'QUIT') {
      rl.close();
      process.exit(0);
    }
  });

  rl.on('close', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
}

main().catch((err) => {
  process.stderr.write(`memory-worker error: ${err.message}\n`);
  process.exit(1);
});
