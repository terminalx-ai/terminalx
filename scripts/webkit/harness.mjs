// Shared by the WebKit layout checks: serves the built app (`pnpm build`) and
// opens it in Playwright's WebKit with a Tauri bridge stub chosen by a fixture.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { webkit } from "playwright";

const root = fileURLToPath(new URL("../../dist/", import.meta.url));
const read = (name) => readFile(new URL(name, import.meta.url), "utf8");
const stub = `${await read("./tauri-stub.js")}\n${await read("./cloud-runtime-stub.js")}\n${await read("./local-sharing-stub.js")}`;
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".wasm": "application/wasm" };

/** Serve `dist/` on a free local port (or reuse the shared server started by run-all.mjs). */
export async function serve() {
  if (process.env.WEBKIT_DIST_URL) {
    return { url: process.env.WEBKIT_DIST_URL, close: () => {} };
  }
  const cache = new Map();
  let fallbackHtml;
  const load = async (file) => {
    const cached = cache.get(file);
    if (cached) return cached;
    try {
      const target = file.startsWith(root) ? file : join(root, "index.html");
      const entry = { type: types[extname(target)] ?? "application/octet-stream", body: await readFile(target) };
      cache.set(file, entry);
      return entry;
    } catch {
      fallbackHtml ??= { type: "text/html", body: await readFile(join(root, "index.html")) };
      return fallbackHtml;
    }
  };
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, "http://x").pathname)).replace(/^([/\\])+/, "");
    const file = join(root, path || "index.html");
    const { type, body } = await load(file);
    response.writeHead(200, { "content-type": type }).end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
}

// Pages must not play the app's attention chimes through this Mac's speakers
// while checks run: the fixtures move tabs to "waiting" and "done", and the
// sounds preference defaults to on. tone() already treats a missing audio
// device as silence, so an AudioContext that can't be built mutes it.
const muteAudio = `(() => {
  const Muted = class { constructor() { throw new Error("audio is muted in WebKit checks"); } };
  window.AudioContext = Muted;
  window.webkitAudioContext = Muted;
})();`;

// Every page is the Mac app's, whatever the host. The app picks ⌘ or Ctrl, the Mac's glass and other Mac-only
// behaviour from navigator.platform (src/lib/shortcuts.ts `isMac`, src/lib/glass.ts), and the checks press ⌘ and
// read ⌘ in labels: on a Linux runner Playwright's WebKit says "Linux x86_64" and every one of them would differ.
// So the page sees macOS's platform and a Mac user agent; the requests say the same. On a Mac both are what WebKit
// says already. What the engine itself does (its focus order, its scrollbars, its fonts) stays the host's.
// So a check presses ⌘ as "Meta", on every host. Not "ControlOrMeta": Playwright picks that key from the host it runs
// on (`process.platform === "darwin" ? "Meta" : "Control"`, playwright-core server/input.ts), so on Linux the page
// would get Ctrl, which on a Mac is not ⌘, and the shortcut would not fire (src/lib/shortcuts.ts `chordOf`).
export const MAC_PLATFORM = "MacIntel";
const MAC_OS = "Macintosh; Intel Mac OS X 10_15_7";
const macUserAgent = (agent) => agent.replace(/\([^)]*\)/, `(${MAC_OS})`);
const forceMac = `(() => {
  const agent = navigator.userAgent.replace(/\\([^)]*\\)/, ${JSON.stringify(`(${MAC_OS})`)});
  const version = navigator.appVersion.replace(/\\([^)]*\\)/, ${JSON.stringify(`(${MAC_OS})`)});
  for (const [name, value] of [["platform", ${JSON.stringify(MAC_PLATFORM)}], ["userAgent", agent], ["appVersion", version]]) {
    Object.defineProperty(Navigator.prototype, name, { get: () => value, configurable: true });
  }
})();`;

// The other way round, for what only Windows draws: the window's own buttons at the top right (WindowControls.tsx) and
// Ctrl and Alt in labels. The desktop app names its system before any page script (`platform_profile.rs`), and the page
// reads that first (src/lib/platform.ts), so this says both. It runs after `forceMac`. The engine stays WebKit: what
// WebView2 itself does is not seen here.
const asWindows = `(() => {
  window.__TERMINALX_PLATFORM__ = "windows";
  Object.defineProperty(Navigator.prototype, "platform", { get: () => "Win32", configurable: true });
})();`;

/**
 * The key that moves focus to the next button. That is the engine's, so the host's: WebKit on macOS skips buttons on
 * Tab unless macOS has keyboard navigation turned on, and reaches them with Option+Tab; on Linux Tab reaches them.
 */
export const FOCUS_NEXT = process.platform === "darwin" ? "Alt+Tab" : "Tab";

/** Probe the macOS-normalized WebKit user agent once per shard on Linux (reused via WEBKIT_MAC_UA). */
export async function probeMacUserAgent() {
  if (process.platform === "darwin") return undefined;
  if (process.env.WEBKIT_MAC_UA) return process.env.WEBKIT_MAC_UA;
  const browser = await webkit.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const agent = await page.evaluate(() => navigator.userAgent);
    await context.close();
    return macUserAgent(agent);
  } finally {
    await browser.close();
  }
}

/** WebKit with every page and context it opens muted and on macOS (above). Takes webkit.launch's options. */
export async function launch(options) {
  const browser = await webkit.launch(options);
  // Elsewhere the requests carry this WebKit's own user agent with the Mac's in its brackets; on a Mac it is one already.
  const userAgent = process.platform === "darwin" ? undefined : process.env.WEBKIT_MAC_UA || macUserAgent(await browser.newContext().then(async (context) => {
    const page = await context.newPage();
    const agent = await page.evaluate(() => navigator.userAgent);
    await context.close();
    return agent;
  }));
  const mac = (args) => (userAgent ? [{ userAgent, ...args[0] }, ...args.slice(1)] : args);
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await newContext(...mac(args));
    await context.addInitScript(muteAudio);
    await context.addInitScript(forceMac);
    return context;
  };
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => {
    const page = await newPage(...mac(args));
    await page.addInitScript(muteAudio);
    await page.addInitScript(forceMac);
    return page;
  };
  return browser;
}

/** The first-run setup guide has had its turn, unless a check says where it stands: every other one is about the app behind it. */
const GUIDE_SKIPPED = `{
  const prefs = JSON.parse(localStorage.getItem("raccoon.prefs") ?? "{}");
  if (!prefs.onboardingStatus) localStorage.setItem("raccoon.prefs", JSON.stringify({ ...prefs, onboardingStatus: "dismissed" }));
}`;

/**
 * A page of the app with `fixture` behind its Tauri bridge. `extra` is a
 * script run after the stub (to add answers or saved prefs), and
 * `colorScheme` the system appearance the page sees, and `reducedMotion`
 * ("reduce") the system's Reduce motion. `recordVideo` is Playwright's own:
 * the page is filmed, and the film is there once the page is closed.
 * `platform: "windows"` draws the page as the Windows app; without it every page is the Mac's.
 */
export async function open(browser, url, fixture, viewport, { extra = "", colorScheme, locale, reducedMotion, waitUntil = "load", navigationTimeout, now, recordVideo, platform } = {}) {
  const page = await browser.newPage({ viewport, ...(colorScheme ? { colorScheme } : {}), ...(locale ? { locale } : {}), ...(reducedMotion ? { reducedMotion } : {}), ...(recordVideo ? { recordVideo } : {}) });
  if (process.env.WEBKIT_TIMEOUT_MS) page.setDefaultTimeout(Number(process.env.WEBKIT_TIMEOUT_MS));
  // `now`: the page's Date reads this one instant (timers still run), before the fixture's script asks it the time.
  if (now) await page.clock.setFixedTime(now);
  if (platform === "windows") await page.addInitScript(asWindows);
  await page.addInitScript(`window.__PW_FIXTURE__ = ${JSON.stringify(fixture)};\n${stub}\n${extra}\n${GUIDE_SKIPPED}`);
  await page.goto(url, { waitUntil, timeout: navigationTimeout });
  return page;
}

/** Print each check and return how many failed. */
export function report(name, checks, detail) {
  let failed = 0;
  for (const [check, ok] of Object.entries(checks)) {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${check}`);
    if (!ok) failed++;
  }
  if (failed && detail !== undefined) console.log(JSON.stringify(detail));
  return failed;
}

/**
 * The sidebar, once the app has drawn it. Since the chat-first sidebar (#484)
 * there is no tree: the conversations are a `nav` (`conversation-list`) under
 * the titlebar and the destinations, above the account row.
 */
export async function sidebar(page) {
  const rail = page.locator('[data-testid="sidebar-rail"]');
  await rail.waitFor();
  return rail;
}

/**
 * Open session `sessionId` as the native menu does (`open_session`) and resolve with its view, `main` named `name`.
 * The app sets its listener only once its sessions are listed (`bootSessions`), and drops the event before that
 * (`openTarget`), so this waits for the listener and then sends the event once. It is never sent again: an app that
 * needed it twice would fail here rather than be hidden by a retry (PRO-498).
 */
export async function openSession(page, sessionId, name, { timeout = 30_000 } = {}) {
  await page.waitForFunction(() => window.__PW_STUB__.listeners("open_session") > 0, null, { timeout });
  await page.evaluate((id) => window.__PW_STUB__.emit("open_session", { sessionId: id }), sessionId);
  const view = page.getByRole("main", { name });
  await view.waitFor({ timeout });
  return view;
}

/** Moves the pointer to the middle of `target` over everything on the way, as a hand does. */
export async function walkTo(target) {
  const box = await target.boundingBox();
  await target.page().mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
}

/**
 * Show the bot's page in the right panel of its chat (`view`, as `openSession` gives it): the panel opened by the
 * header's own button when it is closed, on the Bot tab. `tab` is one of that page's: home, chats, connectors, files.
 */
export async function openBotPanel(view, tab = null) {
  const panel = view.locator("[data-right-panel]");
  if (!(await panel.isVisible())) await view.getByTestId("header-panel-toggle").click();
  await view.getByTestId("panel-core-tab-bot").click();
  // The pointer goes on in several steps, as a hand does: resting on the tab it keeps that tab's tooltip open over the
  // page's own tabs, and after a single step the tooltip still waits to see where the pointer goes.
  const tooltip = view.page().getByRole("tooltip").first();
  await view.page().mouse.move(1, 1, { steps: 12 });
  for (let at = 2; at < 40 && await tooltip.isVisible(); at++) {
    await view.page().mouse.move(at, 1);
    await view.page().waitForTimeout(50);
  }
  if (await tooltip.isVisible()) {
    const focused = await view.getByTestId("panel-core-tab-bot").evaluate((element) => element === document.activeElement);
    throw new Error(`The tooltip of the Bot tab stays open though the pointer is away (the tab has the focus: ${focused})`);
  }
  const page = panel.getByTestId("bot-inspector-panel");
  await page.waitFor();
  // Its space opens from nothing: what is measured next is measured once it is still.
  await view.getByTestId("panel-presence").evaluate((element) => Promise.all(element.getAnimations({ subtree: true }).filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {}))));
  if (tab) {
    // The pointer walks there, as a hand does: at rest on the panel's tab it holds that tab's tooltip open, over these.
    await walkTo(page.getByTestId(`inspector-tab-${tab}`));
    await page.getByTestId(`inspector-tab-${tab}`).click();
  }
  return page;
}

/**
 * Open a conversation from the sidebar by its name. In the project view a row
 * alone on its branch is named "<branch>, <title>" ("No branch, …" until the
 * branch is known); in the flat list it is named by its title alone. Resolves
 * once the session header or workspace tab strip is visible.
 */
export async function openConversation(page, title) {
  await sidebar(page);
  const list = page.locator('[data-testid="conversation-list"]');
  await list.getByRole("button", { name: new RegExp(`(^|, )${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }).first().click();
  await page.locator('main header [data-testid="session-title"], [role="tablist"][aria-label="Workspace tabs"]').first().waitFor();
}

/**
 * Open the Bots page by its shortcut (⇧⌘J). Bots is not among the sidebar's destinations since bad3aeae5: the sidebar
 * has the section of bots alone, whose rows open a bot, not the page.
 */
export async function openBotsPage(page) {
  const rail = await sidebar(page);
  await rail.locator('[data-testid="bots-sidebar-section"]').waitFor();
  await page.keyboard.press("Meta+Shift+J");
  await page.locator('main [data-testid="bots-header"]').waitFor();
  return rail;
}

/** Init script snippet enabling legacy sidebar destinations and row extras for feature checks. */
export const LEGACY_SIDEBAR_SCRIPT = `localStorage.setItem("terminalx.sidebar.visibility", ${JSON.stringify(JSON.stringify({
  showOverview: true,
  showIssues: true,
  showBots: true,
  showCustomizations: false,
  showWorkerSessions: true,
  projectHeaderOpensOverview: true,
  showStatusMarks: true,
  showStatusPills: true,
  showDraftPreview: true,
  showRowExtras: true,
  showNavKeycaps: true,
  showPinnedHeader: true,
  showAccountFooter: true,
}))});`;

/** Init script snippet enabling the optional bottom StatusBar for status-bar checks. */
export const STATUS_BAR_SCRIPT = `localStorage.setItem("terminalx.shell.visibility", ${JSON.stringify(JSON.stringify({ showStatusBar: true }))});`;

/**
 * Open the Settings modal (if not already open), select a primary nav section
 * (or a project row when `group` is `"Projects"`), and optionally click a
 * secondary sub-tab inside that section.
 */
export async function openSettingsSection(page, primaryTab, { subTab, group } = {}) {
  const settings = page.getByRole("main", { name: "Settings", exact: true });
  const nav = settings.getByRole("navigation", { name: "Settings sections" });
  if (!(await nav.isVisible().catch(() => false))) {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await nav.waitFor();
  }
  const scope = group ? nav.getByRole("group", { name: group, exact: true }) : nav;
  if (group === "Projects" && primaryTab !== "Projects" && !(primaryTab instanceof RegExp && primaryTab.test("Projects"))) {
    const toggle = scope.locator('button[aria-controls="settings-projects-list"]');
    await toggle.waitFor();
    if ((await toggle.getAttribute("aria-expanded")) === "false") {
      await toggle.click();
    }
  }
  if (group === "Organizations" && primaryTab !== "Organizations" && !(primaryTab instanceof RegExp && primaryTab.test("Organizations"))) {
    const toggle = scope.locator('button[aria-controls="settings-organizations-list"]');
    await toggle.waitFor();
    if ((await toggle.getAttribute("aria-expanded")) === "false") {
      await toggle.click();
    }
  }
  const primary = typeof primaryTab === "string"
    ? scope.getByRole("button", { name: primaryTab, exact: true })
    : scope.getByRole("button", { name: primaryTab });
  await primary.click();
  if (subTab) {
    const tabButton = typeof subTab === "string"
      ? settings.getByRole("tab", { name: subTab, exact: true })
      : settings.getByRole("tab", { name: subTab });
    await tabButton.click();
  }
  return { settings, nav };
}

/**
 * Open a core tab (`changes`, `branch`, `files`, `swarm`, `browser`, `ports`, `computer`)
 * or hub tab (`terminal`) in the dynamic RightPanel.
 */
export async function openRightPanelTab(page, id) {
  const core = page.getByTestId(`panel-core-tab-${id}`);
  if (await core.isVisible().catch(() => false)) {
    await core.click();
    return core;
  }
  const hub = id === "terminal"
    ? page.locator('[data-testid^="panel-terminal-tab-"]:not([data-testid^="panel-terminal-tab-close-"])').first()
    : page.getByTestId(`panel-hub-tab-${id}`);
  if (await hub.isVisible().catch(() => false)) {
    await hub.click();
    return hub;
  }
  // With no tab open the panel is the launcher itself, and has no + beside its tabs.
  await page.locator('[data-testid="right-panel-new-tab-hub"], [data-testid="right-panel-new-tab"]').first().waitFor();
  if (!(await page.getByTestId("right-panel-new-tab-hub").isVisible().catch(() => false))) {
    await page.getByTestId("right-panel-new-tab").click();
  }
  const action = page.getByTestId(`hub-open-${id}`);
  if (await action.isVisible().catch(() => false)) {
    await action.click();
  } else {
    await page.getByTestId("hub-overflow-menu").click();
    await page.locator(`[data-testid="hub-menu-${id}"], [data-testid="hub-open-${id}"]`).first().click();
  }
  const opened = id === "terminal" ? hub : core;
  await opened.waitFor();
  return opened;
}

/** Ensure the right panel's terminal dock is visible (and unfolded when collapsed without a connected-device badge). */
export async function showLegacyBottomDock(page) {
  const dock = page.getByTestId("panel-terminal");
  if (await dock.isVisible().catch(() => false)) {
    const showBtn = dock.getByRole("button", { name: "Show terminal", exact: true });
    if (await showBtn.isVisible().catch(() => false)) {
      const hasLiveShell = (await dock.locator('[role="tablist"] button[aria-label^="Close "]').count()) > 0;
      if (hasLiveShell) {
        await showBtn.click();
      } else {
        await dock.getByRole("tab", { name: /^Setup/ }).click();
      }
    }
    return;
  }
  if (await page.getByTestId("machine-terminal-dock").isVisible().catch(() => false)) return;
  const wasOnHub = await page.getByTestId("right-panel-new-tab-hub").isVisible().catch(() => false);
  if (!wasOnHub) {
    await page.getByTestId("right-panel-new-tab").click();
  }
  await page.getByTestId("hub-overflow-menu").click();
  await page.getByTestId("hub-toggle-legacy-dock").click();
  if (!wasOnHub && await page.getByTestId("right-panel-new-tab-hub").isVisible().catch(() => false)) {
    await page.getByTestId("right-panel-new-tab").click();
  }
}

/** Open the session composer's `+` popover menu if not already open. */
export async function openComposerPlus(page, scope = page) {
  const popover = page.getByTestId("composer-plus-popover");
  if (!(await popover.isVisible().catch(() => false))) {
    await scope.getByTestId("composer-options-menu").click();
    await popover.waitFor();
  }
  return popover;
}

/**
 * Bring the open session's conversation named `label` to the front. The centre column has had no row of tabs since
 * 3a43c2eda, and the sidebar lists a local session once, whatever its tabs (695cf9be7): a conversation other than the
 * one in front is reached from the command palette, which lists it as "<session> › <label>". Resolves once
 * the palette has closed and a conversation is on screen.
 */
export async function openAgentTab(page, label) {
  await page.keyboard.press("Meta+K");
  const palette = page.getByRole("dialog");
  await palette.locator("input").fill(label);
  await palette.getByRole("option", { name: new RegExp(`› ${escapeRegExp(label)}`) }).first().click();
  await palette.waitFor({ state: "hidden" });
  // One chat fills the centre; in a split view each has a pane of its own.
  await page.locator('main [role="tabpanel"]:not([aria-hidden="true"]), main [data-testid^="split-pane-header-"]').first().waitFor();
  // Then until it holds still. A chat just brought up lays out its transcript and follows its end, and the focus comes
  // back from the palette: a scroll made meanwhile is undone, and a key pressed goes elsewhere.
  await page.waitForFunction(() => {
    const said = JSON.stringify([...document.querySelectorAll("main [data-chat-scroller]")].map((node) => [node.scrollHeight, node.scrollTop, node.clientHeight]));
    const last = window.__PW_SETTLED__;
    if (!last || last.said !== said || last.focus !== document.activeElement) window.__PW_SETTLED__ = { said, focus: document.activeElement, since: performance.now() };
    return performance.now() - window.__PW_SETTLED__.since >= 400;
  });
  await page.evaluate(() => { delete window.__PW_SETTLED__; });
}

/** Press the row with test id `row` of "Split pane" in the title bar's ⋮ menu: a layout, a split, or the way out of one. */
export async function pressSplit(page, row) {
  await page.getByTestId("session-menu-trigger").click();
  await page.getByTestId("session-menu-split-pane").click();
  await pressInSubmenu(page, page.getByTestId(row));
  await page.getByTestId("session-menu").waitFor({ state: "detached" });
}

/**
 * Wait until the panel `locator` finds holds still: its entrance has ended, and its box and its buttons' have kept
 * their places for 200 ms. Call it before measuring a sheet or drawer that slides in. WebKit moves a running animation
 * on between two reads of one script, so in a slide a button read later stands further along than one read before it,
 * and two that are 6 px apart on screen seem to overlap.
 */
export async function heldStill(locator) {
  await locator.evaluate((panel) => new Promise((resolve) => {
    let last, since;
    const look = () => {
      const moving = panel.getAnimations().some((animation) => animation.playState !== "finished" && animation.effect?.getComputedTiming().iterations !== Infinity);
      const said = JSON.stringify([panel, ...panel.querySelectorAll("button")].map((node) => { const { x, y, width, height } = node.getBoundingClientRect(); return [x, y, width, height]; }));
      if (moving || said !== last) [last, since] = [said, performance.now()];
      if (performance.now() - since >= 200) resolve();
      else setTimeout(look, 50);
    };
    look();
  }));
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Open a cloud session by its title. The chat-first sidebar (#484) lists no
 * cloud workspaces, so the way in is the command palette: "Go to cloud
 * session…" narrows it to cloud sessions, and the title picks one. Resolves
 * once the session header names it; what the session then shows (lease,
 * transcript) is each check's own to wait for.
 */
export async function openCloudSession(page, title) {
  await sidebar(page);
  await page.keyboard.press("Meta+K");
  const palette = page.getByRole("dialog");
  await palette.locator("input").fill("Go to cloud session");
  await palette.getByRole("option", { name: /^Go to cloud session/ }).click();
  await palette.getByRole("option", { name: new RegExp(escapeRegExp(title)) }).first().click();
  await page.locator('main header [data-testid="session-title"]').filter({ hasText: title }).waitFor();
}

/**
 * What shows through a floating panel (PRO-336). The panel's own content is
 * hidden, its box inside the rounded corners captured, and every pixel
 * compared with the panel's colour: text or rows from behind it show up as
 * pixels that differ. `ink` is the colour of the panel's quietest text
 * (`text-muted-foreground`), and `contrast` that colour's WCAG ratio against
 * what the capture found. Turn glass mode on first to test the Mac look.
 */
export async function throughPanel(page, panel) {
  const box = await panel.evaluate(async (node) => {
    await Promise.all(node.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {})));
    node.setAttribute("data-panel-probe", "");
    const raw = node.getBoundingClientRect();
    let left = raw.left, top = raw.top, right = raw.right, bottom = raw.bottom;
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (/^(auto|scroll|hidden|clip)$/.test(style.overflowX)) {
        const pr = parent.getBoundingClientRect();
        const bl = parseFloat(style.borderLeftWidth) || 0;
        left = Math.max(left, pr.left + bl);
        right = Math.min(right, pr.left + bl + parent.clientWidth);
      }
      if (/^(auto|scroll|hidden|clip)$/.test(style.overflowY)) {
        const pr = parent.getBoundingClientRect();
        const bt = parseFloat(style.borderTopWidth) || 0;
        top = Math.max(top, pr.top + bt);
        bottom = Math.min(bottom, pr.top + bt + parent.clientHeight);
      }
    }
    const inset = Math.max(8, parseFloat(getComputedStyle(node).borderTopLeftRadius) || 0);
    return { x: left + inset, y: top + inset, width: Math.max(1, right - left - inset * 2), height: Math.max(1, bottom - top - inset * 2) };
  });
  const style = await page.addStyleTag({ content: "[data-panel-probe] * { visibility: hidden !important; }" });
  const png = await page.screenshot({ clip: box, animations: "disabled", scale: "css" });
  await style.evaluate((node) => node.remove());
  return panel.evaluate(async (node, data) => {
    node.removeAttribute("data-panel-probe");
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const counts = new Map();
    for (let i = 0; i < pixels.length; i += 4) {
      const key = (pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2];
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const key = [...counts].sort((a, b) => b[1] - a[1])[0][0];
    const ground = [key >> 16, (key >> 8) & 255, key & 255];
    let differing = 0;
    let spread = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const off = Math.max(...[0, 1, 2].map((c) => Math.abs(pixels[i + c] - ground[c])));
      spread = Math.max(spread, off);
      if (off > 2) differing++;
    }
    const swatch = document.createElement("span");
    swatch.className = "text-muted-foreground";
    node.append(swatch);
    context.fillStyle = getComputedStyle(swatch).color;
    swatch.remove();
    context.fillRect(0, 0, 1, 1);
    const ink = [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    const luminance = (rgb) => rgb.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const [hi, lo] = [luminance(ink), luminance(ground)].sort((a, b) => b - a);
    return {
      ground: `rgb(${ground.join(" ")})`,
      ink: `rgb(${ink.join(" ")})`,
      /** Share of the panel's pixels that are not its own colour. */
      showsThrough: differing / (pixels.length / 4),
      spread,
      contrast: Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100,
      backdrop: getComputedStyle(node).backdropFilter || getComputedStyle(node).webkitBackdropFilter || "none",
    };
  }, png.toString("base64"));
}

/**
 * Press an item of an open submenu as a hand does: over to it in steps. A pointer that jumps there has no direction, and
 * the menu takes that for leaving.
 */
export async function pressInSubmenu(page, item) {
  await item.waitFor();
  const box = await item.boundingBox();
  const opener = page.locator('[role="menuitem"][aria-haspopup="menu"][data-state="open"]').last();
  // A narrow window lists the choices in the first menu, where there is no path to keep to.
  if (!await opener.count()) return item.click();
  const line = await opener.boundingBox();
  // Straight across first, then down: on the way it is over no other line of the first menu.
  const x = box.x + box.width / 2;
  await page.mouse.move(x, line.y + line.height / 2, { steps: 10 });
  await page.mouse.move(x, box.y + box.height / 2, { steps: 5 });
  await item.click();
}
