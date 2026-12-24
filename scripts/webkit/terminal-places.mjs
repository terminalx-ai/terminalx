#!/usr/bin/env node
// A session's terminals are at the foot of the right panel and in the drawer
// under the chat, with the same tabs. A shell has one live screen, so it is
// drawn in one place at a time: the other says where it is, and Show here
// moves the same screen over, with what was on it. In light and dark.
// A shell's tab turns its icon into the close button: when pointed at, when
// the button has the focus, always in screen reader mode, and with no pointer
// to hover on the selected tab only, so a tap on another tab's icon picks it.
//
//   pnpm build && pnpm exec playwright install webkit && node scripts/webkit/terminal-places.mjs
// Set WEBKIT_LAYOUT_SCREENSHOTS to a directory to also save a picture of each theme.
import { FOCUS_NEXT, launch, open, openConversation, report, serve } from "./harness.mjs";

const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS;

function setup() {
  localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarOpen: true, panelOpen: true, panelTerminalHeight: 260, terminalDrawerHeight: 240 }));
  const { answers } = window.__PW_STUB__;
  const session = answers.list_sessions[0];
  session.tabs.forEach((tab) => { tab.status = "idle"; });
  const shell = (n) => ({ id: `${session.id}:dock-${n}`, sessionId: session.id, title: `Terminal ${n}`, cwd: session.cwd, exited: false, docked: true, created: new Date().toISOString() });
  Object.assign(answers, {
    load_tab_events: [], tab_pane: null, ensure_tab_started: null, browser_pages: [], set_active_tab: null,
    pty_shells: [shell(1), shell(2)], pane_agents: [], pty_detach_all: null, pty_detach: null, pty_ack: null, pty_resize: null, pty_write: null,
    pty_attach_sized: () => null, workspace_ports: [], action_states: () => [], workspace_setup: () => [],
  });
}

/** Each shell tab of the drawer: whether its close button shows and takes a press, and whether its icon shows. */
const closers = (page) => page.getByTestId("drawer-terminal").locator("[data-dock-tab]").evaluateAll((tabs) => tabs.map((tab) => {
  const close = getComputedStyle(tab.querySelector("[data-dock-close]"));
  return { close: close.opacity === "1" && close.pointerEvents !== "none", icon: getComputedStyle(tab.querySelector('[role="tab"] svg')).visibility !== "hidden" };
}));
const CLOSE = { close: true, icon: false };
const ICON = { close: false, icon: true };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The close button of a shell's tab, with a mouse, by touch and in screen reader mode. */
async function closeButtons(browser, url) {
  const visit = async ({ touch = false, reader = false } = {}) => {
    const extra = `(${setup})(); window.__KILLED__ = []; window.__PW_STUB__.answers.pty_kill = ({ id }) => { window.__KILLED__.push(id); return null; }; window.__PW_STUB__.answers.pty_busy = () => [];
      localStorage.setItem("raccoon.prefs", JSON.stringify({ ...JSON.parse(localStorage.getItem("raccoon.prefs")), panelOpen: false, terminalDrawerOpen: true, screenReaderMode: ${reader} }));`;
    const newPage = browser.newPage;
    if (touch) browser.newPage = (options) => newPage({ ...options, hasTouch: true, isMobile: true });
    const page = await open(browser, url, { cloud: false, localProjects: 1, localSession: true }, { width: 1440, height: 900 }, { extra, colorScheme: "dark" }).finally(() => { browser.newPage = newPage; });
    await openConversation(page, "Local long session");
    const drawer = page.getByTestId("drawer-terminal");
    await drawer.locator(".xterm").first().waitFor();
    await drawer.getByRole("tab", { name: "Terminal 2", exact: true }).click();
    await page.mouse.move(5, 5);
    await page.waitForTimeout(300);
    const selected = () => drawer.getByRole("tab", { selected: true }).textContent();
    const icon = (n) => drawer.getByRole("tab", { name: `Terminal ${n}`, exact: true }).locator("svg").boundingBox().then((box) => [box.x + box.width / 2, box.y + box.height / 2]);
    return { page, drawer, selected, icon, killed: () => page.evaluate(() => window.__KILLED__) };
  };
  const [mouse, touch, reader] = [await visit(), await visit({ touch: true }), await visit({ reader: true })];

  const idle = await closers(mouse.page);
  await mouse.page.mouse.move(...await mouse.icon(1));
  await mouse.page.waitForTimeout(250);
  const pointed = await closers(mouse.page);
  await mouse.page.mouse.move(5, 5);
  await mouse.drawer.getByRole("tab", { name: "Terminal 2", exact: true }).focus();
  await mouse.page.keyboard.press(FOCUS_NEXT);
  await mouse.page.waitForTimeout(250);
  const focused = { on: await mouse.page.evaluate(() => document.activeElement?.getAttribute("aria-label")), tabs: await closers(mouse.page) };
  await mouse.page.mouse.click(...await mouse.icon(1));
  await mouse.page.waitForTimeout(400);
  const ended = await mouse.killed();

  const resting = await closers(touch.page);
  await touch.page.touchscreen.tap(...await touch.icon(1));
  await touch.page.waitForTimeout(400);
  const tapped = { selected: await touch.selected(), killed: await touch.killed(), tabs: await closers(touch.page) };
  await touch.page.touchscreen.tap(...await touch.icon(1));
  await touch.page.waitForTimeout(400);
  const again = await touch.killed();
  const read = await closers(reader.page);
  await Promise.all([mouse, touch, reader].map(({ page }) => page.close()));
  return report("terminal-places close buttons", {
    "with a mouse every tab shows its icon": same(idle, [ICON, ICON]),
    "the tab pointed at shows its close button": same(pointed, [CLOSE, ICON]),
    "the close button comes after its tab and shows with the focus": focused.on === "Close Terminal 2" && same(focused.tabs, [ICON, CLOSE]),
    "a click on it ends that shell": ended.length === 1 && ended[0].endsWith("dock-1"),
    "by touch only the selected tab shows one": same(resting, [ICON, CLOSE]),
    "a tap on another tab's icon picks it and ends nothing": tapped.selected === "Terminal 1" && tapped.killed.length === 0 && same(tapped.tabs, [CLOSE, ICON]),
    "a second tap, on the close button now there, ends it": again.length === 1 && again[0].endsWith("dock-1"),
    "in screen reader mode every tab shows one": same(read, [CLOSE, CLOSE]),
  }, { idle, pointed, focused, ended, resting, tapped, again, read });
}

const server = await serve();
let browser;
let failed = 0;
try {
  browser = await launch();
  failed += await closeButtons(browser, server.url);
  for (const colorScheme of ["light", "dark"]) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true }, { width: 1440, height: 900 }, { extra: `(${setup})()`, colorScheme });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await openConversation(page, "Local long session");
    const panel = page.getByTestId("panel-terminal");
    const drawer = page.getByTestId("drawer-terminal");
    const settle = () => page.waitForTimeout(500);
    const state = () => page.evaluate(() => {
      const seen = (el) => !!el && el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility !== "hidden";
      const read = (id) => {
        const dock = document.querySelector(`[data-testid="${id}"]`);
        return {
          tabs: [...(dock?.querySelectorAll('[role="tab"]') ?? [])].map((tab) => tab.textContent.trim()),
          live: [...(dock?.querySelectorAll(".xterm") ?? [])].filter(seen).length,
          marked: [...(dock?.querySelectorAll(".xterm") ?? [])].some((el) => seen(el) && el === window.__SCREEN__),
          elsewhere: [...(dock?.querySelectorAll('[data-testid="terminal-elsewhere"]') ?? [])].filter(seen).length,
          spills: dock ? dock.scrollWidth - dock.clientWidth > 1 : false,
        };
      };
      return { panel: read("panel-terminal"), drawer: read("drawer-terminal"), page: document.documentElement.scrollWidth - innerWidth };
    });

    await panel.waitFor();
    const folded = await state();
    await page.getByTestId("header-terminal-drawer-toggle").click();
    await drawer.locator(".xterm").first().waitFor();
    await drawer.getByRole("tab", { name: "Terminal 1", exact: true }).click();
    await settle();
    await drawer.locator(".xterm").filter({ visible: true }).first().evaluate((el) => { window.__SCREEN__ = el; });
    await panel.getByRole("tab", { name: "Terminal 2", exact: true }).click();
    await settle();
    const both = await state();
    if (shots) await page.screenshot({ path: `${shots}/terminal-places-${colorScheme}.png` });
    // The shell of the drawer, asked for in the panel by its tab: the same screen moves.
    await panel.getByRole("tab", { name: "Terminal 1", exact: true }).click();
    await settle();
    const moved = await state();
    if (shots) await page.screenshot({ path: `${shots}/terminal-places-moved-${colorScheme}.png` });
    await drawer.getByRole("button", { name: "Show here" }).click();
    await settle();
    const back = await state();
    // With the panel closed, the drawer has them all.
    await page.getByTestId("right-panel-close").click();
    await settle();
    const alone = await state();

    const names = ["Setup", "Run", "Terminal 1", "Terminal 2", "Device"];
    failed += report(`terminal-places ${colorScheme}`, {
      "the right panel has its dock, folded to its tabs": JSON.stringify(folded.panel.tabs) === JSON.stringify(names) && folded.panel.live === 0,
      "both places have the same tabs": JSON.stringify(both.panel.tabs) === JSON.stringify(names) && JSON.stringify(both.drawer.tabs) === JSON.stringify(names),
      "two shells are live at once, one in each place": both.panel.live === 1 && both.drawer.live === 1 && both.drawer.marked,
      "a tab picked in the panel moves the same screen there": moved.panel.marked && moved.panel.live === 1,
      "the drawer says where it went, not a blank": moved.drawer.elsewhere === 1 && moved.drawer.live === 0,
      "Show here brings it back": back.drawer.marked && back.panel.elsewhere === 1,
      "with the panel closed the drawer keeps it": alone.drawer.marked && alone.drawer.elsewhere === 0,
      "nothing spills or scrolls sideways": [both, moved, back, alone].every((s) => !s.panel.spills && !s.drawer.spills && s.page <= 0),
      "no page errors": errors.length === 0,
    }, { folded, both, moved, back, alone, errors });
    await page.close();
  }
} finally {
  await browser?.close();
  server.close();
}
if (failed) process.exit(1);
