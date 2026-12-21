// SPDX-License-Identifier: MIT
// Session daemon fixture simulating exec()/restart handover with append-only
// stream continuity, atomic checkpointing, and strict child lifecycle hygiene.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHILD_SCRIPT = path.join(__dirname, 'survival-child.mjs');
const DAEMON_SCRIPT = fileURLToPath(import.meta.url);

function parseArgs(argv) {
  const args = { home: '', gen: 1, resumeCheckpoint: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--home' && argv[i + 1]) {
      args.home = argv[++i];
    } else if (argv[i] === '--gen' && argv[i + 1]) {
      args.gen = Number.parseInt(argv[++i], 10) || 1;
    } else if (argv[i] === '--resume-checkpoint' && argv[i + 1]) {
      args.resumeCheckpoint = argv[++i];
    }
  }
  return args;
}

async function writeJsonAtomic(filePath, payload) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf8');
  await fs.rename(tmpPath, filePath);
}

function spawnManagedChild() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buf = '';
    const timer = setTimeout(() => {
      reject(new Error('Timed out waiting for survival-child ready'));
    }, 5000);

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        clearTimeout(timer);
        const line = buf.slice(0, idx).trim();
        try {
          const msg = JSON.parse(line);
          resolve({ child, childPid: msg.pid ?? child.pid });
        } catch (err) {
          reject(err);
        }
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`survival-child exited early with code ${code}`));
    });
  });
}

function stopManagedChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already dead.
      }
      resolve();
    }, 1000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.stdin?.write('STOP\n');
      child.stdin?.end();
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
    }
  });
}

async function spawnReplacementDaemon(home, nextGen, checkpointPath) {
  const readyFile = path.join(home, `ready-gen-${nextGen}.json`);
  const next = spawn(
    process.execPath,
    [
      DAEMON_SCRIPT,
      '--home',
      home,
      '--gen',
      String(nextGen),
      '--resume-checkpoint',
      checkpointPath,
    ],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  next.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const parsed = JSON.parse(await fs.readFile(readyFile, 'utf8'));
      if (parsed && parsed.pid && parsed.childPid) {
        return parsed;
      }
    } catch {
      // Not ready yet.
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for replacement daemon gen=${nextGen}`);
}

async function main() {
  const { home, gen, resumeCheckpoint } = parseArgs(process.argv.slice(2));
  if (!home) {
    throw new Error('--home is required');
  }
  await fs.mkdir(home, { recursive: true });

  const streamPath = path.join(home, 'stream.ndjson');
  const cmdFile = path.join(home, `cmd-gen-${gen}.json`);

  let sessionId = `sess-${Date.now()}`;
  let lastSeq = 0;

  if (resumeCheckpoint) {
    const checkpoint = JSON.parse(await fs.readFile(resumeCheckpoint, 'utf8'));
    sessionId = checkpoint.sessionId ?? sessionId;
    lastSeq = Number(checkpoint.lastSeq) || 0;
  }

  const { child: managedChild, childPid } = await spawnManagedChild();

  let paused = false;
  let writing = false;
  let shuttingDown = false;
  let emitTimer = null;
  let cmdTimer = null;

  async function emitOneFrame() {
    if (paused || shuttingDown || writing) return;
    writing = true;
    try {
      lastSeq += 1;
      const frame = {
        event: 'frame',
        sessionId,
        gen,
        seq: lastSeq,
        ts: Date.now(),
      };
      await fs.appendFile(streamPath, `${JSON.stringify(frame)}\n`, 'utf8');
    } finally {
      writing = false;
    }
  }

  async function waitIdleWriter() {
    while (writing) {
      await new Promise((r) => setTimeout(r, 2));
    }
  }

  async function gracefulExit() {
    if (shuttingDown) return;
    shuttingDown = true;
    paused = true;
    if (emitTimer) clearInterval(emitTimer);
    if (cmdTimer) clearInterval(cmdTimer);
    await waitIdleWriter();
    await stopManagedChild(managedChild);
    process.exit(0);
  }

  const readyInfo = {
    event: 'daemon_ready',
    gen,
    pid: process.pid,
    childPid,
    sessionId,
    resumedFromSeq: lastSeq,
  };
  await writeJsonAtomic(path.join(home, `ready-gen-${gen}.json`), readyInfo);
  if (process.stdout.writable) {
    process.stdout.write(`${JSON.stringify(readyInfo)}\n`);
  }

  // Emit first frame promptly upon startup/resume, then continue on interval.
  await emitOneFrame();
  emitTimer = setInterval(() => {
    emitOneFrame().catch(() => {});
  }, 8);

  // Poll control file for handover or shutdown commands.
  let handlingCmd = false;
  cmdTimer = setInterval(async () => {
    if (handlingCmd || shuttingDown) return;
    let raw;
    try {
      raw = await fs.readFile(cmdFile, 'utf8');
    } catch {
      return;
    }
    handlingCmd = true;
    try {
      const msg = JSON.parse(raw);
      await fs.rm(cmdFile, { force: true }).catch(() => {});

      if (msg.cmd === 'handover') {
        paused = true;
        if (emitTimer) clearInterval(emitTimer);
        await waitIdleWriter();

        const checkpointPath = path.join(home, `checkpoint-gen-${gen}.json`);
        await writeJsonAtomic(checkpointPath, { sessionId, lastSeq });

        const nextInfo = await spawnReplacementDaemon(home, gen + 1, checkpointPath);
        await writeJsonAtomic(path.join(home, `handover-gen-${gen}.json`), {
          event: 'handover_ready',
          checkpointSeq: lastSeq,
          nextGen: nextInfo.gen,
          nextPid: nextInfo.pid,
          nextChildPid: nextInfo.childPid,
        });
        await gracefulExit();
      } else if (msg.cmd === 'shutdown') {
        paused = true;
        if (emitTimer) clearInterval(emitTimer);
        await waitIdleWriter();
        await stopManagedChild(managedChild);
        await writeJsonAtomic(path.join(home, `shutdown-gen-${gen}.json`), {
          event: 'shutdown_ack',
          gen,
          pid: process.pid,
          childPid,
        });
        await gracefulExit();
      }
    } finally {
      handlingCmd = false;
    }
  }, 8);

  process.on('SIGTERM', () => {
    gracefulExit().catch(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    gracefulExit().catch(() => process.exit(0));
  });
}

main().catch((err) => {
  process.stderr.write(`survival-daemon error: ${err.message}\n`);
  process.exit(1);
});
