#!/usr/bin/env node
// The rows of the sidebar's Bots section and of the sessions below it, in real WebKit, light and dark, with a wide and a
// narrow sidebar: what a row says of its chat or its bot is a word beside a mark, it stays inside the row, and it covers
// neither the title nor the row's buttons.
// Run after pnpm build: node scripts/webkit/bot-rows.mjs [a word from a case's name]
// BOT_ROWS_SHOTS=<dir> saves a screenshot of each case.
import { launch, open, openBotPanel, report, serve, sidebar } from "./harness.mjs";

const shots = process.env.BOT_ROWS_SHOTS;

const fixture = (state) => `
  const backend = window.__PW_STUB__;
  const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const at = ago(60);
  // tab: what the runtime says of the session's one tab.
  const entry = (id, title, minutes, tab = {}, extra = {}) => ({ id, projectPath: "/repos/p0", cwd: "/repos/p0", title, created: ago(minutes + 60), modified: ago(minutes), lastMessageAt: ago(minutes), hasMessages: true, archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: id + "-t", harness: "claude", model: "", permissionMode: "default", status: "idle", created: at, modified: ago(minutes), hasMessages: true, ...tab }], activeTab: id + "-t", ...extra });
  const chat = (bot, id, title, minutes, tab, extra = {}) => entry(id, title, minutes, tab, { kind: "quick", projectPath: "/scratch/" + id, cwd: "/home/.raccoon/bots/" + bot, bot: { id: bot }, ...extra });
  const home = (bot, minutes = 90) => chat(bot, bot + "-home", "Home chat", minutes, {}, { bot: { id: bot, home: true } });
  const bot = (id, name, role, template, extra = {}) => ({ id, slug: name.toLowerCase(), name, roleTitle: role, roleTemplateId: template, harness: "claude", model: "", access: "full", runsOn: "thisMac",
    reportsTo: "owner", worksIn: ["personal"], created: at, modified: at, ...extra });
  let bots = [bot("b1", "Kestrel", "CTO", "cto"), bot("b2", "Wren", "QA engineer", "qa-engineer"), bot("b3", "Heron", "Docs writer", "docs-writer")];
  let sessions = [home("b1"), home("b2"), home("b3")];
  const prefs = {};
  ${state}
  backend.answers.list_sessions = () => structuredClone(sessions);
  backend.answers.load_tab_events = () => [];
  backend.answers.experimental_settings = { nativeCodex: false, bots: true, orchestratorRuns: false };
  backend.answers.bot_list = () => ({ revision: 1, bots: structuredClone(bots), unreadable: 0 });
  backend.answers.bot_home_chat = ({ id }) => sessions.find((session) => session.bot?.id === id && session.bot.home);
  backend.answers.bots_needs_you = () => ({ entries: [], counts: [] });
  // As the runtime tells it: the facts of each row, with why its tab is as it is.
  backend.answers.session_row_statuses = ({ ids }) => Object.fromEntries(sessions.filter((session) => ids.includes(session.id)).map((session) => [session.id, {
    tabs: session.tabs.map((tab) => ({ status: tab.status, activity: tab.status === "completed" && tab.turnFailed ? "turn_failed" : null })), branch: session.branch ?? null, branchStatus: null, work: null, started: true, sharedBranch: false }]));
  localStorage.setItem("raccoon.prefs", JSON.stringify({ ...JSON.parse(localStorage.getItem("raccoon.prefs") ?? "{}"), ...prefs, sidebarWidth: innerWidth < 1000 ? 220 : 300 }));
`;

const FAILED = `{ status: "completed", turnFailed: true }`;
/** Each case: its fixture, what is done once the sidebar is drawn, and what must hold then. */
const cases = [
  { name: "a failed turn", state: `
      sessions.push(chat("b1", "c1", "Move the nightly build to the new machine", 4, ${FAILED}), chat("b1", "c2", "Read the release notes", 9, { status: "completed" }),
        entry("s1", "Sort the settings by how often they are used", 6, ${FAILED}, { branch: "settings-order" }), entry("s2", "Shorten the first page", 12, { status: "completed" }, { branch: "first-page" }), entry("s3", "Check the links", 40, {}, { branch: "links" }));
      sessions.push(chat("b2", "c3", "Try the installer on a clean system", 5, ${FAILED}));
      prefs.sidebarSections = { "bot:b1": "expanded", "bot:b2": "collapsed" };`,
    ready: (rail) => rail.getByTestId("row-status-dot").first().waitFor(),
    checks: async (rail) => {
      const words = await rail.getByTestId("row-status-dot").allTextContents();
      return {
        "the two failed chats that are listed say Failed, in a word": JSON.stringify(words) === JSON.stringify(["Failed", "Failed"]),
        "a chat that went well has its unread dot and no word": (await rail.getByTestId("row-unread-dot").count()) === 2,
        "the folded bot says it of its chat": (await rail.locator("[data-bot-group=b2] [data-testid=bot-row-folded-mark][data-state=failed]").getAttribute("title")) === "1 chat failed",
      };
    } },
  { name: "a limit and an offline computer", state: `
      const soon = new Date(); soon.setHours(23, 30, 0, 0);
      sessions.push(chat("b1", "c1", "Move the nightly build to the new machine", 4, { usageLimit: { resetsAtMs: soon.getTime() } }));
      bots[1].runsOn = "machine:m-studio";
      bots[2].runsOn = "machine:m-studio"; bots[2].paused = { at, by: "owner" };
      backend.answers.machines_list = [{ machineId: "m-studio", name: "Studio", os: { family: "linux", version: null }, version: "0.2.89", publicKeyB64: "a2V5", directEndpoints: [], route: "relayAndNearby", pairedAt: Date.now() - 86400000, lastSeenAt: Date.now() - 3600000, lastRoute: null, relay: null }];
      backend.answers.machines_connections = () => [{ machineId: "m-studio", state: { state: "offline", lastSeenAt: Date.now() - 3600000, retryInMs: 10000 } }];
      prefs.sidebarSections = { "bot:b1": "expanded", "bot:b2": "collapsed", "bot:b3": "collapsed" };
      prefs.panelOpen = true;`,
    ready: async (rail) => {
      await rail.locator("[data-bot-group=b2] [data-stopped=machine]").waitFor();
      await rail.locator("[data-bot-group=b1] [data-stopped=limit]").waitFor();
    },
    act: async (rail, page) => {
      await rail.locator("[data-testid=bot-row][data-bot=b1]").click();
      const view = page.getByRole("main", { name: "Kestrel, CTO" });
      await view.waitFor();
      await openBotPanel(view);
      await view.getByTestId("inspector-stops").waitFor();
    },
    checks: async (rail, page) => {
      const line = (id) => rail.locator(`[data-bot-group=${id}] [data-testid=bot-row-status]`).textContent();
      const notice = page.getByTestId("inspector-stops");
      return {
        "the row says until when the limit holds, uncut": /^Limit until \d/.test(await line("b1")) && await rail.locator("[data-bot-group=b1] [data-testid=bot-row-status]").evaluate((node) => node.scrollWidth <= node.clientWidth),
        "the row of a bot on a computer that is away says so": (await line("b2")) === "Offline",
        "a paused bot there says both": /^Paused.* · Offline$/.test(await line("b3")),
        "the Bot tab says it in a sentence, with the way to its chat": (await notice.textContent()).includes("Stopped by the usage limit") && (await notice.getByRole("button", { name: "Open its chat" }).count()) === 1,
      };
    } },
];

/** No visible part of a row leaves it, and no two of its parts lie over each other. */
const measure = (rail) => rail.evaluate((root) => {
  const problems = [];
  const seen = (node) => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && node.getBoundingClientRect().width > 0;
  const rows = [...root.querySelectorAll("[data-row-place], [data-testid=bot-row]")].filter(seen);
  for (const inner of rows) {
    const row = inner.matches("[data-testid=bot-row]") ? inner.parentElement : inner;
    const box = row.getBoundingClientRect();
    const name = row.textContent.trim().slice(0, 30);
    const parts = [...row.querySelectorAll("[data-row-title], [data-testid=row-status-dot], [data-testid=row-unread-dot], [data-row-meta], [data-testid=bot-row-status], [data-testid=bot-row-folded-mark], [data-testid=bot-row-needs-you]")]
      .filter((part) => seen(part) && !part.classList.contains("sr-only")).map((part) => ({ part, box: part.getBoundingClientRect() }));
    for (const { part, box: own } of parts) if (own.left < box.left - 1 || own.right > box.right + 1 || own.top < box.top - 1 || own.bottom > box.bottom + 1) problems.push(`${name}: "${part.textContent.trim().slice(0, 20)}" leaves the row`);
    for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
      const [a, b] = [parts[i], parts[j]];
      if (a.part.contains(b.part) || b.part.contains(a.part)) continue;
      if (a.box.left < b.box.right - 1 && b.box.left < a.box.right - 1 && a.box.top < b.box.bottom - 1 && b.box.top < a.box.bottom - 1) problems.push(`${name}: "${a.part.textContent.trim().slice(0, 20)}" lies over "${b.part.textContent.trim().slice(0, 20)}"`);
    }
  }
  return { rows: rows.length, problems };
});

const server = await serve();
const browser = await launch();
let failed = 0;

async function look({ name, state, ready, checks, act }, { width, height, colorScheme }) {
  const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width, height }, { extra: `{${fixture(state)}}`, colorScheme });
  page.setDefaultTimeout(15_000);
  try {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const rail = await sidebar(page);
    await rail.locator("[data-testid=bot-row][data-bot=b1]").waitFor();
    if (process.env.BOT_ROWS_BEFORE) await page.waitForTimeout(1500);
    else await ready(rail, page);
    if (act && !process.env.BOT_ROWS_BEFORE) await act(rail, page);
    await page.waitForTimeout(300);
    if (shots) await page.screenshot({ path: `${shots}/${name.replace(/\W+/g, "-")}-${width}-${colorScheme}.png` });
    if (process.env.BOT_ROWS_BEFORE) return 0;
    const { rows, problems } = await measure(rail);
    return report(`${name} ${width}×${height} ${colorScheme}`, {
      ...(await checks(rail, page)),
      "nothing leaves its row and nothing covers another": rows > 0 && problems.length === 0,
      "no page errors": errors.length === 0,
    }, { problems, errors });
  } finally {
    await page.close();
  }
}

try {
  const sizes = [[1280, 800], [760, 520]].flatMap(([width, height]) => ["dark", "light"].map((colorScheme) => ({ width, height, colorScheme })));
  const jobs = cases.filter(({ name }) => !process.argv[2] || name.includes(process.argv[2])).flatMap((entry) => sizes.map((size) => [entry, size]));
  await Promise.all([0, 1, 2, 3].map(async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) failed += await look(...job);
  }));
} finally {
  await browser.close();
  server.close();
}
if (failed) process.exit(1);
