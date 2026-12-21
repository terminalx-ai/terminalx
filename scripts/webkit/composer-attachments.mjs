#!/usr/bin/env node
// PRO-290, screen 03.23: the real Composer and Toasts with the app's CSS in WebKit. Fifteen files are
// picked at once (ten attach, terminalx.json is refused, four are not added) in a phone-narrow window,
// and the chips must wrap inside the composer with nothing scrolling sideways and Send still on screen.
// PRO-461: each attached file shows its preview (the image a drawn thumbnail, a text file its first lines),
// every remove control inside the composer, and a tall list scrolls within itself.
// pnpm test:webkit-composer-attachments
// WEBKIT_LAYOUT_SCREENSHOTS=/tmp/shots node scripts/webkit/composer-attachments.mjs
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const entry = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/styles/app.css';
import { Composer } from '/src/components/chat/Composer.tsx';
import { TurnBlock } from '/src/components/chat/TurnBlock.tsx';
import { Toasts } from '/src/components/ui/Toasts.tsx';
import { NoticeColumn } from '/src/components/ui/NoticeColumn.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { buildTranscript } from '/src/lib/transcript.ts';
const tab = { id: 'tab-1', harness: 'claude', model: 'default', permissionMode: 'default', status: 'idle', created: '', modified: '' };
const noop = () => {};
window.__sent = [];
function App() {
  const [draft, setDraft] = useState('Compare these traces and tell me which device fails first.');
  const [sentTurns, setSentTurns] = useState([]);
  const events = sentTurns.map((m, idx) => ({
    id: 'sent-' + idx,
    seq: idx + 1,
    sessionId: 's1',
    tabId: 'tab-1',
    harness: 'claude',
    ts: '2026-12-21T10:00:00Z',
    messageTs: '2026-12-21T10:00:00Z',
    payload: {
      type: 'user_message',
      text: m.text,
      files: m.files.map((f) => ({ name: f.name, path: '/Users/me/.terminalx/attachments/s1/p1/' + f.name, mediaType: f.mediaType || 'text/plain', size: m.size || 6144 })),
      queued: false,
    },
  }));
  const turns = buildTranscript(events, false).turns;
  return <TooltipProvider>
    <div className="flex h-dvh flex-col justify-end bg-background text-foreground">
      {window.__showSent && turns.length > 0 && (
        <div className="p-4" data-testid="sent-bubbles">
          {turns.map((turn) => <TurnBlock key={turn.key} turn={turn} sessionId="s1" cwd="/repo" stream={[]} working={false} />)}
        </div>
      )}
      <Composer tab={tab} busy={false} draft={draft} onDraftChange={setDraft}
        onSend={(text, images, alternate, files) => {
          window.__sent.push({ text, images: images.map(i => i.name), files: (files ?? []).map(f => f.name) });
          setSentTurns((prev) => [...prev, { text, files: files ?? [], size: window.__longPasteBytes || 6144 }]);
          setDraft('');
        }}
        onStop={noop} onSetModel={noop} onSetEffort={noop} onSetMode={noop}/>
    </div>
    <NoticeColumn><Toasts/></NoticeColumn>
  </TooltipProvider>;
}
createRoot(document.getElementById('root')).render(<App/>);
`;

const names = [
  "relay-trace-ios-1.log", "relay-trace-ios-2.log", "relay-trace-android.log", "device-list.csv", "push-timeline.png",
  "frames.ts", "socket.ts", "limits.ts", "README.md", "terminalx.json", "metrics-nov-04.json",
  "late-1.log", "late-2.log", "late-3.log", "late-4.log",
];
const typeOf = (name) => (name.endsWith(".png") ? "image/png" : name.endsWith(".json") ? "application/json" : "text/plain");
// A real one-pixel PNG, so the image goes through the image path like any screenshot.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const files = names.map((name) => ({ name, mimeType: typeOf(name), buffer: name.endsWith(".png") ? png : Buffer.from(`${name}\n`) }));

const screenshots = process.env.WEBKIT_LAYOUT_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });

const server = await createCheckServer({
  logLevel: "error",
  server: { host: "127.0.0.1" },
  plugins: [{
    resolveId(id) { if (id === "/composer-attachments.tsx") return "\0composer-attachments.tsx"; },
    async load(id) {
      if (id === "\0composer-attachments.tsx") return (await transformWithEsbuild(entry, "composer-attachments.tsx", { loader: "tsx", jsx: "automatic" })).code;
    },
    configureServer(server) {
      server.middlewares.use("/attachments-page", async (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end(await server.transformIndexHtml("/attachments-page", '<div id="root"></div><script type="module" src="/composer-attachments.tsx"></script>'));
      });
    },
  }],
});

let browser;
try {
  await server.listen();
  browser = await launch();
  for (const [width, scheme] of [[360, "dark"], [360, "light"], [760, "dark"]]) {
    const label = `${width}px ${scheme}`;
    const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: scheme });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    if (process.env.WEBKIT_DEBUG) { page.on("console", (m) => console.error("console:", m.text())); page.on("pageerror", (e) => console.error("pageerror:", e)); }
    await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 1 };\n${await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8")}`);
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/attachments-page`);
    const box = page.locator("[data-composer-box]");
    await box.waitFor();
    // Any file attaches: the hidden picker no longer limits itself to images.
    assert.equal(await page.locator('input[type="file"]').getAttribute("accept"), null, `${label}: the picker takes any file`);
    await page.setInputFiles('input[type="file"]', files);
    await page.locator('[data-testid="file-chip"], [data-testid="attachment-preview"]').nth(10).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-kind="image"] img')?.naturalWidth > 0, null, { timeout: 3000 });
    await page.locator("[data-attachment-notice]").nth(1).waitFor();
    await page.evaluate(() => document.fonts.ready);
    // The toasts sit in the notice column, top right, clear of the composer that raised them (#1499), and their fade-in ends.
    await page.waitForFunction(() => {
      const frame = document.querySelector("[data-composer-box]").getBoundingClientRect();
      return [...document.querySelectorAll("[data-attachment-notice]")].every((n) => n.getBoundingClientRect().bottom <= frame.top + 0.5);
    }, null, { timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(400);

    const layout = await page.evaluate(() => {
      const rect = (el) => el.getBoundingClientRect();
      const box = document.querySelector("[data-composer-box]");
      const frame = rect(box);
      const chips = [...document.querySelectorAll('[data-testid="file-chip"], [data-testid="attachment-preview"]')];
      const list = document.querySelector('[data-testid="attachment-list"]');
      const listBox = rect(list);
      const removes = [...list.querySelectorAll('button[aria-label^="Remove "]')];
      const thumb = list.querySelector('[data-kind="image"] img');
      const send = document.querySelector('button[aria-label="Send"]');
      const sendBox = rect(send);
      const summary = document.querySelector('[data-testid="attachment-summary"]');
      const refused = chips.find((chip) => chip.hasAttribute("data-refused"));
      const textarea = box.querySelector("textarea");
      const notices = [...document.querySelectorAll("[data-attachment-notice]")];
      return {
        chips: chips.length,
        names: chips.map((chip) => chip.querySelector('[data-testid="attachment-name"]')?.textContent ?? chip.textContent),
        kinds: chips.map((chip) => chip.dataset.kind ?? "refused"),
        thumb: thumb ? { width: rect(thumb.parentElement).width, height: rect(thumb.parentElement).height, drawn: thumb.naturalWidth > 0 } : null,
        removes: removes.length,
        removesInside: removes.every((b) => { const r = rect(b); return r.left >= frame.left - 0.5 && r.right <= frame.right + 0.5 && r.top >= listBox.top - 0.5; }),
        listHeight: listBox.height,
        refused: refused ? { text: refused.textContent, color: getComputedStyle(refused.querySelector("span:last-of-type")).color } : null,
        rows: new Set(chips.map((chip) => Math.round(rect(chip).top))).size,
        chipsInside: chips.every((chip) => { const r = rect(chip); return r.left >= frame.left - 0.5 && r.right <= frame.right + 0.5; }),
        // The list scrolls within itself (PRO-461): it, and so every chip it shows, ends above the draft.
        chipsAboveDraft: listBox.bottom <= rect(textarea).top + 0.5,
        overlaps: chips.some((a, i) => chips.slice(i + 1).some((b) => { const p = rect(a), q = rect(b); return p.left < q.right - 0.5 && q.left < p.right - 0.5 && p.top < q.bottom - 0.5 && q.top < p.bottom - 0.5; })),
        summary: summary.textContent,
        summaryLines: (() => { const range = document.createRange(); range.selectNodeContents(summary); return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size; })(),
        summarySize: getComputedStyle(summary).fontSize,
        boxOverflow: box.scrollWidth - box.clientWidth,
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
        sendVisible: sendBox.width >= 20 && sendBox.right <= frame.right + 0.5 && sendBox.bottom <= innerHeight && sendBox.left >= 0,
        sendEnabled: !send.disabled,
        sendHit: document.elementFromPoint(sendBox.x + sendBox.width / 2, sendBox.y + sendBox.height / 2)?.closest("[data-attachment-notice],[data-composer-box]")?.getAttribute("data-attachment-notice") ?? "composer",
        sendBox: sendBox.toJSON(),
        notices: notices.map((n) => ({ kind: n.dataset.attachmentNotice, text: n.textContent, inside: rect(n).left >= 0 && rect(n).right <= innerWidth + 0.5 && rect(n).top >= 0 && rect(n).bottom <= innerHeight + 0.5,
          inBottomColumn: Boolean(n.closest('[data-notice-column="bottom"]')) })),
      };
    });
    if (screenshots) await page.screenshot({ path: `${screenshots}/composer-attachments-${width}-${scheme}.png` });
    assert.equal(layout.chips, 11, `${label}: ten chips and the refused one ${JSON.stringify(layout.names)}`);
    assert.deepEqual(layout.names.filter((name) => !name.includes("reserved name")), names.filter((name) => name !== "terminalx.json").slice(0, 10), `${label}: the first ten, in order`);
    assert.equal(layout.refused?.text, "terminalx.jsonreserved name", `${label}: the reserved chip says why`);
    assert.deepEqual(layout.kinds.filter((kind) => kind !== "refused"), ["text", "text", "text", "text", "image", "text", "text", "text", "text", "text"], `${label}: each file with its preview`);
    assert.ok(layout.thumb?.drawn && Math.round(layout.thumb.width) === 64 && Math.round(layout.thumb.height) === 64, `${label}: the image is a 64px thumbnail ${JSON.stringify(layout.thumb)}`);
    assert.equal(layout.removes, 11, `${label}: every file keeps its remove control`);
    assert.ok(layout.removesInside, `${label}: remove controls inside the composer`);
    assert.ok(layout.listHeight <= 241, `${label}: the list keeps to its height (${layout.listHeight})`);
    assert.equal(layout.summary, "10 attached · 1 refused · 4 not added", `${label}: summary line`);
    assert.equal(layout.summarySize, "11.5px", `${label}: summary at 11.5px`);
    assert.equal(layout.summaryLines, 1, `${label}: summary on one line`);
    assert.ok(layout.rows >= (width <= 400 ? 4 : 2), `${label}: chips wrap onto rows (${layout.rows})`);
    assert.ok(layout.chipsInside && !layout.overlaps && layout.chipsAboveDraft, `${label}: chips inside the composer, apart, above the draft ${JSON.stringify(layout)}`);
    assert.ok(layout.boxOverflow <= 1, `${label}: composer does not scroll sideways (${layout.boxOverflow})`);
    assert.ok(layout.pageOverflow <= 1, `${label}: page does not scroll sideways (${layout.pageOverflow})`);
    assert.ok(layout.sendVisible && layout.sendEnabled, `${label}: Send visible and clickable ${JSON.stringify(layout)}`);
    assert.deepEqual(layout.notices.map((n) => n.kind).sort(), ["limit", "refused"], `${label}: both toasts`);
    assert.ok(layout.notices.every((n) => n.inside), `${label}: toasts inside the window ${JSON.stringify(layout.notices)}`);
    assert.ok(layout.notices.every((n) => n.inBottomColumn), `${label}: toasts anchored in bottom-right column ${JSON.stringify(layout.notices)}`);
    assert.ok(layout.notices.some((n) => n.text.includes("Only the first 10 files were attached") && n.text.includes("You picked 15 files. 4 weren’t added; send them in another message.")), `${label}: limit toast`);
    assert.ok(layout.notices.some((n) => n.text.includes("terminalx.json is a name TerminalX uses for session files") && n.text.includes("terminalx.copy.json")), `${label}: reserved toast`);

    // Dismiss any bottom-right attachment toasts before clicking Send at narrow widths.
    const noticeStack = page.locator("[data-notice-stack]");
    if ((await noticeStack.getAttribute("data-notice-stack-state")) === "collapsed") {
      await noticeStack.hover();
      await page.waitForFunction(() => document.querySelector("[data-notice-stack]")?.getAttribute("data-notice-stack-state") === "expanded");
    }
    while ((await page.locator('[data-attachment-notice] button[aria-label="Dismiss"]').count()) > 0) {
      await page.locator('[data-attachment-notice] button[aria-label="Dismiss"]').last().click();
    }

    // Send carries the ten, the image as an image and the rest as files, and never the refused one.
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForFunction(() => window.__sent.length === 1);
    const [sent] = await page.evaluate(() => window.__sent);
    assert.deepEqual(sent.images, ["push-timeline.png"], `${label}: image sent as an image`);
    assert.deepEqual(sent.files, names.filter((name) => name !== "terminalx.json" && name !== "push-timeline.png").slice(0, 9), `${label}: files sent beside it`);
    await page.getByTestId("attachment-preview").first().waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("attachment-summary").count(), 0, `${label}: nothing left above the draft`);
    assert.deepEqual(errors, [], `${label}: no page errors`);
    console.log(`ok ${label}: 10 chips + reserved chip wrap in ${layout.rows} rows, no sideways scroll, Send visible, both toasts, send carries the ten`);
    await page.close();
  }

  // Issue B: pasting >5,000 characters starting with a ```markdown fence attaches as a "Pasted text" card
  // without @pasted-text.txt, strips markdown markers in the snippet, opens a preview dialog on click,
  // and renders full-width readable collapsible text with Show more / Show less in the sent bubble.
  const longMarkdown = [
    "```markdown",
    "You are working on **TerminalX** desktop workbench and verifying long pasted prompt rendering without mid-word clipping.",
    "Second line of pasted markdown content.",
    "Third line of pasted markdown content.",
    "Fourth line of pasted markdown content.",
    "Fifth line of pasted markdown content.",
    "Sixth line of pasted markdown content.",
    "Seventh line of pasted markdown content.",
    "Eighth line of pasted markdown content.",
    "```",
    "x".repeat(5_600),
  ].join("\n");
  for (const scheme of ["dark", "light"]) {
    const label = `long-paste ${scheme}`;
    const page = await browser.newPage({ viewport: { width: 760, height: 800 }, colorScheme: scheme });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 1 };\n${await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8")}`);
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/attachments-page`);
    await page.evaluate((text) => {
      window.__showSent = true;
      window.__longPasteBytes = text.length;
      window.__PW_STUB__.answers.read_text_file = { content: text, binary: false, truncated: false, mtimeMs: 1, size: text.length };
    }, longMarkdown);
    const textarea = page.locator("textarea[data-composer]").first();
    await textarea.waitFor();
    await textarea.fill("");
    await page.evaluate((text) => {
      const el = document.querySelector("textarea[data-composer]");
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    }, longMarkdown);
    await page.locator('[data-composer-box] [data-testid="attachment-text"]').first().waitFor();
    const composerState = await page.evaluate(() => {
      const draft = document.querySelector("textarea[data-composer]")?.value ?? "";
      const name = document.querySelector('[data-composer-box] [data-testid="attachment-name"]')?.textContent ?? "";
      const meta = document.querySelector('[data-composer-box] [data-testid="attachment-meta"]')?.textContent ?? "";
      const preview = document.querySelector('[data-composer-box] [data-testid="attachment-text"]');
      return {
        draft,
        name,
        meta,
        text: preview?.textContent ?? "",
        overflow: preview ? preview.scrollWidth - preview.clientWidth : 999,
      };
    });
    assert.equal(composerState.draft, "", `${label}: no @pasted-text.txt in draft (${JSON.stringify(composerState)})`);
    assert.equal(composerState.name, "Pasted text", `${label}: composer card title is Pasted text (${JSON.stringify(composerState)})`);
    assert.ok(composerState.meta.includes("chars · ") && composerState.meta.includes("lines"), `${label}: composer card shows chars and lines (${JSON.stringify(composerState)})`);
    assert.ok(!composerState.text.includes("```markdown") && !composerState.text.includes("**TerminalX**"), `${label}: composer preview skips fence and strips markdown (${JSON.stringify(composerState)})`);
    assert.ok(composerState.text.includes("TerminalX"), `${label}: composer preview keeps plain text (${JSON.stringify(composerState)})`);
    assert.ok(composerState.overflow <= 1, `${label}: composer preview does not overflow sideways (${JSON.stringify(composerState)})`);

    // Click card to open preview dialog, verify actions, then close.
    await page.getByRole("button", { name: "Open Pasted text" }).click();
    const dialog = page.getByTestId("pasted-text-preview-dialog");
    await dialog.waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Insert as text" }).count(), 1, `${label}: preview dialog offers Insert as text`);
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
    await dialog.waitFor({ state: "detached" });

    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator('[data-testid="sent-bubbles"] [data-testid="pasted-text-block"]').first().waitFor();
    const collapsedState = await page.evaluate(() => {
      const bubble = document.querySelector('[data-testid="sent-bubbles"] [data-testid="reader-message"]');
      const block = bubble?.querySelector('[data-testid="pasted-text-block"]');
      const toggle = bubble?.querySelector('[data-testid="pasted-text-toggle"]');
      const cardCount = bubble?.querySelectorAll('[data-testid="attachment-preview"]').length ?? 0;
      const br = block?.getBoundingClientRect();
      return {
        bubbleText: bubble?.textContent ?? "",
        cardCount,
        blockWidth: br?.width ?? 0,
        blockHeight: br?.height ?? 0,
        toggleText: toggle?.textContent ?? "",
      };
    });
    assert.ok(!collapsedState.bubbleText.includes("@pasted-text.txt"), `${label}: no @pasted-text.txt in sent bubble`);
    assert.equal(collapsedState.cardCount, 0, `${label}: sent pasted text is full-width text, not a 220px card`);
    assert.ok(collapsedState.blockWidth >= 300, `${label}: sent pasted block uses full bubble width (${JSON.stringify(collapsedState)})`);
    assert.ok(collapsedState.toggleText.startsWith("Show more · "), `${label}: sent pasted block has Show more toggle (${JSON.stringify(collapsedState)})`);

    await page.locator('[data-testid="sent-bubbles"] [data-testid="pasted-text-toggle"]').first().click();
    const expandedState = await page.evaluate(() => {
      const bubble = document.querySelector('[data-testid="sent-bubbles"] [data-testid="reader-message"]');
      const block = bubble?.querySelector('[data-testid="pasted-text-block"]');
      const toggle = bubble?.querySelector('[data-testid="pasted-text-toggle"]');
      return { blockHeight: block?.getBoundingClientRect().height ?? 0, toggleText: toggle?.textContent ?? "" };
    });
    assert.equal(expandedState.toggleText, "Show less", `${label}: expanded toggle says Show less`);
    assert.ok(expandedState.blockHeight > collapsedState.blockHeight + 40, `${label}: expanding grows pasted block height (${JSON.stringify({ collapsedState, expandedState })})`);
    assert.deepEqual(errors, [], `${label}: no page errors`);
    console.log(`ok ${label}: composer Pasted text card + preview dialog + full-width collapsible sent block`);
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
