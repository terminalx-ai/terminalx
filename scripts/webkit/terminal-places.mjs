#!/usr/bin/env node
// A session's terminals are at the foot of the right panel and in the drawer
// under the chat, with the same tabs. A shell has one live screen, so it is
// drawn in one place at a time: the other says where it is, and Show here
// moves the same screen over, with what was on it. In light and dark.
//
//   pnpm build && pnpm exec playwright install webkit && node scripts/webkit/terminal-places.mjs
// Set WEBKIT_LAYOUT_SCREENSHOTS to a directory to also save a picture of each theme.
import { launch, open, openConversation, report, serve } from "./harness.mjs";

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

const server = await serve();
let browser;
let failed = 0;
try {
  browser = await launch();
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

    const same = ["Setup", "Run", "Terminal 1", "Terminal 2", "Device"];
    failed += report(`terminal-places ${colorScheme}`, {
      "the right panel has its dock, folded to its tabs": JSON.stringify(folded.panel.tabs) === JSON.stringify(same) && folded.panel.live === 0,
      "both places have the same tabs": JSON.stringify(both.panel.tabs) === JSON.stringify(same) && JSON.stringify(both.drawer.tabs) === JSON.stringify(same),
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
