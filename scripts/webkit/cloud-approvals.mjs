#!/usr/bin/env node
// A chat agent in a cloud workspace runs without a terminal, and a runtime may report its process as exited
// while it works. Whatever it reports, the session must show what the agent asks:
//
// - a permission request shows its card with Allow and Deny, and each sends its own decision;
// - with a runtime that reports the agent as running, a turn that works can be stopped from the composer;
// - an answer a restart cut off can be carried on with one press, right above the composer;
// - one that goes on by itself says so there, on the quiet ground: nobody is needed.
//
//   pnpm build && node scripts/webkit/cloud-approvals.mjs
import { mkdir } from "node:fs/promises";
import { launch, open, openCloudSession, report, serve } from "./harness.mjs";

const VIEWPORT = { width: 1280, height: 760 };
const screenshots = process.env.WEBKIT_LAYOUT_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });

const server = await serve();
const browser = await launch();
let failed = 0;

/** Whether `locator` is on screen within a moment; a control that never comes is a failed check, not a crash. */
const shows = (locator) => locator.first().waitFor({ timeout: 4_000 }).then(() => true, () => false);

/** Whether the card is plain to see once it has faded in: opaque, and inside the window. */
const plainToSee = (card) => card.evaluate(async (element) => {
  await Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {})));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const box = element.getBoundingClientRect();
  let opacity = 1;
  for (let node = element; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
  return opacity === 1 && box.width > 0 && box.top >= 0 && box.bottom <= innerHeight;
});

async function session(tabProcess, colorScheme) {
  const page = await open(browser, server.url, { cloud: true, localProjects: 0, session: { role: "manager", lines: 6, tabProcess } }, VIEWPORT, { colorScheme });
  await openCloudSession(page, await page.evaluate(() => window.__PW_RUNTIME__.sessionTitle));
  await page.getByText("chunk 6 of 6").first().waitFor();
  await page.evaluate(() => window.__PW_RUNTIME__.prompt("run the check"));
  return page;
}

for (const [colorScheme, width] of [["light", 1280], ["dark", 760]]) {
  const page = await session("exited", colorScheme);
  await page.setViewportSize({ width, height: 760 });
  await page.evaluate(() => { window.__PW_RUNTIME__.chunk("1 - apple 2 - pear 3 - pl"); window.__PW_RUNTIME__.restart(); });
  const notice = page.getByTestId("turn-cut-off");
  const button = notice.getByRole("button", { name: "Continue" });
  const shown = await shows(button) && await plainToSee(notice);
  const fits = shown && await notice.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const composer = document.querySelector("textarea, [contenteditable=true]").getBoundingClientRect();
    return element.scrollWidth <= element.clientWidth + 1 && box.right <= innerWidth && box.bottom <= composer.top + 1;
  });
  // It waits for the person, so it has a colour, which the quiet ground has not.
  const calls = shown && await notice.evaluate((element) => !element.classList.contains("tx-quiet") && getComputedStyle(element).backgroundColor !== "rgba(0, 0, 0, 0)");
  if (screenshots) await page.screenshot({ path: `${screenshots}/cloud-cut-off-${colorScheme}.png` });
  if (shown) await button.click();
  const sent = shown && await page.waitForFunction(() => window.__PW_RUNTIME__.commands.length > 0, null, { timeout: 4_000 }).then(() => true, () => false);
  const commands = await page.evaluate(() => window.__PW_RUNTIME__.commands);
  await page.evaluate(() => window.__PW_RUNTIME__.prompt("continue"));
  const gone = await notice.waitFor({ state: "detached", timeout: 4_000 }).then(() => true, () => false);
  failed += report(`cut off by a restart, ${colorScheme}, ${width}px`, {
    "Continue shows above the composer, inside the window": shown && fits,
    "it is marked as one that needs the person": calls,
    "one press sends the agent on, once": sent && commands.length === 1 && commands[0].payload.text === "continue",
    "it goes once the agent works again": gone,
  }, commands);
  await page.close();
}

for (const [colorScheme, width] of [["light", 1280], ["dark", 760]]) {
  const page = await session("exited", colorScheme);
  await page.setViewportSize({ width, height: 760 });
  await page.evaluate(() => { window.__PW_RUNTIME__.chunk("1 - apple 2 - pear 3 - pl"); window.__PW_RUNTIME__.restart(600_000); });
  const notice = page.getByTestId("turn-goes-on-soon");
  const shown = await shows(notice.getByRole("button", { name: "Stop session" })) && await plainToSee(notice);
  const look = shown && await notice.evaluate((element) => {
    // A quiet ground as the app draws it, to compare with.
    const quiet = document.body.appendChild(Object.assign(document.createElement("div"), { className: "tx-quiet" }));
    const ground = getComputedStyle(quiet).backgroundColor;
    quiet.remove();
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    const composer = document.querySelector("textarea, [contenteditable=true]").getBoundingClientRect();
    return { ground: style.backgroundColor, quiet: ground, edge: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].join(" "),
      fits: element.scrollWidth <= element.clientWidth + 1 && box.right <= innerWidth && box.bottom <= composer.top + 1 };
  });
  if (screenshots) await page.screenshot({ path: `${screenshots}/cloud-goes-on-soon-${colorScheme}.png` });
  // What the sidebar says of the same chat.
  const row = page.locator("[data-testid=cloud-session-row]");
  await row.getByTestId("status-working").waitFor({ timeout: 4_000 }).catch(() => {});
  const beside = { row: await row.locator("[data-status-tone]").evaluateAll((marks) => marks.map((mark) => mark.dataset.statusTone).join(" ")), needsYou: await page.getByTestId("sidebar-rail").getByRole("button", { name: /[1-9]\d* needs you/ }).count() };
  failed += report(`goes on by itself, ${colorScheme}, ${width}px`, {
    "it says so above the composer, inside the window": shown && look.fits,
    "it lies on the quiet ground, with no line around it": shown && look.ground === look.quiet && look.edge === "0px 0px 0px 0px",
    "Continue is not offered: a second message would go out": (await page.getByTestId("turn-cut-off").count()) === 0,
    "its row and Overview call nobody either": beside.row === "working" && beside.needsYou === 0,
  }, { ...look, ...beside });
  await page.close();
}

for (const tabProcess of ["exited", "running"]) {
  for (const [colorScheme, action] of [["light", "Allow"], ["dark", "Deny"]]) {
    const page = await session(tabProcess, colorScheme);
    await page.evaluate(() => window.__PW_RUNTIME__.ask());
    const card = page.locator("[data-ask-card]");
    const button = card.getByRole("button", { name: new RegExp(`^${action}`) });
    const shown = await shows(button) && await plainToSee(card.first());
    if (screenshots) await page.screenshot({ path: `${screenshots}/cloud-approval-${tabProcess}-${colorScheme}.png` });
    if (shown) await button.first().click();
    const sent = shown && await page.waitForFunction(() => window.__PW_RUNTIME__.commands.length > 0, null, { timeout: 4_000 }).then(() => true, () => false);
    const commands = await page.evaluate(() => window.__PW_RUNTIME__.commands);
    failed += report(`process ${tabProcess}, ${colorScheme}, ${action}`, {
      "the request shows with its answer": shown,
      "the answer reaches the agent": sent && commands[0].kind === "permission-decision" && commands[0].payload.optionId === action.toLowerCase(),
    }, commands);
    await page.close();
  }
}

{
  const page = await session("running", "light");
  const stop = page.locator("[data-composer-toolbar]").getByRole("button", { name: /^Stop/ });
  const shown = await shows(stop);
  if (screenshots) await page.screenshot({ path: `${screenshots}/cloud-stop-running.png` });
  if (shown) await stop.first().click();
  const sent = shown && await page.waitForFunction(() => window.__PW_RUNTIME__.commands.length > 0, null, { timeout: 4_000 }).then(() => true, () => false);
  const commands = await page.evaluate(() => window.__PW_RUNTIME__.commands);
  failed += report("a working turn", { "it can be stopped": shown, "the stop reaches the agent": sent && commands[0].kind === "stop" }, commands);
  await page.close();
}

await browser.close();
server.close();
process.exit(failed ? 1 : 0);
