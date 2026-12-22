#!/usr/bin/env node
// PRO-263: two live transcripts side by side, a divider moved by a real pointer
// and a real xterm resizing with its pane, in the built app's WebKit. Since
// 3a43c2eda the way in is the header's split button, not a dragged tab.
// Run after pnpm build; PANE_SPLIT_SHOTS optionally captures light and dark.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, openAgentTab, serve } from "./harness.mjs";
import { runParked } from "./parked.mjs";

function setup() {
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, sidebarOpen: true, tabStrip: true }));
  const { answers, emit } = window.__PW_STUB__;
  const at = "2026-10-01T12:00:00Z";
  const tab = (id) => ({ id, title: `Agent ${id}`, harness: "claude", model: "", permissionMode: "default", status: "in_progress", created: at, modified: at });
  const session = (id, tabs, title) => ({ id, title, tabs: tabs.map(tab), activeTab: tabs[0], projectPath: "/repos/p0", cwd: "/repos/p0", branch: "main", worktreeRemoved: false, archived: false, pinned: false, created: at, modified: at });
  const sessions = JSON.parse(localStorage.getItem("pane-test-sessions") ?? "null") ?? [session("s-a", ["a1", "a2"], "Split pane review"), session("s-b", ["b1"], "Second pane session")];
  const event = (tabId, seq, payload) => ({ id: `${tabId}-${seq}`, sessionId: tabId === "b1" ? "s-b" : "s-a", tabId, harness: "claude", seq, ts: at, payload });
  Object.assign(answers, {
    list_sessions: sessions,
    list_workspaces: [{ path: "/repos/p0", name: "main", branch: "main", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }],
    load_tab_events: ({ tabId }) => [event(tabId, 1, { type: "user_message", text: `Review ${tabId}`, queued: false }), event(tabId, 2, { type: "turn_started" })],
    tab_state: JSON.parse(localStorage.getItem("pane-test-layout") ?? "null") ?? { workspaces: {}, closed: [] },
    ensure_tab_started: null, tab_pane: null, pane_agents: [], browser_pages: [],
    pty_shells: ["s-a:one", "s-a:two"].map((id, i) => ({ id, sessionId: "s-a", title: `Terminal ${i + 1}`, cwd: "/repos/p0", exited: false, created: at })),
    pty_detach_all: null, pty_detach: null, pty_ack: null,
    pty_attach_sized: ({ channel }) => {
      const bytes = new TextEncoder().encode("Pane resize check\r\n$ ");
      const frame = new Uint8Array(bytes.length + 4);
      frame.set(bytes, 4);
      channel.onmessage(frame.buffer);
    },
    pty_resize: (args) => { window.__RESIZES__.push(args); },
    set_active_tab: ({ sessionId, tabId }) => {
      sessions.find((session) => session.id === sessionId).activeTab = tabId;
      localStorage.setItem("pane-test-sessions", JSON.stringify(sessions));
    },
    remove_tab: ({ sessionId, tabId }) => {
      const session = sessions.find((session) => session.id === sessionId);
      session.tabs = session.tabs.filter((tab) => tab.id !== tabId);
      if (session.activeTab === tabId) session.activeTab = session.tabs[0]?.id;
      localStorage.setItem("pane-test-sessions", JSON.stringify(sessions));
    },
    "plugin:window|is_focused": true, "plugin:window|is_minimized": false,
  });
  const save = answers.set_tab_layout;
  answers.set_tab_layout = (args) => {
    window.__SAVES__.push(args);
    save(args);
    localStorage.setItem("pane-test-layout", JSON.stringify(answers.tab_state));
  };
  window.__SAVES__ = [];
  window.__RESIZES__ = [];
  window.__STREAM__ = (tabId, seq) => emit("agent_event", event(tabId, seq, { type: "assistant_text", text: `Streaming ${tabId} update ${seq}\n\n` }));
}

const server = await serve();
const browser = await launch();
const shots = process.env.PANE_SPLIT_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const extra = `(${setup.toString()})();`;
let failed = 0;
/** Which half of the 1440 px window the keyboard is in. */
const focusedSide = (page) => page.evaluate(() => (document.activeElement.getBoundingClientRect().left < 800 ? "left" : "right"));
/** Remember the transcripts on screen, and say later whether each is still the same node in the page. */
const keep = (page) => page.evaluate(() => { window.__KEPT__ = [...document.querySelectorAll("main [data-chat-scroller]")].filter((node) => getComputedStyle(node).visibility === "visible"); });
const kept = (page) => page.evaluate(() => window.__KEPT__.map((node) => node.isConnected));
const drag = async (page, from, to, finish = true) => {
  const box = await from.boundingBox();
  assert(box);
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  if (finish) await page.mouse.up();
};
try {
  for (const colorScheme of shots ? ["dark", "light"] : ["dark"]) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1440, height: 900 }, { extra, colorScheme });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const openReview = async (page) => {
      const list = page.getByTestId("conversation-list");
      const session = list.getByRole("button", { name: "Split pane review", exact: true });
      await list.getByRole("button", { name: /^main/ }).first().waitFor();
      if (!(await session.isVisible())) await list.getByRole("button", { name: /^main/ }).first().click();
      await session.click();
      await page.getByTestId("workspace-panes").waitFor();
    };
    const paneHeaders = page.locator('main [data-testid^="split-pane-header-"]');
    const divider = page.getByRole("separator", { name: "Resize horizontal split" });
    /** The transcripts on screen, left to right: where each is and what it says. */
    const chats = () => page.evaluate(() => [...document.querySelectorAll("main [data-chat-scroller]")]
      .filter((node) => getComputedStyle(node).visibility === "visible" && node.getBoundingClientRect().width > 50)
      .map((node) => ({ left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right, text: node.innerText }))
      .sort((a, b) => a.left - b.left));

    // Split right · Chat adds a pane that has the focus; the palette picks the chat it shows.
    await openReview(page);
    await page.getByTestId("split-pane-trigger").click();
    await page.getByTestId("split-horizontal-chat").click();
    await paneHeaders.nth(1).waitFor();
    await openAgentTab(page, "Agent a2");
    await paneHeaders.nth(1).getByText("Agent a2", { exact: true }).waitFor();
    assert.equal(await paneHeaders.count(), 2);

    // Both chats are live: each pane streams its own.
    await page.evaluate(() => { window.__STREAM__("a1", 3); window.__STREAM__("a2", 3); });
    await page.getByText("Streaming a1 update 3").filter({ visible: true }).waitFor();
    await page.getByText("Streaming a2 update 3").filter({ visible: true }).waitFor();
    const side = await chats();
    assert.equal(side.length, 2, "two transcripts are on screen");
    assert.ok(side[0].text.includes("Streaming a1 update 3") && !side[0].text.includes("a2 update") && side[1].text.includes("Streaming a2 update 3") && !side[1].text.includes("a1 update"), "each pane shows its own chat");
    assert.ok(side[0].right <= side[1].left + 1, "the panes stand side by side");
    if (shots) await page.screenshot({ path: join(shots, `${colorScheme}-agents.png`) });

    // ⌘⌥] moves the focus to the next pane and back, and neither chat is drawn anew when the other takes the focus.
    await keep(page);
    const right = await focusedSide(page);
    await page.keyboard.press("Meta+Alt+]");
    await page.waitForFunction((was) => (document.activeElement.getBoundingClientRect().left < 800 ? "left" : "right") !== was, right);
    assert.equal(await focusedSide(page), right === "right" ? "left" : "right", "⌘⌥] focuses the other pane");
    await page.keyboard.press("Meta+Alt+]");
    await page.waitForFunction((was) => (document.activeElement.getBoundingClientRect().left < 800 ? "left" : "right") === was, right);
    assert.deepEqual(await kept(page), [true, true], "both chats stay mounted");

    // The divider gives one pane more room, and both stay on screen.
    const at = await divider.boundingBox();
    await page.mouse.move(at.x + at.width / 2, at.y + 150);
    await page.mouse.down();
    await page.mouse.move(at.x + 140, at.y + 150, { steps: 15 });
    await page.mouse.up();
    const resized = await chats();
    assert.ok(resized[0].right - resized[0].left > side[0].right - side[0].left + 60, `the left pane is wider: ${JSON.stringify([side, resized].map((panes) => panes.map(({ left, right }) => [left, right])))}`);
    assert.equal(resized.length, 2);

    // A terminal beside them is told its size when it opens, and again when its pane changes.
    await page.locator('[data-testid^="split-pane-close-"]').last().click();
    await paneHeaders.nth(1).waitFor({ state: "detached" });
    await page.getByTestId("split-pane-trigger").click();
    await page.getByTestId("split-horizontal-terminal").click();
    await paneHeaders.nth(1).waitFor();
    await page.waitForFunction(() => window.__RESIZES__.some((entry) => entry.cols > 0));
    const cols = await page.evaluate(() => window.__RESIZES__.findLast((entry) => entry.cols > 0).cols);
    const bar = await divider.boundingBox();
    await page.mouse.move(bar.x + bar.width / 2, bar.y + 150);
    await page.mouse.down();
    await page.mouse.move(bar.x + 200, bar.y + 150, { steps: 15 });
    await page.mouse.up();
    await page.waitForFunction((cols) => window.__RESIZES__.findLast((entry) => entry.cols > 0).cols < cols, cols);
    if (shots) await page.screenshot({ path: join(shots, `${colorScheme}-terminal.png`) });

    // Exit split layout puts the one chat back.
    await page.getByTestId("split-pane-trigger").click();
    await page.getByTestId("split-exit-layout").click();
    await paneHeaders.first().waitFor({ state: "detached" });
    assert.equal((await chats()).length, 1);
    assert.deepEqual(errors, []);
    console.log(`ok  ${colorScheme}: two chats side by side, both streaming; resize, a terminal's sizes, and exit`);

    failed += await runParked("split-by-dragging-a-tab", page, async () => {
      const bounds = await page.getByTestId("workspace-panes").boundingBox();
      await drag(page, page.getByRole("tab", { name: "Agent a2", exact: true }), { x: bounds.x + bounds.width - 10, y: bounds.y + 180 });
      await paneHeaders.nth(1).waitFor();
    });
    await page.close();

    const again = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1440, height: 900 }, { extra, colorScheme });
    await openReview(again);
    await again.getByTestId("split-pane-trigger").click();
    await again.getByTestId("split-horizontal-chat").click();
    await again.locator('main [data-testid^="split-pane-header-"]').nth(1).waitFor();
    // A split is a layout someone made: it should still be there after a restart.
    await again.reload();
    await again.getByTestId("workspace-panes").waitFor();
    failed += await runParked("split-after-restart", again, async () => {
      await again.locator('main [data-testid^="split-pane-header-"]').nth(1).waitFor();
    });
    await again.close();

    // ⌘⌥⇧O (⌘\ too) moves the chat in front to a pane of its own beside the others, which stay on screen.
    const moved = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1440, height: 900 }, { extra, colorScheme });
    const shown = (id) => moved.locator(`#session-agent-panel-${id}[aria-hidden="false"] [data-chat-scroller]`);
    await openReview(moved);
    await moved.keyboard.press("Meta+Alt+Shift+O");
    await moved.getByRole("separator", { name: "Resize tab panes" }).waitFor();
    await shown("a1").waitFor();
    await shown("a2").waitFor();
    const [one, two] = [await shown("a1").boundingBox(), await shown("a2").boundingBox()];
    assert.ok(two.x + two.width <= one.x + 1, "the moved chat is on the right, the other on the left");
    await keep(moved);
    const side0 = await focusedSide(moved);
    await moved.keyboard.press("Meta+Alt+]");
    await moved.waitForFunction((was) => (document.activeElement.getBoundingClientRect().left < 800 ? "left" : "right") !== was, side0);
    assert.deepEqual(await kept(moved), [true, true], "both chats stay mounted when the other takes the focus");
    await moved.reload();
    await moved.getByTestId("workspace-panes").waitFor();
    await shown("a1").waitFor();
    await shown("a2").waitFor();
    console.log(`ok  ${colorScheme}: ⌘⌥⇧O puts two chats side by side, ⌘⌥] moves between them, and they are there after a restart`);
    await moved.close();
  }
} finally {
  await browser.close();
  server.close();
}
if (failed) process.exit(1);
