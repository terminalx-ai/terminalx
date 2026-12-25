#!/usr/bin/env node
// Benchmark the built window (`pnpm build`) in WebKit, the engine the Mac app
// runs in, against real chat logs: start-up, opening a long chat, coming back
// to it, streaming into it, typing in it and sending from it.
//
//   node scripts/perf/ui-bench.mjs --dist before=/path/dist-before --dist after=dist \
//     --log huge=~/.raccoon/sessions/<session>/<tab>.jsonl --runs 5 --out bench.json
//
// Give two `--dist` to compare: their runs alternate, so both see the same
// load from whatever else this computer is doing. Every run is a new page.
// The backend behind the page is the WebKit checks' bridge stub, which hands
// over the log as the JSON text the app gets from its own backend. By itself
// that measures fetching and parsing it. With `--bin before=/path/terminalx-serve`
// (one for each `--dist`, by the same name) the chat's history comes from that
// real runtime over its real socket, so opening a chat is measured whole, but
// for the app's own process between the two. Logs are only read, and nothing
// of what they say is printed or written to the result.
//
// `--video <dir>` films each run's window; what the chats say is in the film.
//
// `--profile stream` runs one of the measured parts once, in Chromium (WebKit
// has no profiler to ask), and prints which functions its time went to. Give
// it a readable build: `pnpm exec vite build --minify false --outDir <dir>`.
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { createInterface } from "node:readline";
import { chromium } from "playwright";
import { launch, open } from "../webkit/harness.mjs";
import { load, serveRuntime } from "./runtime.mjs";

const args = process.argv.slice(2);
const all = (name) => args.flatMap((arg, i) => (arg === `--${name}` ? [args[i + 1]] : []));
const one = (name, fallback) => all(name).at(-1) ?? fallback;
const named = (value) => {
  const at = value.indexOf("=");
  if (at < 1) throw new Error(`expected name=path, got ${value}`);
  return [value.slice(0, at), resolve(value.slice(at + 1).replace(/^~(?=\/)/, homedir()))];
};
const dists = Object.fromEntries((all("dist").length ? all("dist") : ["app=dist"]).map(named));
const logs = Object.fromEntries(all("log").map(named));
const profiled = one("profile");
const runs = profiled ? 1 : Number(one("runs", 5));
const videoDir = one("video") && resolve(one("video"));
const only = one("only", "startup,open,stream,type,send").split(",");
if (!Object.keys(logs).length) throw new Error("give at least one --log name=path of a chat log (.jsonl)");

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".ttf": "font/ttf", ".wasm": "application/wasm" };

/**
 * A log as the backend hands it over: one JSON array. A `.json` file is taken
 * for one already, such as `history-bench --keep` writes.
 */
async function history(path) {
  if (path.endsWith(".json")) return readFile(path);
  const lines = [];
  for await (const line of createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Infinity })) if (line.trim()) lines.push(line);
  return Buffer.from(`[${lines.join(",")}]`);
}
const bodies = Object.fromEntries(await Promise.all(Object.entries(logs).map(async ([name, path]) => [name, await history(path)])));

/** Serve a dist folder and the logs. */
async function serve(root, runtime) {
  const cache = new Map();
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, "http://x").pathname)).replace(/^([/\\])+/, "");
    const log = /^__log__\/([\w-]+)$/.exec(path);
    if (log) {
      const body = runtime ? (await load(runtime, log[1])).body : bodies[log[1]];
      response.writeHead(body ? 200 : 404, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
      return;
    }
    const file = join(root, path || "index.html");
    let entry = cache.get(file);
    if (!entry) {
      const found = await stat(file).then((s) => s.isFile(), () => false);
      const target = found ? file : join(root, "index.html");
      cache.set(file, (entry = { type: TYPES[extname(target)] ?? "application/octet-stream", body: await readFile(target) }));
    }
    response.writeHead(200, { "content-type": entry.type }).end(entry.body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
}

/** Runs in the page before the app: sessions to list, the log behind the first one, and the clocks. */
function fixture({ logName, harness }) {
  const { answers } = window.__PW_STUB__;
  localStorage.setItem("raccoon.mode", "dark");
  localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarOpen: true, panelOpen: false, lastAgent: harness, foldToolCalls: true }));
  const now = Date.now();
  const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const project = answers.list_projects.projects[0].path;
  const session = (id, title, minutes) => ({
    id, projectPath: project, cwd: project, branch: `topic/${id}`, worktreeRemoved: false, title, created: at(minutes), modified: at(minutes), archived: false, pinned: false,
    tabs: [{ id: `${id}-t`, harness, title, model: "", permissionMode: "default", status: "idle", created: at(minutes), modified: at(minutes) }], activeTab: `${id}-t`,
  });
  answers.list_harnesses = [{ id: harness, name: harness === "codex" ? "Codex" : "Claude Code", available: true }];
  answers.list_sessions = [session("long", "The long chat", 1), session("short", "A short chat", 2), ...Array.from({ length: 60 }, (_, i) => session(`s${i}`, `Chat number ${i}`, i + 3))];
  answers.list_workspaces = [{ path: project, name: "main", branch: "main", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }];
  const own = (sessionId, events) => events.map((event) => ({ ...event, sessionId, tabId: `${sessionId}-t` }));
  answers.load_tab_events = async ({ sessionId }) => {
    if (sessionId !== "long") {
      return own(sessionId, [
        { id: `${sessionId}-1`, seq: 1, harness, ts: at(3), payload: { type: "user_message", text: "Hello", queued: false } },
        { id: `${sessionId}-2`, seq: 2, harness, ts: at(3), payload: { type: "assistant_text", text: "Hello. What shall we work on?" } },
        { id: `${sessionId}-3`, seq: 3, harness, ts: at(3), payload: { type: "turn_completed", status: "ok" } },
      ]);
    }
    const events = await (await fetch(`/__log__/${logName}`)).json();
    // The log is another session's: only its ids are changed, in place, as reading it must not be copied work.
    for (const event of events) { event.sessionId = "long"; event.tabId = "long-t"; }
    window.__bench.lastSeq = events.at(-1)?.seq ?? 0;
    return events;
  };
  answers.issue_pipelines_list = [];
  answers.issue_pipeline_start = ({ sessionId, tabId, autoMerge, resolveConflicts }) => ({ authorBrief: "", pipeline: { id: "run", projectPath: project, branch: "topic/long", author: { sessionId, tabId }, autoMerge, resolveConflicts, standby: true, stopped: false, stage: "work", state: "working", round: 0, maxRounds: 3, securityAreas: [], events: [], created: at(0), modified: at(0) } });
  answers.send_message = (request) => { window.__bench.sentAt = performance.now(); window.__bench.sent = request; return new Promise(() => undefined); };
  window.__bench = {
    lastSeq: 0,
    /** Resolves after the browser has painted what is on the page now. */
    painted: () => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0))),
    /** Watch the page's frames until stopped: how long each took, and how much of the time was spent in long ones. */
    frames() {
      const gaps = [];
      let last = performance.now(), going = true;
      const tick = (t) => { if (!going) return; const n = performance.now(); gaps.push(n - last); last = n; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      return () => { going = false; return gaps.slice(1); };
    },
  };
}

const until = (page, body, arg) => page.waitForFunction(body, arg, { timeout: 120_000, polling: "raf" });
const openEvent = (page, id) => page.evaluate((sessionId) => { window.__bench.openedAt = performance.now(); window.__PW_STUB__.emit("open_session", { sessionId }); }, id);

/** Time from asking for a chat until its last turn is painted. */
async function opened(page, title) {
  await until(page, (name) => {
    const main = [...document.querySelectorAll("main")].find((el) => el.getAttribute("aria-label") === name) ?? document.querySelector("main");
    return !!main?.querySelector("[data-turn]") && !document.querySelector('[data-testid="chat-load-slow"]');
  }, title);
  return page.evaluate(async () => { await window.__bench.painted(); return performance.now() - window.__bench.openedAt; });
}

const quantile = (values, q) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]; };

/** Profile `work` when it is the part asked for, and print where its time went. */
async function profile(page, part, work) {
  if (profiled !== part) return work();
  const session = await page.context().newCDPSession(page);
  await session.send("Profiler.enable");
  await session.send("Profiler.setSamplingInterval", { interval: 200 });
  await session.send("Profiler.start");
  const result = await work();
  const { profile: { nodes, samples: hits, timeDeltas } } = await session.send("Profiler.stop");
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const parent = new Map(nodes.flatMap((node) => (node.children ?? []).map((child) => [child, node.id])));
  const self = new Map(), total = new Map();
  const name = (node) => `${node.callFrame.functionName || "(anonymous)"} ${node.callFrame.url.split("/").pop()}:${node.callFrame.lineNumber + 1}`;
  hits.forEach((id, i) => {
    const time = timeDeltas[i] / 1000;
    self.set(name(byId.get(id)), (self.get(name(byId.get(id))) ?? 0) + time);
    const seen = new Set();
    for (let at = id; at !== undefined; at = parent.get(at)) seen.add(name(byId.get(at)));
    for (const key of seen) total.set(key, (total.get(key) ?? 0) + time);
  });
  const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, time]) => `  ${time.toFixed(0).padStart(6)} ms  ${key}`).join("\n");
  console.log(`self time while: ${part}\n${top(self, 28)}\n\ntotal time\n${top(total, 45)}`);
  return result;
}

async function run(browser, url, logName, dist) {
  const harness = /"harness":\s*"(\w+)"/.exec(bodies[logName].subarray(0, 4000).toString())?.[1] ?? "claude";
  const page = await open(browser, url, { cloud: false, localProjects: 3 }, { width: 1360, height: 860 }, { extra: `(${fixture})(${JSON.stringify({ logName, harness })})`, ...(videoDir ? { recordVideo: { dir: videoDir, size: { width: 1360, height: 860 } } } : {}) });
  const filmedFrom = Date.now();
  const marks = {};
  const out = {};
  try {
    await until(page, () => !!document.querySelector('[data-testid="conversation-list"] button, [data-testid="sidebar-rail"] button'));
    const start = await page.evaluate(async () => { await window.__bench.painted(); return performance.now(); });
    if (only.includes("startup")) out.startup = start;
    await page.waitForFunction(() => window.__PW_STUB__.listeners("open_session") > 0, null, { timeout: 60_000 });
    await openEvent(page, "short");
    await opened(page, "A short chat");

    if (videoDir) await page.waitForTimeout(800);
    marks.open = Date.now() - filmedFrom;
    const open1 = await profile(page, "open", async () => {
      await openEvent(page, "long");
      // The short chat's turns leave the page first, so its turn is not taken for the long one's.
      await until(page, () => window.__bench.lastSeq > 0);
      return opened(page, "The long chat");
    });
    if (only.includes("open")) {
      out.open = open1;
      await page.waitForTimeout(300);
      await openEvent(page, "short");
      await opened(page, "A short chat");
      await page.waitForTimeout(150);
      await openEvent(page, "long");
      out.reopen = await opened(page, "The long chat");
    }
    await page.waitForTimeout(400);

    if (only.includes("stream")) {
      const gaps = await profile(page, "stream", () => page.evaluate(async (harnessId) => {
        const { emit } = window.__PW_STUB__;
        let seq = window.__bench.lastSeq;
        const event = (payload) => ({ id: `live-${++seq}`, seq, sessionId: "long", tabId: "long-t", harness: harnessId, ts: new Date().toISOString(), payload });
        emit("tab_status", { sessionId: "long", tabId: "long-t", status: "in_progress" });
        emit("agent_event", event({ type: "user_message", text: "Go on", queued: false }));
        emit("agent_event", event({ type: "turn_started" }));
        const block = { messageId: "m", index: 0 };
        emit("agent_event", event({ type: "delta", delta: "block_start", block, blockType: "text" }));
        const stop = window.__bench.frames();
        const words = "The change keeps the reader where they were while the answer grows, one line after another. ".split(" ");
        const end = performance.now() + 2500;
        for (let i = 0; performance.now() < end; i++) {
          emit("agent_event", { ...event({ type: "delta", delta: "text_delta", block, text: `${words[i % words.length]} ${i % 40 === 39 ? "\n\n" : ""}` }), seq: 0 });
          if (i % 200 === 100) emit("agent_event", event({ type: "tool_call_started", callId: `c${i}`, name: "Read", toolType: "file_read", input: { file_path: `/repo/file-${i}.ts` } }));
          if (i % 4 === 0) await new Promise((done) => setTimeout(done, 4));
        }
        const frames = stop();
        window.__bench.lastSeq = seq;
        emit("agent_event", event({ type: "turn_completed", status: "ok" }));
        emit("tab_status", { sessionId: "long", tabId: "long-t", status: "idle" });
        window.__bench.lastSeq = seq + 1;
        return frames;
      }, harness));
      out.streamP95 = quantile(gaps, 0.95);
      out.streamWorst = Math.max(...gaps);
      out.streamDropped = (gaps.filter((gap) => gap > 25).reduce((sum, gap) => sum + gap - 16.7, 0) / gaps.reduce((a, b) => a + b, 0)) * 100;
      await page.waitForTimeout(300);
    }

    if (only.includes("type") || only.includes("send")) {
      const box = page.getByRole("textbox", { name: "Message" }).last();
      await box.click();
      await page.evaluate(() => {
        window.__bench.keys = [];
        window.addEventListener("keydown", () => { const t = performance.now(); requestAnimationFrame(() => setTimeout(() => window.__bench.keys.push(performance.now() - t), 0)); }, true);
      });
      await page.keyboard.type("Please check the last change once more and say what is left to do", { delay: 12 });
      await page.waitForTimeout(150);
      const keys = await page.evaluate(() => window.__bench.keys);
      if (only.includes("type")) { out.typeP50 = quantile(keys, 0.5); out.typeP95 = quantile(keys, 0.95); }
      if (only.includes("send")) {
        await page.evaluate(() => {
          window.__bench.sentAt = 0;
          window.addEventListener("keydown", (e) => {
            if (e.key !== "Enter") return;
            const pressedAt = (window.__bench.pressedAt = performance.now());
            // The first frame the message is in the chat, whatever the backend has been asked by then.
            const look = () => {
              const shown = [...document.querySelectorAll('[data-testid="sending-message"], [data-testid="reader-message"]')].some((el) => el.textContent.includes("Please check the last change"));
              if (shown) setTimeout(() => { window.__bench.shownMs = performance.now() - pressedAt; }, 0);
              else requestAnimationFrame(look);
            };
            requestAnimationFrame(look);
          }, { capture: true, once: true });
        });
        await page.keyboard.press("Enter");
        await until(page, () => window.__bench.sentAt > 0);
        out.sendCall = await page.evaluate(() => window.__bench.sentAt - window.__bench.pressedAt);
        await until(page, () => window.__bench.shownMs > 0);
        out.sendPaint = await page.evaluate(() => window.__bench.shownMs);
      }
    }
  } finally {
    if (videoDir) await page.waitForTimeout(700);
    await page.close();
    // Named for what it shows, with when the long chat was asked for.
    if (videoDir) {
      await page.video().saveAs(join(videoDir, `${logName}-${dist}.webm`));
      await page.video().delete();
      await writeFile(join(videoDir, `${logName}-${dist}.json`), JSON.stringify({ askedAtMs: marks.open, ...out }));
    }
  }
  return out;
}

const NAMES = {
  startup: "Start-up: page load to sidebar painted", open: "Open the long chat for the first time", reopen: "Come back to the long chat",
  streamP95: "Streaming: 95th percentile frame", streamWorst: "Streaming: worst frame", streamDropped: "Streaming: time lost to slow frames (%)",
  typeP50: "Typing: key to paint, median", typeP95: "Typing: key to paint, 95th percentile", sendCall: "Send: Enter to the backend being asked", sendPaint: "Send: Enter to the message painted",
};

const bins = Object.fromEntries(all("bin").map(named));
const runtimes = {};
for (const [name, path] of Object.entries(bins)) runtimes[name] = await serveRuntime(name, path, logs);
const servers = Object.fromEntries(await Promise.all(Object.entries(dists).map(async ([name, root]) => [name, await serve(root, runtimes[name])])));
const browser = await (profiled ? chromium.launch() : launch());
const samples = {};
let failed = 0;
try {
  for (let i = 0; i < runs; i++) {
    for (const log of Object.keys(logs)) {
      // Each pair starts with the other one first, so neither always follows the other's cache.
      const order = i % 2 ? Object.keys(dists).reverse() : Object.keys(dists);
      for (const dist of order) {
        try {
          const result = await run(browser, servers[dist].url, log, dist);
          for (const [metric, value] of Object.entries(result)) (((samples[log] ??= {})[metric] ??= {})[dist] ??= []).push(value);
        } catch (error) {
          failed++;
          console.error(`run ${i + 1} of ${log} on ${dist} failed: ${String(error).split("\n")[0]}`);
        }
      }
    }
  }
} finally {
  await browser.close();
  for (const server of Object.values(servers)) server.close();
  await Promise.all(Object.values(runtimes).map(({ stop }) => stop()));
}

const result = { at: new Date().toISOString(), runs, failed, logs: Object.fromEntries(Object.keys(logs).map((name) => [name, { bytes: bodies[name].length }])), samples };
for (const [log, metrics] of Object.entries(samples)) {
  console.log(`\n${log} (${(bodies[log].length / 1e6).toFixed(1)} MB)`);
  for (const [metric, byDist] of Object.entries(metrics)) {
    const cells = Object.entries(byDist).map(([dist, values]) => `${dist} ${quantile(values, 0.5).toFixed(1).padStart(8)} (${Math.min(...values).toFixed(1)}–${Math.max(...values).toFixed(1)}, n=${values.length})`);
    console.log(`  ${NAMES[metric].padEnd(44)} ${cells.join("   ")}`);
  }
}
const out = one("out");
if (out) { await mkdir(dirname(resolve(out)), { recursive: true }); await writeFile(out, `${JSON.stringify(result, null, 1)}\n`); }
if (failed) process.exitCode = 1;
