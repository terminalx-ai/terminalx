#!/usr/bin/env node
// Chat, shell and usage fixes: one real-WebKit suite that tests and screenshots every fix, dark and light.
//
// Component scenes mount the real components on a Vite dev server (createCheckServer, no build). App-shell scenes
// (sidebar, file link, window controls, account, star card, usage popover) serve the built app from dist/ with the
// Tauri bridge stub (harness.mjs); they are skipped with a reason when dist/ has not been built.
//
//   node scripts/webkit/pr-chat-shell-usage.mjs                      assertions on; any failure exits non-zero
//   PROOF_CAPTURE_ONLY=1 node scripts/webkit/pr-chat-shell-usage.mjs  screenshots only (for a tree without the fixes)
//   WEBKIT_LAYOUT_SCREENSHOTS=<dir>                                   where the captures go (a temp folder otherwise)
//   PROOF_SCENES=01,07                                                run only these scenes
//
// Captures are named <nn>-<slug>-<theme>.png. Synthetic data only; nothing is contacted.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch, open, openConversation, serve, STATUS_BAR_SCRIPT } from "./harness.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CAPTURE_ONLY = process.env.PROOF_CAPTURE_ONLY === "1";
const ONLY = process.env.PROOF_SCENES ? new Set(process.env.PROOF_SCENES.split(",").map((s) => s.trim().padStart(2, "0"))) : null;
const THEMES = ["dark", "light"];
/** Every page's clock reads this instant (timers still run), so relative times never drift between runs. */
const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS ?? await mkdtemp(join(tmpdir(), "terminalx-chat-shell-usage-"));
await mkdir(shots, { recursive: true });
const stubSource = await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8");

// ---------------------------------------------------------------------------------------------------------------
// Assertions that stand down in capture-only mode, and a skip that is never a failure.

class Skip extends Error {}
const failures = [];
function check(ok, message) {
  if (ok) return true;
  if (CAPTURE_ONLY) return false;
  throw new assert.AssertionError({ message, actual: ok, expected: true, operator: "check" });
}
/** Waits for `locator`. Missing: fails the scene, or in capture-only mode says so and returns false. */
async function need(locator, what, timeout = 20_000) {
  try {
    await locator.first().waitFor({ timeout });
    return true;
  } catch {
    if (CAPTURE_ONLY) {
      console.log(`  note: ${what} not found`);
      return false;
    }
    throw new Error(`${what} not found`);
  }
}
async function shot(page, nn, slug, theme, options = {}) {
  await page.evaluate(() => document.fonts.ready).catch(() => {});
  const path = join(shots, `${nn}-${slug}-${theme}.png`);
  await page.screenshot({ path, animations: "disabled", ...options });
  return path;
}
/** A clip around `locator` with `pad` px of context, kept inside the viewport. */
async function around(page, locator, pad = 24) {
  const box = await locator.boundingBox();
  if (!box) return undefined;
  const { width, height } = page.viewportSize();
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  return { x, y, width: Math.min(width - x, box.width + pad * 2), height: Math.min(height - y, box.height + pad * 2) };
}

const results = [];
async function scene(nn, slug, fn) {
  if (ONLY && !ONLY.has(nn)) return;
  const name = `${nn}-${slug}`;
  const problems = [];
  let skipped = null;
  for (const theme of THEMES) {
    try {
      await fn(theme);
    } catch (error) {
      if (error instanceof Skip) { skipped = error.message; break; }
      problems.push(`${theme}: ${String(error?.message ?? error).split("\n")[0]}`);
    }
  }
  if (skipped) {
    console.log(`SKIP ${name}: ${skipped}`);
    results.push({ name, state: "skip" });
  } else if (problems.length && CAPTURE_ONLY) {
    console.log(`SKIP ${name}: ${problems.join("; ")}`);
    results.push({ name, state: "skip" });
  } else if (problems.length) {
    console.log(`FAIL ${name}: ${problems.join("; ")}`);
    failures.push(name);
    results.push({ name, state: "fail" });
  } else {
    console.log(`${CAPTURE_ONLY ? "DONE" : "PASS"} ${name}`);
    results.push({ name, state: "pass" });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Component scenes: each a module of its own, so one whose component or export a tree lacks fails alone.
// Sources are String.raw: what is written here is the module's source as it stands.

const SHARED = String.raw`
import React from 'react';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
export const NOW = ${NOW};
const at = (s) => new Date(NOW - 120_000 + s * 1000).toISOString();
let seq = 0;
export const ev = (t, payload) => ({ id: 'e' + (++seq), seq, ts: at(t), messageTs: at(t), payload, sessionId: 's', tabId: 't', harness: 'claude' });
export const call = (t, callId, name, toolType, input) => ev(t, { type: 'tool_call_started', callId, name, toolType, input });
export const done = (t, callId, text, extra = {}) => ev(t, { type: 'tool_call_completed', callId, result: { text, isError: false, ...extra } });
export const Frame = ({ width = '100%', children }) => (
  <TooltipProvider><div className="bg-chat text-foreground" style={{ minHeight: '100vh', padding: 24, boxSizing: 'border-box' }}><div style={{ width, maxWidth: '100%' }}>{children}</div></div></TooltipProvider>
);
`;

/** The step JSON an Antigravity browser sub-agent returns; the home folder is a sample, not anyone's. */
const STEP_JSON = String.raw`{
  ok: false,
  action: 'script',
  intent: 'Retry loading the PR page',
  saved_to: 'C:\\Users\\sample\\.gemini\\antigravity\\brain\\0f0f0f0f-1111-2222-3333-444444444444\\outputs\\step_4.json',
  error: { code: 'ACTION_FAILED', message: 'page.goto("https://example.test/acme/app/pull/7"): Navigation timeout of 10000ms exceeded' },
  has_screenshot: false,
}`;

const SCENES = {
  prompt: String.raw`
import { Chat } from '/src/components/chat/Chat.tsx';
import { buildTranscript } from '/packages/portable/src/transcript.ts';
import { setPrefs } from '/src/lib/prefs.ts';
import { Frame, ev, call, done } from '/proof-shared.tsx';
export function mount(root, { layout }) {
  setPrefs({ foldToolCalls: true, transcriptLayout: layout, promptMap: false, turnChanges: false });
  const text = ['Review the following 108 packages for unused dependencies.', ...Array.from({ length: 108 }, (_, i) =>
    (i + 1) + '. packages/' + ['client', 'server', 'shared'][i % 3] + '/module-' + (i + 1)
  ), 'Summarize the findings without changing any files.'].join('\n');
  const transcript = buildTranscript([
    ev(0, { type: 'user_message', text: 'Can you check the workspace?', queued: false }),
    ev(1, { type: 'turn_started' }),
    ev(2, { type: 'turn_completed', status: 'ok', durationMs: 1000, finalText: 'Which packages would you like me to review?' }),
    ev(3, { type: 'user_message', text, queued: false }),
    ev(4, { type: 'turn_started' }),
    call(5, 'check', 'Bash', 'shell', { command: 'pnpm list --recursive' }),
    done(6, 'check', '108 packages'),
    ev(14, { type: 'turn_completed', status: 'ok', durationMs: 10000, finalText: 'I reviewed all 108 packages. No files were changed.' }),
  ], false);
  root.render(<Frame><div style={{ height: 'calc(100vh - 48px)', display: 'flex' }}>
    <Chat cwd="/repo" sessionId="s" transcript={transcript} stream={[]} live={false} progressing={false} answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={<div className="h-12" />} />
  </div></Frame>);
}
`,
  activity: String.raw`
import { Chat } from '/src/components/chat/Chat.tsx';
import { buildTranscript } from '/packages/portable/src/transcript.ts';
import { setPrefs } from '/src/lib/prefs.ts';
import { Frame, ev, call, done } from '/proof-shared.tsx';
export function mount(root) {
  setPrefs({ foldToolCalls: true, transcriptLayout: 'chat', promptMap: false, turnChanges: false });
  const events = [
    ev(0, { type: 'user_message', text: 'Run the integration tests for all 108 packages and summarize the results.', queued: false }),
    ev(1, { type: 'turn_started' }),
  ];
  const render = (live) => root.render(<Frame><div style={{ height: 'calc(100vh - 48px)', display: 'flex' }}>
    <Chat cwd="/repo" sessionId="s" transcript={buildTranscript([...events], true)} stream={[]} live={live} progressing={live} answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={<div className="h-12" />} />
  </div></Frame>);
  let count = 0;
  window.runThrough = (end, finish = false) => {
    while (count < end) {
      if (count) events.push(done(count + 1, 'cmd' + count, 'All tests passed.'));
      count++;
      events.push(call(count + 1, 'cmd' + count, 'Bash', 'shell', {
        command: 'pnpm --filter package-' + count + ' test',
        description: 'test package ' + count + ' of 108',
      }));
    }
    if (finish) {
      events.push(done(110, 'cmd108', 'All tests passed.'));
      events.push(ev(111, { type: 'turn_completed', status: 'ok', durationMs: 110000, finalText: 'All 108 packages passed.' }));
    }
    render(!finish);
  };
  window.runThrough(106);
}
`,
  stopped: String.raw`
import { Chat } from '/src/components/chat/Chat.tsx';
import { buildTranscript } from '/packages/portable/src/transcript.ts';
import { setPrefs } from '/src/lib/prefs.ts';
import { Frame, ev, call, done } from '/proof-shared.tsx';
export function mount(root) {
  setPrefs({ foldToolCalls: true, transcriptLayout: 'chat', promptMap: false, turnChanges: false });
  const events = [
    ev(0, { type: 'user_message', text: 'Summarise what the sidebar module exports.', queued: false }),
    ev(1, { type: 'turn_started' }),
    call(2, 'r1', 'Read', 'file_read', { file_path: '/repo/src/components/layout/Sidebar.tsx' }),
    done(3, 'r1', '1→export const Sidebar = memo(function Sidebar() {});'),
    ev(42, { type: 'turn_completed', status: 'aborted', durationMs: 42_000, finalText: '## Sidebar exports\n\n- **Sidebar**, the memoised rail\n- ' + String.fromCharCode(96) + 'SidebarProps' + String.fromCharCode(96) + ', its props\n\n1. Rows\n2. Footer' }),
  ];
  const transcript = buildTranscript(events, true);
  root.render(<Frame><div style={{ height: 'calc(100vh - 48px)', display: 'flex' }}>
    <Chat cwd="/repo" sessionId="s" transcript={transcript} stream={[]} live={false} progressing={false} answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={<div className="h-12" />} onSendAgain={() => {}} onRetry={() => {}} />
  </div></Frame>);
}
`,
  ask: String.raw`
import { QuestionCard } from '/src/components/chat/AskCards.tsx';
import { Frame } from '/proof-shared.tsx';
export function mount(root) {
  const ask = { requestId: 'q1', toolUseId: 'tq1', seq: 1, kind: 'questions', questions: [
    { question: 'Which layout should the sidebar use by default?', header: 'Layout', multiSelect: false, freeText: true,
      options: [{ label: 'By project', description: 'Rows grouped under each repository' }, { label: 'By status', description: 'Working, needs you, done' }] },
  ] };
  root.render(<Frame width={720}><QuestionCard ask={ask} onAnswer={() => {}} onCancel={() => {}} /></Frame>);
}
`,
  pinwheel: String.raw`
import { Chat } from '/src/components/chat/Chat.tsx';
import { buildTranscript } from '/packages/portable/src/transcript.ts';
import { setPrefs } from '/src/lib/prefs.ts';
import { Frame, ev, call, done, NOW } from '/proof-shared.tsx';
export function mount(root, { variant }) {
  setPrefs({ foldToolCalls: true, transcriptLayout: 'chat', promptMap: false, turnChanges: false });
  const events = [
    ev(0, { type: 'user_message', text: 'Rename the helper and stop when you are unsure.', queued: false }),
    ev(1, { type: 'turn_started' }),
    call(2, 'g1', 'Grep', 'search', { pattern: 'oldHelper', path: '/repo/src' }),
    done(3, 'g1', 'src/a.ts:1: oldHelper'),
    ev(14, { type: 'turn_completed', status: 'aborted', durationMs: 13_000 }),
    ev(20, { type: 'user_message', text: 'Try again with the tests.', queued: false }),
    ev(21, { type: 'turn_started' }),
    call(22, 'b1', 'Bash', 'shell', { command: 'pnpm vitest run src/a.test.ts' }),
    done(23, 'b1', '1 failed'),
    ev(30, { type: 'turn_completed', status: 'error', durationMs: 9_000 }),
    ev(40, { type: 'user_message', text: 'Look into the flaky test with two helpers.', queued: false }),
    ev(41, { type: 'turn_started' }),
  ];
  let stream = [];
  if (variant === 'thinking') {
    stream = [{ ref: { messageId: 'm1', index: 0 }, kind: 'thinking', text: 'Which of the two timers fires first?', partialJson: '', done: false, startedAt: NOW - 4000 }];
  } else {
    events.push(
      call(41, 'steps', 'update_steps', 'plan', { steps: [
        { title: 'Read the test log', status: 'done' },
        { title: 'Bisect the timer change', status: 'in_progress' },
        { title: 'Verify the fix', status: 'pending' },
      ] }),
      done(42, 'steps', 'OK'),
      ev(42, { type: 'subagent_started', agentId: 'a1', label: 'Read the test log' }),
      ev(43, { type: 'subagent_completed', agentId: 'a1' }),
      ev(44, { type: 'subagent_started', agentId: 'a2', label: 'Bisect the timer change' }),
      call(45, 'b2', 'Bash', 'shell', { command: 'pnpm vitest run src/flaky.test.ts' }),
    );
  }
  const transcript = buildTranscript(events, true);
  root.render(<Frame><div style={{ height: 'calc(100vh - 48px)', display: 'flex' }}>
    <Chat key={variant} cwd="/repo" sessionId="s" transcript={transcript} stream={stream} live progressing answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={<div className="h-12" />} onSendAgain={() => {}} onRetry={() => {}} />
  </div></Frame>);
}
`,
  chips: String.raw`
import { PermissionCard, QuestionCard } from '/src/components/chat/AskCards.tsx';
import { PlanCard } from '/src/components/chat/PlanCard.tsx';
import { FileChip } from '/src/components/chat/FileChip.tsx';
import { HeldQueueTray } from '/src/components/chat/HeldQueueTray.tsx';
import { SwarmMessageCard, parseSwarmChatMessage } from '/src/components/chat/SwarmMessageCard.tsx';
import { CLOUD_BROWSER_OPEN_TOOL } from '/src/lib/cloudBrowser.ts';
import { Frame } from '/proof-shared.tsx';
const options = [{ id: 'allow', label: 'Allow', kind: 'allow_once' }, { id: 'deny', label: 'Deny', kind: 'deny' }];
export function mount(root) {
  const cloud = { requestId: 'c1', toolUseId: 'tc1', seq: 1, kind: 'permission', toolName: CLOUD_BROWSER_OPEN_TOOL, input: { url: 'https://example.test/docs' }, options };
  const sub = { requestId: 'p1', toolUseId: 'tp1', seq: 2, kind: 'permission', toolName: 'Bash', agentType: 'verifier', input: { command: 'pnpm test' }, options };
  const plan = { requestId: 'pl1', toolUseId: 'tpl1', seq: 3, kind: 'permission', toolName: 'ExitPlanMode', input: { plan: '## Plan\n\n1. Read the sidebar\n2. Move the button' }, options: [{ id: 'yes', label: 'Approve', kind: 'allow_once' }, { id: 'no', label: 'Keep planning', kind: 'deny' }] };
  const question = { requestId: 'q1', toolUseId: 'tq1', seq: 4, kind: 'questions', questions: [{ question: 'Ship it?', header: 'Ship', multiSelect: false, freeText: false, options: [{ label: 'Yes' }, { label: 'Not yet' }] }] };
  const queue = { items: [{ id: 'h1', text: 'Run the tests after this', images: [], files: [{ name: 'build.log', path: '/repo/build.log' }] }, { id: 'h2', text: 'Then open a draft PR', images: [] }], paused: true, sending: null, next: null, error: null };
  const assignment = parseSwarmChatMessage('You are swarm member chat-composer. Coordinator is @coordinator. Work only in your assigned paths.\nPolish the chat timeline.\nIsolated worktree directory: /worktrees/sample');
  const relay = parseSwarmChatMessage('[swarm #9] @verifier -> @coordinator: [done] All checks passed.');
  root.render(<Frame width={760}><div className="flex flex-col gap-4">
    <PermissionCard ask={cloud} onAnswer={() => {}} />
    <PermissionCard ask={sub} onAnswer={() => {}} />
    <PlanCard ask={plan} onAnswer={() => {}} />
    <QuestionCard ask={question} onAnswer={() => {}} takesKeys={false} />
    <div className="flex flex-wrap gap-2" data-proof="file-chips"><FileChip name="notes.md" /><FileChip name="CON" refused="reserved name" /></div>
    <HeldQueueTray queue={queue} onChange={async () => {}} busy={false} />
    {assignment && <SwarmMessageCard parsed={assignment} />}
    {relay && <SwarmMessageCard parsed={relay} />}
  </div></Frame>);
}
`,
  steps: String.raw`
import { ToolCallRow } from '/src/components/chat/ToolCallRow.tsx';
import { SubagentCard } from '/src/components/chat/tools/SubagentCard.tsx';
import { Frame } from '/proof-shared.tsx';
const step = ${STEP_JSON};
const opened = { ok: true, action: 'navigate', intent: 'Open the PR', url: 'https://example.test/acme/app/pull/7', has_screenshot: true };
const fence = (value) => String.fromCharCode(96).repeat(3) + 'json\n' + JSON.stringify(value) + '\n' + String.fromCharCode(96).repeat(3);
export function mount(root) {
  const row = { callId: 'b1', name: 'browser', toolType: 'other', seq: 1, input: { action: 'script' }, result: { text: JSON.stringify(step), isError: false } };
  const agent = { callId: 'agent-1', name: 'Task', toolType: 'subagent_spawn', seq: 2, input: { description: 'PR 7 visual verifier', subagent_type: 'browser' }, result: { text: 'done', isError: false } };
  const transcript = { available: true, callId: 'agent-1', durationMs: 21_000, toolCount: 3, rawLines: [], finalAnswer: fence(step), steps: [
    { kind: 'tool_call', callId: 's1', name: 'browser', toolType: 'other', title: 'browser open', input: {}, output: JSON.stringify(opened), isError: false },
    { kind: 'tool_call', callId: 's2', name: 'browser', toolType: 'other', title: 'browser retry', input: {}, output: fence(step), isError: true },
    { kind: 'tool_call', callId: 's3', name: 'Read', toolType: 'file_read', title: 'Read notes.md', input: {}, output: 'ok', isError: false },
  ] };
  const link = { sessionId: 's', cwd: '/repo' };
  root.render(<Frame width={760}><div className="flex flex-col gap-6">
    <div data-proof="tool-row"><ToolCallRow call={row} cwd="/repo" sessionId="s" tabId="t" defaultOpen linkContext={link} /></div>
    <div data-proof="subagent"><SubagentCard call={agent} sessionId="s" tabId="t" defaultOpen linkContext={link} loadSubagentTranscript={async () => transcript} /></div>
  </div></Frame>);
}
`,
  swarm: String.raw`
import { Chat } from '/src/components/chat/Chat.tsx';
import { buildTranscript } from '/packages/portable/src/transcript.ts';
import { setPrefs } from '/src/lib/prefs.ts';
import { Frame, ev } from '/proof-shared.tsx';
export function mount(root) {
  setPrefs({ transcriptLayout: 'chat', promptMap: false, turnChanges: false });
  const transcript = buildTranscript([
    ev(0, { type: 'user_message', text: '/swarm print 1-1000 through 10 agents and verify each range', queued: false }),
  ], true);
  root.render(<Frame><div style={{ height: 'calc(100vh - 48px)', display: 'flex' }}>
    <Chat cwd="/repo" sessionId="s" transcript={transcript} stream={[]} live={false} progressing={false} answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={<div className="h-12" />} onSendAgain={() => {}} onRetry={() => {}} />
  </div></Frame>);
}
`,
  loading: String.raw`
import { Chat } from '/src/components/chat/Chat.tsx';
import { buildTranscript } from '/packages/portable/src/transcript.ts';
import { setPrefs } from '/src/lib/prefs.ts';
import { Frame } from '/proof-shared.tsx';
export function mount(root, { variant }) {
  setPrefs({ transcriptLayout: 'chat', promptMap: false });
  const transcript = buildTranscript([], true);
  window.__proofRetries = 0;
  const retry = () => { window.__proofRetries += 1; };
  root.render(<Frame><div style={{ height: 'calc(100vh - 48px)', display: 'flex' }}>
    <Chat key={variant} cwd="/repo" sessionId="s" transcript={transcript} stream={[]} live={false} progressing={false} answering={false}
      loading={variant === 'slow'} loadError={variant === 'error' ? 'read failed' : null} onRetryLoad={retry}
      onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={<div className="h-12" />} onSendAgain={() => {}} onRetry={() => {}} />
  </div></Frame>);
}
`,
};

const ENTRY = String.raw`
import { createRoot } from 'react-dom/client';
import '/src/styles/app.css';
const html = document.documentElement;
html.setAttribute('data-theme', 'den');
html.setAttribute('data-mode', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
const root = createRoot(document.getElementById('root'));
window.mountScene = async (name, options = {}) => {
  const scene = await import(/* @vite-ignore */ '/proof-scene-' + name + '.tsx');
  scene.mount(root, options);
  return true;
};
window.__proofReady = true;
`;

const modules = new Map([["/proof-entry.tsx", ENTRY], ["/proof-shared.tsx", SHARED], ...Object.entries(SCENES).map(([name, source]) => [`/proof-scene-${name}.tsx`, source])]);
let viteServer;
async function componentServer() {
  if (viteServer) return viteServer;
  viteServer = await createCheckServer({ root: ROOT, logLevel: "error", server: { host: "127.0.0.1", hmr: false }, plugins: [{
    resolveId(id) { const bare = id.split("?")[0]; if (modules.has(bare)) return `\0${bare}`; },
    async load(id) {
      if (!id.startsWith("\0/proof-")) return;
      const name = id.slice(1);
      return (await transformWithEsbuild(modules.get(name), name, { loader: "tsx", jsx: "automatic" })).code;
    },
    configureServer(server) {
      server.middlewares.use("/proof", async (req, res, next) => {
        if (req.url !== "/" && req.url !== "" && !req.url?.startsWith("/?")) return next();
        res.setHeader("content-type", "text/html");
        res.end(await server.transformIndexHtml("/proof", '<div id="root"></div><script type="module" src="/proof-entry.tsx"></script>'));
      });
    },
  }] });
  await viteServer.listen();
  return viteServer;
}

/** A page with one component scene mounted, in `theme`, its clock fixed at NOW unless `clock` installs a fake one. */
async function mountScene(browser, name, theme, { viewport = { width: 1280, height: 900 }, options = {}, fakeClock = false } = {}) {
  const server = await componentServer();
  const page = await browser.newPage({ viewport, colorScheme: theme });
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  if (fakeClock) await page.clock.install({ time: NOW });
  else await page.clock.setFixedTime(NOW);
  await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 0 };\n${stubSource}`);
  await page.addInitScript((mode) => {
    localStorage.setItem("raccoon.mode", mode);
    localStorage.setItem("raccoon.prefs", JSON.stringify({ animations: true }));
  }, theme);
  // A cold Vite optimises dependencies on the first load.
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/proof`, { timeout: 240_000, waitUntil: "commit" });
  await page.waitForFunction(() => window.__proofReady === true, null, { timeout: 240_000 });
  await page.evaluate(([scene, opts]) => window.mountScene(scene, opts), [name, options]);
  page.errors = errors;
  return page;
}

// ---------------------------------------------------------------------------------------------------------------
// App-shell scenes: the built app behind the Tauri bridge stub.

let distServer;
async function appServer() {
  if (!process.env.WEBKIT_DIST_URL && !existsSync(join(ROOT, "dist", "index.html"))) throw new Skip("dist/ is not built (pnpm build) and WEBKIT_DIST_URL is unset");
  distServer ??= await serve();
  return distServer;
}
async function openApp(browser, theme, viewport, fixture, extra) {
  const server = await appServer();
  const page = await open(browser, server.url, fixture, viewport, { extra, colorScheme: theme, now: NOW });
  page.setDefaultTimeout(30_000);
  return page;
}

/** One local project with sessions in three states: working, waiting on the reader, idle. */
function sidebarSetup() {
  const { answers } = window.__PW_STUB__;
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, lastAgent: "claude", sidebarWidth: 268, branchSessions: "sidebar" }));
  const now = Date.now();
  const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const entry = (id, title, minutes, status) => ({
    id, projectPath: "/repos/sample", cwd: `/repos/sample/.raccoon/worktrees/${id}`, branch: `raccoon/${id}`, worktreeName: id, title, worktreeRemoved: false,
    created: at(minutes), modified: at(minutes), lastMessageAt: at(minutes), hasMessages: true, archived: false, pinned: false, activeTab: `${id}-tab`,
    tabs: [{ id: `${id}-tab`, title, harness: "claude", model: "", permissionMode: "default", status, created: at(minutes), modified: at(minutes), lastMessageAt: at(minutes), usage: null, markedUnread: false }],
  });
  answers.list_sessions = [
    entry("busy", "Fix duplicate permission cards", 1, "in_progress"),
    entry("asks", "Review the sidebar plan", 2, "waiting"),
    entry("calm", "Write the release notes", 3, "idle"),
  ];
  answers.list_projects = { projects: [{ path: "/repos/sample", name: "sample", kind: "git" }], lastSelected: null };
  answers.list_workspaces = () => answers.list_sessions.map((s) => ({ path: s.cwd, name: s.worktreeName, branch: s.branch, placeholder: false, head: null, isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }));
  answers.session_row_statuses = ({ ids }) => Object.fromEntries(ids.map((id) => {
    const session = answers.list_sessions.find((s) => s.id === id);
    return [id, { tabs: [{ status: session?.tabs[0].status ?? "idle", activity: null }], branch: session?.branch, work: "none", started: true }];
  }));
  answers.tab_status = ({ sessionId }) => answers.list_sessions.find((s) => s.id === sessionId)?.tabs[0].status;
  Object.assign(answers, { session_summaries: [], load_tab_events: [], tab_queued_messages: [], pty_shells: [], pty_busy: [], pane_agents: [], local_sections: { revision: 0, sections: [] }, start_tab: null });
}

/** One local session whose chat links a file of its checkout; the options add the star card or sign the reader in. */
function sessionSetup({ star = false } = {}) {
  const { answers } = window.__PW_STUB__;
  localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarOpen: true, panelOpen: false, tabStrip: true, lastAgent: "claude" }));
  const at = "2026-12-01T09:00:00Z";
  const ts = (s) => new Date(Date.parse(at) + s * 1000).toISOString();
  const tab = { id: "first", title: "Project scripts", harness: "claude", model: "", permissionMode: "default", status: "idle", created: at, modified: at };
  let seq = 0;
  const event = (s, payload) => ({ id: `first-e${++seq}`, seq, sessionId: "open-session", tabId: "first", harness: "claude", ts: ts(s), messageTs: ts(s), payload });
  const text = { "/repos/sample/docs/scripts.md": "# Project scripts\n\nA project can define **setup** and **run** scripts.\n" };
  Object.assign(answers, {
    list_projects: { projects: [{ path: "/repos/sample", name: "sample", kind: "git" }], lastSelected: "/repos/sample" },
    list_sessions: [{ id: "open-session", projectPath: "/repos/sample", cwd: "/repos/sample", title: "Project scripts", created: at, modified: at, archived: false, pinned: false, worktreeRemoved: false, branch: "raccoon/project-scripts", tabs: [tab], activeTab: "first" }],
    list_workspaces: [{ path: "/repos/sample", name: "sample", branch: "raccoon/project-scripts", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }],
    load_tab_events: () => [
      event(0, { type: "user_message", text: "Where are the project scripts documented?", queued: false }),
      event(1, { type: "turn_started" }),
      event(4, { type: "assistant_text", text: "They are described in [docs/scripts.md](docs/scripts.md): setup runs once per worktree, run starts the dev server." }),
      event(5, { type: "turn_completed", status: "ok", durationMs: 4000 }),
    ],
    tab_pane: null, pty_shells: [], pty_detach_all: null, browser_pages: [], set_active_tab: null, tab_queued_messages: [],
    work_status: { isRepo: true, dirty: false, branch: "raccoon/project-scripts", defaultBranch: "main", head: "abc" },
    working_changes: ["abc", []],
    file_mtime: 1,
    head_tree: null,
    inspect_local_path: ({ base, path }) => ({ path: `${base}/${path}`, root: base, rel: path, kind: "file", text: true }),
    read_text_file: ({ path }) => ({ content: text[path] ?? "", binary: false, truncated: false, mtimeMs: 1, size: (text[path] ?? "").length }),
  });
  if (star) answers.star_nag_ready = { revision: 1, visible: true, mode: "browser", busy: false, error: null };
}

/** The status bar's usage, in Detailed mode, from synthetic windows (usage-refresh.mjs, trimmed). */
function usageSetup() {
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false }));
  const { answers } = window.__PW_STUB__;
  const hour = 60 * 60_000;
  const settings = { visible: true, usage: true, resources: false, percent: "used", usageMode: "detailed", usageRefreshMinutes: 0 };
  let revision = 0;
  const snapshot = () => {
    const now = Date.now();
    const w = (agent, key, label, usedPercent, minutes, reset) => ({ agent, key, label, usedPercent, resetsAt: reset == null ? null : now + reset, windowMinutes: minutes, updatedAt: now, stale: false });
    return {
      revision: ++revision,
      claudeAccount: "synthetic",
      claude: { retryAt: null, revalidateAt: null, error: null, lastSuccessAt: now },
      codexRefresh: { retryAt: null, error: null, lastSuccessAt: now, skipped: null },
      windows: [
        w("claude", "five_hour", "5h", 12, 300, 2 * hour),
        w("claude", "seven_day", "7d", 41, 10_080, 100 * hour),
        w("codex", "weekly", "7d", 0, 10_080, null),
        w("codex", "five_hour", "5h", 23, 300, 3 * hour),
      ],
    };
  };
  Object.assign(answers, {
    list_harnesses: [{ id: "claude", name: "Claude", available: true }, { id: "codex", name: "Codex", available: true }],
    status_bar_settings: () => ({ ...settings }),
    set_status_bar_settings: ({ patch }) => Object.assign(settings, patch),
    status_usage_snapshot: snapshot,
    status_usage_refresh: snapshot,
    status_resource_overview: { agentCount: 0, orphanCount: 0, rssBytes: null, pressure: null },
    "plugin:window|is_focused": false,
    "plugin:window|is_minimized": false,
  });
}

const setupScript = (fn, args) => `(${fn})(${JSON.stringify(args ?? {})});`;
const SESSION_FIXTURE = { cloud: false, localProjects: 1 };
const CHAT_TITLE = "Project scripts";

// ---------------------------------------------------------------------------------------------------------------
// The scenes.

const browser = await launch();
try {
  // 01 (#13): a stopped turn's final reply is an answer: markdown, no failure card, footer "Stopped after".
  await scene("01", "stopped-turn-markdown", async (theme) => {
    const page = await mountScene(browser, "stopped", theme, { viewport: { width: 1200, height: 800 } });
    try {
      const chat = page.locator("[data-chat-scroller]");
      await need(chat, "chat");
      await need(chat.getByTestId("turn-footer"), "turn footer", 15_000);
      await shot(page, "01", "stopped-turn-markdown", theme);
      check(await chat.getByTestId("turn-failure").count() === 0, "a stopped turn shows no failure card");
      check(await chat.locator("h2").filter({ hasText: "Sidebar exports" }).count() === 1, "the reply's heading renders as markdown");
      // The chat's prose draws bold at the body weight; what proves it parsed is that no ** is left and the word is its own element.
      check(!(await chat.innerText()).includes("**"), "bold markers are parsed, not shown");
      check(await chat.locator("li > *").filter({ hasText: /^Sidebar$/ }).count() >= 1, "the bold word is its own element");
      check(await chat.locator("li code").filter({ hasText: "SidebarProps" }).count() === 1, "inline code renders");
      check(await chat.locator("ol li").count() === 2, "the numbered list renders");
      check(!(await chat.innerText()).includes("## Sidebar exports"), "no raw markdown");
      check(/Stopped after 42s/.test(await chat.getByTestId("turn-footer").last().innerText()), "footer says Stopped after 42s");
      check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);
    } finally { await page.close(); }
  });

  // 02 (#3): an ask card with nothing chosen: Answer off with a hint, Skip on. Hover and focus-visible captures.
  await scene("02", "ask-nothing-chosen", async (theme) => {
    const page = await mountScene(browser, "ask", theme, { viewport: { width: 900, height: 600 } });
    try {
      const answer = page.getByRole("button", { name: /^Answer/ }).first();
      const skip = page.getByRole("button", { name: /^Skip/ }).first();
      const ok = await need(answer, "Answer button");
      await shot(page, "02", "ask-nothing-chosen", theme);
      if (ok) {
        check(await answer.isDisabled(), "Answer is disabled with nothing chosen");
        // The hint is the disabled Answer's own tooltip (title), read by hover and by assistive tech.
        check(await answer.getAttribute("title") === "Choose an option or Skip", `hint on Answer: ${await answer.getAttribute("title")}`);
        check(await skip.isEnabled(), "Skip stays enabled");
        await answer.hover({ force: true });
        await shot(page, "02", "ask-answer-hover", theme);
        await page.keyboard.press("Tab");
        await skip.focus();
        await shot(page, "02", "ask-skip-focus", theme);
        await page.getByText("By project", { exact: true }).click();
        check(await answer.isEnabled(), "Answer enables once an option is chosen");
        await answer.focus();
        await shot(page, "02", "ask-answer-focus", theme);
      }
      check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);
    } finally { await page.close(); }
  });

  // 03 (#4): live header alignment, Steps pinwheel, nested activity alignment, outcome stopped/failed.
  await scene("03", "live-pinwheel", async (theme) => {
    for (const variant of ["working", "thinking"]) {
      const page = await mountScene(browser, "pinwheel", theme, { viewport: { width: 1200, height: 900 }, options: { variant } });
      try {
        const chat = page.locator("[data-chat-scroller]");
        await chat.waitFor({ timeout: 20_000 }).catch(() => {});
        await page.waitForTimeout(1500);
        await shot(page, "03", `live-pinwheel-${variant}`, theme);
        check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);
        await need(chat.getByTestId("turn-footer"), "settled turns");
        const live = chat.getByTestId("turn-fold").last();
        check(await live.locator("[data-status-pinwheel], .animate-spin").count() === 0, "the live header has no spinner");
        const aligned = await live.evaluate((button) => {
          const label = button.firstElementChild;
          return /^(Working|Thinking)/.test(label?.textContent.trim()) &&
            Math.abs(label.getBoundingClientRect().left - button.parentElement.getBoundingClientRect().left) < 1;
        });
        check(aligned, "the live label starts at the left edge of the turn");
        if (variant === "working") {
          check(await chat.getByTestId("running-steps-box").locator('[data-status-pinwheel="working"]').count() === 1, "the active step keeps its pinwheel");
        }
        check(await chat.locator('[data-status-pinwheel="stopped"]').count() >= 1, "the stopped turn shows the stopped pinwheel");
        check(await chat.locator('[data-status-pinwheel="failed"]').count() >= 1, "the failed turn shows the failed pinwheel");
        if (variant === "working") {
          if (await live.getAttribute("aria-expanded") === "false") await live.click();
          const body = chat.getByTestId("turn-fold-body").last();
          const group = body.getByTestId("activity-group-body").last();
          await need(group, "expanded activity rows");
          check(await body.locator("[data-status-pinwheel], .animate-spin").count() === 0, "nested updates have no spinners");
          const starts = await group.evaluate((el) => Array.from(el.children, (row) => {
            const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
              if (!node.textContent.trim() || node.parentElement.closest(".sr-only")) continue;
              const range = document.createRange();
              range.selectNodeContents(node);
              return range.getBoundingClientRect().left;
            }
          }));
          check(starts.length === 3 && Math.max(...starts) - Math.min(...starts) < 1, "running and finished subagents line up with commands: " + starts);
          const left = (locator) => locator.evaluate((node) => node.getBoundingClientRect().left);
          const heading = await left(live.locator("> span").first());
          const activity = await left(body.getByTestId("activity-group-toggle").locator("> span").first());
          check(Math.abs(activity - heading - 16) < 1, "the activity group sits one level below Working");
          check(Math.abs(starts[0] - activity - 16) < 1, "the updates sit one level below their group");
          await shot(page, "03", "live-pinwheel-subagents", theme);
          await group.getByTestId("tool-row").click();
          const card = group.getByTestId("shell-leaf-card");
          await need(card, "expanded command");
          check(Math.abs(await left(card) - starts[0] - 16) < 1, "the details sit one level below their command");
          await shot(page, "03", "expanded-command", theme);
          await body.hover();
          const before = await chat.evaluate((el) => el.scrollTop);
          await page.mouse.wheel(0, -100);
          await page.waitForTimeout(300);
          check(await chat.evaluate((el) => el.scrollTop) < before, "short lists let the conversation scroll");
        }
        check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);
      } finally { await page.close(); }
    }
  });

  await scene("15", "long-activity", async (theme) => {
    const page = await mountScene(browser, "activity", theme, { viewport: { width: 960, height: 760 } });
    try {
      const toggle = page.getByTestId("turn-fold");
      const list = page.getByTestId("turn-fold-body");
      const rows = list.getByTestId("tool-row");
      const atBottom = () => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop <= 2);
      await need(toggle, "live turn");
      if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
      await need(rows.nth(105), "initial commands");
      check(await atBottom(), "live activity opens at its newest command");
      await page.evaluate(() => window.runThrough(107));
      await need(rows.nth(106), "new command");
      check(await atBottom(), "activity follows incoming commands");
      const chat = page.locator("[data-chat-scroller]");
      const wheelList = async (delta) => {
        await list.hover();
        const outer = await chat.evaluate((el) => el.scrollTop);
        const before = await list.evaluate((el) => el.scrollTop);
        await page.mouse.wheel(0, delta);
        await page.waitForTimeout(300);
        const after = await list.evaluate((el) => el.scrollTop);
        check((after - before) * delta > 0, "wheel input moves the activity list in the requested direction");
        check(await chat.evaluate((el) => el.scrollTop) === outer, "scrolling the activity list keeps the conversation in place");
        return after;
      };
      const reading = await wheelList(-2000);
      await page.evaluate(() => window.runThrough(108));
      await need(rows.nth(107), "108th command");
      check(await list.evaluate((el) => el.scrollTop) === reading, "reading earlier commands stays put");
      await rows.nth(33).click();
      await need(list.getByTestId("shell-leaf-card"), "expanded command in the middle");
      check(await list.evaluate((el) => el.clientHeight === 380 && el.scrollHeight > 3000), "long activity uses at most half the window");
      const header = list.getByTestId("activity-group-toggle");
      check(Math.abs((await header.boundingBox()).y - (await list.boundingBox()).y) < 1, "the group can be collapsed while reading the middle");
      await shot(page, "15", "reading", theme);
      await page.evaluate(() => window.runThrough(108, true));
      await need(page.getByText("All 108 packages passed.", { exact: true }), "final answer");
      if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
      await need(rows.nth(107), "all commands after completion");
      check(await list.evaluate((el) => el.clientHeight === 380), "completed activity stays bounded");
      check(!await list.getByText("All 108 packages passed.").count(), "answer stays outside the scroll area");
      await wheelList(400);
      await wheelList(-10_000);
      check(await list.evaluate((el) => el.scrollTop === 0), "the first command is reachable by scrolling up");
      const chatTop = await chat.evaluate((el) => el.scrollTop);
      check(chatTop > 0, "the conversation itself has room to scroll up");
      await page.mouse.wheel(0, -200);
      await page.waitForTimeout(300);
      check(await chat.evaluate((el) => el.scrollTop) === chatTop, "extra scrolling at the top stays inside the list");
      await shot(page, "15", "completed", theme);
      await wheelList(10_000);
      check(await atBottom(), "the last command is reachable by scrolling down");
      await page.setViewportSize({ width: 960, height: 1100 });
      check(await list.evaluate((el) => el.clientHeight === 500), "the list stops growing at 500px");
      check(await atBottom(), "the last command remains visible after resizing");
      check(page.errors.length === 0, page.errors.join(" | "));
    } finally { await page.close(); }
  });

  await scene("16", "long-prompt", async (theme) => {
    for (const layout of ["chat", "wide"]) {
      const page = await mountScene(browser, "prompt", theme, { viewport: { width: 960, height: 760 }, options: { layout } });
      try {
        const chat = page.locator("[data-chat-scroller]");
        const prompts = chat.locator('[data-chat-scrollbox="prompt"]');
        const prompt = prompts.nth(1);
        await need(prompt, "long prompt");
        await page.evaluate(() => document.fonts.ready);
        check(await prompts.first().evaluate((el) => el.clientHeight === el.scrollHeight && el.clientHeight < 100), "short prompts keep their natural height");
        const bubble = chat.getByTestId("reader-message").nth(1).locator(".prompt-bubble");
        const box = await bubble.boundingBox();
        check(box.height === 380, "the entire prompt bubble fits half a short window");
        const width = (await chat.getByTestId("reader-message").nth(1).boundingBox()).width;
        check(layout === "chat" ? box.width <= 560 : box.width === width, "the prompt keeps its original width");
        check(await prompt.evaluate((el) => el.scrollTop === 0 && el.scrollHeight > 2000 && el.scrollWidth === el.clientWidth), "a long prompt starts on its first line and only scrolls vertically");
        await prompt.hover();
        await page.waitForTimeout(150);
        const outer = await chat.evaluate((el) => el.scrollTop);
        check(outer > 0, "the conversation has room to scroll up");
        await shot(page, "16", layout + "-start", theme);
        await page.mouse.wheel(0, 10_000);
        await page.waitForTimeout(300);
        check(await prompt.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2), "the final prompt line is reachable");
        check(await chat.evaluate((el) => el.scrollTop) === outer, "the conversation stays put while reading the prompt");
        await shot(page, "16", layout + "-end", theme);
        await page.mouse.wheel(0, -10_000);
        await page.waitForTimeout(300);
        await page.mouse.wheel(0, -200);
        await page.waitForTimeout(300);
        check(await prompt.evaluate((el) => el.scrollTop === 0), "scrolling back reveals the first prompt line");
        check(await chat.evaluate((el) => el.scrollTop) === outer, "scrolling past the first line stays inside the prompt");
        await page.setViewportSize({ width: 960, height: 1100 });
        check((await bubble.boundingBox()).height === 500, "the prompt stops growing at 500px");
        check(page.errors.length === 0, page.errors.join(" | "));
      } finally { await page.close(); }
    }
  });

  // 04 (#4/#16) and 09 (#6): the sidebar from the app. Rows: one trailing pinwheel, titles aligned. Titlebar order.
  await scene("04", "sidebar-rows", async (theme) => {
    const page = await openApp(browser, theme, { width: 1280, height: 800 }, SESSION_FIXTURE, setupScript(sidebarSetup));
    try {
      const list = page.getByTestId("conversation-list");
      await need(list.locator('[data-row-sessions~="busy"]'), "working row");
      await page.mouse.move(1200, 780);
      await page.waitForTimeout(400);
      const rail = await page.locator('[data-testid="sidebar-rail"]').boundingBox();
      await shot(page, "04", "sidebar-rows", theme, rail ? { clip: { x: rail.x, y: rail.y, width: rail.width, height: Math.min(rail.height, 420) } } : {});
      const facts = await page.evaluate(() => {
        const row = (id) => document.querySelector(`[data-testid="conversation-list"] [data-row-sessions~="${id}"]`);
        const fact = (id) => {
          const node = row(id);
          const title = node?.querySelector("[data-row-title]");
          if (!node || !title) return null;
          const t = title.getBoundingClientRect();
          const marks = [...node.querySelectorAll("[data-status-pinwheel]")].map((m) => m.getBoundingClientRect());
          return { titleX: t.left, titleRight: t.right, marks: marks.length, trailing: marks.every((m) => m.left >= t.right - 1), leadingDot: node.querySelectorAll('[data-testid="live-row-status"]').length };
        };
        return { busy: fact("busy"), asks: fact("asks"), calm: fact("calm") };
      });
      check(facts.busy && facts.calm, `rows found: ${JSON.stringify(facts)}`);
      if (facts.busy && facts.calm) {
        check(facts.busy.marks === 1, `working row has one pinwheel, not ${facts.busy.marks}`);
        check(facts.busy.trailing, "the working row's pinwheel trails its title");
        check(facts.busy.leadingDot === 0, "no leading status dot");
        check(Math.abs(facts.busy.titleX - facts.calm.titleX) <= 1, `working and idle titles start at one x: ${facts.busy.titleX} vs ${facts.calm.titleX}`);
        if (facts.asks) check(Math.abs(facts.asks.titleX - facts.calm.titleX) <= 1, "waiting and idle titles start at one x");
      }
    } finally { await page.close(); }
  });

  await scene("09", "sidebar-titlebar", async (theme) => {
    const page = await openApp(browser, theme, { width: 1280, height: 800 }, SESSION_FIXTURE, setupScript(sidebarSetup));
    try {
      const bar = page.getByTestId("sidebar-titlebar");
      await need(bar, "sidebar titlebar");
      await page.mouse.move(1200, 780);
      const clip = await around(page, bar, 8);
      await shot(page, "09", "sidebar-titlebar", theme, clip ? { clip } : {});
      const buttons = await bar.evaluate((node) => {
        const own = node.getBoundingClientRect();
        return { right: own.right, items: [...node.querySelectorAll("button[aria-label]")].filter((b) => b.getBoundingClientRect().width > 0).map((b) => ({ label: b.getAttribute("aria-label"), x: b.getBoundingClientRect().left, right: b.getBoundingClientRect().right })) };
      });
      const labels = buttons.items.sort((a, b) => a.x - b.x).map((b) => b.label);
      const at = (label) => labels.indexOf(label);
      check(at("Home") >= 0 && at("Search") > at("Home"), `Home then Search: ${labels.join(", ")}`);
      check(labels.at(-1) === "Hide sidebar", `Hide sidebar is last: ${labels.join(", ")}`);
      const hide = buttons.items.find((b) => b.label === "Hide sidebar");
      check(hide && buttons.right - hide.right <= 12, "Hide sidebar sits at the right end");
      const hideButton = bar.getByRole("button", { name: "Hide sidebar" });
      if (await hideButton.count()) {
        await hideButton.hover();
        await page.waitForTimeout(150);
        await shot(page, "09", "sidebar-titlebar-hover", theme, clip ? { clip } : {});
      }
    } finally { await page.close(); }
  });

  // 05 (#9): chat chips have no border and no shadow.
  await scene("05", "chat-chips", async (theme) => {
    const page = await mountScene(browser, "chips", theme, { viewport: { width: 900, height: 1800 } });
    try {
      await need(page.getByTestId("file-chip"), "file chips");
      await page.waitForTimeout(300);
      await shot(page, "05", "chat-chips", theme, { fullPage: true });
      const chips = await page.evaluate(() => {
        const pick = (selector, kind) => [...document.querySelectorAll(selector)].map((el) => {
          const s = getComputedStyle(el);
          return { kind, text: el.textContent.trim().slice(0, 30), border: [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth], shadow: s.boxShadow };
        });
        return [
          ...pick('[data-testid="ask-meta"]', "ask meta"),
          ...pick('[data-testid="permission-subagent-badge"]', "subagent badge"),
          ...pick(".tx-status-pill", "card pill"),
          ...pick('[data-testid="file-chip"]', "file chip"),
          ...pick('[data-testid="held-count"]', "queued count"),
          ...pick('[data-testid="held-paused"]', "queued paused"),
          ...pick('[data-testid="swarm-role-badge"]', "swarm badge"),
        ];
      });
      const kinds = new Set(chips.map((c) => c.kind));
      for (const kind of ["ask meta", "subagent badge", "card pill", "file chip", "queued count", "queued paused", "swarm badge"]) check(kinds.has(kind), `${kind} rendered`);
      check(chips.filter((c) => c.kind === "file chip").length >= 2, "plain and refused file chips");
      const bad = chips.filter((c) => c.border.some((w) => w !== "0px") || (c.shadow !== "none" && c.shadow !== ""));
      check(bad.length === 0, `chips with a border or shadow: ${JSON.stringify(bad)}`);
      check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);
    } finally { await page.close(); }
  });

  // 06 (#10): a file link in the chat opens a file tab in the right panel; the chat stays on screen.
  await scene("06", "file-link-right-panel", async (theme) => {
    const page = await openApp(browser, theme, { width: 1440, height: 900 }, SESSION_FIXTURE, setupScript(sessionSetup));
    try {
      await openConversation(page, CHAT_TITLE);
      const chat = page.locator("[data-chat-scroller]").first();
      const link = chat.getByText("docs/scripts.md", { exact: true }).first();
      const ok = await need(link, "file link in chat");
      await shot(page, "06", "file-link-before-click", theme);
      if (ok) {
        await link.click();
        const tab = page.locator('[data-testid="panel-file-tab-docs/scripts.md"]');
        await need(tab, "right-panel file tab", 10_000);
        await page.waitForTimeout(500);
        await shot(page, "06", "file-link-right-panel", theme);
        check(await tab.isVisible().catch(() => false), "the file opens as a right-panel tab");
        const box = await chat.boundingBox().catch(() => null);
        check(!!box && box.width > 300 && await chat.isVisible(), `the chat stays visible: ${JSON.stringify(box)}`);
      }
    } finally { await page.close(); }
  });

  // 07 (#12): an Antigravity browser step's JSON reads as a step row; no raw JSON, no home folder. Subagent summary.
  await scene("07", "step-result", async (theme) => {
    const page = await mountScene(browser, "steps", theme, { viewport: { width: 900, height: 1200 } });
    try {
      const row = page.locator('[data-proof="tool-row"]');
      const agent = page.locator('[data-proof="subagent"]');
      await need(row.locator("*"), "tool row");
      await page.waitForTimeout(400);
      await shot(page, "07", "step-result", theme);
      const step = row.getByTestId("step-result");
      if (await need(step, "step row", 10_000)) {
        const text = await row.innerText();
        check(!text.includes("{") && !text.includes('"ok"'), `no raw JSON in the row: ${text.slice(0, 120)}`);
        check(!/Users[\\/]+sample/.test(text), "no home folder in the row");
        check(/Timed out after 10 s/.test(text), "the error in plain words");
        const button = step.locator("button").first();
        await button.hover();
        await shot(page, "07", "step-result-hover", theme, { clip: await around(page, row) });
        await button.focus();
        await page.keyboard.press("Shift");
        await shot(page, "07", "step-result-focus", theme, { clip: await around(page, row) });
        await button.click();
        await need(step.getByTestId("step-result-details"), "step details");
        const raw = step.getByTestId("step-result-raw");
        if (await raw.count()) await raw.locator("summary").click();
        await page.waitForTimeout(200);
        await shot(page, "07", "step-result-expanded", theme);
        const expanded = await row.innerText();
        check(!/Users[\\/]+sample/.test(expanded), "expanded state hides the home folder (also JSON-escaped)");
        check(!expanded.includes("0f0f0f0f-1111"), "expanded state hides the long id");
      }
      if (await need(agent.getByTestId("subagent-summary"), "subagent summary", 10_000)) {
        const summary = await agent.getByTestId("subagent-summary").innerText();
        check(/3 steps/.test(summary), `summary counts steps: ${summary}`);
        check(!/Users[\\/]+sample/.test(await agent.innerText()), "no home folder in the subagent card");
        await agent.scrollIntoViewIfNeeded();
        await shot(page, "07", "subagent-summary", theme, { clip: await around(page, agent) });
      } else {
        await agent.scrollIntoViewIfNeeded().catch(() => {});
        await shot(page, "07", "subagent-summary", theme);
      }
      check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);
    } finally { await page.close(); }
  });

  // 08 (#15): a sent /swarm bubble: the tag's word and the goal's text sit on one baseline.
  await scene("08", "swarm-bubble-baseline", async (theme) => {
    const page = await mountScene(browser, "swarm", theme, { viewport: { width: 1000, height: 500 } });
    try {
      const bubble = page.getByTestId("swarm-user-bubble");
      const ok = await need(bubble, "swarm bubble");
      await shot(page, "08", "swarm-bubble-baseline", theme, ok ? { clip: await around(page, bubble, 32) } : {});
      if (ok) {
        const m = await bubble.evaluate((node) => {
          const tag = node.querySelector('[data-testid="swarm-command-tag"]');
          const word = tag?.querySelector("span");
          const icon = tag?.querySelector("svg");
          const goal = node.querySelector('[data-testid="swarm-goal-title"]');
          const first = (el) => el?.getClientRects()[0];
          // An inline element's baseline: a zero-height inline-block probe placed at its start sits on it.
          const baseline = (el) => {
            const probe = document.createElement("span");
            probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
            el.prepend(probe);
            const y = probe.getBoundingClientRect().bottom;
            probe.remove();
            return y;
          };
          return word && goal ? { word: baseline(word), goal: baseline(goal), iconBottom: first(icon)?.bottom, iconTop: first(icon)?.top, wordBox: first(word), goalBox: first(goal) } : null;
        });
        check(!!m, "tag and goal found");
        if (m) {
          check(Math.abs(m.word - m.goal) <= 1, `tag word and goal share a baseline: ${m.word} vs ${m.goal}`);
          check(m.iconTop >= m.goalBox.top - 1 && m.iconBottom <= m.goalBox.bottom + 1, `icon sits within the text line: ${JSON.stringify(m)}`);
        }
      }
      check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);
    } finally { await page.close(); }
  });

  // 10 (#7): a conversation still loading after 8 s counts the wait and offers Retry; a failed load says so, with Retry.
  await scene("10", "conversation-loading", async (theme) => {
    const slow = await mountScene(browser, "loading", theme, { viewport: { width: 1000, height: 600 }, options: { variant: "slow" }, fakeClock: true });
    try {
      await need(slow.getByText("Loading the conversation…"), "loading label", 15_000);
      await slow.clock.runFor(9_000);
      await slow.waitForTimeout(200);
      await shot(slow, "10", "conversation-loading-8s", theme);
      if (await need(slow.getByTestId("chat-load-slow"), "slow-load state", 5_000)) {
        check(/^0:0[89]$/.test((await slow.getByTestId("chat-load-elapsed").innerText()).trim()), "the wait is counted");
        const retry = slow.getByTestId("chat-load-slow").getByRole("button", { name: "Retry" });
        check(await retry.isVisible(), "Retry offered after 8 s");
        await retry.hover();
        await shot(slow, "10", "conversation-loading-retry-hover", theme);
      }
    } finally { await slow.close(); }
    const failed = await mountScene(browser, "loading", theme, { viewport: { width: 1000, height: 600 }, options: { variant: "error" } });
    try {
      const state = failed.getByTestId("chat-load-error");
      await need(state, "load-error state", 15_000);
      await shot(failed, "10", "conversation-load-error", theme);
      if (await state.count()) {
        check(/Couldn.t load this conversation/.test(await state.innerText()), "the error is said plainly");
        await state.getByRole("button", { name: "Retry" }).click();
        check(await failed.evaluate(() => window.__proofRetries) === 1, "Retry reads it again");
      }
      check(await failed.getByTestId("empty-chat-state").count() === 0, "never drawn as an empty chat");
    } finally { await failed.close(); }
  });

  // 11 (#8): Windows window controls in the inset card's corner, hover on Close; Zen mode in the header.
  await scene("11", "window-controls", async (theme) => {
    const extra = `window.__TERMINALX_PLATFORM__ = "windows";\n${setupScript(sessionSetup)}`;
    const page = await openApp(browser, theme, { width: 1440, height: 900 }, SESSION_FIXTURE, extra);
    try {
      await openConversation(page, CHAT_TITLE);
      const controls = page.locator('[data-testid="window-controls"][data-corner]');
      const ok = await need(controls, "window controls in the corner", 10_000);
      await page.mouse.move(700, 500);
      await shot(page, "11", "window-controls", theme);
      if (ok) {
        const clip = { ...(await around(page, controls, 48)) };
        await shot(page, "11", "window-controls-detail", theme, { clip });
        // The middle button is Maximize, or Restore while the window is maximized (the stub's answer).
        for (const name of ["Minimize", /^(Maximize|Restore)$/, "Close"]) check(await controls.getByRole("button", { name }).isVisible(), `${name} visible`);
        const placed = await controls.evaluate((node) => {
          const sheet = node.closest("[data-inset-sheet]") ?? document.querySelector("[data-inset-sheet]");
          const s = sheet?.getBoundingClientRect();
          const buttons = [...node.querySelectorAll("button")].map((b) => b.getBoundingClientRect());
          return s ? buttons.every((b) => b.right <= s.right + 0.5 && b.top >= s.top - 0.5 && b.width > 0) : null;
        });
        check(placed === true, "the buttons sit inside the inset card");
        const close = controls.getByRole("button", { name: "Close" });
        await close.hover();
        await page.waitForTimeout(200);
        check(await close.evaluate((b) => getComputedStyle(b).backgroundColor) !== "rgba(0, 0, 0, 0)", "Close hover fills");
        await shot(page, "11", "window-controls-close-hover", theme, { clip });
        await page.mouse.move(700, 500);
        await page.keyboard.press("Shift");
        await close.focus();
        await shot(page, "11", "window-controls-close-focus", theme, { clip });
      }
      const zen = page.getByRole("button", { name: "Zen mode" });
      if (await need(zen, "Zen mode button", 5_000)) {
        check(await zen.isVisible(), "Zen mode in the header");
        await zen.hover();
        await page.waitForTimeout(200);
        await shot(page, "11", "zen-button-hover", theme, { clip: await around(page, zen, 60) });
      }
    } finally { await page.close(); }
  });

  // 12 (#14): the account footer while signing in opens a menu: reopen the page or cancel.
  await scene("12", "account-signing-in", async (theme) => {
    const extra = `${setupScript(sidebarSetup)}
      localStorage.setItem("terminalx.sidebar.visibility", JSON.stringify({ showAccountFooter: true }));
      window.__PW_STUB__.answers.account_status = { state: "signing-in", identity: null, expiresAt: null, lastError: null };`;
    const page = await openApp(browser, theme, { width: 1280, height: 800 }, SESSION_FIXTURE, extra);
    try {
      const entry = page.getByRole("button", { name: /Finish signing in/ }).first();
      const ok = await need(entry, "signing-in entry");
      await shot(page, "12", "account-signing-in", theme);
      if (ok) {
        await entry.click();
        const reopen = page.getByRole("menuitem", { name: /Reopen the sign-in page/ });
        await need(reopen, "Reopen the sign-in page", 5_000);
        check(await reopen.isVisible(), "menu offers Reopen the sign-in page");
        check(await page.getByRole("menuitem", { name: /Cancel sign-in/ }).isVisible(), "menu offers Cancel sign-in");
        await page.waitForTimeout(250);
        await shot(page, "12", "account-signing-in-menu", theme);
      }
    } finally { await page.close(); }
  });

  // 13 (#5): the star card never covers the chat. With room beside the conversation column it floats bottom right
  // (full, or shrunk when the room is narrower); without, a slim notice sits in the page flow under the session header.
  // Windows chrome is on, so the window controls must still own the inset card's corner.
  await scene("13", "star-card", async (theme) => {
    // 1600 sits on the boundary (the room is measured against the padded 780px column, so it can fall just under 16rem):
    // there either the shrunk card or the notice is right, as long as nothing is covered. 1680 must show the shrunk card.
    for (const [width, layout] of [[1920, "full"], [1680, "shrunk"], [1600, "shrunk|inline"], [1100, "inline"]]) {
      const extra = `window.__TERMINALX_PLATFORM__ = "windows";\n${setupScript(sessionSetup, { star: true })}`;
      const page = await openApp(browser, theme, { width, height: 900 }, SESSION_FIXTURE, extra);
      try {
        await openConversation(page, CHAT_TITLE);
        const reminder = page.locator("[data-star-reminder]");
        await need(reminder, "star reminder", 10_000);
        await page.waitForTimeout(400);
        await page.mouse.move(width / 2, 500);
        await shot(page, "13", `star-${layout.replace("|", "-or-")}-${width}`, theme);
        const facts = await page.evaluate(() => {
          const box = (el) => el?.getBoundingClientRect() ?? null;
          const overlaps = (a, b) => !!a && !!b && a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
          const dock = document.querySelector("[data-star-reminder-dock]");
          const node = document.querySelector("[data-star-reminder]");
          const r = box(node);
          const header = document.querySelector("main header");
          const sheet = box(document.querySelector("[data-inset-sheet]"));
          const covered = [...document.querySelectorAll('[data-testid="reader-message"], [data-composer-box], [data-chat-scroller] .prose-chat, main header')].filter((el) => overlaps(r, box(el))).map((el) => el.getAttribute("data-testid") ?? el.tagName.toLowerCase());
          return {
            layout: dock?.dataset.layout ?? null,
            dockHolds: !!dock?.querySelector("[data-star-reminder]"),
            inSlot: !!node?.closest("[data-star-reminder-slot]"),
            variant: node?.dataset.variant ?? null,
            belowHeader: header && r ? r.top >= box(header).bottom - 0.5 : null,
            headerAtTop: header && sheet ? Math.abs(box(header).top - sheet.top) <= 1 : null,
            corner: !!document.querySelector('[data-testid="window-controls"][data-corner]'),
            covered,
          };
        });
        check(facts.covered.length === 0, `the reminder covers nothing at ${width}: ${facts.covered.join(", ")}`);
        check(facts.corner, "window controls keep the inset card's corner");
        check(facts.headerAtTop, "the session header stays at the top of the inset card");
        if (layout === "shrunk|inline") {
          const floats = facts.layout === "shrunk" && facts.dockHolds;
          const notice = facts.inSlot && facts.variant === "notice" && !facts.dockHolds && facts.belowHeader;
          check(floats || notice, `shrunk card or notice at ${width}: ${JSON.stringify(facts)}`);
        } else if (layout === "inline") {
          check(facts.inSlot && facts.variant === "notice", `a slim notice in the header's slot at ${width}: ${JSON.stringify(facts)}`);
          check(!facts.dockHolds, "nothing floats in the dock");
          check(facts.belowHeader, "the notice sits under the header");
        } else {
          check(facts.layout === layout && facts.dockHolds, `floats ${layout} at ${width}: ${JSON.stringify(facts)}`);
        }
      } finally { await page.close(); }
    }
  });

  // 14 (#11): the usage popover in Detailed mode: a reset per row; the details panel open, unclipped, at two widths.
  await scene("14", "usage-detailed", async (theme) => {
    for (const width of [1280, 720]) {
      const extra = `${STATUS_BAR_SCRIPT}\n${setupScript(usageSetup)}`;
      const page = await openApp(browser, theme, { width, height: 800 }, { cloud: false, localProjects: 1, localSession: true }, extra);
      try {
        const bar = page.locator("[data-status-bar]");
        const trigger = bar.getByRole("button", { name: /Claude 5h/ });
        if (!(await need(trigger, "usage button in the status bar"))) { await shot(page, "14", `usage-detailed-${width}`, theme); continue; }
        await trigger.click();
        const popover = page.locator("[data-usage-popover]");
        await need(popover, "usage popover");
        await page.waitForTimeout(300);
        await shot(page, "14", `usage-detailed-${width}`, theme);
        const resets = await page.locator("[data-usage-row-reset]").allInnerTexts();
        check(resets.length >= 4, `a reset column per row: ${resets.length}`);
        check(resets.filter((t) => t.trim()).length >= 4, `every row says its reset: ${JSON.stringify(resets)}`);
        check(resets.some((t) => /Not used yet/.test(t)), "an untouched limit says Not used yet");
        await popover.getByRole("button", { name: /^Claude, / }).click();
        const detail = page.locator('[data-usage-detail="claude"]');
        await need(detail, "usage details panel");
        await page.waitForTimeout(300);
        await shot(page, "14", `usage-detailed-panel-${width}`, theme);
        const m = await page.evaluate(() => {
          const pop = document.querySelector("[data-usage-popover]");
          const scroll = document.querySelector("[data-usage-scroll]");
          const d = document.querySelector('[data-usage-detail="claude"]');
          const r = d?.getBoundingClientRect();
          const inside = (x, y) => { const hit = document.elementFromPoint(x, y); return !!hit && d.contains(hit); };
          return {
            // A box scrolls sideways only when it is a scroll container; the details panel may overflow a box that is not.
            pop: pop && { sw: pop.scrollWidth, cw: pop.clientWidth, overflowX: getComputedStyle(pop).overflowX },
            scroll: scroll && { sw: scroll.scrollWidth, cw: scroll.clientWidth, overflowX: getComputedStyle(scroll).overflowX },
            detail: r && { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight },
            visible: r ? [[r.left + 6, r.top + 6], [r.right - 6, r.top + 6], [r.left + 6, r.bottom - 6], [r.right - 6, r.bottom - 6]].every(([x, y]) => inside(x, y)) : false,
          };
        });
        const noSideScroll = (box) => !!box && (box.overflowX === "visible" || box.overflowX === "clip" || box.overflowX === "hidden" || box.sw <= box.cw);
        check(noSideScroll(m.pop), `popover has no horizontal scrollbar: ${JSON.stringify(m.pop)}`);
        if (m.scroll) check(noSideScroll(m.scroll), `card has no horizontal scrollbar: ${JSON.stringify(m.scroll)}`);
        check(m.detail && m.detail.left >= 0 && m.detail.right <= m.detail.w && m.detail.top >= 0 && m.detail.bottom <= m.detail.h, `details panel inside the window: ${JSON.stringify(m.detail)}`);
        check(m.visible, "details panel is not clipped (its corners are its own)");
      } finally { await page.close(); }
    }
  });
} finally {
  await browser.close();
  await viteServer?.close().catch((error) => { console.error(String(error?.message ?? error)); process.exitCode = 1; });
  distServer?.close();
}

const count = (state) => results.filter((r) => r.state === state).length;
console.log(`\n${CAPTURE_ONLY ? "Capture only" : "Checked"}: ${count("pass")} ${CAPTURE_ONLY ? "captured" : "passed"}, ${count("fail")} failed, ${count("skip")} skipped. Captures: ${shots}`);
if (failures.length && !CAPTURE_ONLY) process.exitCode = 1;
