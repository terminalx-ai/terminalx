// Runs a real `terminalx-serve` on copies of real chat logs, in a home folder of
// its own that is removed afterwards, and asks it for a chat's history as the
// app does. Shared by history-bench.mjs and ui-bench.mjs.
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A home with one session per log. The path is short: a socket's is limited. */
async function home(logs) {
  const root = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "txh-"));
  const now = new Date().toISOString();
  const sessions = [];
  for (const [name, path] of Object.entries(logs)) {
    const id = `bench-${name}`;
    await mkdir(join(root, "sessions", id), { recursive: true });
    await copyFile(path, join(root, "sessions", id, `${id}-t.jsonl`));
    const harness = /"harness":\s*"(\w+)"/.exec((await readFile(path, "utf8")).slice(0, 4000))?.[1] ?? "claude";
    sessions.push({ id, projectPath: root, cwd: root, worktreeRemoved: false, title: name, created: now, modified: now, archived: false, pinned: false, activeTab: `${id}-t`, tabs: [{ id: `${id}-t`, harness, model: "", permissionMode: "default", status: "idle", created: now, modified: now }] });
  }
  await writeFile(join(root, "sessions", "index.json"), JSON.stringify({ version: 1, sessions }));
  return root;
}

function start(bin, root) {
  const child = spawn(bin, ["--data-dir", root, "--idle-grace-seconds", "3600"], { stdio: ["ignore", "ignore", "pipe"], env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: root, TERMINALX_HOME: root } });
  let said = "";
  child.stderr.on("data", (data) => { said = (said + data).slice(-4000); });
  return { child, said: () => said };
}

let id = 0;
function call(socket, token, command, params) {
  return new Promise((done, fail) => {
    const parts = [];
    const stream = connect(socket);
    stream.on("connect", () => stream.write(`${JSON.stringify({ id: String(++id), token, command, params })}\n`));
    stream.on("data", (data) => { parts.push(data); if (data.at(-1) === 10) stream.end(); });
    stream.on("error", fail);
    stream.on("close", () => {
      try {
        const answer = JSON.parse(Buffer.concat(parts).toString());
        if (answer.ok) done(answer.result); else fail(new Error(`${answer.error?.code}: ${answer.error?.message}`));
      } catch (error) { fail(error); }
    });
  });
}

export async function load({ socket, token }, name) {
  const at = { sessionId: `bench-${name}`, tabId: `bench-${name}-t` };
  const began = performance.now();
  const opened = await call(socket, token, "runtime.session.eventsOpen", { ...at, shown: true });
  const prepared = performance.now();
  let size = 0, trips = 0;
  const parts = [];
  while (size < opened.size) {
    const chunk = await call(socket, token, "runtime.session.eventsChunk", { ...at, token: opened.token, offset: size });
    const bytes = Buffer.from(chunk.data, "base64");
    parts.push(bytes);
    size += bytes.length;
    trips++;
  }
  const ended = performance.now();
  await call(socket, token, "runtime.session.eventsClose", { ...at, token: opened.token });
  return { prepare: prepared - began, transfer: ended - prepared, total: ended - began, bytes: size, trips, body: Buffer.concat(parts) };
}

/** Start the binary at `path` on a home of its own, holding `logs` (name to path), and wait for its socket. */
export async function serveRuntime(bin, path, logs) {
  await stat(path);
  const root = await home(logs);
  const { child, said } = start(path, root);
  const stop = async () => {
    child.kill();
    await new Promise((done) => (child.exitCode !== null || child.signalCode ? done() : child.on("exit", done)));
    await rm(root, { recursive: true, force: true });
  };
  for (let i = 0; i < 150 && child.exitCode === null; i++) {
    await sleep(100);
    try {
      const token = (await readFile(join(root, "run", "control.token"), "utf8")).trim();
      const { socket } = await call(join(root, "run", "hooks.sock"), token, "status", {});
      return { bin, token, socket, stop };
    } catch { /* not up yet */ }
  }
  await stop();
  throw new Error(`${bin} did not start: ${said()}`);
}
