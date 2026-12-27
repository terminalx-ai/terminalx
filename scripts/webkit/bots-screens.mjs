#!/usr/bin/env node
// WebKit layout check for the Bots screens (PRO-467): the sidebar's Bots
// section, the first-bot page (23.11), the New bot dialog with every role
// (23.03) and the team page (23.02), with Settings → Bots on. Hires from
// 23.11 and from the dialog through the stubbed `bot_create`, then measures each screen at the
// designed 1440×900 and at narrower windows: nothing spills past the main slot
// or sideways off the page, header buttons do not overlap, and the team table
// scrolls inside its own box. With the switch off, no Bots entry shows. A bot whose
// session is in a turn says so in its sidebar row and in Doing now (PRO-515).
//
//   pnpm build && node scripts/webkit/bots-screens.mjs
import { LEGACY_SIDEBAR_SCRIPT, launch, open, report, serve, sidebar } from "./harness.mjs";

const extra = (on) => `(() => {
  const stub = window.__PW_STUB__;
  const answers = stub.answers;
  answers.experimental_settings = { nativeCodex: false, sessionCost: false, orchestratorRuns: false, localVmTasks: false, bots: ${on} };
  const duty = (id, title, wake) => ({ id, title, description: title + ".", wake, enabled: false });
  const role = (title) => "# " + title + "\\n\\n## What you do\\n\\n- Reads every change that lands and says what it found, with the lines, a severity and a proposed fix, in one short report.\\n- Follows up on what it reported until it is fixed or a person says to leave it.\\n";
  const templates = [
    ["cto", "CTO", "Plans the work, splits it into orchestration runs, checks what workers report, and brings you the decisions."],
    ["chief-of-staff", "Chief of staff", "Follows up on everything that waits."],
    ["ux-designer", "UX designer", "Checks UI against the designs and fixes what drifted."],
    ["qa-engineer", "QA engineer", "Writes missing tests and reproduces bugs."],
    ["release-manager", "Release manager", "Changelog, version bump, release checks."],
    ["docs-writer", "Docs writer", "Keeps docs in step with merged work."],
    ["security-auditor", "Security auditor", "Reads every pull request and dependency change for security problems and files what it finds."],
    ["watcher", "Watcher", "Watches CI, pull requests, runs and stalled sessions. Says nothing when nothing changed."],
  ].map(([id, title, description]) => ({ id, title, description, role: role(title), skills: ["code-review", "security-review", "dependency-advisories"],
    duties: [duty(id + "-1", "Review each pull request", { kind: "github", event: "pull_request" }), duty(id + "-2", "Weekly audit of the main branch", { kind: "schedule", cron: "0 9 * * 1" }), duty(id + "-3", "Read new security alerts", { kind: "github", event: "security_advisory" })] }));
  const state = { revision: 0, bots: [] };
  const list = () => ({ revision: state.revision, bots: structuredClone(state.bots), unreadable: 0 });
  const changed = () => { state.revision++; setTimeout(() => stub.emit("bots_changed", list()), 0); };
  answers.bot_list = list;
  answers.bot_templates = templates;
  answers.bot_create = ({ roleTemplateId, name }) => {
    const template = templates.find((value) => value.id === roleTemplateId);
    const bot = { id: "bot-" + (state.bots.length + 1), slug: name.toLowerCase(), name, roleTitle: template.title, roleTemplateId, harness: "claude", model: "", access: "full",
      runsOn: state.bots.length % 2 ? "a-cloud-workspace-with-a-long-name" : "thisMac", reportsTo: state.bots[0]?.id ?? "owner", worksIn: state.bots.length ? ["personal", "an-organisation-with-a-long-name"] : ["personal"],
      created: new Date().toISOString(), modified: new Date().toISOString() };
    state.bots.push(bot);
    changed();
    return structuredClone(bot);
  };
  // A pause as the runtime records it (PRO-474): where it came from and what it stopped, the first bot with a run's
  // workers finishing their step and an 80-character duty name, to see the paused page's rows and held list truncate.
  const today = new Date().toISOString().slice(0, 10);
  const pauseAll = (paused, from = "app") => {
    state.bots.forEach((bot, index) => {
      if (!paused) { delete bot.paused; return; }
      if (bot.paused) return;
      bot.paused = { at: new Date(Date.now() - 18 * 60_000).toISOString(), by: "owner", from,
        stopped: index === 0 ? { was: "was running 2 workers", workers: 2, spent: { day: today, usd: 4.1 } } : { was: index === 1 ? "was working on “" + LONG + "”" : "was quiet", spent: { day: today, usd: 1.2 } } };
    });
    changed();
    return list();
  };
  const LONG = "Review the relay key rotation and every dependency upgrade it pulls in with it";
  answers.bots_pause_all = ({ from } = {}) => pauseAll(true, from);
  answers.bots_resume_all = () => pauseAll(false);
  answers.bot_spent_today = ({ id }) => ({ usd: id === state.bots[0]?.id ? 6.4 : 1.2, day: today });
  answers.bots_pause_held = () => {
    const paused = state.bots.filter((bot) => bot.paused);
    const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
    const entries = paused.length === 0 ? [] : [
      { kind: "skipped", source: "duty", botId: paused[0].id, dutyId: "d1", name: "Stalled sessions and runs", at: at(15), count: 3 },
      { kind: "kept", source: "events", botId: paused[0].id, dutyId: "d2", name: LONG, at: at(18) },
      ...(paused[1] ? [{ kind: "kept", source: "handoff", botId: paused[1].id, fromId: paused[0].id, by: paused[0].id, number: 12, title: LONG, at: at(9) },
        { kind: "kept", source: "answer", botId: paused[1].id, number: 4, messageKind: "answer", at: at(4) }] : []),
    ];
    return { bots: state.bots.map((bot, index) => ({ id: bot.id, inTurn: bot.paused && index === 0 ? 1 : 0, needsYou: 0 })), entries, errors: [] };
  };
})();`;

const viewports = [
  { width: 1440, height: 900 },
  { width: 1100, height: 760 },
  { width: 900, height: 640 },
  // The window's smallest size (tauri.conf.json minWidth × minHeight).
  { width: 760, height: 520 },
];

/** An 80-character name, to see that every place showing it truncates. */
const LONG_NAME = "Kestrel the very thorough reviewer of every pull request and dependency upgrade x".slice(0, 80);

/** Every visible element of the main slot stays inside it; the page never scrolls sideways; header controls do not overlap. */
async function measure(page) {
  return page.evaluate(() => {
    const main = document.querySelector("main").getBoundingClientRect();
    const problems = [];
    if (document.documentElement.scrollWidth > innerWidth + 1) problems.push(`page scrolls sideways (${document.documentElement.scrollWidth} > ${innerWidth})`);
    const inScroller = (element) => {
      for (let parent = element.parentElement; parent && parent.tagName !== "MAIN"; parent = parent.parentElement) {
        if (/auto|scroll/.test(getComputedStyle(parent).overflowX)) return true;
      }
      return false;
    };
    for (const element of document.querySelectorAll("main button, main h1, main h2, main h3, main input, main [data-testid=bots-role-card]")) {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height || inScroller(element)) continue;
      if (box.left < main.left - 1 || box.right > main.right + 1) problems.push(`${element.textContent.trim().slice(0, 40) || element.tagName} spills out of the main slot`);
    }
    const header = document.querySelector("main [data-testid=bots-header]");
    if (header) {
      const controls = [...header.querySelectorAll("button, label, h1")].filter((element) => element.getBoundingClientRect().width > 0);
      for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
        if (controls[i].contains(controls[j]) || controls[j].contains(controls[i])) continue;
        const [a, b] = [controls[i].getBoundingClientRect(), controls[j].getBoundingClientRect()];
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) problems.push(`header: "${controls[i].textContent.trim().slice(0, 30)}" overlaps "${controls[j].textContent.trim().slice(0, 30)}"`);
      }
    }
    // A line cut short holds text past its edge that is not on screen: each box is cut to what its line shows.
    const shownBox = (element, within) => {
      const { top, bottom, left: from, right: to } = element.getBoundingClientRect();
      let [left, right] = [from, to];
      for (let parent = element.parentElement; parent && parent !== within; parent = parent.parentElement) {
        if (getComputedStyle(parent).overflowX === "visible") continue;
        const clip = parent.getBoundingClientRect();
        left = Math.max(left, clip.left);
        right = Math.min(right, clip.right);
      }
      return { left, right, width: Math.max(0, right - left), height: bottom - top };
    };
    // Team cards: every bot card stays inside the main slot, and its name/status stay inside the card.
    for (const card of document.querySelectorAll("[data-testid=bot-card]")) {
      const box = card.getBoundingClientRect();
      if (box.left < main.left - 1 || box.right > main.right + 1) problems.push(`card ${card.dataset.bot}: spills out of main`);
      for (const child of card.querySelectorAll("button, span")) {
        const inner = shownBox(child, card);
        if (inner.width && inner.height && (inner.left < box.left - 1 || inner.right > box.right + 1)) problems.push(`card ${card.dataset.bot}: "${child.textContent.trim().slice(0, 30)}" spills out of its card`);
      }
    }
    // Sidebar bot rows: name and avatar inside the row.
    for (const row of document.querySelectorAll("[data-testid=bot-row]")) {
      const box = row.getBoundingClientRect();
      for (const child of row.querySelectorAll("span")) {
        const inner = child.getBoundingClientRect();
        if (inner.width && (inner.top < box.top - 1 || inner.bottom > box.bottom + 1 || inner.right > box.right + 1)) problems.push(`sidebar row ${row.dataset.bot}: text spills out`);
      }
    }
    return problems;
  });
}

// BOTS_SHOTS=<dir> saves each screen at 1440×900, to compare with the designs.
const shot = (page, name) => (process.env.BOTS_SHOTS ? page.screenshot({ path: `${process.env.BOTS_SHOTS}/${name}.png` }) : null);

const server = await serve();
const browser = await launch();
let failed = 0;
try {
  // Off: nothing of Bots shows.
  {
    const page = await open(browser, server.url, { cloud: false, localProjects: 2 }, { width: 1440, height: 900 }, { extra: `${LEGACY_SIDEBAR_SCRIPT}\n${extra(false)}` });
    const rail = await sidebar(page);
    await rail.getByRole("button", { name: "Automations" }).waitFor();
    await page.waitForTimeout(300);
    failed += report("bots off", {
      "no Bots destination": (await rail.getByRole("button", { name: "Bots", exact: true }).count()) === 0,
      "no Bots section": (await rail.locator("[data-testid=bots-sidebar-section]").count()) === 0,
    });
    await page.close();
  }

  const page = await open(browser, server.url, { cloud: false, localProjects: 2 }, viewports[0], { extra: `${LEGACY_SIDEBAR_SCRIPT}\n${extra(true)}` });
  // With no bot yet the sidebar has no Bots section to wait for: the page opens by its shortcut all the same.
  const rail = await sidebar(page);
  await rail.getByRole("button", { name: "Automations" }).waitFor();
  await page.keyboard.press("Meta+Shift+J");
  const main = page.locator("main");

  // 23.11
  await main.getByText("Hire your first bot").waitFor();
  await main.locator("[data-testid=bots-role-card]").nth(2).waitFor();
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    const problems = await measure(page);
    failed += report(`first bot ${viewport.width}x${viewport.height}`, { "fits the main slot": problems.length === 0 }, problems);
  }
  await page.setViewportSize(viewports[0]);
  await shot(page, "2311-first");

  // One press hires a role as it is.
  await main.getByRole("button", { name: "Hire CTO" }).click();
  await rail.locator("[data-testid=bot-row]").first().waitFor();
  await page.getByTestId("bot-back-team").click();
  await main.locator("[data-testid=bots-team]").waitFor();

  // New bot: what it should do, a role and a name suggested from that, what it may do, Hire.
  const modal = page.getByTestId("new-bot-modal");
  const fitsWindow = async (what) => {
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      const dialog = await modal.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const submit = element.querySelector("[data-testid=bots-hire-submit]").getBoundingClientRect();
        return { sideways: element.scrollWidth > element.clientWidth + 1, box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom }, submit: { left: submit.left, top: submit.top, right: submit.right, bottom: submit.bottom } };
      });
      failed += report(`${what} ${viewport.width}x${viewport.height}`, {
        "is inside the window": dialog.box.left >= 0 && dialog.box.top >= 0 && dialog.box.right <= viewport.width && dialog.box.bottom <= viewport.height && !dialog.sideways,
        "Hire is inside the dialog": dialog.submit.left >= dialog.box.left && dialog.submit.right <= dialog.box.right && dialog.submit.top >= dialog.box.top && dialog.submit.bottom <= dialog.box.bottom,
      }, dialog);
    }
    await page.setViewportSize(viewports[0]);
  };
  await main.getByTestId("bots-hire").click();
  await fitsWindow("new bot dialog, empty");
  await modal.getByTestId("new-bot-description").fill("Review pull requests and dependency changes for security problems");
  await modal.getByTestId("new-bot-applied-template").waitFor();
  failed += report("new bot dialog, suggested role", {
    "a role is suggested from the words": (await modal.getByTestId("new-bot-applied-template").textContent())?.includes("Security auditor"),
    "with its name": (await modal.getByTestId("bots-hire-name").inputValue()) === "Security auditor",
  });
  // Every role, with what each does.
  await modal.getByTestId("new-bot-template-trigger").click();
  await page.getByTestId("bot-template-row-watcher").click();
  await page.getByTestId("bot-template-row-security-auditor").click();
  await shot(page, "2303-roles");
  await page.getByTestId("bot-template-use").click();
  await modal.getByTestId("bots-hire-name").fill(LONG_NAME);
  await modal.getByTestId("new-bot-more").click();
  await modal.getByTestId("new-bot-host-trigger").waitFor();
  await fitsWindow("new bot dialog, all open");
  await shot(page, "new-bot-dialog");
  await modal.getByTestId("bots-hire-submit").click();
  await modal.waitFor({ state: "detached" });
  await page.getByTestId("bot-back-team").click();
  await main.locator("[data-testid=bots-team]").waitFor();
  for (const name of ["Iris", "Argus"]) {
    await main.getByTestId("bots-hire").click();
    await modal.getByTestId("new-bot-role").first().click();
    await modal.getByTestId("bots-hire-name").fill(name);
    await modal.getByTestId("bots-hire-submit").click();
    await modal.waitFor({ state: "detached" });
    await page.getByTestId("bot-back-team").click();
    await main.locator("[data-testid=bots-team]").waitFor();
  }

  // The team
  await main.locator("[data-testid=bot-card]").nth(3).waitFor();
  failed += report("team", {
    "four bots in the list": (await main.locator("[data-testid=bot-card]").count()) === 4,
    "four rows in the sidebar": (await rail.locator("[data-testid=bot-row]").count()) === 4,
  });
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    const problems = await measure(page);
    const list = await main.getByTestId("bots-list").evaluate((element) => {
      const box = element.getBoundingClientRect();
      const slot = element.closest("main").getBoundingClientRect();
      return { inside: box.left >= slot.left - 1 && box.right <= slot.right + 1 };
    });
    failed += report(`team ${viewport.width}x${viewport.height}`, { "fits the main slot": problems.length === 0, "bot list stays inside the main slot": list.inside }, { problems, list });
  }
  await page.setViewportSize(viewports[0]);
  await shot(page, "2302-team");
  // A bot whose session is in a turn (PRO-515): the sidebar row and status pill say what it is on as the turn starts,
  // with no reload, an 80-character title truncates inside its card at every size, and they say Quiet again when it ends.
  const turn = (status) => page.evaluate(({ status, title }) => {
    const at = new Date().toISOString();
    const chat = (id, bot, title) => ({ id, kind: "quick", projectPath: "/scratch/" + id, cwd: "/home/.raccoon/bots/" + bot, title, created: at, modified: at, archived: false, pinned: false,
      worktreeRemoved: false, tabs: [{ id: id + "-t", harness: "claude", model: "", permissionMode: "bypassPermissions", status, created: at, modified: at }], activeTab: id + "-t", bot: { id: bot, home: true } });
    window.__PW_STUB__.emit("session_updated", chat("turn-1", "bot-1", "Home chat"));
    window.__PW_STUB__.emit("session_updated", chat("turn-2", "bot-2", title));
  }, { status, title: LONG_NAME });
  const doing = (bot) => main.locator(`[data-testid=bot-card][data-bot=${bot}] [data-testid=bot-doing-now]`);
  const railStatus = (bot) => rail.locator(`[data-testid=bot-row][data-bot=${bot}] [data-testid=bot-row-status]`);
  const quietBefore = ((await doing("bot-1").textContent()) ?? "").trim();
  await turn("in_progress");
  await main.locator("[data-testid=bot-card][data-bot=bot-2] [data-testid=bot-doing-now][data-doing=working]").waitFor();
  failed += report("working, as the turn starts", {
    "was Quiet before": quietBefore === "Quiet",
    "Doing now says what it is on": ((await doing("bot-1").textContent()) ?? "").trim() === "Working · Home chat",
    "the sidebar row says the same": ((await railStatus("bot-1").textContent()) ?? "").trim() === "Working · Home chat",
    "a bot with no session in a turn stays Quiet": ((await doing("bot-3").textContent()) ?? "").trim() === "Quiet" && ((await railStatus("bot-3").textContent()) ?? "").trim() === "Quiet",
  }, { doing: await doing("bot-1").textContent(), rail: await railStatus("bot-1").textContent() });
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    const problems = await measure(page);
    const pill = await doing("bot-2").evaluate((element) => {
      const box = element.getBoundingClientRect();
      const card = element.closest("[data-testid=bot-card]").getBoundingClientRect();
      const text = element.querySelector("span.truncate");
      return { inside: box.right <= card.right + 1, truncated: text ? text.scrollWidth > text.clientWidth : true, oneLine: box.height < 30 };
    });
    failed += report(`team, a bot working ${viewport.width}x${viewport.height}`, { "fits the main slot": problems.length === 0, "a long title stays inside its card": pill.inside, "on one line, cut short": pill.truncated && pill.oneLine }, { problems, pill });
  }
  await page.setViewportSize(viewports[0]);
  await shot(page, "2302-team-working");
  await turn("completed");
  await main.locator("[data-testid=bot-card][data-bot=bot-2] [data-testid=bot-doing-now][data-doing=quiet]").waitFor();
  failed += report("quiet again, as the turn ends", {
    "Doing now": ((await doing("bot-1").textContent()) ?? "").trim() === "Quiet",
    "the sidebar row": ((await railStatus("bot-1").textContent()) ?? "").trim() === "Quiet",
  }, {});
  await page.setViewportSize(viewports[1]);
  await main.getByTestId("bots-pause-all").click();
  await main.getByTestId("bots-paused").waitFor();
  const pausedProblems = await measure(page);
  failed += report("team, all paused", { "fits the main slot": pausedProblems.length === 0, "Resume all offered": (await main.getByTestId("bots-resume-all").count()) === 1 }, pausedProblems);
  // Every bot paused (23.12) at every size: who paused them, rows with what is held, the held list, what pause does.
  await main.getByTestId("bots-held-entry").first().waitFor();
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(150);
    const problems = await measure(page);
    const rows = await main.getByTestId("bot-card").count();
    const held = await main.getByTestId("bots-held-entry").count();
    const banner = (await main.getByTestId("bots-paused-by").textContent()) ?? "";
    failed += report(`paused page ${viewport.width}x${viewport.height}`, {
      "fits the main slot": problems.length === 0,
      "a row per bot": rows > 0 && rows === (await main.getByTestId("bots-paused-resume").count()),
      "held list shows what was skipped and kept": held >= 2 && (await main.locator("[data-testid=bots-held-entry][data-kind=skipped]").count()) === 1,
      "banner says who paused them and when": /^You paused them in TerminalX at \d\d:\d\d, 18 minutes ago\./.test(banner),
      "names the Pause all shortcut": /⌥⇧⌘P|Alt\+Shift\+/.test((await main.getByTestId("bots-pause-where").textContent()) ?? ""),
    }, { problems, banner });
  }
  await page.setViewportSize(viewports[0]);
  await shot(page, "2312-paused");
  await page.setViewportSize(viewports[3]);
  await shot(page, "2312-paused-small");
  await main.getByTestId("bots-resume-all").click();
  await main.getByTestId("bots-pause-all").waitFor();
  failed += report("resume all leaves the paused page", { "team is back": (await main.getByTestId("bots-paused").count()) === 0 }, {});
  await page.close();
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
