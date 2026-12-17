#!/usr/bin/env node
// One status mark, one model picker, the Writing tools and their fixes: a real-WebKit suite that tests and
// screenshots every visible change, dark and light.
//
// Component scenes mount the real components on a Vite dev server (createCheckServer, no build). App-shell scenes
// (sidebar rows, tab strip, window controls, the P6 choice) serve the built app from dist/ with the Tauri bridge stub
// (harness.mjs); they are skipped with a reason when dist/ has not been built.
//
// The same script makes the BEFORE captures (run on a tree without these changes, capture only) and the AFTER ones:
// anything a tree may not have yet (ProcessingMark, the shared picker) is reached through a namespace import or a
// module of its own, so its absence costs only that scene.
//
//   node scripts/webkit/pr-unified-status-picker.mjs                      assertions on; any failure exits non-zero
//   PROOF_CAPTURE_ONLY=1 node scripts/webkit/pr-unified-status-picker.mjs  screenshots only (for a tree without the fixes)
//   WEBKIT_LAYOUT_SCREENSHOTS=<dir>                                        where the captures go (a temp folder otherwise)
//   PROOF_SCENES=01,07                                                     run only these scenes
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
import { launch, open, openConversation, serve } from "./harness.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CAPTURE_ONLY = process.env.PROOF_CAPTURE_ONLY === "1";
const ONLY = process.env.PROOF_SCENES ? new Set(process.env.PROOF_SCENES.split(",").map((s) => s.trim().padStart(2, "0"))) : null;
const THEMES = ["dark", "light"];
/** Every page's clock reads this instant (timers still run), so relative times never drift between runs. */
const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS ?? await mkdtemp(join(tmpdir(), "terminalx-unified-status-picker-"));
await mkdir(shots, { recursive: true });
const stubSource = await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8");

/** Every state of the one mark (U1). */
const STATES = ["working", "thinking", "subagent", "processing", "loading", "retrying", "needs-you", "queued", "done", "stopped", "failed", "offline"];
/** States that keep going: the dots wave. The rest hold still once they have arrived. */
const LIVE = ["working", "thinking", "subagent", "processing", "loading", "retrying"];

/** The models the stub lists: Claude Code's own, and Codex's, so another agent's model can be picked. */
const claude = (id, label, isDefault = false) => ({ id, label, harness: "claude", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", acceptsImages: true, isDefault, upgrade: null, description: null });
const codex = (id, label, isDefault = false) => ({ id, label, harness: "codex", efforts: ["low", "medium", "high"], defaultEffort: "medium", acceptsImages: true, isDefault, upgrade: null, description: null });
const MODELS = [claude("claude-opus-5-5", "Opus 5.5", true), claude("claude-sonnet-5-5", "Sonnet 5.5"), codex("gpt-5.4", "GPT-5.4", true)];
const HARNESSES = [{ id: "claude", name: "Claude Code", available: true }, { id: "codex", name: "Codex", available: true }];
/** One favourite of the running agent, one of another agent. */
const FAVOURITES = [
  { provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false },
  { provider: "codex", model: "gpt-5.4", effort: "medium", fast: false },
];
/** Saved prefs holding exactly those favourites (already in the Favourites store, so nothing is migrated over them). */
const FAVOURITE_PREFS = { favourites: FAVOURITES, favouritesMigrated: true };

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
/** A part of a scene a tree may lack (a new component): fails the scene, or in capture-only mode is noted. */
async function optional(what, fn) {
  try {
    await fn();
  } catch (error) {
    if (!CAPTURE_ONLY) throw error;
    console.log(`  note: ${what}: ${String(error?.message ?? error).split("\n")[0]}`);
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
const noErrors = (page) => check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);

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
const at = (s) => new Date(NOW - 600_000 + s * 1000).toISOString();
let seq = 0;
export const ev = (t, payload) => ({ id: 'e' + (++seq), seq, ts: at(t), messageTs: at(t), payload, sessionId: 's', tabId: 't', harness: 'claude' });
export const Frame = ({ width = '100%', children }) => (
  <TooltipProvider><div className="bg-chat text-foreground" style={{ minHeight: '100vh', padding: 24, boxSizing: 'border-box' }}><div style={{ width, maxWidth: '100%' }}>{children}</div></div></TooltipProvider>
);
export const noop = () => {};
/** The composer's own props, as the session page gives them. */
export const composerProps = {
  files: { key: 'repo', search: async () => [] },
  commands: { key: 'proof', known: () => ({ commands: [], note: null }), load: async () => ({ commands: [], note: null }) },
  contextUsed: 12000, contextMax: 100000,
  onSend: noop, onStop: noop, onSetModel: noop, onSetEffort: noop, onSetMode: noop,
};
`;

/** A sample home folder, not anyone's. */
const WIN_FOLDER = String.raw`C:\\Users\\sample\\.terminalx\\attachments\\files\\k3f9qa`;

const SCENES = {
  // 01: every state, the same four dots.
  marks: String.raw`
import * as P from '/src/components/ui/StatusPinwheel.tsx';
import { Frame } from '/proof-shared.tsx';
const STATES = ${JSON.stringify(STATES)};
export function mount(root) {
  root.render(<Frame width={960}>
    <div data-proof-marks style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 16 }}>
      {STATES.map((state) => (
        <div key={state} data-proof-state={state} className="flex items-center gap-2 rounded-md px-3 py-2 text-sm hairline">
          <P.StatusPinwheel state={state} />
          <span>{state}</span>
        </div>
      ))}
    </div>
    <div data-proof-large style={{ marginTop: 24, display: 'flex', flexWrap: 'wrap', gap: 20, alignItems: 'center' }}>
      {STATES.map((state) => <P.StatusPinwheel key={state} state={state} decorative className="size-7" />)}
    </div>
  </Frame>);
}
`,
  // 02: the processing mark in its places, sized by place. Before ProcessingMark, those places drew a spinner.
  places: String.raw`
import * as P from '/src/components/ui/StatusPinwheel.tsx';
import * as I from '/src/icons/index.ts';
import { Button } from '/src/components/ui/button.tsx';
import { Frame } from '/proof-shared.tsx';
const Spinner = ({ px, className = '' }) => <I.Loader2 aria-hidden className={'animate-spin ' + className} style={px ? { width: px, height: px } : undefined} />;
const Mark = ({ size, tone = 'muted', className }) => P.ProcessingMark
  ? <P.ProcessingMark size={size} tone={tone} decorative className={className} />
  : <Spinner px={size === 'icon' ? undefined : size} className={className} />;
const Icon = I.Undo2 ?? I.RotateCw;
export function mount(root) {
  root.render(<Frame width={900}>
    <div className="flex flex-col gap-6 text-sm">
      <section className="flex items-center gap-3">
        <span data-proof-place="button" data-expect="icon"><Button size="sm" variant="secondary" disabled><Mark size="icon" tone="current" /> Undo</Button></span>
        <span data-proof-place="button-icon"><Button size="sm" variant="secondary"><Icon aria-hidden /> Undo</Button></span>
        <span data-proof-place="chip" data-expect="12" className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs text-muted-foreground hairline"><Mark size={12} /> Saving</span>
      </section>
      <p data-proof-place="inline" data-expect="14" className="inline-flex items-center gap-2 text-muted-foreground"><Mark size={14} tone="current" /> Reading history…</p>
      <div data-proof-place="panel" data-expect="20" className="flex h-36 w-72 flex-col items-center justify-center gap-2 rounded-xl text-xs text-muted-foreground hairline"><Mark size={20} /> Loading checks…</div>
      <div data-proof-place="page" data-expect="28" className="flex h-56 flex-col items-center justify-center gap-3 rounded-xl text-sm text-muted-foreground hairline"><Mark size={28} /> Loading the project…</div>
    </div>
  </Frame>);
}
`,
  // 02: the conversation while it loads.
  loading: String.raw`
import { Chat } from '/src/components/chat/Chat.tsx';
import { buildTranscript } from '/packages/portable/src/transcript.ts';
import { setPrefs } from '/src/lib/prefs.ts';
import { Frame } from '/proof-shared.tsx';
export function mount(root) {
  setPrefs({ transcriptLayout: 'chat', promptMap: false });
  root.render(<Frame><div style={{ height: 'calc(100vh - 48px)', display: 'flex' }}>
    <Chat cwd="/repo" sessionId="s" transcript={buildTranscript([], true)} stream={[]} live={false} progressing={false} answering={false} loading
      onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={<div className="h-12" />} onSendAgain={() => {}} onRetry={() => {}} />
  </div></Frame>);
}
`,
  // 04: a live chat with background tasks running and a long history, so "Latest" shows once scrolled up.
  chatmarks: String.raw`
import { Chat } from '/src/components/chat/Chat.tsx';
import { buildTranscript } from '/packages/portable/src/transcript.ts';
import { setPrefs } from '/src/lib/prefs.ts';
import { Frame, ev, NOW } from '/proof-shared.tsx';
export function mount(root) {
  setPrefs({ foldToolCalls: true, transcriptLayout: 'chat', promptMap: false, turnChanges: false });
  const events = [];
  for (let i = 0; i < 14; i++) {
    const t = i * 20;
    events.push(
      ev(t, { type: 'user_message', text: 'Step ' + (i + 1) + ': check the parser against the sample input and say what changed.', queued: false }),
      ev(t + 1, { type: 'turn_started' }),
      ev(t + 5, { type: 'assistant_text', text: 'Step ' + (i + 1) + ' is done. The parser reads the sample input the same way as before; nothing else changed in this pass, and the tests still pass.' }),
      ev(t + 6, { type: 'turn_completed', status: 'ok', durationMs: 5000 }),
    );
  }
  events.push(
    ev(300, { type: 'user_message', text: 'Start the dev server and the type checker, then keep going.', queued: false }),
    ev(301, { type: 'turn_started' }),
    ev(302, { type: 'background_tasks_changed', tasks: [{ id: 'b1', label: 'pnpm dev', kind: 'shell' }, { id: 'b2', label: 'tsc --watch', kind: 'shell' }] }),
  );
  const stream = [{ ref: { messageId: 'm1', index: 0 }, kind: 'text', text: 'Both are running. Reading the parser module next', partialJson: '', done: false, startedAt: NOW - 3000 }];
  root.render(<Frame><div style={{ height: 'calc(100vh - 48px)', display: 'flex' }}>
    <Chat cwd="/repo" sessionId="s" transcript={buildTranscript(events, true)} stream={stream} live progressing answering={false}
      onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={<div className="h-12" />} onSendAgain={() => {}} onRetry={() => {}} />
  </div></Frame>);
}
`,
  // 06, 09, 10: the real composer of a chat that has a conversation; busy shows the follow-up track. Like the session's
  // tab, it gets every available agent's models, so another agent's are offered too.
  composer: String.raw`
import React, { useState } from 'react';
import { Composer } from '/src/components/chat/Composer.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { buildUnifiedModelChoices } from '/src/lib/modelLoadouts.ts';
import { composerProps } from '/proof-shared.tsx';
const MODELS = ${JSON.stringify(MODELS)};
const HARNESSES = ${JSON.stringify(HARNESSES)};
export function mount(root, { variant = 'idle' }) {
  const busy = variant === 'busy';
  const tab = { id: 'tab-chat', harness: 'claude', model: 'claude-opus-5-5', effort: 'high', permissionMode: 'manual', status: busy ? 'in_progress' : 'idle', created: '', modified: '' };
  const unifiedModels = buildUnifiedModelChoices(MODELS, { availableHarnesses: HARNESSES.filter((h) => h.available).map((h) => h.id), currentHarness: tab.harness, currentModel: tab.model, currentModelLabel: 'Opus 5.5' });
  window.__proofPicked = [];
  function App() {
    const [draft, setDraft] = useState(busy ? 'Then run the unit tests for the parser.' : '');
    return <div className="flex h-dvh flex-col justify-end bg-background text-foreground">
      <Composer {...composerProps} tab={tab} busy={busy} hasConversation draft={draft} onDraftChange={setDraft} unifiedModels={unifiedModels}
        followUps="hold" onTurnTrackChange={() => {}} onSwitchModel={(req) => window.__proofPicked.push(req)} />
    </div>;
  }
  root.render(<TooltipProvider><App /></TooltipProvider>);
}
`,
  // 06: the shared picker where a new session starts (P8 "new"). A tree without it fails this module alone.
  pickernew: String.raw`
import React from 'react';
import { AgentModelMenu } from '/src/components/models/AgentModelMenu.tsx';
import { buildUnifiedModelChoices } from '/src/lib/modelLoadouts.ts';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '/src/components/ui/menu.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
const MODELS = ${JSON.stringify(MODELS)};
const HARNESSES = ${JSON.stringify(HARNESSES)};
const CHOICES = buildUnifiedModelChoices(MODELS, { currentHarness: 'claude', currentModel: 'claude-opus-5-5' });
const push = (kind) => (value) => { window.__proofPicked.push({ kind, value }); };
function Menu() {
  return <DropdownMenu open>
    <DropdownMenuTrigger className="rounded-full px-3 py-1 text-xs hairline">Opus 5.5 · High</DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="min-w-[15rem] max-w-[20rem]">
      <AgentModelMenu context="new" current={{ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: false }}
        agents={HARNESSES} models={MODELS.filter((m) => m.harness === 'claude')} allChoices={CHOICES}
        efforts={['low', 'medium', 'high', 'xhigh', 'max']} defaultEffort="high"
        onPickAgent={push('agent')} onPickModel={push('model')} onPickEffort={push('effort')} onSwitch={push('switch')} />
    </DropdownMenuContent>
  </DropdownMenu>;
}
export function mount(root) {
  window.__proofPicked = [];
  root.render(<TooltipProvider><div className="h-dvh bg-background p-10 text-foreground"><Menu /></div></TooltipProvider>);
}
`,
  // 08: Settings › General, where the Writing group is. The tab is long, so it scrolls in a box of the window's height.
  writing: String.raw`
import { GeneralTab } from '/src/components/settings/SettingsSections.tsx';
import { Frame } from '/proof-shared.tsx';
export function mount(root) {
  root.render(<div data-proof-scroll style={{ height: '100vh', overflowY: 'auto' }}><Frame width={760}><GeneralTab /></Frame></div>);
}
`,
  // 08: the AI Editor with a draft that has two typos. It checks only when asked; the check answers after a moment,
  // or, once window.__proofHold is set, when window.__proofRelease() is called.
  aieditor: String.raw`
import React, { useEffect, useState } from 'react';
import * as E from '/src/components/chat/ComposerAiEditor.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
const DRAFT = 'Teh build fails becuase the cache is stale.';
const backend = {
  run: (edit, text) => new Promise((resolve) => {
    const answer = () => resolve(text.replace('Teh', 'The').replace('becuase', 'because'));
    if (window.__proofHold) window.__proofRelease = answer;
    else setTimeout(answer, 400);
  }),
  cancel: () => {},
  modelLabel: 'Claude Haiku',
  providerName: 'Anthropic (via Claude Code)',
};
function App() {
  const [open, setOpen] = useState(false);
  useEffect(() => { const t = setTimeout(() => setOpen(true), 50); return () => clearTimeout(t); }, []);
  return <div className="flex h-dvh items-end justify-center bg-background pb-24 text-foreground">
    <div className="flex items-center gap-2 rounded-2xl px-4 py-3 text-sm hairline" style={{ width: 640 }}>
      <span className="min-w-0 flex-1 truncate">{DRAFT}</span>
      <E.ComposerAiEditor draft={DRAFT} backend={backend} disabled={false} reason={null} open={open} onOpenChange={setOpen}
        onApply={(text) => { window.__proofApplied = text; }} onApplyAndSend={() => {}} canSend />
    </div>
  </div>;
}
export function mount(root) {
  root.render(<TooltipProvider><App /></TooltipProvider>);
}
`,
  // 10: the bottom-right deck over a short window with the real composer at the bottom.
  toasts: String.raw`
import React, { useState } from 'react';
import { Composer } from '/src/components/chat/Composer.tsx';
import { NoticeColumn } from '/src/components/ui/NoticeColumn.tsx';
import { Toasts } from '/src/components/ui/Toasts.tsx';
import { showError } from '/src/lib/errorToasts.ts';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { composerProps } from '/proof-shared.tsx';
const tab = { id: 'tab-chat', harness: 'claude', model: 'claude-opus-5-5', effort: 'high', permissionMode: 'manual', status: 'idle', created: '', modified: '' };
function App() {
  const [draft, setDraft] = useState('');
  return <div className="flex h-dvh flex-col bg-background text-foreground">
    <div className="min-h-0 flex-1" />
    <Composer {...composerProps} tab={tab} busy={false} hasConversation draft={draft} onDraftChange={setDraft} />
    <NoticeColumn><Toasts /></NoticeColumn>
  </div>;
}
export function mount(root) {
  window.__proofShowError = () => {
    showError("Couldn't push the branch", 'The remote rejected the push: the branch moved on since it was fetched.', { key: 'proof-push' });
    showError("Couldn't refresh checks", 'GitHub did not answer in time.', { key: 'proof-checks', tone: 'warning' });
  };
  root.render(<TooltipProvider><App /></TooltipProvider>);
}
`,
  // 11: a sent message's files from a Windows path, the image served from a mocked asset URL.
  files: String.raw`
import { MessageFiles } from '/src/components/chat/MessageFiles.tsx';
import { ImageViewerHost } from '/src/components/ui/ImageViewer.tsx';
import { Frame } from '/proof-shared.tsx';
const FOLDER = '${WIN_FOLDER}';
export function mount(root) {
  const files = [
    { name: 'shot.png', path: FOLDER + '\\shot.png', size: 2048 },
    { name: 'notes.md', path: FOLDER + '\\notes.md', size: 24 },
  ];
  root.render(<Frame width={720}>
    <div className="rounded-2xl p-4 hairline">
      <MessageFiles files={files} sessionId="s" sentAt="2026-12-01T09:58:00.000Z" cwd={'C:\\Users\\sample\\code\\app'} open />
      <p className="text-sm">Here is the failing screen and my notes.</p>
    </div>
    <ImageViewerHost />
  </Frame>);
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
  await scene.mount(root, options);
  return true;
};
window.__proofReady = true;
`;

/** The image a sent file's asset URL answers with: a drawn screenshot, the same every run. */
const ASSET_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200"><rect width="320" height="200" fill="#1f2937"/><rect x="16" y="16" width="288" height="28" rx="6" fill="#374151"/><rect x="16" y="60" width="180" height="12" rx="4" fill="#60a5fa"/><rect x="16" y="84" width="240" height="12" rx="4" fill="#9ca3af"/><rect x="16" y="108" width="210" height="12" rx="4" fill="#9ca3af"/><circle cx="270" cy="150" r="24" fill="#f87171"/></svg>`;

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
      server.middlewares.use("/proof-asset", (_req, res) => {
        res.setHeader("content-type", "image/svg+xml");
        res.end(ASSET_SVG);
      });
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

/**
 * A page with one component scene mounted, in `theme`. `prefs` are saved before the app reads them, `stub` runs after
 * the Tauri bridge stub (to add answers), `reducedMotion` is the system's Reduce motion.
 */
async function mountScene(browser, name, theme, { viewport = { width: 1280, height: 900 }, options = {}, prefs = {}, stub = "", reducedMotion } = {}) {
  const server = await componentServer();
  const page = await browser.newPage({ viewport, colorScheme: theme, ...(reducedMotion ? { reducedMotion } : {}) });
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 0 };\n${stubSource}\n${stub}`);
  await page.addInitScript(([mode, saved]) => {
    localStorage.setItem("raccoon.mode", mode);
    localStorage.setItem("raccoon.prefs", JSON.stringify({ animations: true, ...saved }));
  }, [theme, prefs]);
  // A cold Vite optimises dependencies on the first load.
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/proof`, { timeout: 240_000, waitUntil: "commit" });
  await page.waitForFunction(() => window.__proofReady === true, null, { timeout: 240_000 });
  page.errors = errors;
  await page.evaluate(([scene, opts]) => window.mountScene(scene, opts), [name, options]);
  return page;
}

/** Stub answers a component scene's composer reads: the models of two agents. */
const MODEL_STUB = `window.__PW_STUB__.answers.list_models = ${JSON.stringify(MODELS)};\nwindow.__PW_STUB__.answers.list_harnesses = ${JSON.stringify(HARNESSES)};`;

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
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.errors = errors;
  return page;
}

/**
 * One local project with rows in the states this PR draws: working, a background task running (P10), unread (M3),
 * and a merged workspace the clean-up keeps (N7).
 */
function sidebarSetup() {
  const { answers } = window.__PW_STUB__;
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, lastAgent: "claude", sidebarWidth: 268, branchSessions: "sidebar" }));
  const now = Date.now();
  const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const entry = (id, title, minutes, status, extra = {}) => ({
    id, projectPath: "/repos/sample", cwd: `/repos/sample/.raccoon/worktrees/${id}`, branch: `raccoon/${id}`, worktreeName: id, title, worktreeRemoved: false,
    created: at(minutes), modified: at(minutes), lastMessageAt: at(minutes), hasMessages: true, archived: false, pinned: false, activeTab: `${id}-tab`,
    tabs: [{ id: `${id}-tab`, title, harness: "claude", model: "", permissionMode: "default", status, created: at(minutes), modified: at(minutes), lastMessageAt: at(minutes), usage: null, markedUnread: !!extra.unread }],
  });
  answers.list_sessions = [
    entry("busy", "Fix duplicate permission cards", 1, "in_progress"),
    entry("bg", "Keep the dev server running", 2, "idle"),
    entry("unread", "Review the sidebar plan", 3, "idle", { unread: true }),
    entry("kept", "Write the release notes", 4, "idle"),
  ];
  const activity = { bg: "background" };
  answers.list_projects = { projects: [{ path: "/repos/sample", name: "sample", kind: "git" }], lastSelected: null };
  answers.list_workspaces = () => answers.list_sessions.map((s) => ({ path: s.cwd, name: s.worktreeName, branch: s.branch, placeholder: false, head: null, isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0, state: s.id === "kept" ? "merged" : "clean" }));
  answers.session_row_statuses = ({ ids }) => Object.fromEntries(ids.map((id) => {
    const session = answers.list_sessions.find((s) => s.id === id);
    return [id, { tabs: [{ status: session?.tabs[0].status ?? "idle", activity: activity[id] ?? null }], branch: session?.branch, work: "none", started: true }];
  }));
  answers.tab_status = ({ sessionId }) => answers.list_sessions.find((s) => s.id === sessionId)?.tabs[0].status;
  // The merged workspace the clean-up keeps: the clean-up line under the projects counts it, with its marker.
  const kept = answers.list_sessions.find((s) => s.id === "kept");
  answers.merged_cleanup_settings = { enabled: true, projects: {}, deleteConversations: false, graceMinutes: 10 };
  answers.merged_cleanup_sweep = { unreadable: [], statuses: [{ projectPath: "/repos/sample", path: kept.cwd, name: "kept", branch: kept.branch, pr: { number: 62, title: "Write the release notes", url: "https://example.test/acme/app/pull/62", head: "a".repeat(40) }, phase: "kept", reason: "2 uncommitted files", detail: null, due: null, fresh: false, sessions: [], record: null }] };
  Object.assign(answers, { session_summaries: [], load_tab_events: [], tab_queued_messages: [], pty_shells: [], pty_busy: [], pane_agents: [], local_sections: { revision: 0, sections: [] }, start_tab: null });
}

/**
 * One local session with a conversation. `running`: its tab is mid-turn. `tabs`: a second tab, working. `panelOpen`:
 * the side panel is open. `models`: two agents' models, and Favourites with one of each.
 */
function sessionSetup({ running = false, tabs = false, panelOpen = false, models = null, harnesses = null, favourites = null } = {}) {
  const { answers } = window.__PW_STUB__;
  localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarOpen: true, panelOpen, tabStrip: true, lastAgent: "claude", ...(favourites ? { favourites, favouritesMigrated: true } : {}) }));
  const at = "2026-12-01T09:00:00Z";
  const ts = (s) => new Date(Date.parse(at) + s * 1000).toISOString();
  const first = { id: "first", title: "Project scripts", harness: "claude", model: "claude-opus-5-5", effort: "high", permissionMode: "default", status: running ? "in_progress" : "idle", created: at, modified: at };
  const second = { id: "second", title: "Type check", harness: "claude", model: "claude-opus-5-5", effort: "high", permissionMode: "default", status: "in_progress", created: at, modified: at };
  const list = tabs ? [first, second] : [first];
  let seq = 0;
  const event = (tabId, s, payload) => ({ id: `${tabId}-e${++seq}`, seq, sessionId: "open-session", tabId, harness: "claude", ts: ts(s), messageTs: ts(s), payload });
  const history = (tabId) => [
    event(tabId, 0, { type: "user_message", text: "Where are the project scripts documented?", queued: false }),
    event(tabId, 1, { type: "turn_started" }),
    event(tabId, 4, { type: "assistant_text", text: "They are described in docs/scripts.md: setup runs once per worktree, run starts the dev server." }),
    event(tabId, 5, { type: "turn_completed", status: "ok", durationMs: 4000 }),
    ...(running ? [
      event(tabId, 10, { type: "user_message", text: "Now add a check for the run script.", queued: false }),
      event(tabId, 11, { type: "turn_started" }),
    ] : []),
  ];
  Object.assign(answers, {
    list_projects: { projects: [{ path: "/repos/sample", name: "sample", kind: "git" }], lastSelected: "/repos/sample" },
    list_sessions: [{ id: "open-session", projectPath: "/repos/sample", cwd: "/repos/sample", title: "Project scripts", created: at, modified: at, archived: false, pinned: false, worktreeRemoved: false, branch: "raccoon/project-scripts", tabs: list, activeTab: "first" }],
    list_workspaces: [{ path: "/repos/sample", name: "sample", branch: "raccoon/project-scripts", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }],
    load_tab_events: ({ tabId } = {}) => history(tabId ?? "first"),
    tab_status: ({ tabId } = {}) => list.find((t) => t.id === tabId)?.status ?? first.status,
    session_row_statuses: ({ ids }) => Object.fromEntries(ids.map((id) => [id, { tabs: list.map((t) => ({ status: t.status, activity: null })), branch: "raccoon/project-scripts", work: "none", started: true }])),
    tab_pane: null, pty_shells: [], pty_detach_all: null, browser_pages: [], set_active_tab: null, tab_queued_messages: [],
    work_status: { isRepo: true, dirty: false, branch: "raccoon/project-scripts", defaultBranch: "main", head: "abc" },
    working_changes: ["abc", []],
    head_tree: null,
  });
  if (models) answers.list_models = models;
  if (harnesses) answers.list_harnesses = harnesses;
}

const setupScript = (fn, args) => `(${fn})(${JSON.stringify(args ?? {})});`;
const SESSION_FIXTURE = { cloud: false, localProjects: 1 };
const CHAT_TITLE = "Project scripts";
/** A desktop that is not a Mac: the app draws its own window controls (decorations off), in the main window. */
const WINDOWS = `window.__TERMINALX_PLATFORM__ = "windows";`;

/** Facts about every status mark under `selector`: the same four dots, nothing that turns, how the dots move. */
const markFacts = (page, selector) => page.evaluate((selector) => [...document.querySelectorAll(selector)].map((svg) => {
  const r = svg.getBoundingClientRect();
  const dots = [...svg.querySelectorAll(".status-pinwheel-dot")];
  const turning = [svg, ...svg.querySelectorAll("g")].some((el) => getComputedStyle(el).animationName !== "none" || el.getAnimations().length > 0);
  const props = new Set();
  let waving = false;
  for (const dot of dots) for (const animation of dot.getAnimations()) {
    for (const frame of animation.effect?.getKeyframes?.() ?? []) for (const key of Object.keys(frame)) if (!["offset", "computedOffset", "easing", "composite"].includes(key)) props.add(key);
    if (animation.playState === "running" && animation.effect?.getComputedTiming().iterations === Infinity) waving = true;
  }
  return {
    state: svg.getAttribute("data-status-pinwheel"),
    w: Math.round(r.width * 10) / 10,
    h: Math.round(r.height * 10) / 10,
    dots: dots.length,
    rotor: !!svg.querySelector(".status-pinwheel-rotor"),
    turning,
    props: [...props],
    waving,
    motion: svg.getAttribute("data-motion"),
  };
}), selector);

// ---------------------------------------------------------------------------------------------------------------
// The scenes.

const browser = await launch();
try {
  // 01 (U1): one mark in every state: four dots in the same box, nothing turns, live states wave the dots' opacity,
  // settled states hold still; with Reduce motion every state is a still frame.
  await scene("01", "status-mark-states", async (theme) => {
    const page = await mountScene(browser, "marks", theme, { viewport: { width: 1040, height: 420 } });
    try {
      await need(page.locator("[data-proof-marks] [data-status-pinwheel]"), "status marks");
      await page.waitForTimeout(1500); // the settled states' one-off arrival has ended
      await shot(page, "01", "status-mark-states", theme);
      const facts = await markFacts(page, "[data-proof-marks] [data-status-pinwheel]");
      const byState = Object.fromEntries(facts.map((f) => [f.state, f]));
      for (const state of STATES) {
        const f = byState[state];
        if (!check(!!f, `a mark for ${state}`)) continue;
        check(f.dots === 4, `${state}: four dots (${f.dots})`);
        check(!f.rotor && !f.turning, `${state}: nothing turns (rotor ${f.rotor}, animated group ${f.turning})`);
        check(f.w === facts[0].w && f.h === facts[0].h && f.w === f.h, `${state}: same square box as the others (${f.w}x${f.h})`);
        if (LIVE.includes(state)) {
          check(f.waving, `${state}: the dots wave`);
          check(f.props.includes("opacity") && !f.props.includes("transform"), `${state}: the wave is opacity only (${f.props.join(",")})`);
        } else {
          check(!f.waving, `${state}: holds still`);
        }
      }
      check(!(await page.locator(".animate-spin").count()), "no spinning class");
      noErrors(page);
    } finally { await page.close(); }

    const still = await mountScene(browser, "marks", theme, { viewport: { width: 1040, height: 420 }, reducedMotion: "reduce" });
    try {
      await need(still.locator("[data-proof-marks] [data-status-pinwheel]"), "status marks (reduced motion)");
      await still.waitForTimeout(400);
      await shot(still, "01", "status-mark-states-reduced-motion", theme);
      const facts = await markFacts(still, "[data-status-pinwheel]");
      check(facts.length >= STATES.length, `every state drawn (${facts.length})`);
      check(facts.every((f) => f.motion === "still"), `every mark says still: ${facts.filter((f) => f.motion !== "still").map((f) => f.state).join(",")}`);
      check(facts.every((f) => !f.waving && !f.turning), `nothing moves: ${facts.filter((f) => f.waving || f.turning).map((f) => f.state).join(",")}`);
      check(facts.every((f) => f.dots === 4), "still frame keeps the four dots");
    } finally { await still.close(); }
  });

  // 02 (U1): the processing mark in its places: a busy button keeps its icon's box, chip 12, inline 14, panel 20,
  // page 28; the conversation while it loads shows the mark, not a spinner.
  await scene("02", "processing-places", async (theme) => {
    const page = await mountScene(browser, "places", theme, { viewport: { width: 960, height: 760 } });
    try {
      await need(page.locator("[data-proof-place]"), "places");
      await page.waitForTimeout(300);
      await shot(page, "02", "processing-places", theme);
      const sizes = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-proof-place]")].map((place) => {
        const mark = place.querySelector("svg");
        const r = mark?.getBoundingClientRect();
        return [place.getAttribute("data-proof-place"), { expect: place.getAttribute("data-expect"), w: r ? Math.round(r.width * 10) / 10 : null, h: r ? Math.round(r.height * 10) / 10 : null, pinwheel: !!place.querySelector("[data-status-pinwheel]"), spin: !!place.querySelector(".animate-spin") }];
      })));
      for (const [place, f] of Object.entries(sizes)) {
        if (place === "button-icon") continue;
        check(f.pinwheel && !f.spin, `${place}: the status mark, not a spinner`);
        const want = f.expect === "icon" ? sizes["button-icon"].w : Number(f.expect);
        check(f.w === want && f.h === want, `${place}: ${want}px (${f.w}x${f.h})`);
      }
      noErrors(page);
    } finally { await page.close(); }

    const loading = await mountScene(browser, "loading", theme, { viewport: { width: 1000, height: 560 } });
    try {
      const status = loading.getByRole("status").filter({ hasText: "Loading the conversation" });
      await need(status, "conversation loading");
      await shot(loading, "02", "conversation-loading", theme);
      check(await status.locator("[data-status-pinwheel]").count() === 1, "the loading conversation shows the mark");
      check(await status.locator(".animate-spin").count() === 0, "no spinner while the conversation loads");
    } finally { await loading.close(); }
  });

  // 03 (U1, P10, M3, N7): sidebar rows: running and background-task rows show the working mark; an unread row is
  // bold with no dot; the clean-up marker is neutral, not a warning.
  await scene("03", "sidebar-rows", async (theme) => {
    const page = await openApp(browser, theme, { width: 1280, height: 800 }, SESSION_FIXTURE, setupScript(sidebarSetup));
    try {
      const list = page.getByTestId("conversation-list");
      await need(list.locator('[data-row-sessions~="busy"]'), "working row");
      await page.mouse.move(1200, 780);
      await page.waitForTimeout(600);
      const rail = await page.locator('[data-testid="sidebar-rail"]').boundingBox();
      const clip = rail ? { clip: { x: rail.x, y: rail.y, width: rail.width, height: Math.min(rail.height, 460) } } : {};
      await shot(page, "03", "sidebar-rows", theme, clip);
      // The clean-up line comes once the sweep answers; its absence fails below.
      await page.getByTestId("sidebar-cleanup-line").waitFor({ timeout: 8_000 }).catch(() => {});
      const facts = await page.evaluate(() => {
        const row = (id) => document.querySelector(`[data-testid="conversation-list"] [data-row-sessions~="${id}"]`);
        // A token as a background colour, in the same form as the dot's computed background.
        const token = (name) => { const p = document.createElement("span"); p.style.backgroundColor = `var(${name})`; document.body.append(p); const c = getComputedStyle(p).backgroundColor; p.remove(); return c; };
        const fact = (id) => {
          const node = row(id);
          if (!node) return null;
          const title = node.querySelector("[data-row-title]");
          const dots = [...node.querySelectorAll("*")].filter((el) => !el.closest("svg") && /rounded-full/.test(el.className?.baseVal ?? el.className ?? "")).filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.width <= 8 && r.height <= 8;
          });
          return {
            working: node.querySelectorAll('[data-status-pinwheel="working"]').length,
            spin: node.querySelectorAll(".animate-spin").length,
            unread: title?.getAttribute("data-unread") ?? null,
            weight: title ? Number(getComputedStyle(title).fontWeight) : null,
            dots: dots.length,
          };
        };
        // The clean-up line under the projects: its dot is the marker (N7).
        const line = document.querySelector('[data-testid="sidebar-cleanup-line"]');
        const dot = line?.querySelector(".rounded-full");
        const cleanup = line ? { text: line.textContent.trim(), dot: dot ? getComputedStyle(dot).backgroundColor : null } : null;
        return { busy: fact("busy"), bg: fact("bg"), unread: fact("unread"), cleanup, warning: token("--color-warning"), destructive: token("--color-destructive") };
      });
      check(facts.busy?.working >= 1 && facts.busy.spin === 0, `running row shows the working mark: ${JSON.stringify(facts.busy)}`);
      check(facts.bg?.working >= 1, `background-task row shows the working mark (P10): ${JSON.stringify(facts.bg)}`);
      check(facts.unread?.unread === "true" && facts.unread.weight >= 600, `unread title is bold (M3): ${JSON.stringify(facts.unread)}`);
      check(facts.unread?.dots === 0, `unread row has no dot (M3): ${facts.unread?.dots}`);
      const marker = page.getByTestId("sidebar-cleanup-line");
      if (await need(marker, "clean-up marker", 8_000)) {
        check(facts.cleanup?.text === "Clean up 1 merged workspace", `clean-up line counts the kept workspace: ${JSON.stringify(facts.cleanup)}`);
        check(!!facts.cleanup?.dot && facts.cleanup.dot !== facts.warning && facts.cleanup.dot !== facts.destructive, `clean-up marker is neutral (N7): ${JSON.stringify(facts.cleanup)} vs warning ${facts.warning}`);
        await marker.hover();
        await page.waitForTimeout(500);
        await shot(page, "03", "sidebar-cleanup-marker-hover", theme, { clip: await around(page, marker, 120) });
      }
      // Hover and keyboard focus on the working row.
      const busy = page.locator('[data-row-sessions~="busy"] [data-row-trigger]').first();
      await busy.hover();
      await page.waitForTimeout(250);
      await shot(page, "03", "sidebar-row-hover", theme, clip);
      await page.mouse.move(1200, 780);
      await page.keyboard.press("Shift");
      await busy.focus();
      await shot(page, "03", "sidebar-row-focus", theme, clip);
      noErrors(page);
    } finally { await page.close(); }
  });

  // 04 (M2, N1): active session's working mark (sidebar or header), the chat's "N tasks running" and the "Latest" button use the mark.
  await scene("04", "tab-strip-chat-marks", async (theme) => {
    const app = await openApp(browser, theme, { width: 1280, height: 800 }, SESSION_FIXTURE, setupScript(sessionSetup, { tabs: true, running: true }));
    try {
      await openConversation(app, CHAT_TITLE);
      const strip = app.getByTestId("workspace-tab-strip");
      const workingRoot = (await strip.count()) > 0 ? strip : app.locator('[data-row-sessions~="open-session"]').first();
      if (await need(workingRoot, "active session working mark container", 10_000)) {
        await app.waitForTimeout(500);
        await shot(app, "04", "tab-strip", theme, { clip: await around(app, workingRoot, 16) });
        check(await workingRoot.locator('[data-status-pinwheel="working"]').count() >= 1, "a working session shows the working mark");
        check(await workingRoot.locator(".animate-spin").count() === 0, "no spinner in the working indicator");
      }
      noErrors(app);
    } finally { await app.close(); }

    const page = await mountScene(browser, "chatmarks", theme, { viewport: { width: 1100, height: 760 } });
    try {
      const chat = page.locator("[data-chat-scroller]");
      await need(chat, "chat");
      const tasks = page.getByTestId("chat-background-tasks-toggle");
      if (await need(tasks, "tasks running", 10_000)) {
        await tasks.scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        await shot(page, "04", "tasks-running", theme);
        check(/2 tasks running/.test(await tasks.innerText()), "says 2 tasks running");
        check(await tasks.locator('[data-status-pinwheel="working"]').count() === 1, "tasks running shows the working mark");
        await tasks.hover();
        await shot(page, "04", "tasks-running-hover", theme, { clip: await around(page, tasks, 60) });
        await page.keyboard.press("Shift");
        await tasks.focus();
        await shot(page, "04", "tasks-running-focus", theme, { clip: await around(page, tasks, 60) });
      }
      const box = await chat.boundingBox();
      if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -1500);
      // Its accessible name says what is waiting below: "Jump to latest (streaming response)".
      const latest = page.getByRole("button", { name: /^Jump to latest/ });
      if (await need(latest, "Latest button", 8_000)) {
        await page.waitForTimeout(300);
        await shot(page, "04", "latest", theme);
        check((await latest.innerText()).includes("Latest"), "the button reads Latest");
        check(await latest.getAttribute("data-latest-state") === "streaming" && /streaming response/.test(await latest.getAttribute("aria-label") ?? ""), "Latest says the reply is streaming");
        check(await latest.locator("[data-status-pinwheel]").count() === 1, "Latest shows the mark while the reply streams");
        check(await latest.locator(".animate-spin, .animate-pulse").count() === 0, "no spinning or pulsing dot on Latest");
        await latest.hover();
        await shot(page, "04", "latest-hover", theme, { clip: await around(page, latest, 40) });
      }
      noErrors(page);
    } finally { await page.close(); }
  });

  // 05 (W1): Windows controls stay visible in a running session, with the side panel open and closed.
  await scene("05", "window-controls-running", async (theme) => {
    for (const panelOpen of [true, false]) {
      const label = panelOpen ? "panel-open" : "panel-closed";
      const extra = `${WINDOWS}\n${setupScript(sessionSetup, { running: true, panelOpen })}`;
      const page = await openApp(browser, theme, { width: 1440, height: 900 }, SESSION_FIXTURE, extra);
      try {
        await openConversation(page, CHAT_TITLE);
        await page.waitForTimeout(600);
        await page.mouse.move(700, 500);
        await shot(page, "05", `window-controls-${label}`, theme);
        const controls = page.locator('[data-testid="window-controls"][data-corner]');
        if (!(await need(controls, `window controls (${label})`, 10_000))) continue;
        const clip = await around(page, controls, 48);
        await shot(page, "05", `window-controls-${label}-detail`, theme, { clip });
        const facts = await controls.evaluate((node) => [...node.querySelectorAll("button")].map((b) => {
          const r = b.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return { name: b.getAttribute("aria-label"), w: r.width, inView: r.left >= 0 && r.right <= innerWidth + 0.5 && r.top >= 0, hit: !!hit && b.contains(hit) };
        }));
        check(facts.length === 3, `three buttons: ${JSON.stringify(facts)}`);
        check(facts.every((b) => b.w > 0 && b.inView && b.hit), `each button visible and on top (${label}): ${JSON.stringify(facts)}`);
        const close = controls.getByRole("button", { name: "Close" });
        await close.hover();
        await page.waitForTimeout(200);
        await shot(page, "05", `window-controls-${label}-close-hover`, theme, { clip });
        await page.mouse.move(700, 500);
        await page.keyboard.press("Shift");
        await close.focus();
        await shot(page, "05", `window-controls-${label}-close-focus`, theme, { clip });
        noErrors(page);
      } finally { await page.close(); }
    }
  });

  // 06 (P7, P8): one picker: Favourites (official logos, no text chips), search, then Agent, Model, Effort; F stars the
  // focused row; another agent's rows in a running chat say they open elsewhere; a new session's picker just selects.
  await scene("06", "picker", async (theme) => {
    const page = await mountScene(browser, "composer", theme, { viewport: { width: 1280, height: 860 }, prefs: FAVOURITE_PREFS, stub: MODEL_STUB });
    try {
      const trigger = page.getByTestId("model-picker");
      await need(trigger, "model picker");
      await page.waitForTimeout(300);
      await trigger.click();
      await page.waitForTimeout(400);
      await shot(page, "06", "picker-running", theme);
      const favourites = page.getByTestId("model-picker-favourites");
      if (await need(favourites, "Favourites section", 8_000)) {
        check(await page.getByRole("menu").count() === 1, "one picker menu");
        check(await favourites.getByText("Favourites", { exact: true }).count() === 1, "one Favourites heading");
        check(await page.getByText(/Favorites/).count() === 0, "no second spelling");
        const rows = favourites.locator("[data-favourite-row]");
        check(await rows.count() === 2, `two favourites (${await rows.count()})`);
        for (const [i, provider] of [[0, "claude"], [1, "codex"]]) {
          const row = page.getByTestId(`favourite-menu-slot-${i}`);
          check(await row.locator(`[data-agent-id="${provider}"][data-agent-icon="brand"]`).count() === 1, `favourite ${i}: ${provider}'s own logo`);
          check(!/Claude Code|Codex|Anthropic|OpenAI/.test(await row.innerText()), `favourite ${i}: no provider text chip`);
        }
        check(await page.getByTestId("favourite-menu-slot-0").locator("[data-opens-new-tab]").count() === 0, "the running agent's favourite stays in this tab");
        check(await page.getByTestId("favourite-menu-slot-1").locator("[data-opens-new-tab]").count() === 1, "another agent's favourite says it opens elsewhere");
        check(await page.getByTestId("model-picker-search").count() === 1, "one search box");
        check(await page.getByTestId("model-picker-account").count() === 0, "no Account row in a running chat");
        for (const part of ["agent", "model", "effort"]) check(await page.getByTestId(`model-picker-${part}`).count() === 1, `${part} row`);
        const order = await page.locator("[data-picker-section]").evaluateAll((els) => els.map((el) => el.getAttribute("data-picker-section")));
        check(["search", "favourites", "agent", "model", "effort"].every((s, i, all) => order.indexOf(s) !== -1 && (i === 0 || order.indexOf(all[i - 1]) < order.indexOf(s))), `search, Favourites, Agent, Model, Effort in order: ${JSON.stringify(order)}`);
        check(/High/.test(await page.getByTestId("model-picker-effort").innerText()), "the Effort row shows the tab's effort");
        await page.getByTestId("favourite-menu-slot-1").hover();
        await page.waitForTimeout(200);
        await shot(page, "06", "picker-running-favourite-hover", theme);

        // Search across agents: another agent's model is found, and says it opens elsewhere.
        await page.getByTestId("model-picker-search").fill("gpt");
        await page.waitForTimeout(250);
        const found = page.getByTestId("unified-model-codex-gpt-5.4");
        await need(found, "GPT-5.4 in the search results", 5_000);
        check(await found.locator("[data-opens-new-tab]").count() === 1, "a found model of another agent says it opens elsewhere");
        await shot(page, "06", "picker-running-search", theme);
        await page.getByTestId("model-picker-search").fill("");
        await page.waitForTimeout(200);

        await page.getByTestId("model-picker-agent").hover();
        await page.keyboard.press("ArrowRight");
        await page.waitForTimeout(300);
        await shot(page, "06", "picker-running-agent", theme);
        const codexAgent = page.getByTestId("model-picker-agent-codex");
        check(await codexAgent.count() === 1 && await codexAgent.locator("[data-opens-new-tab]").count() === 1, "running chat: Codex in the Agent list opens elsewhere");
        await page.keyboard.press("ArrowDown");
        await page.waitForTimeout(150);
        await shot(page, "06", "picker-running-agent-focus", theme);
        await page.keyboard.press("ArrowLeft");
        await page.waitForTimeout(150);

        // F stars the focused row, and again unstars it.
        await optional("F stars the focused row", async () => {
          await page.getByTestId("model-picker-model").hover();
          await page.keyboard.press("ArrowRight");
          await page.waitForTimeout(300);
          const sonnet = page.getByRole("menuitemradio", { name: /Sonnet 5\.5/ });
          await sonnet.focus();
          await page.waitForTimeout(100);
          const star = page.getByTestId("favorite-toggle-claude-claude-sonnet-5-5");
          check(await star.getAttribute("aria-pressed") === "false", "Sonnet 5.5 starts unstarred");
          await page.keyboard.press("f");
          await page.waitForTimeout(200);
          check(await star.getAttribute("aria-pressed") === "true", "F starred the focused row");
          check(await favourites.locator("[data-favourite-row]").count() === 3, "it joins Favourites");
          check(await page.evaluate(() => document.activeElement?.textContent?.includes("Sonnet 5.5")), "focus stays on the row");
          await shot(page, "06", "picker-running-f-starred", theme);
          await page.keyboard.press("f");
          await page.waitForTimeout(200);
          check(await star.getAttribute("aria-pressed") === "false" && await favourites.locator("[data-favourite-row]").count() === 2, "F again unstars it");
        });
      }
      noErrors(page);
    } finally { await page.close(); }

    await optional("new-session picker", async () => {
      const fresh = await mountScene(browser, "pickernew", theme, { viewport: { width: 1000, height: 760 }, prefs: FAVOURITE_PREFS });
      try {
        const favourites = fresh.getByTestId("model-picker-favourites");
        await need(favourites, "Favourites section (new session)");
        await fresh.waitForTimeout(300);
        await shot(fresh, "06", "picker-new", theme);
        check(await fresh.locator("[data-opens-new-tab]").count() === 0, "a new session just changes the selection: nothing opens elsewhere");
        check(await fresh.getByTestId("favourite-menu-slot-1").locator('[data-agent-id="codex"][data-agent-icon="brand"]').count() === 1, "Codex favourite with its logo");
        check(await fresh.getByTestId("model-picker-search").count() === 1, "search in the new-session picker");
        for (const part of ["agent", "model", "effort"]) check(await fresh.getByTestId(`model-picker-${part}`).count() === 1, `new session: ${part} row`);
        await fresh.keyboard.press("Shift");
        await fresh.getByTestId("model-picker-favorite-claude-claude-opus-5-5").focus();
        await shot(fresh, "06", "picker-new-favourite-focus", theme);
        await fresh.getByTestId("model-picker-favorite-codex-gpt-5.4").click();
        const picked = await fresh.evaluate(() => window.__proofPicked);
        check(picked.length === 1 && picked[0].kind === "switch" && picked[0].value.provider === "codex" && picked[0].value.model === "gpt-5.4", `picking the Codex favourite selects it: ${JSON.stringify(picked)}`);
        noErrors(fresh);
      } finally { await fresh.close(); }
    });
  });

  // 07 (P6): another agent's model in a chat with history asks first: continue this chat there, a new empty tab of
  // that agent, or Cancel, which changes nothing.
  await scene("07", "other-agent-choice", async (theme) => {
    const extra = setupScript(sessionSetup, { running: false, models: MODELS, harnesses: HARNESSES, favourites: FAVOURITES });
    const page = await openApp(browser, theme, { width: 1440, height: 900 }, SESSION_FIXTURE, extra);
    try {
      await openConversation(page, CHAT_TITLE);
      const trigger = page.getByTestId("model-picker");
      if (!(await need(trigger, "model picker"))) { await shot(page, "07", "other-agent-choice", theme); return; }
      const before = (await trigger.innerText()).trim();
      await trigger.click();
      const codexRow = page.getByTestId("model-picker-favorite-codex-gpt-5.4");
      if (await need(codexRow, "Codex favourite", 6_000)) await codexRow.click();
      const dialog = page.getByTestId("cross-agent-switch-dialog");
      await need(dialog, "the choice dialog", 8_000);
      await page.waitForTimeout(300);
      await shot(page, "07", "other-agent-choice", theme);
      if (await dialog.count()) {
        check(await page.getByRole("dialog").count() === 1, "the choice is a dialog");
        const names = (await dialog.getByRole("button").allInnerTexts()).map((t) => t.trim());
        check(names.some((n) => /^Continue this chat in Codex · GPT-5\.4$/.test(n)), `Continue offered: ${JSON.stringify(names)}`);
        check(names.some((n) => /^New empty Codex (chat|tab)$/.test(n)), `New empty chat/tab offered: ${JSON.stringify(names)}`);
        check(names.includes("Cancel"), `Cancel offered: ${JSON.stringify(names)}`);
        const text = await dialog.innerText();
        check(/Switch to Codex · GPT-5\.4\?/.test(text), `the title names the agent and model: ${text.replace(/\s+/g, " ")}`);
        check(/This (chat|tab) runs Claude Code\./.test(text), `it says what this chat/tab runs: ${text.replace(/\s+/g, " ")}`);
        check(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")) === "cross-agent-continue", "focus starts on Continue");
        const cont = dialog.getByTestId("cross-agent-continue");
        await cont.hover();
        await shot(page, "07", "other-agent-choice-hover", theme, { clip: await around(page, dialog, 24) });
        await page.mouse.move(5, 5);
        await page.keyboard.press("Tab");
        check(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")) === "cross-agent-new-tab", "Tab moves to New empty chat");
        await shot(page, "07", "other-agent-choice-focus", theme, { clip: await around(page, dialog, 24) });
        await dialog.getByTestId("cross-agent-cancel").click();
        await page.waitForTimeout(300);
        check(await dialog.count() === 0, "Cancel closes the choice");
        check((await trigger.innerText()).trim() === before, `Cancel changes nothing: ${before} -> ${(await trigger.innerText()).trim()}`);
        await shot(page, "07", "other-agent-choice-cancelled", theme);

        // Continue: 1-click handoff launches Codex · GPT-5.4 directly without a second modal.
        await page.evaluate(() => {
          window.__proofContinueCalls = [];
          const origPrep = window.__PW_STUB__.answers.prepare_continuation;
          window.__PW_STUB__.answers.prepare_continuation = (args) => {
            window.__proofContinueCalls.push({ cmd: "prepare_continuation", args });
            return {
              sessionId: args.sessionId, tabId: args.tabId, title: "Project scripts", provider: "claude", providerSessionId: null, cwd: "/repos/sample",
              sourceActive: false, transcriptPath: null, fullUnavailableReason: null, lastPrompt: "Tidy the build scripts", lastUpdate: null, partialCapture: null,
            };
          };
          void origPrep;
        });
        await trigger.click();
        await page.getByTestId("model-picker-favorite-codex-gpt-5.4").click();
        if (await need(dialog, "the choice dialog again", 8_000)) {
          await dialog.getByTestId("cross-agent-continue").click();
          await page.waitForTimeout(400);
          const calls = await page.evaluate(() => window.__proofContinueCalls ?? []);
          check(calls.some((c) => c.cmd === "prepare_continuation"), `Continue prepares direct handoff: ${JSON.stringify(calls)}`);
          await shot(page, "07", "other-agent-continue", theme);
          if (await dialog.count()) {
            await page.keyboard.press("Escape");
            await page.waitForTimeout(300);
          }
        }

        // New empty tab: the app asks for a new Codex tab on GPT-5.4, and this tab's chat stays as it was.
        await page.evaluate(() => {
          const bridge = window.__TAURI_INTERNALS__;
          const original = bridge.invoke;
          window.__proofCalls = [];
          bridge.invoke = (cmd, args) => { window.__proofCalls.push({ cmd, args }); return original(cmd, args); };
        });
        await trigger.click();
        await page.getByTestId("model-picker-favorite-codex-gpt-5.4").click();
        if (await need(dialog, "the choice dialog again", 8_000)) {
          await dialog.getByTestId("cross-agent-new-tab").click();
          await page.waitForTimeout(600);
          const added = await page.evaluate(() => window.__proofCalls.filter((call) => call.cmd === "add_tab"));
          check(added.length === 1 && added[0].args?.tab?.harness === "codex" && added[0].args?.tab?.model === "gpt-5.4",
            `New empty tab asks for one Codex tab on GPT-5.4: ${JSON.stringify(added)}`);
          check(await dialog.count() === 0, "the choice closes after New empty tab");
          check((await trigger.innerText()).trim() === before, `this tab keeps its own model: ${before} -> ${(await trigger.innerText()).trim()}`);
        }

        // Continue: 1-click handoff runs prepare_continuation + add_tab directly without opening a 2nd handoff modal.
        await page.evaluate(() => {
          window.__proofCalls = [];
          window.__PW_STUB__.answers.prepare_continuation = (args) => ({
            sessionId: args.sessionId, tabId: args.tabId, title: "Project scripts", provider: "claude", providerSessionId: null, cwd: "/repos/sample",
            sourceActive: false, transcriptPath: "/repos/sample/.raccoon/transcript.jsonl", fullUnavailableReason: null, lastPrompt: "Tidy the build scripts", lastUpdate: null, partialCapture: null,
          });
          window.__PW_STUB__.answers.send_message = () => ({ events: [], inInput: false });
        });
        await trigger.click();
        await page.getByTestId("model-picker-favorite-codex-gpt-5.4").click();
        if (await need(dialog, "the choice dialog a third time", 8_000)) {
          await shot(page, "07", "other-agent-continue", theme);
          await dialog.getByTestId("cross-agent-continue").click();
          await page.waitForTimeout(600);
          const calls = await page.evaluate(() => window.__proofCalls.map((call) => call.cmd));
          check(calls.includes("prepare_continuation") && calls.includes("add_tab"), `1-click Continue prepares handoff & creates Codex tab: ${JSON.stringify(calls)}`);
          check(await page.getByRole("dialog").filter({ hasText: "Continue in New Session" }).count() === 0, "1-click Continue avoids opening a 2nd handoff modal");
        }
      }
      noErrors(page);
    } finally { await page.close(); }
  });

  // 08 (P9): the Writing group in Settings (spell check, AI Editor, its model and English variant); the AI Editor checks
  // when asked, shows the status mark (no spinner) while it runs, then each change with Accept and Reject, focus on Apply,
  // and "Checked with … · Your draft is sent to …".
  await scene("08", "writing-ai-editor", async (theme) => {
    const settings = await mountScene(browser, "writing", theme, { viewport: { width: 900, height: 900 }, prefs: { aiEditor: true } });
    try {
      const group = settings.getByRole("region", { name: "Writing" });
      if (await need(group, "Writing group")) {
        await group.evaluate((el) => el.scrollIntoView({ block: "start" }));
        await settings.waitForTimeout(300);
        await shot(settings, "08", "settings-writing", theme);
        check(await group.getByRole("switch", { name: "Spell check while typing" }).count() === 1, "spell check switch in Writing");
        check(await group.getByRole("switch", { name: "AI Editor" }).count() === 1, "AI Editor switch in Writing");
        check(await group.getByRole("combobox", { name: "AI Editor model" }).count() === 1, "AI Editor model in Writing");
        check(await group.getByRole("radiogroup", { name: "English variant" }).count() === 1, "English variant in Writing");
        const ai = group.getByRole("switch", { name: "AI Editor" });
        await ai.hover();
        await shot(settings, "08", "settings-writing-switch-hover", theme, { clip: await around(settings, ai, 160) });
        await settings.mouse.move(5, 5);
        await settings.keyboard.press("Shift");
        await ai.focus();
        await shot(settings, "08", "settings-writing-switch-focus", theme, { clip: await around(settings, ai, 160) });
      }
      noErrors(settings);
    } finally { await settings.close(); }

    const page = await mountScene(browser, "aieditor", theme, { viewport: { width: 1000, height: 760 } });
    try {
      const panel = page.getByTestId("ai-editor-panel");
      await need(panel, "AI Editor panel");
      check(await page.getByTestId("ai-editor-diff").count() === 0, "nothing is checked on open");
      const run = page.getByTestId("ai-editor-run");
      await need(run, "Check my text");
      await page.evaluate(() => { window.__proofHold = true; });
      await run.click();
      const running = panel.getByRole("status").filter({ hasText: /^Checking with Claude Haiku/ });
      await need(running, "the running check");
      await page.waitForTimeout(400);
      await shot(page, "08", "ai-editor-running", theme);
      const marks = await markFacts(page, '[data-testid="ai-editor-panel"] [role="status"] [data-status-pinwheel]');
      check(marks.length === 1 && marks[0].dots === 4 && !marks[0].turning, `the running check shows the four-dot mark: ${JSON.stringify(marks)}`);
      check(await panel.locator(".animate-spin, [class*='animate-spin']").count() === 0, "no spinner while it runs");
      await page.evaluate(() => window.__proofRelease?.());

      const apply = page.getByTestId("ai-editor-apply");
      await need(apply, "the checked draft", 10_000);
      await page.waitForTimeout(300);
      await shot(page, "08", "ai-editor-result", theme);
      check(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")) === "ai-editor-apply", "focus is on the main action (Apply)");
      check(await running.count() === 0, "the running mark is gone once it answers");
      const changes = page.getByTestId("ai-editor-diff");
      const items = changes.locator('[data-testid^="ai-editor-change-"]');
      check(await items.count() === 2, `two suggested changes (${await items.count()})`);
      check(await changes.getByRole("button", { name: /^Accept / }).count() === 2 && await changes.getByRole("button", { name: /^Reject / }).count() === 2, "each change has Accept and Reject");
      check(/2 suggestions · 2 accepted/.test(await panel.innerText()), "it counts the suggestions");
      const provider = (await panel.getByText(/^Checked with /).innerText()).trim();
      check(/^Checked with .+ · Your draft is sent to .+/.test(provider), `says what checked it and where it went: ${provider}`);
      const reject = changes.getByRole("button", { name: /^Reject / }).first();
      await reject.hover();
      await shot(page, "08", "ai-editor-reject-hover", theme);
      await reject.click();
      await page.waitForTimeout(200);
      check(/2 suggestions · 1 accepted/.test(await panel.innerText()), "one rejected");
      await shot(page, "08", "ai-editor-one-rejected", theme);
      await page.mouse.move(5, 5);
      await page.keyboard.press("Shift");
      await apply.focus();
      await shot(page, "08", "ai-editor-apply-focus", theme);
      await apply.click();
      const applied = await page.evaluate(() => window.__proofApplied);
      check(applied === "Teh build fails because the cache is stale.", `Apply keeps the rejected change out: ${applied}`);
      noErrors(page);
    } finally { await page.close(); }
  });

  // 09 (D2, D3): the permission menu says "Ask every time" and "Bypass permissions"; the follow-up track says "Send now".
  await scene("09", "wording", async (theme) => {
    const page = await mountScene(browser, "composer", theme, { viewport: { width: 1280, height: 760 }, stub: MODEL_STUB });
    try {
      const mode = page.getByTestId("permission-mode");
      if (await need(mode, "permission menu button")) {
        await mode.click();
        const menu = page.getByRole("menu").last();
        await need(menu, "permission menu");
        await page.waitForTimeout(300);
        await shot(page, "09", "permission-menu", theme);
        const text = await menu.innerText();
        check(/Ask every time/.test(text), `"Ask every time" in the menu: ${text.replace(/\s+/g, " ")}`);
        check(/Bypass permissions/.test(text), `"Bypass permissions" in the menu: ${text.replace(/\s+/g, " ")}`);
        const bypass = menu.getByText("Bypass permissions").first();
        if (await bypass.count()) {
          await bypass.hover();
          await page.waitForTimeout(200);
          await shot(page, "09", "permission-menu-hover", theme);
        }
        await page.keyboard.press("Escape");
      }
      noErrors(page);
    } finally { await page.close(); }

    const busy = await mountScene(browser, "composer", theme, { viewport: { width: 1280, height: 760 }, stub: MODEL_STUB, options: { variant: "busy" } });
    try {
      // The follow-up track in the composer row shows the current mode; its menu has the three choices.
      const track = busy.getByTestId("turn-track-chip");
      if (await need(track, "follow-up track", 10_000)) {
        await track.click();
        const sendNow = busy.getByTestId("turn-track-chip-interrupt").getByText("Send now", { exact: true });
        await need(sendNow, "Send now on the follow-up track", 10_000);
        await busy.waitForTimeout(300);
        await shot(busy, "09", "follow-up-send-now", theme);
        check(await busy.getByText("Interrupt", { exact: true }).count() === 0, "no Interrupt wording left");
        await sendNow.hover();
        await busy.waitForTimeout(300);
        await shot(busy, "09", "follow-up-send-now-hover", theme);
        await sendNow.click();
        await busy.waitForTimeout(300);
        check(await track.getAttribute("aria-label") === "Follow-up mode: Send now" && (await track.innerText()).trim() === "Send now", `the track then reads Send now: ${await track.innerText()}`);
        check(await busy.getByText("Interrupt", { exact: true }).count() === 0, "no Interrupt wording once picked");
        await shot(busy, "09", "follow-up-send-now-picked", theme);
      }
      noErrors(busy);
    } finally { await busy.close(); }
  });

  // 10 (G21): error toasts stay above the composer in a short window.
  await scene("10", "toasts-short-window", async (theme) => {
    for (const height of [480, 380]) {
      const page = await mountScene(browser, "toasts", theme, { viewport: { width: 1100, height }, stub: MODEL_STUB });
      try {
        await need(page.locator("[data-composer-box]"), "composer");
        await page.evaluate(() => window.__proofShowError());
        const toast = page.locator("[data-error-toast]");
        await need(toast, "error toast", 8_000);
        await page.waitForTimeout(500);
        await shot(page, "10", `toasts-short-window-${height}`, theme);
        const facts = await page.evaluate(() => {
          const box = document.querySelector("[data-composer-box]").getBoundingClientRect();
          const toasts = [...document.querySelectorAll("[data-error-toast]")].map((t) => t.getBoundingClientRect()).filter((r) => r.width > 0);
          return { composerTop: box.top, composerLeft: box.left, composerRight: box.right, toasts: toasts.map((r) => ({ top: r.top, bottom: r.bottom, left: r.left, right: r.right })) };
        });
        const clear = (t) => t.bottom <= facts.composerTop + 0.5 || t.right <= facts.composerLeft + 0.5 || t.left >= facts.composerRight - 0.5;
        check(facts.toasts.length >= 1, "a toast is drawn");
        check(facts.toasts.every(clear), `toasts clear of the composer at ${height}px: ${JSON.stringify(facts)}`);
        check(facts.toasts.every((t) => t.top >= -0.5), `toasts inside the window at ${height}px: ${JSON.stringify(facts.toasts)}`);
        noErrors(page);
      } finally { await page.close(); }
    }
  });

  // 11 (G35): a file sent from a Windows path previews, and opens in the viewer.
  await scene("11", "windows-path-image", async (theme) => {
    const asset = `window.__TAURI_INTERNALS__.convertFileSrc = (path) => "/proof-asset?path=" + encodeURIComponent(path);`;
    const page = await mountScene(browser, "files", theme, { viewport: { width: 900, height: 600 }, stub: asset });
    try {
      await need(page.getByTestId("message-files"), "sent files");
      await page.waitForTimeout(500);
      await shot(page, "11", "windows-path-files", theme);
      const view = page.getByRole("button", { name: "View shot.png" });
      if (await need(view, "image preview button", 6_000)) {
        const drawn = await view.locator("img").evaluate((img) => img.complete && img.naturalWidth > 0).catch(() => false);
        check(drawn, "the image preview loaded from its asset URL");
        check(await page.getByRole("button", { name: "Open notes.md" }).count() === 1, "the text file opens");
        await view.hover();
        await shot(page, "11", "windows-path-image-hover", theme);
        await page.keyboard.press("Shift");
        await view.focus();
        await shot(page, "11", "windows-path-image-focus", theme);
        await view.click();
        const viewer = page.getByRole("dialog");
        await need(viewer, "image viewer", 6_000);
        await page.waitForTimeout(300);
        await shot(page, "11", "windows-path-image-viewer", theme);
        check(await viewer.locator('img[src*="proof-asset"]').count() >= 1, "the viewer shows the image");
      }
      noErrors(page);
    } finally { await page.close(); }
  });
} finally {
  await browser.close();
  await viteServer?.close().catch((error) => { console.error(String(error?.message ?? error)); process.exitCode = 1; });
  distServer?.close();
}

const count = (state) => results.filter((r) => r.state === state).length;
console.log(`\n${CAPTURE_ONLY ? "Capture only" : "Checked"}: ${count("pass")} ${CAPTURE_ONLY ? "captured" : "passed"}, ${count("fail")} failed, ${count("skip")} skipped. Captures: ${shots}`);
if (failures.length && !CAPTURE_ONLY) process.exitCode = 1;
