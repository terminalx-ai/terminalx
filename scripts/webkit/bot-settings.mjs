#!/usr/bin/env node
// WebKit layout check for a bot's settings (PRO-478, design 23.07), with
// Settings → Experimental → Bots on: Runs on, Access, Works in, Channels (with
// what reached the bot from GitHub and Linear and what it posted there,
// PRO-480) and Who can ask, reached from the team table. Measured with no organisation and
// with one, at the designed 1440×900, the scaled 1280×800 and narrower
// windows, dark and light: nothing spills past the main slot or sideways off
// the page, the choice cards and list rows stay inside their sections, no two
// controls overlap, and a long bot name truncates. The header's menu, its
// three dialogs, the Runs on move dialogs (PRO-482), a person's GitHub login dialog and the Add a person or a bot list are opened at the largest
// and the smallest window and measured the same way. Picking an access level
// saves it through the stubbed `bot_update`.
//
//   pnpm build && node scripts/webkit/bot-settings.mjs
//   BOT_SETTINGS_SHOTS=<dir> also saves a screenshot of each case.
import { LEGACY_SIDEBAR_SCRIPT, launch, open, report, serve, sidebar } from "./harness.mjs";

const LONG_NAME = "Kestrel the very thorough reviewer of every pull request and dependency upgrade x".slice(0, 80);

const extra = (orgs) => `(() => {
  const stub = window.__PW_STUB__;
  const answers = stub.answers;
  answers.experimental_settings = { nativeCodex: false, sessionCost: false, orchestratorRuns: false, localVmTasks: false, bots: true };
  if (answers.account_status.organizations) answers.account_status.organizations = answers.account_status.organizations.slice(0, ${orgs});
  answers.gh_connection_status = { state: "connected", details: null };
  answers.linear_status = { connected: true, viewer: "A person with a long name in Linear" };
  const at = new Date().toISOString();
  const bot = (id, name, extra) => ({ id, slug: id, name, roleTitle: "Security auditor", roleTemplateId: "security-auditor", harness: "claude", model: "", access: "full",
    runsOn: "thisMac", reportsTo: "owner", worksIn: ["personal"], created: at, modified: at, ...extra });
  const state = { revision: 1, bots: [
    bot("b1", ${JSON.stringify(LONG_NAME)}, { reportsTo: "b2", worksIn: ["personal", "org-a", "an-organisation-this-version-does-not-know"],
      whoCanAsk: [{ kind: "bot", id: "b2", may: "handOff" }, { kind: "person", id: "u1", name: "Someone with a rather long display name", may: "ask" }, { kind: "team", id: "t1", may: "triage" }] }),
    bot("b2", "Atlas", { roleTitle: "CTO", roleTemplateId: "cto" }),
  ] };
  // PRO-480: what reached the bot from GitHub and Linear and what it posted there, with long titles and names.
  const title = "Move macOS CI to our own runner and keep the secrets out of every log line it writes";
  answers.bot_channels = () => ({
    handle: "@kestrel",
    mentions: [
      { id: "github:acme/app:12", thread: { kind: "github", repo: "an-organisation-with-a-long-name/a-repository-with-a-long-name", number: 14050, title, url: "https://github.com/acme/app/pull/7" }, by: "@someone-with-a-long-github-login", from: "", at, state: "notAccepted", why: "@someone-with-a-long-github-login is not in its Who can ask", session: null },
      { id: "linear:c2", thread: { kind: "linear", issue: "PRO-480", title, url: "https://linear.app/x/issue/PRO-480" }, by: "Someone with a rather long display name", from: "person", at, state: "delivered", why: "", session: "s1" },
    ],
    posts: [{ bot: "b1", kind: "changesRequested", thread: { kind: "github", repo: "acme/app", number: 7, title, url: "https://github.com/acme/app/pull/7" }, at, url: "https://github.com/acme/app/pull/7" }],
  });
  const list = () => ({ revision: state.revision, bots: structuredClone(state.bots), unreadable: 0 });
  answers.bot_list = list;
  answers.bot_update = ({ id, patch }) => {
    const found = state.bots.find((value) => value.id === id);
    Object.assign(found, patch);
    state.revision++;
    setTimeout(() => stub.emit("bots_changed", list()), 0);
    return structuredClone(found);
  };
})();`;

const viewports = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 900, height: 640 },
  // The window's smallest size (tauri.conf.json minWidth × minHeight).
  { width: 760, height: 520 },
];

async function measure(page) {
  return page.evaluate(() => {
    const drawer = document.querySelector("[data-testid=bot-drawer-settings]");
    if (!drawer) return ["no settings drawer"];
    const main = drawer.getBoundingClientRect();
    const problems = [];
    const rect = (element) => element.getBoundingClientRect();
    const visible = (element) => rect(element).width > 0 && rect(element).height > 0;
    const within = (inner, outer) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1;
    const overlap = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const label = (element) => (element.getAttribute("aria-label") || element.textContent || element.tagName).trim().slice(0, 40);
    if (document.documentElement.scrollWidth > innerWidth + 1) problems.push(`page scrolls sideways (${document.documentElement.scrollWidth} > ${innerWidth})`);
    const settingsRoot = drawer.querySelector("[data-testid=bot-settings]");
    if (!settingsRoot) return ["no settings content"];
    for (const element of settingsRoot.querySelectorAll("button, h1, h2, li, [role=radio]")) {
      if (visible(element) && !within(rect(element), main)) problems.push(`${label(element)} spills out of the drawer`);
    }
    for (const section of settingsRoot.querySelectorAll("[data-testid=bot-settings-section]")) {
      const box = rect(section);
      const title = section.querySelector("h2").textContent;
      for (const element of section.querySelectorAll("[role=radio], li, button, [role=switch]")) {
        if (visible(element) && !within(rect(element), box)) problems.push(`${title}: ${label(element)} spills out of its section`);
      }
      // The cards of a choice, and each row's parts, never overlap.
      const cards = [...section.querySelectorAll("[role=radio]")];
      for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) if (overlap(rect(cards[i]), rect(cards[j]))) problems.push(`${title}: cards ${i} and ${j} overlap`);
      for (const row of section.querySelectorAll("li")) {
        const parts = [...row.children].filter(visible);
        const rowBox = rect(row);
        for (const part of parts) if (!within(rect(part), rowBox)) problems.push(`${title}: "${label(part)}" spills out of its row`);
        for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) if (overlap(rect(parts[i]), rect(parts[j]))) problems.push(`${title}: "${label(parts[i])}" overlaps "${label(parts[j])}"`);
      }
    }
    const title = drawer.querySelector("h2");
    if (title && title.scrollWidth > title.clientWidth + 1 && getComputedStyle(title).textOverflow !== "ellipsis") problems.push("the bot's name does not truncate");
    return problems;
  });
}

/** An open menu or dialog: inside the window, its controls inside it and clear of each other. */
async function measurePopup(page, selector) {
  return page.evaluate((selector) => {
    const popups = [...document.querySelectorAll(selector)].filter((element) => element.getBoundingClientRect().width > 0);
    if (popups.length !== 1) return [`${popups.length} open ${selector}`];
    const popup = popups[0];
    const box = popup.getBoundingClientRect();
    const problems = [];
    if (box.left < -1 || box.top < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1) problems.push(`${selector} leaves the window`);
    const overlap = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const label = (element) => (element.getAttribute("aria-label") || element.textContent || element.tagName).trim().slice(0, 40);
    const controls = [...popup.querySelectorAll("button, input, select, [role=menuitem], [role=menuitemradio], h2")].filter((element) => {
      const rect = element.getBoundingClientRect();
      // Only what is in view: a long list scrolls inside the popup.
      return rect.width > 0 && rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;
    });
    for (const control of controls) {
      const rect = control.getBoundingClientRect();
      if (rect.left < box.left - 1 || rect.right > box.right + 1) problems.push(`"${label(control)}" spills out of ${selector}`);
    }
    for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
      if (controls[i].contains(controls[j]) || controls[j].contains(controls[i])) continue;
      if (overlap(controls[i].getBoundingClientRect(), controls[j].getBoundingClientRect())) problems.push(`"${label(controls[i])}" overlaps "${label(controls[j])}"`);
    }
    return problems;
  }, selector);
}

/** Open each popup the settings drawer has, measure it, and close it. */
async function popups(page, drawer) {
  const results = {};
  const close = async (selector) => {
    if (selector === "[role=dialog]") {
      const child = page.locator("[role=dialog]:not([data-testid=bot-drawer-settings])").first();
      const closeBtn = child.locator("button[aria-label='Close'], button:has-text('Cancel')").first();
      if (await closeBtn.count()) await closeBtn.click();
      else await page.keyboard.press("Escape");
    } else {
      await page.keyboard.press("Escape");
    }
    await page.waitForFunction((selector) => {
      const open = [...document.querySelectorAll(selector)].filter((element) => element.getBoundingClientRect().width > 0 && element.getAttribute("data-testid") !== "bot-drawer-settings");
      return open.length === 0;
    }, selector);
  };
  const measureChildDialog = async (selector) => page.evaluate((selector) => {
    const popups = [...document.querySelectorAll(selector)].filter((element) => element.getBoundingClientRect().width > 0 && element.getAttribute("data-testid") !== "bot-drawer-settings");
    if (popups.length !== 1) return [`${popups.length} open ${selector}`];
    const popup = popups[0];
    const box = popup.getBoundingClientRect();
    const problems = [];
    if (box.left < -1 || box.top < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1) problems.push(`${selector} leaves the window`);
    const overlap = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const label = (element) => (element.getAttribute("aria-label") || element.textContent || element.tagName).trim().slice(0, 40);
    const controls = [...popup.querySelectorAll("button, input, select, [role=menuitem], [role=menuitemradio], h2")].filter((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;
    });
    for (const control of controls) {
      const rect = control.getBoundingClientRect();
      if (rect.left < box.left - 1 || rect.right > box.right + 1) problems.push(`"${label(control)}" spills out of ${selector}`);
    }
    for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
      if (controls[i].contains(controls[j]) || controls[j].contains(controls[i])) continue;
      if (overlap(controls[i].getBoundingClientRect(), controls[j].getBoundingClientRect())) problems.push(`"${label(controls[i])}" overlaps "${label(controls[j])}"`);
    }
    return problems;
  }, selector);
  // PRO-482: the place pickers Runs on opens (the cloud workspaces listed, or how to get one; the paired machines).
  for (const [card, name] of [["bot-runs-on-cloud", "cloud workspace"], ["bot-runs-on-machine", "machine"]]) {
    await drawer.getByTestId(card).scrollIntoViewIfNeeded();
    await drawer.getByTestId(card).click();
    await page.locator("[role=dialog][data-testid=bot-move-dialog]").waitFor();
    results[`the move to a ${name} dialog`] = await measureChildDialog("[role=dialog]");
    await close("[role=dialog]");
  }
  // PRO-480: a person's GitHub login, from their row's menu.
  const person = drawer.getByTestId("bot-asker").nth(1);
  await person.scrollIntoViewIfNeeded();
  await person.getByTestId("bot-asker-may").click();
  await page.getByTestId("bot-asker-github").click();
  await page.locator("[role=dialog]:not([data-testid=bot-drawer-settings])").first().waitFor();
  results["the GitHub login dialog"] = await measureChildDialog("[role=dialog]");
  await close("[role=dialog]");
  await drawer.getByTestId("bot-asker-add").scrollIntoViewIfNeeded();
  await drawer.getByTestId("bot-asker-add").click();
  await page.locator("[role=menu]").waitFor();
  results["the Add a person or a bot list"] = await measurePopup(page, "[role=menu]");
  await close("[role=menu]");
  return results;
}

const shots = process.env.BOT_SETTINGS_SHOTS;
const server = await serve();
const browser = await launch();
let failed = 0;
try {
  for (const [orgs, scheme] of shots ? [[0, "dark"], [1, "light"], [1, "dark"]] : [[0, "dark"], [1, "light"]]) {
    const name = `${orgs ? "one organisation" : "no organisation"}, ${scheme}`;
    const page = await open(browser, server.url, { cloud: orgs > 0, localProjects: 1 }, viewports[0], { extra: `${LEGACY_SIDEBAR_SCRIPT}\n${extra(orgs)}`, colorScheme: scheme });
    const rail = await sidebar(page);
    await rail.getByTestId("destination-list").getByRole("button", { name: "Bots", exact: true }).click();
    const main = page.locator("main");
    await main.locator("[data-testid=bot-card]").nth(1).waitFor();
    await main.locator("[data-testid=bot-card][data-bot=b1] [data-testid=bot-setup-open]").click();
    await page.getByTestId("inspector-open-settings").click();
    const drawer = page.getByTestId("bot-drawer-settings");
    await drawer.getByTestId("bot-settings").waitFor();
    await drawer.getByTestId("bot-channel-linear-state").getByText("Connected").waitFor();
    await drawer.getByTestId("bot-channel-activity").waitFor();
    await drawer.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))));
    failed += report(name, {
      "five sections": (await drawer.getByTestId("bot-settings-section").count()) === 5,
      "organisation rows": (await drawer.getByTestId("bot-works-in-org").count()) === orgs,
      "places it does not know are shown": (await drawer.getByTestId("bot-works-in-unknown").count()) === (orgs ? 1 : 2),
      "the owner and three askers": (await drawer.getByTestId("bot-asker").count()) === 3 && (await drawer.getByTestId("bot-asker-owner").count()) === 1,
      "what reached it and what it posted": (await drawer.getByTestId("bot-channel-activity").getByRole("listitem").count()) === 3,
    });
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const problems = await measure(page);
      failed += report(`${name} ${viewport.width}x${viewport.height}`, { "fits, nothing overlaps": problems.length === 0 }, problems);
      if (shots) await page.screenshot({ path: `${shots}/bot-settings-${orgs}-${scheme}-${viewport.width}.png`, fullPage: true });
      if (viewport === viewports[0] || viewport === viewports.at(-1)) {
        const found = await popups(page, drawer);
        const all = Object.entries(found).flatMap(([what, problems]) => problems.map((problem) => `${what}: ${problem}`));
        failed += report(`${name} ${viewport.width}x${viewport.height}: dialogs and Add list`, Object.fromEntries(Object.entries(found).map(([what, problems]) => [`${what} fits`, problems.length === 0])), all);
      }
    }
    await page.setViewportSize(viewports[0]);
    await drawer.getByTestId("bot-access-readReport").click();
    await page.waitForFunction(() => document.querySelector("[data-testid=bot-access-readReport]")?.getAttribute("aria-checked") === "true");
    failed += report(`${name}: access`, { "Read and report is saved and shown": true });
    // Close settings drawer and verify header menu + its three dialogs (agent, rename, delete).
    await drawer.getByTestId("bot-drawer-close").click();
    await drawer.waitFor({ state: "detached" });
    const headerMenu = async () => {
      await page.getByTestId("bot-menu").click();
      await page.locator("[role=menu]").waitFor();
    };
    await headerMenu();
    const menuResults = { "the header menu": await measurePopup(page, "[role=menu]") };
    for (const [item, label] of [["bot-menu-agent", "agent and model"], ["bot-menu-rename", "rename"], ["bot-menu-delete", "delete"]]) {
      await page.getByTestId(item).click();
      await page.locator("[role=dialog], [role=alertdialog]").first().waitFor();
      menuResults[`the ${label} dialog`] = await measurePopup(page, "[role=dialog], [role=alertdialog]");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => ![...document.querySelectorAll("[role=dialog], [role=alertdialog]")].some((el) => el.getBoundingClientRect().width > 0));
      if (item !== "bot-menu-delete") await headerMenu();
    }
    const menuProblems = Object.entries(menuResults).flatMap(([what, problems]) => problems.map((problem) => `${what}: ${problem}`));
    failed += report(`${name}: header menu and dialogs`, Object.fromEntries(Object.entries(menuResults).map(([what, problems]) => [`${what} fits`, problems.length === 0])), menuProblems);
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
