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
  let folders = [];
  let revision = 1;
  let sessions = [home("b1"), home("b2"), home("b3")];
  const prefs = {};
  ${state}
  backend.answers.list_sessions = () => structuredClone(sessions);
  backend.answers.load_tab_events = () => [];
  backend.answers.experimental_settings = { nativeCodex: false, bots: true, orchestratorRuns: false };
  backend.answers.bot_list = () => ({ revision, bots: structuredClone(bots), folders: structuredClone(folders), unreadable: 0 });
  // The runtime's part (bots::arrange), as far as these cases ask for it.
  backend.answers.bots_arrange = ({ change }) => {
    const bot = bots.find((value) => value.id === change.bot);
    if (change.do === "move") { delete bot.pinned; if (change.folder) bot.folder = change.folder; else delete bot.folder; }
    if (change.do === "makeFolder") { const id = "f" + (folders.length + 1); folders.push({ id, name: change.name }); if (bot) bot.folder = id; }
    revision++;
    return backend.answers.bot_list();
  };
  backend.answers.bot_home_chat = ({ id }) => sessions.find((session) => session.bot?.id === id && session.bot.home);
  backend.answers.bots_needs_you = () => ({ entries: [], counts: [] });
  // As the runtime tells it: the facts of each row, with why its tab is as it is.
  backend.answers.session_row_statuses = ({ ids }) => Object.fromEntries(sessions.filter((session) => ids.includes(session.id)).map((session) => [session.id, {
    tabs: session.tabs.map((tab) => (tab.goesOnAt ? { status: "in_progress", activity: "going_on" } : tab.turnFailed ? { status: "completed", activity: "turn_failed" } : { status: tab.status, activity: null })), branch: session.branch ?? null, branchStatus: null, work: null, started: true, sharedBranch: false }]));
  localStorage.setItem("raccoon.prefs", JSON.stringify({ ...JSON.parse(localStorage.getItem("raccoon.prefs") ?? "{}"), ...prefs, sidebarWidth: innerWidth < 1000 ? 220 : 300 }));
`;

const FAILED = `{ status: "completed", turnFailed: true }`;
/** As an agent leaves it whose failure put a warning, with Retry, in the chat. */
const FAILED_WITH_WARNING = `{ status: "waiting", turnFailed: true }`;
/** Each case: its fixture, what is done once the sidebar is drawn, and what must hold then. */
const cases = [
  { name: "a failed turn", state: `
      sessions.push(chat("b1", "c1", "Move the nightly build to the new machine", 4, ${FAILED}), chat("b1", "c2", "Read the release notes", 9, { status: "completed" }),
        entry("s1", "Sort the settings by how often they are used", 6, ${FAILED}, { branch: "settings-order" }), entry("s2", "Shorten the first page", 12, { status: "completed" }, { branch: "first-page" }), entry("s3", "Check the links", 40, {}, { branch: "links" }));
      sessions.push(chat("b2", "c3", "Try the installer on a clean system", 5, ${FAILED_WITH_WARNING}));
      prefs.sidebarSections = { "bot:b1": "expanded", "bot:b2": "collapsed" };`,
    ready: (rail) => rail.getByTestId("row-status-dot").first().waitFor(),
    checks: async (rail) => {
      const marks = await rail.getByTestId("row-status-dot").evaluateAll((all) => all.map((mark) => [mark.dataset.statusTone, mark.title, mark.textContent].join("|")));
      return {
        "the two failed chats that are listed have the mark of a failure, its word in the tooltip": JSON.stringify(marks) === JSON.stringify(["error|Failed|", "error|Failed|"]),
        "a chat that went well has its unread dot and no such mark": (await rail.getByTestId("row-unread-dot").count()) === 2,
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
  { name: "a chat that goes on by itself", state: `
      sessions.push(chat("b1", "c1", "Compare the two builds and write down what differs", 1, { status: "waiting", goesOnAt: Date.now() + 600_000 }), chat("b2", "c2", "Read the release notes", 1, { status: "waiting", goesOnAt: Date.now() + 600_000 }),
        chat("b3", "c3", "May it restart the check?", 3, { status: "waiting" }));
      prefs.sidebarSections = { "bot:b1": "expanded", "bot:b2": "collapsed", "bot:b3": "collapsed" };`,
    ready: (rail) => rail.getByTestId("row-status-dot").first().waitFor(),
    checks: async (rail) => {
      const bot = (id) => rail.locator(`[data-bot-group=${id}]`);
      const marks = async (id) => (await bot(id).getByTestId("bot-row-folded-mark").evaluateAll((all) => all.map((mark) => mark.dataset.state))).join(" ");
      return {
        "its row is at work, and does not call the person": (await bot("b1").getByTestId("row-status-dot").evaluateAll((dots) => dots.map((dot) => dot.dataset.statusTone))).join(" ") === "working",
        "a folded bot with only such a chat is at work": (await marks("b2")) === "working",
        "a folded bot with a chat that asks calls the person": (await marks("b3")) === "waiting",
      };
    } },
  { name: "folders and a pin", state: `
      bots.push(bot("b4", "Finch", "Release manager", "release-manager"), bot("b5", "Robin", "Watcher", "watcher"));
      folders = [{ id: "f1", name: "Release" }, { id: "f2", name: "Look after" }];
      bots[1].folder = "f1"; bots[2].pinned = true; bots[3].folder = "f1"; bots[4].folder = "f2";
      sessions.push(home("b4"), home("b5"), chat("b5", "c1", "May it restart the check?", 3, { status: "waiting" }), chat("b5", "c2", "Which log should it keep?", 5, { status: "waiting" }));
      prefs.sidebarSections = { "bot:b1": "collapsed", "bot:b2": "collapsed", "bot:b3": "collapsed", "bot:b4": "collapsed", "bot-folder:f2": "collapsed" };`,
    ready: (rail) => rail.getByTestId("bot-folder").first().waitFor(),
    checks: async (rail, page, detail) => {
      const row = (id) => rail.locator(`[data-testid=bot-row][data-bot=${id}]`);
      const inFolder = () => rail.locator("[data-folder=f1] [data-testid=bot-row]").evaluateAll((rows) => rows.map((node) => node.dataset.bot));
      const middle = async (locator) => { const box = await locator.boundingBox(); return [box.x + box.width / 2, box.y + box.height / 2]; };
      const drag = async (from, to, shot) => {
        await from.scrollIntoViewIfNeeded();
        await page.mouse.move(...await middle(from));
        await page.mouse.down();
        await page.mouse.move((await middle(from))[0], (await middle(from))[1] - 12, { steps: 3 });
        await to().waitFor();
        // One that is scrolled away is reached as by hand: held near the edge, the list scrolls.
        const list = await rail.getByTestId("conversation-list").boundingBox();
        for (let turn = 0; turn < 60; turn++) {
          const [x, y] = await middle(to());
          if (y > list.y + 12 && y < list.y + list.height - 12) break;
          await page.mouse.move(x, y < list.y + 12 ? list.y + 6 : list.y + list.height - 6);
          await page.waitForTimeout(50);
        }
        await page.mouse.move(...await middle(to()), { steps: 6 });
        // Near its edge the list goes on scrolling under a pointer at rest. Followed, as by eye, until the place stands still.
        let last = null;
        for (let turn = 0, still = 0; turn < 100 && still < 3; turn++) {
          const [x, y] = await middle(to());
          still = last !== null && Math.abs(y - last) < 1 ? still + 1 : 0;
          last = y;
          await page.mouse.move(x, y);
          await page.waitForTimeout(40);
        }
        if (shot && shots) await page.screenshot({ path: `${shots}/${shot}-${page.viewportSize().width}.png` });
        await page.mouse.up();
      };
      /** Waits until it is so, five seconds at most: whether it is, the checks below say. */
      const settles = async (so) => { for (let turn = 0; turn < 100 && !(await so()); turn++) await page.waitForTimeout(50); };
      const focused = (name) => page.getByRole("menuitemradio", { name }).and(page.locator(":focus")).waitFor();
      const order = await rail.getByTestId("bot-row").evaluateAll((rows) => rows.filter((node) => !node.closest("[inert]")).map((node) => node.dataset.bot));
      const needs = await rail.getByTestId("bot-folder-needs-you").textContent();
      const before = await inFolder();
      const shown = page.url();
      await drag(row("b1"), () => rail.locator("[data-folder=f1] [data-testid=bot-folder-fold]"), "drag-into-a-folder");
      await settles(async () => (await inFolder()).includes("b1"));
      const into = await inFolder();
      await drag(row("b2"), () => rail.getByTestId("bot-folder-out"), "drag-out-of-a-folder");
      await settles(async () => !(await inFolder()).includes("b2"));
      const out = await inFolder();
      // The keyboard alone: to the row, its menu, Move to folder, the folder.
      await row("b2").focus();
      await page.keyboard.press("Shift+F10");
      await page.getByTestId("bot-row-move").waitFor();
      await page.getByTestId("bot-row-move").focus();
      await page.keyboard.press("ArrowRight");
      await focused("Release");
      await page.keyboard.press("ArrowDown");
      await focused("Look after");
      await page.keyboard.press("Enter");
      const lookAfter = () => rail.locator("[data-folder=f2] [data-testid=bot-folder-fold]").getAttribute("aria-label");
      await settles(async () => (await lookAfter()).includes("2 bots"));
      const byKeys = await lookAfter();
      Object.assign(detail, { order, needs, before, into, out, byKeys });
      return {
        "the pinned bot is first, then the open folder's, then the rest": JSON.stringify(order) === JSON.stringify(["b3", "b2", "b4", "b1"]),
        "the folded folder counts what needs the person": needs === "2",
        "a bot dragged onto a folder is in it": JSON.stringify(before) === JSON.stringify(["b2", "b4"]) && into.includes("b1"),
        "a bot dragged out of its folder is in none": !out.includes("b2") && out.length === 2,
        "a drag opens nothing": page.url() === shown && (await page.getByRole("main", { name: /Kestrel/ }).count()) === 0,
        "the keyboard moves a bot by its menu": /^Look after, folder, 2 bots, 2 need you/.test(byKeys),
      };
    } },
];

/** No visible part of a row leaves it, and no two of its parts lie over each other. */
const measure = (rail) => rail.evaluate((root) => {
  const problems = [];
  const seen = (node) => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && node.getBoundingClientRect().width > 0;
  const rows = [...root.querySelectorAll("[data-row-place], [data-testid=bot-row], [data-testid=bot-folder-fold]")].filter(seen);
  for (const inner of rows) {
    const row = inner.matches("[data-testid=bot-row], [data-testid=bot-folder-fold]") ? inner.parentElement : inner;
    const box = row.getBoundingClientRect();
    const name = row.textContent.trim().slice(0, 30);
    const parts = [...row.querySelectorAll("[data-row-title], [data-testid=row-status-dot], [data-testid=row-unread-dot], [data-row-meta], [data-testid=bot-row-status], [data-testid=bot-row-folded-mark], [data-testid=bot-row-needs-you], [data-testid=bot-folder-needs-you]")]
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

// Two in the afternoon for the page, whenever this runs: the limit below holds until half past eleven of the same day.
const now = new Date(new Date().setHours(14, 0, 0, 0));
const server = await serve();
const browser = await launch();
let failed = 0;

async function look({ name, state, ready, checks, act }, { width, height, colorScheme }) {
  const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width, height }, { extra: `{${fixture(state)}}`, colorScheme, now });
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
    // What a case compared, printed where one of its checks fails.
    const detail = {};
    return report(`${name} ${width}×${height} ${colorScheme}`, {
      ...(await checks(rail, page, detail)),
      "nothing leaves its row and nothing covers another": rows > 0 && problems.length === 0,
      "no page errors": errors.length === 0,
    }, { ...detail, problems, errors });
  } finally {
    await page.close();
  }
}

try {
  const sizes = [[1280, 800], [760, 520]].flatMap(([width, height]) => ["dark", "light"].map((colorScheme) => ({ width, height, colorScheme })));
  const jobs = cases.filter(({ name }) => !process.argv[2] || name.includes(process.argv[2])).flatMap((entry) => sizes.map((size) => [entry, size]));
  await Promise.all([0, 1, 2, 3].map(async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      // In two steps: `failed += await` would add to the count from before the wait, and lose what the others found.
      const found = await look(...job);
      failed += found;
    }
  }));
} finally {
  await browser.close();
  server.close();
}
if (failed) process.exit(1);
