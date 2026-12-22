#!/usr/bin/env node
// PRO-468: a bot's view in real WebKit, at 1440×900 and at the scaled 1280×800, dark and light, as bad3aeae5 laid it
// out: the header (the open chat's pill, New chat, the panel's button) on one band, with the source chip in the pill of
// a chat that is not the home chat; the inspector's four tabs, its Chats list, and the bot's menu beside its name; a
// paused bot's banner with Resume, and Pause or Resume in the menu of its sidebar row. Nothing overlaps, nothing leaves
// the window, and the bot's chats are not in the sidebar's lists. PRO-478: Files → the settings drawer with the bot's
// five settings sections inside the view.
// Run after pnpm build: node scripts/webkit/bot-chat.mjs
// BOT_CHAT_SHOTS=<dir> saves a screenshot of each case.
import { launch, open, openSession, report, serve, sidebar } from "./harness.mjs";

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
const overlaps = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
const inside = (inner, outer) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;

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
        const header = view.getByTestId("bot-header");
        const pill = header.getByTestId("bot-home-tab-pill");
        const newChat = header.getByTestId("bot-new-chat");
        const toggle = header.getByTestId("bot-inspector-toggle");
        const inspector = view.getByTestId("bot-inspector-panel");
        const tabs = inspector.getByRole("tablist", { name: "Kestrel inspector sections" });
        const sessions = inspector.getByTestId("inspector-sessions");
        const composer = view.locator("textarea").first();
        await composer.waitFor();
        const banner = view.getByRole("status").filter({ hasText: "Paused." });
        if (shots) await page.screenshot({ path: `${shots}/bot-chat-${viewport.width}-${colorScheme}${paused ? "-paused" : ""}.png` });

        const [viewBox, headerBox, pillBox, newChatBox, toggleBox, inspectorBox, composerBox] = await Promise.all([view, header, pill, newChat, toggle, inspector, composer].map(box));
        const named = await header.getByRole("heading", { name: "Kestrel", exact: true }).count();
        const homeChip = await header.getByTestId("bot-header-source").count();
        const window_ = { left: 0, top: 0, right: viewport.width, bottom: viewport.height };
        const tabNames = (await tabs.getByRole("tab").allTextContents()).map((text) => text.trim());
        await inspector.getByTestId("inspector-tab-chats").click();
        await sessions.waitFor();
        const rows = await sessions.getByRole("button").allTextContents();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
        const checks = {
          "the view fits the window": inside(viewBox, window_) && !overflow,
          "the chat's pill, New chat and the panel's button share the single-row header, named for the bot": named === 1 && inside(pillBox, headerBox) && inside(newChatBox, headerBox) && inside(toggleBox, headerBox),
          "New chat stands right of the pill and does not cover it": !overlaps(pillBox, newChatBox) && newChatBox.left > pillBox.right - 0.5,
          "the panel's button sits right of New chat and inside the view": toggleBox.left >= newChatBox.right - 0.5 && inside(toggleBox, viewBox),
          "the home chat has no source chip": homeChip === 0,
          "the four inspector tabs, in order": JSON.stringify(tabNames) === JSON.stringify(["Home", "Connectors", "Chats", "Files"]),
          "the right inspector stands right of the composer, below the header": composerBox.right <= inspectorBox.left + 0.5 && inspectorBox.top >= headerBox.bottom - 0.5,
          "the inspector sessions list has the home chat, the other chat and the session it started": rows.some((row) => row.includes("Home chat")) && rows.some((row) => row.includes("Chat with Kestrel")) && rows.some((row) => row.includes("Move the macOS jobs")),
          "the composer is inside the window": inside(composerBox, window_),
          "the bot's chats are not in the sidebar's lists": listed === 0,
          "a paused bot says so above the chat, with Resume": paused ? (await banner.count()) === 1 && (await banner.getByRole("button", { name: "Resume" }).count()) === 1 : (await banner.count()) === 0,
          "no page errors": errors.length === 0,
        };
        if (paused) {
          const bannerBox = await box(banner);
          checks["the banner sits between the header and the composer, left of the inspector"] = bannerBox.top >= headerBox.bottom - 0.5 && bannerBox.bottom <= composerBox.top + 0.5 && bannerBox.right <= inspectorBox.left + 0.5;
        }
        // PRO-478: the bot's menu, beside its name at the top of the open inspector.
        const identity = inspector.getByTestId("inspector-bot-identity");
        const [identityBox, gearBox, menuBox] = await Promise.all([identity, identity.getByTestId("inspector-header-settings"), identity.getByTestId("bot-menu")].map(box));
        checks["the menu follows Settings on the bot's own row, inside the inspector"] = menuBox.left >= gearBox.right - 0.5 && inside(menuBox, identityBox) && inside(menuBox, inspectorBox);
        // Pausing one bot is in the menu of its sidebar row.
        await rail.locator("[data-testid=bot-row][data-bot=b1]").click({ button: "right" });
        const pause = page.getByTestId("bot-row-pause");
        await pause.waitFor();
        const pauseText = ((await pause.textContent()) ?? "").trim();
        const pauseBox = await box(pause);
        checks["the bot's sidebar menu offers to pause it, or to resume a paused one, inside the window"] = pauseText.startsWith(paused ? "Resume" : "Pause") && inside(pauseBox, window_);
        await page.keyboard.press("Escape");
        await pause.waitFor({ state: "detached" });
        failed += report(`bot chat ${name}`, checks, { viewBox, headerBox, pillBox, newChatBox, toggleBox, menuBox, pauseText, pauseBox, inspectorBox, composerBox, tabNames, rows, listed, errors });

        // Another chat of the bot: its pill names where it came from, inside the header and clear of New chat.
        await sessions.getByRole("button").filter({ hasText: "Chat with Kestrel" }).first().click();
        const chip = header.getByTestId("bot-header-source");
        await chip.waitFor();
        const [chipBox, otherPill, otherNew] = await Promise.all([chip, pill, newChat].map(box));
        failed += report(`bot chat, not the home chat ${name}`, {
          "the source chip is inside the pill, and the pill inside the header": inside(chipBox, otherPill) && inside(otherPill, headerBox),
          "it does not reach New chat": otherNew.left > chipBox.right - 0.5,
        }, { chipBox, otherPill, otherNew });

        // PRO-478: Files tab -> Open full Settings opens the settings drawer with the bot's five settings sections.
        await inspector.getByTestId("inspector-tab-files").click();
        await inspector.getByTestId("inspector-open-settings").click();
        const drawer = page.getByTestId("bot-drawer-settings");
        const panel = drawer.getByTestId("bot-view-settings");
        await panel.getByTestId("bot-settings").waitFor();
        await drawer.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))));
        if (shots) await page.screenshot({ path: `${shots}/bot-chat-settings-${viewport.width}-${colorScheme}${paused ? "-paused" : ""}.png` });
        const drawerBox = await box(drawer);
        const settings = await panel.evaluate((element) => {
          const outer = element.getBoundingClientRect();
          const problems = [];
          const label = (node) => (node.getAttribute("aria-label") || node.textContent || node.tagName).trim().slice(0, 40);
          for (const node of element.querySelectorAll("[data-testid=bot-settings-section], [role=radio], li, button, [role=switch]")) {
            const rect = node.getBoundingClientRect();
            if (rect.width > 0 && (rect.left < outer.left - 0.5 || rect.right > outer.right + 0.5)) problems.push(`${label(node)} leaves the panel sideways`);
          }
          const sections = element.querySelectorAll("[data-testid=bot-settings-section]").length;
          return { problems, sections, sideways: document.documentElement.scrollWidth > innerWidth + 1, outer: { left: outer.left, top: outer.top, right: outer.right, bottom: outer.bottom } };
        });
        failed += report(`bot settings drawer ${name}`, {
          "the five sections": settings.sections === 5,
          "nothing leaves the panel sideways, nor the page": settings.problems.length === 0 && !settings.sideways,
          "the drawer sits inside the window": inside(drawerBox, window_),
          "no page errors": errors.length === 0,
        }, { ...settings, drawerBox });
        await page.close();
      }
  }
} finally {
  await browser.close();
  server.close();
}
if (failed) process.exit(1);
