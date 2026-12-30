#!/usr/bin/env node
// A bot's chat in the three other ways a chat can be shown, in the built app's WebKit: the Run view of a run it leads,
// Zen mode and a split view, each wide and at the smallest window, light and dark. Whatever the view, the bot's chat
// stays reachable, a paused bot says so, and nothing overlaps or leaves the window.
//   pnpm build && node scripts/webkit/run-all.mjs bot-views
//   WEBKIT_LAYOUT_SCREENSHOTS=/path/to/dir node scripts/webkit/bot-views.mjs   (keeps the pictures)
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, openSession, pressSplit, report, serve } from "./harness.mjs";

const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS;

function setup({ mode, panel }) {
  if (!window.__PW_STUB__) return;
  const { answers } = window.__PW_STUB__;
  localStorage.setItem("raccoon.mode", mode);
  localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarOpen: true, panelOpen: panel, tabStrip: true, animations: false }));
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const tab = (id, title) => ({ id, title, harness: "claude", model: "", permissionMode: "bypassPermissions", status: "completed", created: at(60), modified: at(2) });
  const chat = (id, title, bot, tabs) => ({ id, kind: "quick", projectPath: `/scratch/${id}`, cwd: "/home/.raccoon/bots/b1", title, created: at(60), modified: at(2), archived: false, pinned: false, worktreeRemoved: false, tabs, activeTab: tabs[0].id, bot });
  answers.list_sessions = [
    chat("bot-home", "Home chat", { id: "b1", home: true }, [tab("home-1", "Release notes"), tab("home-2", "Second agent")]),
    chat("bot-other", "Chat with Kestrel", { id: "b1" }, [tab("other-1", "Chat with Kestrel")]),
  ];
  const said = { "home-1": "The release notes are split into three pieces.", "home-2": "The second agent reads the change log." };
  answers.load_tab_events = ({ tabId }) => [
    { type: "user_message", text: "Prepare the release notes.", queued: false }, { type: "turn_started" },
    { type: "assistant_text", text: said[tabId] ?? "Ready." }, { type: "turn_completed", status: "ok", durationMs: 40_000 },
  ].map((payload, i) => ({ id: `${tabId}-${i}`, sessionId: "bot-home", tabId, harness: "claude", seq: i + 1, ts: at(5), payload }));
  answers.experimental_settings = { nativeCodex: false, bots: true };
  answers.bot_list = { revision: 1, unreadable: 0, bots: [{ id: "b1", slug: "kestrel", name: "Kestrel", roleTitle: "CTO", roleTemplateId: "cto", harness: "claude", model: "", access: "full", runsOn: "thisMac", reportsTo: "owner", worksIn: ["personal"], created: at(90), modified: at(2), paused: { at: at(1), by: "owner" } }] };
  answers.bot_home_chat = () => answers.list_sessions[0];
  const piece = (id, title, state, extra = {}) => ({ id, title, owns: [], dependsOn: [], kind: "scoped-code", agent: "claude", model: "sonnet", effort: "medium", readsUntrusted: false, attempts: 1, state, doneChecks: [{ type: "review", text: "reads well" }],
    brief: { goal: title, why: "", scope: "", outOfScope: "", known: [], readFirst: [], limits: [] }, ...extra });
  const run = {
    id: "run-1", lead: { sessionId: "bot-home", tabId: "home-1" }, projectPath: "/scratch/bot-home", goal: "Prepare the release notes", state: "running", budget: { points: 25 }, workerMode: "bypassPermissions",
    created: at(30), modified: at(1), approval: { at: at(29) }, inTurn: 1, limits: { workers: 4, dollars: 15, points: 25, ceiling: 85 }, usage: { dollars: 0, subscription: true, windows: [] },
    pieces: [piece("log", "Read the change log", "done"), piece("notes", "Write the notes", "running", { worker: { sessionId: "worker-notes", tabId: "worker-notes-t" } }), piece("site", "Update the site", "queued", { dependsOn: ["notes"] })],
    ready: [], waiting: [{ piece: "site", on: ["notes"] }], estimate: null, unestimated: 3, maxTries: 3, costUsd: null, costUnpricedModels: [], verifierTokens: null, mergeOrder: ["log", "notes", "site"], mergeUnderWay: false,
  };
  answers.orchestration_run_for_session = ({ sessionId }) => sessionId === "bot-home" ? run : null;
  answers.orchestration_runs = [run];
  Object.assign(answers, { ensure_tab_started: null, tab_pane: null, pane_agents: [], browser_pages: [], pty_shells: [], pty_detach_all: null });
}

/** What of the window's own chrome and of the bot's is where, in whatever view. */
const measure = (page) => page.evaluate(() => {
  const seen = (node) => { const box = node.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility === "visible"; };
  const box = (node) => { const { left, top, right, bottom } = node.getBoundingClientRect(); return { left, top, right, bottom }; };
  const column = document.querySelector("main [data-conversation-column]") ?? document.querySelector("[data-conversation-column]");
  const header = column?.querySelector("header");
  const buttons = header ? [...header.querySelectorAll("button")].filter(seen).map((node) => ({ name: node.getAttribute("aria-label") ?? node.textContent.trim(), ...box(node) })) : [];
  const overlaps = buttons.flatMap((a, i) => buttons.slice(i + 1).filter((b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1).map((b) => `${a.name} / ${b.name}`));
  // Words count as well as buttons: a state word under a button cannot be read.
  const words = header ? [...header.querySelectorAll("span, button")].filter((node) => seen(node) && [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim())).map((node) => {
    const range = document.createRange(); range.selectNodeContents(node);
    // What an ancestor cuts off is not on screen and covers nothing.
    let { left, right, top, bottom } = range.getBoundingClientRect();
    for (let at = node; at && at !== header; at = at.parentElement) if (getComputedStyle(at).overflowX !== "visible") { const cut = at.getBoundingClientRect(); left = Math.max(left, cut.left); right = Math.min(right, cut.right); }
    return { node, name: node.textContent.trim(), left, right, top, bottom };
  }).filter((one) => one.right > one.left) : [];
  const covered = words.flatMap((word) => [...header.querySelectorAll("button")].filter((button) => seen(button) && !button.contains(word.node)).filter((button) => { const at = button.getBoundingClientRect(); return word.left < at.right - 1 && at.left < word.right - 1; }).map((button) => `${word.name} under ${button.getAttribute("aria-label") ?? button.textContent.trim()}`));
  const cutOff = [...document.querySelectorAll('[data-testid^="split-pane-header-"], [data-testid="progress-line"]')].filter(seen).flatMap((bar) => {
    const pane = (bar.closest('[data-testid^="split-pane-"]:not([data-testid^="split-pane-header-"])') ?? bar.parentElement).getBoundingClientRect();
    const own = bar.getBoundingClientRect();
    const right = Math.min(pane.right, own.right);
    return [...bar.querySelectorAll("button, button > *, [title] > *")].filter(seen).filter((node) => node.getBoundingClientRect().right > right + 1).map((node) => `${bar.dataset.testid.replace(/-[\w]*$/, "")}: ${node.getAttribute("aria-label") ?? node.textContent.trim()}`);
  });
  // Which chat is open: its title in full, or cut to no less than a few letters.
  const title = header?.querySelector('[data-testid="session-title"]');
  return {
    titled: !title || (seen(title) && (title.scrollWidth <= title.clientWidth + 1 || title.clientWidth >= 32)),
    covered, cutOff,
    sideways: document.documentElement.scrollWidth > innerWidth + 1,
    outside: buttons.filter((one) => one.right > innerWidth + 1 || one.left < -1).map((one) => one.name),
    overlaps,
    chats: [...document.querySelectorAll("[data-chat-scroller]")].filter(seen).map(box),
    composers: [...document.querySelectorAll("[data-composer-box]")].filter(seen).map(box),
    paused: [...document.querySelectorAll('[role="status"]')].some((node) => seen(node) && /Paused\./.test(node.textContent)),
    tabs: [...document.querySelectorAll('[data-testid="run-strip"] [role="tab"]')].filter(seen).map((node) => `${node.textContent}${node.getAttribute("aria-selected") === "true" ? "*" : ""}`),
    text: column?.innerText.slice(0, 1500) ?? "",
  };
});

const server = await serve();
const browser = await launch();
let failed = 0;
try {
  if (shots) await mkdir(shots, { recursive: true });
  for (const [size, viewport] of Object.entries({ wide: { width: 1440, height: 900 }, narrow: { width: 760, height: 620 } })) {
    for (const mode of ["light", "dark"]) {
      for (const panel of size === "wide" && mode === "light" ? [false, true] : [false]) {
        const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, viewport, { colorScheme: mode, extra: `(${setup})(${JSON.stringify({ mode, panel })});` });
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const name = (view) => `${view}-${size}-${mode}${panel ? "-panel" : ""}`;
        const look = async (view, extra) => {
          await page.waitForTimeout(350);
          if (shots) await page.screenshot({ path: join(shots, `${name(view)}.png`) });
          const seen = await measure(page);
          failed += report(`bot-views (${name(view)})`, {
            "no page errors": errors.length === 0,
            "nothing leaves the window or covers another button": !seen.sideways && !seen.outside.length && !seen.overlaps.length && !seen.covered.length,
            "no pane cuts off its buttons or its line": !seen.cutOff.length,
            "says that the bot is paused": seen.paused,
            "the header says which chat is open": seen.titled,
            ...extra(seen),
          }, { errors, ...seen });
        };
        const main = await openSession(page, "bot-home", "Kestrel, CTO");
        await page.getByText("split into three pieces").first().waitFor();
        await look("chat", (seen) => ({ "shows the chat, with Run beside it": seen.chats.length === 1 && seen.composers.length === 1 && seen.tabs.join() === "Run,Chat*" }));
        // Narrower is what a wide sidebar leaves of the smallest window; wider, the bot's state and the run's keys come in.
        for (const width of size === "narrow" ? [660, 700, 800, 900, 960] : []) {
          await page.setViewportSize({ ...viewport, width });
          await page.waitForTimeout(150);
          const seen = await measure(page);
          failed += report(`bot-views (header-${width}-${mode})`, { "the header says which chat is open": seen.titled, "nothing covers a button": !seen.overlaps.length && !seen.covered.length }, seen);
        }
        await page.setViewportSize(viewport);

        await main.getByTestId("run-strip").getByRole("tab", { name: "Run" }).click();
        await page.getByText("Write the notes").first().waitFor();
        await look("run", (seen) => ({ "shows the run's pieces, with Chat beside it": seen.chats.length === 0 && /Update the site/.test(seen.text) && seen.tabs.join() === "Run*,Chat" }));
        await page.keyboard.press("Meta+.");
        await page.getByTestId("zen-mode-bar").waitFor();
        await look("run-zen", (seen) => ({ "keeps the run and the way back to the chat": /Update the site/.test(seen.text) && seen.tabs.join() === "Run*,Chat" }));
        await main.getByTestId("run-strip").getByRole("tab", { name: "Chat" }).click();
        await look("zen", (seen) => ({ "gives the chat the window": seen.chats.length === 1 && seen.composers.length === 1 && seen.chats[0].right - seen.chats[0].left > viewport.width - 40 }));
        await page.keyboard.press("Escape");
        await page.getByTestId("zen-mode-bar").waitFor({ state: "detached" });

        await pressSplit(page, "split-horizontal-chat");
        await page.locator('main [data-testid^="split-pane-header-"]').nth(1).waitFor();
        await look("split", (seen) => ({ "shows two panes side by side, the first with its chat": seen.chats.length >= 1 && /split into three pieces/.test(seen.text) }));
        await page.keyboard.press("Meta+.");
        await page.getByTestId("zen-mode-bar").waitFor();
        await look("split-zen", (seen) => ({ "keeps both panes": seen.chats.length >= 1 && /split into three pieces/.test(seen.text) }));
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
