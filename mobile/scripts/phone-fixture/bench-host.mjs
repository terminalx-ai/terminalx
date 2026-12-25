#!/usr/bin/env node
// The Mac's side for the phone fixture, outside the app: serves real chat
// pages (`bench_phone_first_page` in src-tauri/src/phone/rpc.rs writes them)
// and live events to the production screens, and measures what the phone does.
//
//   node bench-host.mjs --udid <simulator> --page huge=/path/huge.json --runs 5 --out phone.json [--bundle com.terminalx.phone.fixture]
//
// With `--serve` it only answers, and passes on what is posted to `/say`,
// such as `[{"open": "/session/huge?tabId=huge-0"}]`.
//
// The app must be installed with the fixture's bundle (README.md). Measured:
//  - open:   from asking for the chat until the JavaScript thread is quiet again with it on screen;
//  - blocked: the longest and the total time it could not answer a touch meanwhile;
//  - again:  the same after the app was closed, from what the phone saved (`--app <path>` installs it afresh before);
//            `againSaved` is 100 where it asked only for what is new, 0 where nothing saved could be read;
//  - notice: from an event leaving here until the phone asks for it (it reads the transcript, not the event);
//  - stream: frames lost while an answer is written into the chat.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const args = process.argv.slice(2);
const all = (name) => args.flatMap((arg, i) => (arg === `--${name}` ? [args[i + 1]] : []));
const one = (name, fallback) => all(name).at(-1) ?? fallback;
const udid = one("udid"), runs = Number(one("runs", 5)), bundle = one("bundle", "com.terminalx.phone.fixture");
const pages = Object.fromEntries(all("page").map((value) => { const at = value.indexOf("="); return [value.slice(0, at), JSON.parse(readFileSync(value.slice(at + 1), "utf8"))]; }));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const DIGEST = "0".repeat(64);
const now = Date.now();
const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();

/** Each page is a session; its events are given that session's ids. */
const chats = Object.fromEntries(Object.entries(pages).map(([name, page]) => [name, page.events.map((event) => ({ ...event, sessionId: name, tabId: `${name}-0` }))]));
const live = Object.fromEntries(Object.keys(chats).map((name) => [name, []]));
const autoPr = { on: true, resolveConflicts: true, autoMerge: true, running: false };
const FEATURES = { transcript: 1, sessionControls: 1, closeTab: 1, questions: 1, macSettings: 1, terminal: 1, sendIds: 1, autoPr: 1, sessionCreate: 1 };
const harnessOf = (name) => chats[name][0]?.harness ?? "claude";
const session = (name, index) => ({ id: name, title: `${name[0].toUpperCase()}${name.slice(1)} chat`, project: "report-app", worktree: name, branch: `raccoon/${name}`, activeTab: `${name}-0`,
  tabs: [{ id: `${name}-0`, title: name, harness: harnessOf(name), status: "idle", modified: ago(index + 1) }], modified: ago(index + 1), created: ago(600), archived: false });

let outbox = [], waiting = null, framesOf = null, askedAt = null, opened = null, away = false;
const say = (...messages) => { outbox.push(...messages); if (waiting) { const reply = waiting; waiting = null; reply(outbox.splice(0)); } };
const sent = [];
function answer(method, params) {
  const ok = (value) => ({ ok: true, value });
  switch (method) {
    case "sync.capabilities": return ok(FEATURES);
    case "sessions.summaries": return ok({ sessions: Object.keys(chats).map(session) });
    case "session.tab": return ok({ harness: harnessOf(String(params.tabId).replace(/-0$/, "")), model: "", permissionMode: "default", status: "idle" });
    case "session.sync": {
      const name = params.sessionId;
      if (!chats[name]) return { left: true };
      const base = 1000, from = params.cursor ? params.cursor.offset - base : -1;
      // A place saved from an earlier run is not one of this history.
      const after = from > live[name].length ? -1 : from;
      askedAt?.(performance.now());
      opened?.(after >= 0);
      if (away) return { left: true };
      if (after < 0) return ok({ events: [...chats[name], ...live[name]], cursor: { offset: base + live[name].length, digest: DIGEST }, reset: true, hasMore: false, hasEarlier: true });
      return ok({ events: live[name].slice(after), cursor: { offset: base + live[name].length, digest: DIGEST }, reset: false, hasMore: false, hasEarlier: false });
    }
    case "sessions.options": return ok({ projects: [{ id: "report", name: "report-app", git: true }], modes: [{ id: "default", label: "Ask every time" }], defaultMode: "default", nativeCodex: false,
      agents: [{ id: "claude", name: "Claude Code", available: true, models: [{ id: "opus", label: "Opus", efforts: ["low", "medium", "high"] }] }] });
    case "session.autoPr": if (params.projectId && !params.useWorktree) return ok({ ...autoPr, unavailable: "Start on a new worktree to use Auto PR." }); if (params.set) Object.assign(autoPr, params.set); return ok(autoPr);
    case "session.send": sent.push(params); return ok({ status: "sent", queued: false });
    default: return { left: true };
  }
}
const server = createServer((request, response) => {
  if (request.url === "/events") {
    const reply = (messages) => response.end(JSON.stringify(messages));
    if (outbox.length) reply(outbox.splice(0));
    else { waiting = reply; setTimeout(() => { if (waiting === reply) { waiting = null; reply([]); } }, 20_000); }
    return;
  }
  let body = "";
  request.on("data", (part) => { body += part; });
  request.on("end", () => {
    const value = JSON.parse(body || "null");
    if (request.url === "/missing") { console.error(`nothing to press named ${value}`); response.end("{}"); return; }
    if (request.url === "/say") { say(...value); response.end("{}"); return; }
    // The Mac cannot be reached for this chat from now on: only what the phone saved is left to show.
    if (request.url === "/away") { away = value === true; response.end("{}"); return; }
    if (request.url === "/frames") { framesOf?.(value); response.end("{}"); return; }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(answer(value.method, value.params ?? {})));
  });
});
await new Promise((done) => server.listen(Number(one("port", 0)), "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}`;
const simctl = (...rest) => execFileSync("xcrun", ["simctl", ...rest], { stdio: ["ignore", "pipe", "pipe"] }).toString();
const frames = () => new Promise((done) => { framesOf = done; say({ watch: "stop" }); });
const once = (set) => new Promise((done) => set(done));
const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))];

async function launch() {
  try { simctl("terminate", udid, bundle); } catch { /* not running */ }
  outbox = []; waiting = null;
  for (const name of Object.keys(live)) live[name] = [];
  simctl("launch", udid, bundle, "-fixtureScenario", "connected", "-fixtureHost", url);
  while (!waiting) await sleep(50);
  await sleep(2500);
}

/** Open the chat and see how long, and for how long at a time, the JavaScript thread is taken by it. */
async function openChat(name) {
  say({ watch: "start" });
  await sleep(300);
  const asked = once((done) => { opened = done; });
  say({ open: `/session/${name}?tabId=${name}-0` });
  const fromSaved = await asked;
  opened = null;
  await sleep(4000);
  const gaps = await frames();
  // The last frame that took longer than two: after it the thread is quiet.
  let at = 0, quiet = 0;
  for (const gap of gaps) { at += gap; if (gap > 40) quiet = at; }
  return { fromSaved, open: Math.max(0, quiet - 300), worst: Math.max(...gaps), total: gaps.filter((gap) => gap > 40).reduce((sum, gap) => sum + gap - 16.7, 0) };
}

async function measure(name) {
  const out = {};
  const app = one("app");
  // A phone that never had this chat, then the same phone after the app was closed.
  if (app) { try { simctl("uninstall", udid, bundle); } catch { /* not there */ } simctl("install", udid, app); }
  await launch();
  const first = await openChat(name);
  Object.assign(out, { open: first.open, blockedWorst: first.worst, blockedTotal: first.total });
  await launch();
  const again = await openChat(name);
  Object.assign(out, { againOpen: again.open, againWorst: again.worst, againTotal: again.total, againSaved: again.fromSaved ? 100 : 0 });

  let seq = Math.max(...chats[name].map((event) => event.seq));
  const add = (payload) => { const event = { id: `live-${++seq}`, seq, sessionId: name, tabId: `${name}-0`, harness: harnessOf(name), ts: new Date().toISOString(), messageTs: new Date().toISOString(), payload }; live[name].push(event); return event; };
  const notices = [];
  for (let i = 0; i < 6; i++) {
    const read = once((done) => { askedAt = done; });
    const left = performance.now();
    say({ event: add(i ? { type: "assistant_text", text: `Step ${i} is done.` } : { type: "user_message", text: "Go on", queued: false }) });
    notices.push(await read - left);
    askedAt = null;
    await sleep(700);
  }
  out.notice = quantile(notices, 0.5);

  say({ watch: "start" });
  const until = performance.now() + 4000;
  for (let i = 0; performance.now() < until; i++) {
    say({ event: add(i % 3 === 2 ? { type: "tool_call_started", callId: `c${i}`, name: "Read", toolType: "file_read", input: { file_path: `/repo/file-${i}.ts` } } : { type: "assistant_text", text: "The change keeps the reader where they were while the answer grows, one line after another." }) });
    await sleep(120);
  }
  const during = await frames();
  out.streamLost = (during.filter((gap) => gap > 25).reduce((sum, gap) => sum + gap - 16.7, 0) / during.reduce((a, b) => a + b, 0)) * 100;
  out.streamWorst = Math.max(...during);
  return out;
}

if (args.includes("--serve")) { await launch(); console.log(`ready ${url}`); await new Promise(() => undefined); }
const samples = {};
for (let i = 0; i < runs; i++) for (const name of Object.keys(chats)) for (const [metric, value] of Object.entries(await measure(name))) ((samples[name] ??= {})[metric] ??= []).push(value);
for (const [name, metrics] of Object.entries(samples)) {
  console.log(`\n${name} (${chats[name].length} events, ${Math.round(JSON.stringify(pages[name]).length / 1024)} KB)`);
  for (const [metric, values] of Object.entries(metrics)) console.log(`  ${metric.padEnd(13)} ${quantile(values, 0.5).toFixed(1).padStart(8)}  (${Math.min(...values).toFixed(1)}–${Math.max(...values).toFixed(1)}, n=${values.length})`);
}
if (one("out")) writeFileSync(one("out"), JSON.stringify({ at: new Date().toISOString(), samples }, null, 1));
process.exit(0);
