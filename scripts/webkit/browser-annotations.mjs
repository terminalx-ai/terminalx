#!/usr/bin/env node
// PRO-250: browser screenshot annotation overlay (Box, Arrow, Pin, frozen frame
// while live stream continues, Escape exit without sending, send marked-up PNG
// + structured notes + URL to composer) in headless WebKit.
import assert from "node:assert/strict";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const entry = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { BrowserView } from '/src/components/browser/BrowserView.tsx';
import { bootBrowser } from '/src/lib/browser.ts';
import { bootSessions } from '/src/lib/sessions.ts';
import { subscribeComposerFiles } from '/src/lib/browserAnnotations.ts';
import { useDraft } from '/src/lib/drafts.ts';
import '/src/styles/app.css';

const page = {
  id: 'page-1',
  browserPageId: 'page-1',
  profileId: 'default',
  tabId: 'page-1',
  url: 'http://localhost:5173/dashboard',
  title: 'Dashboard',
  workspacePath: '/repo',
  created: '2026-11-28T00:00:00Z',
  active: true,
  index: 0,
};

function makeFrame(tick) {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = tick % 2 === 0 ? '#1e293b' : '#0f172a';
  ctx.fillRect(0, 0, 640, 360);
  ctx.fillStyle = '#38bdf8';
  ctx.fillRect(40 + (tick % 10) * 8, 40, 180, 48);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 20px sans-serif';
  ctx.fillText('Tick ' + tick, 56, 72);
  return canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
}

let seq = 1;
const callbacks = new Map();
const listeners = new Map();
const emit = (event, payload) => {
  for (const { eventId, handler } of listeners.get(event) ?? []) {
    callbacks.get(handler)?.({ event, id: eventId, payload });
  }
};

window.__TEST_STATE__ = { stored: [], queuedFiles: [], tickCount: 0, pageInputCount: 0 };

window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args = {}) => {
    if (cmd === 'plugin:event|listen') {
      const eventId = seq++;
      listeners.set(args.event, [...(listeners.get(args.event) ?? []), { eventId, handler: args.handler }]);
      return eventId;
    }
    if (cmd === 'plugin:event|unlisten') {
      listeners.set(args.event, (listeners.get(args.event) ?? []).filter((e) => e.eventId !== args.eventId));
      return null;
    }
    if (cmd === 'browser_pages') return [page];
    if (cmd === 'browser_screencast') {
      if (args.live) emit('browser_screencast_state', { pageId: args.pageId, state: 'live' });
      return null;
    }
    if (cmd === 'browser_input') {
      window.__TEST_STATE__.pageInputCount += 1;
      return null;
    }
    if (cmd === 'browser_element_at') {
      return args.x < 320 ? 'button#hero-cta' : 'nav.top-bar';
    }
    if (cmd === 'list_projects') return { projects: [{ path: '/repo', name: 'repo' }], lastSelected: '/repo' };
    if (cmd === 'list_harnesses') return [{ id: 'claude', name: 'Claude', available: true }];
    if (cmd === 'chats_dir') return '/tmp/chats';
    if (cmd === 'list_sessions') {
      return [{
        id: 'sess-1',
        projectPath: '/repo',
        cwd: '/repo',
        title: 'UI Polish',
        created: '2026-11-28T00:00:00Z',
        modified: '2026-11-28T00:00:00Z',
        archived: false,
        pinned: false,
        activeTab: 'tab-agent-1',
        tabs: [{ id: 'tab-agent-1', harness: 'claude', model: '', permissionMode: 'default', status: 'idle', created: '', modified: '' }],
      }];
    }
    if (cmd === 'store_attachments') {
      window.__TEST_STATE__.stored.push(args);
      return (args.files ?? []).map((f) => ({ path: '/tmp/attachments/' + f.name, name: f.name, mediaType: f.mediaType }));
    }
    if (cmd === 'data_privacy_status') return { enabled: false, managed: false };
    return null;
  },
  transformCallback: (cb) => {
    const id = seq++;
    callbacks.set(id, cb);
    return id;
  },
  unregisterCallback: (id) => void callbacks.delete(id),
  convertFileSrc: (p) => p,
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
};
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => undefined };

function Harness() {
  const [ready, setReady] = useState(false);
  const draft = useDraft('tab-agent-1');
  const [queuedCount, setQueuedCount] = useState(0);

  useEffect(() => {
    let alive = true;
    let timer = 0;
    void Promise.all([bootSessions(), bootBrowser()]).then(() => {
      if (!alive) return;
      setReady(true);
      emit('browser_screencast_state', { pageId: page.id, state: 'live' });
      const push = () => {
        window.__TEST_STATE__.tickCount += 1;
        emit('browser_frame', { pageId: page.id, data: makeFrame(window.__TEST_STATE__.tickCount), width: 640, height: 360 });
      };
      push();
      timer = window.setInterval(push, 80);
    });
    const unsub = subscribeComposerFiles('tab-agent-1', (files) => {
      window.__TEST_STATE__.queuedFiles.push(...files);
      setQueuedCount(window.__TEST_STATE__.queuedFiles.length);
    });
    return () => {
      alive = false;
      window.clearInterval(timer);
      unsub();
    };
  }, []);

  if (!ready) return null;
  return (
    <TooltipProvider>
      <div className="flex h-screen w-screen flex-col bg-background text-foreground">
        <div className="min-h-0 flex-1">
          <BrowserView session={{ id: 'sess-1' }} page={page} active />
        </div>
        <div data-testid="composer-probe" className="border-t border-hairline p-2 text-xs">
          <pre data-testid="composer-draft">{draft}</pre>
          <span data-testid="composer-queued-count">{queuedCount}</span>
        </div>
      </div>
    </TooltipProvider>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

const server = await createCheckServer({
  server: { host: "127.0.0.1" },
  plugins: [{
    resolveId(id) {
      if (id === "/browser-annotations-entry.tsx") return "\0browser-annotations-entry.tsx";
    },
    async load(id) {
      if (id === "\0browser-annotations-entry.tsx") {
        return (await transformWithEsbuild(entry, "browser-annotations-entry.tsx", { loader: "tsx", jsx: "automatic" })).code;
      }
    },
    configureServer(server) {
      server.middlewares.use("/browser-annotations-test", async (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end(await server.transformIndexHtml("/browser-annotations-test", '<div id="root"></div><script type="module" src="/browser-annotations-entry.tsx"></script>'));
      });
    },
  }],
});

let browser;
try {
  await server.listen();
  browser = await launch();
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()); });

  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/browser-annotations-test`);

  // Wait for live preview frame to render.
  const liveImgs = page.locator('[data-testid="browser-frame-box"] > img');
  await page.waitForFunction(() => {
    const imgs = Array.from(document.querySelectorAll('[data-testid="browser-frame-box"] > img'));
    return imgs.some((img) => {
      const src = img.getAttribute("src") ?? "";
      return (src.startsWith("data:image/jpeg;base64,") || src.startsWith("blob:")) && img.naturalWidth === 640;
    });
  });

  // A workspace split can be narrow even when the window is wide.
  const view = page.getByTestId("browser-view-page-1");
  await view.evaluate((el) => { el.style.width = "500px"; });
  const toolbar = view.locator("form");
  const more = page.getByTestId("browser-toolbar-overflow");
  const paneBox = await view.boundingBox();
  const moreBox = await more.boundingBox();
  assert(paneBox && moreBox && moreBox.x + moreBox.width <= paneBox.x + paneBox.width, "More must fit in a 500px workspace pane");
  for (const label of ["Inspect", "Notes", "Console"]) {
    assert(await toolbar.getByText(label, { exact: true }).isHidden(), `${label} collapses to an icon`);
  }
  await more.click();
  await page.getByTestId("browser-toolbar-overflow-menu").waitFor();
  await page.keyboard.press("Escape");
  await view.evaluate((el) => { el.style.width = ""; });
  console.log("ok More is reachable in a 500px workspace pane");

  // Enter annotation mode: freezes screenshot while live frames keep ticking underneath.
  await page.getByTestId("browser-notes-button").click();
  await page.getByTestId("browser-annotation-overlay").waitFor();
  const frozenBefore = await page.getByTestId("annotation-frozen-image").getAttribute("src");
  const liveBefore = await liveImgs.evaluateAll((imgs) => imgs.map((i) => i.getAttribute("src") ?? "").join("|"));
  const ticksBefore = await page.evaluate(() => window.__TEST_STATE__.tickCount);

  await page.waitForFunction((prev) => window.__TEST_STATE__.tickCount >= prev + 3, ticksBefore);
  const frozenAfter = await page.getByTestId("annotation-frozen-image").getAttribute("src");
  const liveAfter = await liveImgs.evaluateAll((imgs) => imgs.map((i) => i.getAttribute("src") ?? "").join("|"));
  assert.equal(frozenAfter, frozenBefore, "frozen screenshot must stay frozen while annotating");
  assert.notEqual(liveAfter, liveBefore, "live browser preview must keep updating underneath");
  console.log("ok frozen screenshot stays static while live page stream continues");

  // Hover stage to check selector resolution, then draw a Box annotation.
  const stage = page.getByTestId("annotation-stage");
  const box = await stage.boundingBox();
  assert(box && box.width > 100 && box.height > 100);
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.25);
  await page.getByTestId("annotation-hovered-selector").waitFor();
  assert.equal(await page.getByTestId("annotation-hovered-selector").textContent(), "button#hero-cta");

  await page.mouse.move(box.x + box.width * 0.15, box.y + box.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.45);
  await page.mouse.up();

  await page.getByTestId("annotation-note-editor").waitFor();
  await page.getByTestId("annotation-note-input").fill("Increase button contrast");
  await page.getByTestId("annotation-note-save").click();
  await page.getByTestId("annotation-note-item-1").waitFor();
  console.log("ok Box annotation created with hovered selector and note");

  // Drop a Pin on the right half and save with Enter.
  await page.getByTestId("annotation-tool-pin").click();
  await page.mouse.click(box.x + box.width * 0.75, box.y + box.height * 0.3);
  await page.getByTestId("annotation-note-editor").waitFor();
  await page.getByTestId("annotation-note-input").fill("Align top nav links");
  await page.keyboard.press("Enter");
  await page.getByTestId("annotation-note-item-2").waitFor();
  assert.equal(await page.getByTestId("annotation-send-button").textContent(), "Send 2 notes to the agent");
  console.log("ok Pin annotation created and saved with Enter");

  // Escape exits without sending.
  await page.keyboard.press("Escape");
  await page.getByTestId("browser-annotation-overlay").waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => window.__TEST_STATE__.stored.length), 0);
  assert.equal(await page.getByTestId("composer-draft").textContent(), "");
  console.log("ok Escape exits overlay without sending");

  // Re-open Notes, verify notes persist, and send to agent composer.
  await page.getByTestId("browser-notes-button").click();
  await page.getByTestId("annotation-send-button").click();
  await page.getByTestId("browser-annotation-overlay").waitFor({ state: "detached" });

  await page.waitForFunction(() => window.__TEST_STATE__.stored.length === 1 && window.__TEST_STATE__.queuedFiles.length === 1);
  const stored = await page.evaluate(() => window.__TEST_STATE__.stored[0]);
  assert.equal(stored.sessionId, "sess-1");
  assert.equal(stored.files[0].mediaType, "image/png");
  assert(stored.files[0].data.length > 100, "marked-up PNG base64 should be non-empty");

  const draftText = await page.getByTestId("composer-draft").textContent();
  assert(draftText.includes("http://localhost:5173/dashboard"));
  assert(draftText.includes("1. [Box · button#hero-cta] Increase button contrast"));
  assert(draftText.includes("2. [Pin · nav.top-bar] Align top nav links"));
  assert(draftText.includes("Annotated screenshot: /tmp/attachments/browser-notes-"));
  assert.equal(await page.getByTestId("composer-queued-count").textContent(), "1");
  console.log("ok Send 2 notes to the agent saves marked-up PNG and populates composer draft + file queue");

  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await server.close();
}
