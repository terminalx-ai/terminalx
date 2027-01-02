#!/usr/bin/env node
// PRO-468: a bot's chat in real WebKit, at 1440×900 and at the scaled 1280×800, dark and light. It is drawn as any
// session: the same header, right panel and terminal, checked against a session beside it. The header names the bot in
// the project's place, with New chat first among its buttons; the panel's Bot tab has four pages; a paused bot has a
// banner with Resume, and Pause or Resume in the menu of its sidebar row. Nothing overlaps, nothing leaves the window.
// PRO-478: Settings → the settings drawer with the bot's settings.
// Then the smallest window (760×520) as Windows draws it, with the window's own buttons in the title row: they stay whole
// and pressable whatever tab the panel shows and on a page with no chat, and names and notices stay readable.
// Run after pnpm build: node scripts/webkit/bot-chat.mjs
// BOT_CHAT_SHOTS=<dir> saves a screenshot of each case.
import { launch, open, openSession, report, serve, sidebar, openBotPanel, openRightPanelTab, walkTo } from "./harness.mjs";

const shots = process.env.BOT_CHAT_SHOTS;
const server = await serve();
const browser = await launch();
let failed = 0;

const fixture = (paused) => `
  const backend = window.__PW_STUB__;
  const at = new Date().toISOString();
  const tab = (id) => ({ id, harness: "claude", model: "", permissionMode: "bypassPermissions", status: "idle", created: at, modified: at });
  const chat = (id, title, bot, extra = {}) => ({ id, kind: "quick", projectPath: "/scratch/" + id, cwd: "/home/.raccoon/bots/b1", title, created: at, modified: at,
    archived: false, pinned: false, worktreeRemoved: false, tabs: [tab(id + "-t")], activeTab: id + "-t", bot, ...extra });
  backend.answers.list_sessions = [
    chat("bot-home", "Home chat", { id: "b1", home: true }),
    chat("bot-other", "Chat with Kestrel", { id: "b1" }),
    chat("bot-slack", "Is the release ready?", { id: "b1" }, { botChannel: { kind: "slack", label: "#releases", url: "https://example.test/c1" } }),
    chat("bot-started", "Move the macOS jobs to our own runner", null, { kind: undefined, projectPath: "/repos/p0", cwd: "/repos/p0", parent: { sessionId: "bot-home" } }),
  ];
  backend.answers.load_tab_events = () => [];
  backend.answers.experimental_settings = { nativeCodex: false, bots: true };
  const bot = { id: "b1", slug: "kestrel", name: "Kestrel", roleTitle: "CTO", roleTemplateId: "cto", harness: "claude", model: "", access: "full", runsOn: "thisMac",
    reportsTo: "owner", worksIn: ["personal"], created: at, modified: at${paused ? ', paused: { at, by: "owner" }' : ""} };
  backend.answers.bot_list = { revision: 1, bots: [bot], unreadable: 0 };
  backend.answers.bot_home_chat = () => backend.answers.list_sessions[0];
`;

const box = (locator) => locator.evaluate((element) => {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
});
const inside = (inner, outer) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;

/** The window's own buttons that cannot be seen whole and pressed in their middle, and any that is missing. */
const windowButtonsOff = (page) => page.evaluate(() => ["Minimize", "Close"].flatMap((name) => {
  const button = [...document.querySelectorAll('[data-testid="window-controls"] button')].find((node) => node.getAttribute("aria-label") === name);
  if (!button) return [`${name} is missing`];
  const rect = button.getBoundingClientRect();
  let right = innerWidth;
  for (let parent = button.parentElement; parent; parent = parent.parentElement) {
    if (getComputedStyle(parent).overflowX !== "visible") right = Math.min(right, parent.getBoundingClientRect().right);
  }
  if (rect.right > right + 0.5) return [`${name} ends at ${Math.round(rect.right)}, cut at ${Math.round(right)}`];
  return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)) ? [] : [`${name} is covered`];
}));

const smallestFixture = `${fixture(false)}
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const sessions = backend.answers.list_sessions;
  sessions.find((entry) => entry.id === "bot-slack").tabs[0].status = "in_progress";
  backend.answers.bots_needs_you = { entries: [], counts: [], suggestions: [], undelivered: [{ botId: "b1", number: 12, count: 1, kind: "comment", error: "", at }] };
  backend.answers.bot_items = { botId: "b1", revision: 1, items: [], unreadable: 0 };
  backend.answers.bot_chat_apps = { services: [{ service: "slack", connected: true, state: "connected", why: "", account: { name: "Example" }, links: [], code: null }], messages: [], alsoTo: [] };
  backend.answers.gh_connection_status = { state: "connected", details: null };
  backend.answers.linear_status = { connected: false };
  // A session of a project whose answer a restart cut off, and which goes on by itself.
  const event = (seq, payload) => ({ id: "e" + seq, seq, sessionId: "bot-started", tabId: "bot-started-t", harness: "claude", ts: ago(5), messageTs: ago(5), payload });
  backend.answers.load_tab_events = ({ sessionId }) => sessionId !== "bot-started" ? [] : [
    event(1, { type: "user_message", text: "Move the jobs.", queued: false }), event(2, { type: "turn_started" }), event(3, { type: "assistant_text", text: "Moving the first one." }),
    event(4, { type: "status", text: "The workspace runtime restarted and the agent process running this turn ended. Its saved conversation resumes when you send the next message." }),
  ];
  const resume = { sessionId: "bot-started", tabId: "bot-started-t", dispatchId: "x", status: "armed", resetsAtMs: Date.now() + 600_000, resumeAtMs: Date.now() + 600_000, armedAtMs: Date.now(), updatedAtMs: Date.now(),
    capped: false, attemptsUsed: 0, maxAttempts: 3, snoozeCount: 0, isSwarmWorker: false, cutOff: { cause: "restarted" } };
  backend.answers.session_auto_resume_get = ({ sessionId }) => sessionId === "bot-started" ? resume : null;
  backend.answers.session_auto_resume_list = [resume];
`;

async function smallestWindowsWindow(colorScheme) {
  const name = `760×520 Windows ${colorScheme}`;
  const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 760, height: 520 }, { extra: smallestFixture, colorScheme, platform: "windows" });
  page.setDefaultTimeout(10_000);
  let failed = 0;
  const buttonsOff = {};

  // A chat that came from Slack, at work: the header's fullest row.
  const view = await openSession(page, "bot-slack", "Kestrel, CTO");
  const header = await view.getByTestId("bot-header").evaluate((place) => {
    const words = place.querySelector("[data-testid=bot-menu] span");
    const slash = [...place.children].find((node) => node.textContent === "/");
    return { shown: words.getBoundingClientRect().width, whole: words.scrollWidth, chevron: place.querySelector("[data-testid=bot-menu] svg").getBoundingClientRect().right, slash: slash.getBoundingClientRect().left };
  });
  failed += report(`bot chat header ${name}`, {
    "the bot's name is whole, or shows some letters of it": header.shown >= Math.min(header.whole, 28) - 0.5,
    "its arrow does not run into the slash": header.chevron <= header.slash + 0.5,
  }, header);

  const inspector = await openBotPanel(view, "home");
  const panel = view.locator("[data-right-panel]");
  buttonsOff["Bot"] = await windowButtonsOff(page);
  const note = await inspector.getByTestId("bot-undelivered").locator("p").first().evaluate((words) => ({ width: words.getBoundingClientRect().width, lines: Math.round(words.getBoundingClientRect().height / parseFloat(getComputedStyle(words).lineHeight)) }));
  if (shots) await page.screenshot({ path: `${shots}/bot-chat-smallest-${colorScheme}.png` });
  // At rest on the panel's tab until its tooltip is open, then straight down to the page's own tab under it, and pressed.
  await inspector.getByTestId("inspector-tab-chats").click();
  const work = inspector.getByTestId("inspector-tab-home");
  await page.mouse.move(500, 480);
  await walkTo(view.getByTestId("panel-core-tab-bot"));
  const tip = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Bot" });
  await tip.waitFor();
  const [tipBox, workBox] = [await tip.boundingBox(), await work.boundingBox()];
  await walkTo(work);
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(100);
  failed += report(`bot panel ${name}`, {
    "the tooltip of the panel's tab opens over the page's tabs": tipBox.y + tipBox.height > workBox.y && tipBox.x < workBox.x + workBox.width && workBox.x < tipBox.x + tipBox.width,
    "a tab under that tooltip takes the press": (await work.getAttribute("aria-selected")) === "true",
  }, { tipBox, workBox });
  // The tooltip of + beside the tabs, which lies over Work as well: what is under it is what the pointer finds.
  await walkTo(panel.getByTestId("right-panel-new-tab"));
  const plusTip = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "New tab" });
  await plusTip.waitFor();
  const through = await plusTip.evaluate((tip) => {
    const at = tip.getBoundingClientRect();
    const tab = document.querySelector("[data-testid=inspector-tab-home]").getBoundingClientRect();
    const [left, right, top, bottom] = [Math.max(at.left, tab.left), Math.min(at.right, tab.right), Math.max(at.top, tab.top), Math.min(at.bottom, tab.bottom)];
    const found = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return { shared: [Math.round(right - left), Math.round(bottom - top)], found: found?.closest("[data-testid]")?.dataset.testid ?? found?.tagName };
  });
  failed += report(`bot panel ${name}`, {
    "the tooltip of + lies over a tab of the page": through.shared[0] > 0 && through.shared[1] > 0,
    "that tab is what the pointer finds there": through.found === "inspector-tab-home",
  }, through);

  await inspector.getByTestId("inspector-tab-connectors").click();
  const channels = inspector.getByTestId("inspector-setup-channels");
  await channels.getByRole("button", { name: "Manage Slack" }).waitFor();
  const cutNames = await channels.locator("li > span.truncate").evaluateAll((all) => all.filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => `${node.textContent}: ${node.scrollWidth} px in ${node.clientWidth}`));
  failed += report(`bot page ${name}`, {
    "a notice's words are lines, not a column of letters": note.width >= 100 && note.lines <= 10,
    "each app is named in full": cutNames.length === 0,
  }, { note, cutNames });

  for (const tab of ["files", "browser", "swarm"]) {
    await openRightPanelTab(page, tab);
    buttonsOff[tab] = await windowButtonsOff(page);
  }
  const plain = await openSession(page, "bot-started", /^$/);
  const actions = plain.getByTestId("turn-cut-off");
  await actions.waitFor();
  const cutOff = await actions.getByRole("button").evaluateAll((all) => all.map((button) => Math.round(button.getBoundingClientRect().top + button.getBoundingClientRect().height / 2)));
  const countdown = await actions.evaluate((element) => {
    const quiet = document.body.appendChild(Object.assign(document.createElement("div"), { className: "tx-quiet" }));
    const ground = getComputedStyle(quiet).backgroundColor;
    quiet.remove();
    return { ground: getComputedStyle(element).backgroundColor, quiet: ground };
  });
  failed += report(`answer cut off ${name}`, {
    "its two buttons stand on one line": cutOff.length === 2 && Math.abs(cutOff[0] - cutOff[1]) <= 1,
    "it lies on the quiet ground while it goes on by itself": countdown.ground === countdown.quiet,
  }, { cutOff, ...countdown });
  await openRightPanelTab(page, "changes");
  buttonsOff["changes, of a session"] = await windowButtonsOff(page);

  failed += report(`the window's buttons ${name}`, Object.fromEntries(Object.entries(buttonsOff).map(([tab, off]) => [`are whole and can be pressed with ${tab} in the panel`, off.length === 0])), buttonsOff);
  await page.close();

  const gone = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 760, height: 520 }, {
    extra: `${smallestFixture}\n  backend.answers.bot_home_chat = () => new Promise(() => {});\n  backend.answers.list_sessions = sessions.filter((entry) => !entry.bot);`, colorScheme, platform: "windows",
  });
  const rail = await sidebar(gone);
  await rail.locator("[data-testid=bot-row][data-bot=b1]").click();
  await gone.evaluate(() => {
    const { answers, emit } = window.__PW_STUB__;
    answers.bot_list = { revision: 2, bots: [], unreadable: 0 };
    emit("bots_changed", answers.bot_list);
  });
  await gone.getByText("This bot is no longer here").waitFor();
  const off = await windowButtonsOff(gone);
  const drag = await gone.locator("main header[data-tauri-drag-region]").count();
  failed += report(`a bot that is gone ${name}`, { "the page has a title row, with the window's buttons": off.length === 0 && drag === 1 }, { off, drag });
  await gone.close();
  return failed;
}

const chatCases = shots
  ? [{ width: 1440, height: 900 }, { width: 1280, height: 800 }].flatMap((viewport) => ["dark", "light"].map((colorScheme) => ({ viewport, colorScheme })))
  : [{ viewport: { width: 1440, height: 900 }, colorScheme: "dark" }, { viewport: { width: 1280, height: 800 }, colorScheme: "light" }];
try {
  for (const { viewport, colorScheme } of chatCases) {
      for (const paused of [false, true]) {
        const name = `${viewport.width}×${viewport.height} ${colorScheme}${paused ? " paused" : ""}`;
        const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, viewport, { extra: fixture(paused), colorScheme });
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const rail = await sidebar(page);
        // The bot's chats are under the bot, not in the sidebar's lists; a session one started is where it was.
        await rail.getByText("Move the macOS jobs to our own runner").first().waitFor();
        const listed = await rail.getByText("Chat with Kestrel").count();
        // Open the home chat the way a notification does: it opens in its bot's view.
        const view = await openSession(page, "bot-home", "Kestrel, CTO");
        const header = view.getByTestId("session-header-actions").locator("xpath=ancestor::header");
        const name_ = header.getByTestId("bot-menu");
        const newChat = header.getByTestId("bot-new-chat");
        const title = header.getByTestId("session-title");
        const inspector = await openBotPanel(view);
        const panel = view.locator("[data-right-panel]");
        const tabs = inspector.getByRole("tablist", { name: "Kestrel, more" });
        const sessions = inspector.getByTestId("inspector-sessions");
        const composer = view.locator("textarea").first();
        await composer.waitFor();
        const banner = view.getByRole("status").filter({ hasText: "Paused." });
        if (shots) await page.screenshot({ path: `${shots}/bot-chat-${viewport.width}-${colorScheme}${paused ? "-paused" : ""}.png` });

        const [viewBox, headerBox, nameBox, titleBox, newChatBox, panelBox, inspectorBox, composerBox] = await Promise.all([view, header, name_, title, newChat, panel, inspector, composer].map(box));
        const named = (await name_.textContent())?.trim();
        const columns = await view.locator("aside").count();
        const panelTabs = (await panel.getByRole("tablist", { name: "Panel views" }).getByRole("tab").allTextContents()).map((text) => text.trim());
        const buttons = await header.getByTestId("session-header-actions").getByRole("button").evaluateAll((all) => all.map((button) => button.getAttribute("aria-label")));
        const homeChip = await header.getByTestId("bot-header-source").count();
        const window_ = { left: 0, top: 0, right: viewport.width, bottom: viewport.height };
        const tabNames = (await tabs.getByRole("tab").allTextContents()).map((text) => text.trim());
        await inspector.getByTestId("inspector-tab-chats").click();
        await sessions.waitFor();
        const rows = await sessions.getByRole("button").allTextContents();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
        const checks = {
          "the view fits the window": inside(viewBox, window_) && !overflow,
          "the bot's name, the chat's and New chat share the session's one header": named === "Kestrel" && inside(nameBox, headerBox) && inside(titleBox, headerBox) && inside(newChatBox, headerBox),
          "the name, the chat's title and New chat follow each other and none covers another": titleBox.left >= nameBox.right - 0.5 && newChatBox.left >= titleBox.right - 0.5,
          "New chat is the first of the header's buttons": buttons[0] === "New chat with Kestrel",
          "one right column, the session's panel, on the Bot tab": columns === 1 && JSON.stringify(panelTabs) === JSON.stringify(["Bot"]),
          "the panel is as wide as any session's and has its buttons": Math.abs(panelBox.width - 400) < 1.5 && (await panel.getByTestId("right-panel-maximize").count()) === 1 && (await panel.getByTestId("right-panel-close").count()) === 1,
          "the home chat says no source": homeChip === 0,
          "the four pages of the Bot tab, in order": JSON.stringify(tabNames) === JSON.stringify(["Work", "Chats", "Apps", "Settings"]),
          "the page stands right of the composer, below the panel's own header": composerBox.right <= panelBox.left + 0.5 && inspectorBox.top >= headerBox.bottom - 0.5 && inside(inspectorBox, panelBox),
          "the Chats page has the home chat, the other chat and the session it started": rows.some((row) => row.includes("Home chat")) && rows.some((row) => row.includes("Chat with Kestrel")) && rows.some((row) => row.includes("Move the macOS jobs")),
          "the composer is inside the window": inside(composerBox, window_),
          "the bot's chats are not in the sidebar's lists": listed === 0,
          "a paused bot says so above the chat, with Resume": paused ? (await banner.count()) === 1 && (await banner.getByRole("button", { name: "Resume" }).count()) === 1 : (await banner.count()) === 0,
          "no page errors": errors.length === 0,
        };
        if (paused) {
          const bannerBox = await box(banner);
          checks["the banner sits between the header and the composer, left of the panel"] = bannerBox.top >= headerBox.bottom - 0.5 && bannerBox.bottom <= composerBox.top + 0.5 && bannerBox.right <= panelBox.left + 0.5;
        }
        // Pausing one bot is in the menu of its sidebar row.
        await rail.locator("[data-testid=bot-row][data-bot=b1]").click({ button: "right" });
        const pause = page.getByTestId("bot-row-pause");
        await pause.waitFor();
        const pauseText = ((await pause.textContent()) ?? "").trim();
        const pauseBox = await box(pause);
        checks["the bot's sidebar menu offers to pause it, or to resume a paused one, inside the window"] = pauseText.startsWith(paused ? "Resume" : "Pause") && inside(pauseBox, window_);
        await page.keyboard.press("Escape");
        await pause.waitFor({ state: "detached" });
        failed += report(`bot chat ${name}`, checks, { viewBox, headerBox, nameBox, titleBox, newChatBox, panelBox, pauseText, pauseBox, inspectorBox, composerBox, columns, panelTabs, buttons, tabNames, rows, listed, errors });

        // A chat that came from Slack: the header says so by its mark, before the chat's name and clear of New chat.
        await sessions.getByRole("button").filter({ hasText: "Is the release ready?" }).first().click();
        const chip = header.getByTestId("bot-header-source");
        await chip.waitFor();
        const [chipBox, namedBox, otherTitle, otherNew] = await Promise.all([chip, name_, title, newChat].map(box));
        failed += report(`bot chat, not the home chat ${name}`, {
          "where it came from stands between the bot's name and the chat's, inside the header": chipBox.left >= namedBox.right - 0.5 && chipBox.right <= otherTitle.left + 0.5 && inside(chipBox, headerBox),
          "the chat's name does not reach New chat": otherNew.left > otherTitle.right - 0.5,
          "the panel stays on the bot's page": await sessions.isVisible(),
        }, { chipBox, namedBox, otherTitle, otherNew });

        // The panel's launcher offers what any session's does, and Files opens beside the Bot tab.
        await panel.getByTestId("right-panel-new-tab").click();
        const offered = await panel.getByTestId("right-panel-new-tab-hub").locator("[data-testid^=hub-open-]").evaluateAll((all) => all.map((row) => row.dataset.testid));
        await panel.getByTestId("hub-open-files").click();
        const opened = (await panel.getByRole("tablist", { name: "Panel views" }).getByRole("tab").allTextContents()).map((text) => text.trim());
        failed += report(`bot chat, the panel's other tabs ${name}`, {
          "Files, a terminal, the browser and a team can be opened": ["hub-open-files", "hub-open-terminal", "hub-open-browser", "hub-open-swarm"].every((id) => offered.includes(id)),
          "Files stands beside the Bot tab": JSON.stringify(opened) === JSON.stringify(["Bot", "Files"]),
        }, { offered, opened });

        // Beside a session of a project: the same frame, and the same launcher but for what needs a repository.
        const frame = async (slot) => {
          const right = slot.locator("[data-right-panel]");
          const sizes = await Promise.all([right, right.getByTestId("right-panel-header"), right.getByTestId("panel-core-tab-files").locator("xpath=.."), slot.locator("header").first(), right.getByTestId("right-panel-close")].map(box));
          return { panelLeft: sizes[0].left, panelWidth: sizes[0].width, panelHeader: sizes[1].height, tab: sizes[2].height, header: sizes[3].height, headerTop: sizes[3].top, hideLeft: sizes[4].left };
        };
        const ofBot = await frame(view);
        const plain = await openSession(page, "bot-started", /^$/);
        const plainPanel = plain.locator("[data-right-panel]");
        await plainPanel.getByTestId("right-panel-new-tab-hub").waitFor();
        const plainOffers = await plainPanel.getByTestId("right-panel-new-tab-hub").locator("[data-testid^=hub-open-]").evaluateAll((all) => all.map((row) => row.dataset.testid));
        await plainPanel.getByTestId("hub-open-files").click();
        const ofSession = await frame(plain);
        failed += report(`bot chat beside a session ${name}`, {
          "the panel, its header, its tabs and the chat's header have the same size and place": Object.keys(ofBot).every((key) => Math.abs(ofBot[key] - ofSession[key]) < 0.6),
          "the launcher is a session's, less Changes, and Bot first": JSON.stringify(offered) === JSON.stringify(["hub-open-bot", ...plainOffers.filter((id) => id !== "hub-open-changes")]),
          "a session has no Bot tab": (await plainPanel.getByTestId("panel-core-tab-bot").count()) === 0,
        }, { ofBot, ofSession, offered, plainOffers });
        await openSession(page, "bot-slack", "Kestrel, CTO");
        await panel.getByTestId("panel-core-tab-bot").click();

        // PRO-478: All settings, on the Settings page, opens the settings drawer with the bot's settings.
        await inspector.getByTestId("inspector-tab-files").click();
        await inspector.getByTestId("inspector-open-settings").click();
        const drawer = page.getByTestId("bot-drawer-settings");
        const settingsView = drawer.getByTestId("bot-view-settings");
        await settingsView.getByTestId("bot-detail-settings").waitFor();
        await drawer.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))));
        if (shots) await page.screenshot({ path: `${shots}/bot-chat-settings-${viewport.width}-${colorScheme}${paused ? "-paused" : ""}.png` });
        const drawerBox = await box(drawer);
        const settings = await settingsView.evaluate((element) => {
          const outer = element.getBoundingClientRect();
          const problems = [];
          const label = (node) => (node.getAttribute("aria-label") || node.textContent || node.tagName).trim().slice(0, 40);
          for (const node of element.querySelectorAll("section, [role=radio], li, button, [role=switch]")) {
            const rect = node.getBoundingClientRect();
            if (rect.width > 0 && (rect.left < outer.left - 0.5 || rect.right > outer.right + 0.5)) problems.push(`${label(node)} leaves the panel sideways`);
          }
          const sections = element.querySelectorAll("section > h3").length;
          return { problems, sections, sideways: document.documentElement.scrollWidth > innerWidth + 1, outer: { left: outer.left, top: outer.top, right: outer.right, bottom: outer.bottom } };
        });
        failed += report(`bot settings drawer ${name}`, {
          "its five sections": settings.sections === 5,
          "nothing leaves the panel sideways, nor the page": settings.problems.length === 0 && !settings.sideways,
          "the drawer sits inside the window": inside(drawerBox, window_),
          "no page errors": errors.length === 0,
        }, { ...settings, drawerBox });
        await page.close();
      }
  }
  for (const colorScheme of shots ? ["dark", "light"] : ["light"]) failed += await smallestWindowsWindow(colorScheme);
} finally {
  await browser.close();
  server.close();
}
if (failed) process.exit(1);
