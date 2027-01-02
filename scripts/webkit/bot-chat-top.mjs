#!/usr/bin/env node
// What stands between the header of a bot's chat and its first message, in real WebKit, light and dark, wide and narrow.
// With nothing to say there the first message starts where it does in any session: no band, no line, no room kept.
// What does stand there is filled: no part of it is taller than a line of text without a word or a control in it.
// Run after pnpm build: node scripts/webkit/bot-chat-top.mjs
// BOT_CHAT_TOP_SHOTS=<dir> saves a screenshot of each case.
import { launch, open, openSession, report, serve, sidebar } from "./harness.mjs";

const shots = process.env.BOT_CHAT_TOP_SHOTS;

/** The fixture: two bots, the bot's home chat and a project's session with the same conversation. `state` adds to it. */
const fixture = (state) => `
  const backend = window.__PW_STUB__;
  const at = new Date(Date.now() - 3600000).toISOString();
  const tab = (id) => ({ id, harness: "claude", model: "", permissionMode: "bypassPermissions", status: "idle", created: at, modified: at, hasMessages: true });
  const entry = (id, title, extra) => ({ id, projectPath: "/repos/p0", cwd: "/repos/p0", title, created: at, modified: at, archived: false, pinned: false, worktreeRemoved: false,
    tabs: [tab(id + "-t")], activeTab: id + "-t", ...extra });
  backend.answers.list_sessions = [
    entry("bot-home", "Home chat", { kind: "quick", projectPath: "/scratch/bot-home", cwd: "/home/.raccoon/bots/b1", bot: { id: "b1", home: true } }),
    entry("plain", "A session of the project", {}),
  ];
  const events = (id) => [
    { type: "user_message", text: "Which jobs still run on the old machine?", queued: false },
    { type: "turn_started" },
    { type: "assistant_text", text: "Three of them: the build, the signing and the nightly check." },
    { type: "turn_completed", status: "ok", durationMs: 4000 },
  ].map((payload, index) => ({ id: id + index, seq: index + 1, ts: at, messageTs: at, payload, sessionId: id, tabId: id + "-t", harness: "claude" }));
  backend.answers.load_tab_events = ({ sessionId }) => events(sessionId);
  backend.answers.experimental_settings = { nativeCodex: false, bots: true, orchestratorRuns: true };
  const bot = (id, name, role, template) => ({ id, slug: name.toLowerCase(), name, roleTitle: role, roleTemplateId: template, harness: "claude", model: "", access: "full", runsOn: "thisMac",
    reportsTo: "owner", worksIn: ["personal"], created: at, modified: at });
  const bots = [bot("b1", "Kestrel", "CTO", "cto"), bot("b2", "Wren", "QA engineer", "qa")];
  backend.answers.bot_list = { revision: 1, bots, unreadable: 0 };
  backend.answers.bot_home_chat = () => backend.answers.list_sessions[0];
  let handoffs = [];
  let undelivered = [];
  backend.answers.bot_handoffs = () => ({ revision: 1, handoffs, waitingMessages: 0, undelivered, unreadable: 0 });
  let items = [];
  backend.answers.bot_items = () => ({ botId: "b1", revision: 1, items, unreadable: 0 });
  backend.answers.bots_needs_you = () => ({ entries: items.filter((item) => item.question).map((item) => ({ kind: "item", botId: "b1", at, item })), counts: [{ botId: "b1", needsYou: items.length, inProgress: 0 }] });
  const handoff = (number, state) => ({ number, from: "b1", to: "b2", by: "b1", title: "Check the release build on the new machine", scope: "Run it twice and compare.", state, depth: 1,
    fromSession: "bot-home", toSession: "elsewhere", created: at, modified: at, started: at, waitingMessages: 0,
    ...(state === "answered" ? { closed: at, answer: { at, by: "b2", text: "Both runs are the same." } } : {}) });
  const item = (extra) => ({ number: 4, title: "Move the nightly check", state: "needsYou", askedBy: "owner", addedBy: "b1", created: at, modified: at, spentUsd: 0, ...extra });
  ${state}
`;

/** Each state of the chat: what is added to the fixture, what is done once it is open, and whether a band belongs there. */
const states = [
  { name: "nothing waiting", state: "", band: false },
  { name: "finished hand-offs", state: `handoffs = [handoff(1, "answered"), handoff(2, "failed"), handoff(3, "stopped")];`, band: false },
  { name: "an open hand-off", state: `handoffs = [handoff(1, "working")];`, band: true },
  { name: "a message not delivered", state: `undelivered = [{ id: "m1", at, from: "b2", to: "b1", kind: "answer", handoff: 9, tries: 3, error: "its chat is closed", held: true }];`, band: true },
  { name: "a question", state: `items = [item({ question: { id: "q", text: "Move it tonight?", answers: ["Yes", "Not yet"], recommended: 0, asked: at } })];`, band: true },
  { name: "a run's plan", band: true, state: `items = [item({ links: [{ kind: "session", target: "bot-home" }, { kind: "run", target: "r1" }],
      runViews: [{ id: "r1", goal: "Move the nightly check", state: "awaitingApproval", minutes: 20, pieces: [{ id: "p1", title: "Set up the machine", agent: "claude", state: "queued", tries: [] }] }],
      question: { id: "q", text: "Approve the plan?", answers: ["Approve", "Not now"], recommended: 0, asked: at, purpose: "startRun", run: "r1" } })];` },
  { name: "a run no longer kept", band: true, state: `items = [item({ links: [{ kind: "session", target: "bot-home" }], runViews: [{ id: "r1", gone: true }],
      question: { id: "q", text: "Approve the plan?", answers: ["Approve", "Not now"], asked: at, purpose: "startRun", run: "r1" } })];` },
  { name: "paused", state: `bots[0].paused = { at, by: "owner" };`, band: true },
  { name: "an error dismissed", band: false, state: `backend.answers.bot_new_chat = () => { throw "The runtime is busy."; };`, act: async (page, view) => {
    await view.getByTestId("bot-new-chat").click();
    const strip = view.getByTestId("bot-failure");
    await strip.waitFor();
    await strip.getByRole("button", { name: "Dismiss" }).click();
    await strip.waitFor({ state: "detached" });
  } },
  { name: "the conversation still loading", state: `backend.answers.load_tab_events = () => new Promise(() => {});`, band: false, silent: true },
  { name: "all of it at once", band: true, answers: ["Open", "Approve", "Not now"], state: `bots[0].paused = { at, by: "owner" }; handoffs = [1, 2, 3, 4, 5].map((number) => handoff(number, "working"));
      undelivered = [{ id: "m1", at, from: "b2", to: "b1", kind: "answer", handoff: 9, tries: 3, error: "its chat is closed", held: true }];
      items = [item({ links: [{ kind: "session", target: "bot-home" }], runViews: [{ id: "r1", goal: "Move the nightly check", state: "awaitingApproval", pieces: [{ id: "p1", title: "Set up the machine", agent: "claude", state: "queued", tries: [] }] }],
        question: { id: "q", text: "Approve the plan?", answers: ["Approve", "Not now"], asked: at, purpose: "startRun", run: "r1" } }), { ...item({ question: { id: "q2", text: "Move it tonight?", answers: ["Yes", "Not yet"], asked: at } }), number: 5 }];` },
  { name: "the panel open", state: "", band: false, panel: true },
];

/**
 * From the header's foot to the top of the first message: how tall, and the tallest part of it with nothing to read or
 * press in it. Text, controls, pictures and marks count as something; a border or a ground alone does not. `whole` is how
 * many of them are not cut through by the edge of what scrolls: a band with none cannot be read. A last line cut there is
 * no fault, it says that there is more. `covered`: how far the band runs over the message box.
 */
const measure = (view) => view.evaluate((root) => {
  const column = root.querySelector("[data-conversation-column]");
  const scroller = [...column.querySelectorAll("[data-chat-scroller]")].find((node) => node.checkVisibility());
  const from = column.querySelector("header").getBoundingClientRect().bottom;
  const to = scroller.getBoundingClientRect().top;
  const first = document.evaluate(".//*[text()[contains(., 'Which jobs still run')]]", scroller, null, XPathResult.FIRST_ORDERED_NODE_TYPE).singleNodeValue;
  const spans = [];
  let whole = 0;
  const walk = document.createTreeWalker(column, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const text = node.nodeType === Node.TEXT_NODE;
    if (text ? !node.data.trim() : !node.matches("button, input, textarea, svg, img")) continue;
    if (!(text ? node.parentElement : node).checkVisibility({ visibilityProperty: true, opacityProperty: true }) || (text ? node.parentElement : node).closest(".sr-only")) continue;
    let [above, below] = [from, to];
    for (let parent = node.parentElement; parent && parent !== column; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowY === "visible") continue;
      const clip = parent.getBoundingClientRect();
      [above, below] = [Math.max(above, clip.top), Math.min(below, clip.bottom)];
    }
    const range = document.createRange();
    range.selectNode(node);
    for (const box of range.getClientRects()) if (box.bottom > above && box.top < below && box.height > 0 && box.width > 0 && box.bottom > from && box.top < to) {
      spans.push([Math.max(box.top, above), Math.min(box.bottom, below)]);
      if (box.top >= above - 1 && box.bottom <= below + 1) whole++;
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  let empty = 0;
  let reached = from;
  for (const [top, bottom] of [...spans, [to, to]]) {
    empty = Math.max(empty, top - reached);
    reached = Math.max(reached, bottom);
  }
  const composer = [...column.querySelectorAll("textarea")].find((node) => node.checkVisibility());
  return { band: to - from, empty, whole, covered: Math.max(0, to - composer.getBoundingClientRect().top), message: first ? first.getBoundingClientRect().top - from : null };
});

/** The height of one row: as much with nothing in it reads as an empty strip. */
const ROW = 32;

const server = await serve();
const browser = await launch();
let failed = 0;
// The last is what the layout has of a 1440×900 window at the largest zoom, 300 %.
const cases = [[1440, 900, "dark"], [760, 520, "light"], [480, 300, "dark"]];

async function look({ name, state, band, act, panel, silent, answers = [] }, [width, height, colorScheme]) {
  const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width, height }, { extra: `${fixture(state)}\n localStorage.setItem("raccoon.prefs", JSON.stringify({ ...JSON.parse(localStorage.getItem("raccoon.prefs") ?? "{}"), panelOpen: ${!!panel}, sidebarOpen: ${width > 600} }));`, colorScheme });
  try {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(15_000);
    if (width > 600) await sidebar(page);
    const settled = async (view) => {
      if (!silent) await view.getByText("Which jobs still run").first().waitFor();
      await page.waitForTimeout(400);
    };
    const plain = await openSession(page, "plain", /^$/);
    await settled(plain);
    const usual = await measure(plain);
    const view = await openSession(page, "bot-home", "Kestrel, CTO");
    await settled(view);
    if (act) await act(page, view);
    const here = await measure(view);
    // What waits for an answer can be answered without scrolling past what only tells, in every window the app allows.
    const hidden = width < 600 ? [] : await view.getByTestId("bot-notices").evaluate((band, names) => names.filter((name) => {
      const clip = band.getBoundingClientRect();
      return ![...band.querySelectorAll("button")].some((button) => {
        const box = button.getBoundingClientRect();
        return button.textContent.includes(name) && box.top >= clip.top - 1 && box.bottom <= clip.bottom + 1;
      });
    }), answers);
    if (shots) await page.screenshot({ path: `${shots}/top-${name.replace(/\W+/g, "-")}-${width}-${colorScheme}.png` });
    return report(`above a bot's chat, ${name} ${width}×${height} ${colorScheme}`, {
      ...(band ? { "what waits can be read there": here.whole > 0 } : { "the first message starts where it does in any session": here.band === usual.band && Math.abs((here.message ?? 0) - (usual.message ?? 0)) < 0.6 }),
      "no part of it is empty": here.empty <= ROW,
      "it does not cover the message box": here.covered === 0,
      "its answers are in view": hidden.length === 0,
      "no page errors": errors.length === 0,
    }, { here, usual, hidden, errors });
  } finally {
    await page.close();
  }
}

try {
  // A word from a state's name runs that state alone.
  const jobs = states.filter(({ name }) => !process.argv[2] || name.includes(process.argv[2])).flatMap((state) => cases.map((size) => [state, size]));
  // Four pages at a time: each is its own, and the checks do not time anything.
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
