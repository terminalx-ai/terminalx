#!/usr/bin/env node
// New releases of the agents' CLIs, in WebKit, light and dark: the card rests in the bottom-right corner over the
// composer, never over an open approval, Later leaves a button in the sidebar that opens the same list, Update all runs one agent after the other
// with its progress, a failure says why and shows what the updater printed, and Settings → Agents and models has it all.
// pnpm build && node scripts/webkit/agent-updates.mjs
// Set AGENT_UPDATES_SHOTS to a directory to also save screenshots.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, openConversation, report, serve } from "./harness.mjs";

const shots = process.env.AGENT_UPDATES_SHOTS;
if (shots) await mkdir(shots, { recursive: true });

const caps = { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true };
const agent = (id, name) => ({ id, name, binary: id, available: true, installable: true, path: `/Users/ada/.local/bin/${id}`, installHint: "", installUrl: "https://example.com", caps });
const agents = [agent("claude", "Claude Code"), agent("codex", "Codex"), agent("gemini", "Gemini CLI"), agent("opencode", "OpenCode")];

// The first look comes 20 s after launch: here at once. Updates end when the check says so.
const extra = `(() => {
  const later = window.setTimeout.bind(window);
  window.setTimeout = (run, delay, ...rest) => later(run, delay === 20000 ? 50 : delay, ...rest);
  const answers = window.__PW_STUB__.answers;
  const run = (command, installedWith) => ({ action: "run", command, installedWith, inPlace: false });
  const releases = [
    { harness: "claude", name: "Claude Code", installed: "2.1.341", latest: "2.1.358", behind: true, offer: run("claude update", null) },
    { harness: "codex", name: "Codex", installed: "0.176.0", latest: "0.180.0", behind: true, offer: run("npm install -g @openai/codex@latest", "npm") },
    { harness: "gemini", name: "Gemini CLI", installed: "0.74.0", latest: "0.74.1", behind: true, offer: { action: "terminal", command: "brew upgrade gemini-cli", installedWith: "Homebrew", inPlace: false } },
    { harness: "opencode", name: "OpenCode", installed: "1.19.6", latest: "1.19.6", behind: false, offer: null },
  ];
  answers.list_harnesses = ${JSON.stringify(agents)};
  answers.check_agent_readiness = ({ harness }) => ({ state: "ready", checkedAt: new Date().toISOString(), version: releases.find((release) => release.harness === harness)?.installed ?? null });
  answers.agent_updates_check = () => releases;
  answers.agent_login_tabs = () => [];
  window.__RUNS__ = [];
  answers.agent_update_run = ({ harness }) => new Promise((resolve) => window.__RUNS__.push({ harness, end: (outcome) => {
    if (outcome.ok) Object.assign(releases.find((release) => release.harness === harness), { installed: outcome.version, behind: false, offer: null });
    resolve(outcome);
  } }));
})();`;

/** Where the card is, what covers it, and whether anything in it is cut off or lies over something else. */
const measure = (page) => page.evaluate(() => {
  const card = document.querySelector('[data-testid="agent-updates-card"]');
  const box = card.getBoundingClientRect();
  const composer = [...document.querySelectorAll("[data-composer-box]")].map((node) => node.getBoundingClientRect()).find((rect) => rect.width > 0);
  const buttons = [...card.querySelectorAll("button")].map((node) => node.getBoundingClientRect());
  const inside = [...card.querySelectorAll("button, p, li > div > *")].every((node) => {
    const rect = node.getBoundingClientRect();
    return rect.width === 0 || (rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5);
  });
  const overlap = buttons.some((a, i) => buttons.slice(i + 1).some((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom));
  return {
    fromRight: innerWidth - box.right, fromBottom: innerHeight - box.bottom, left: box.left, top: box.top, inside, overlap,
    meetsComposer: !!composer && composer.right > box.left && composer.bottom > box.top,
    reachable: [...card.querySelectorAll("button")].every((node) => { const rect = node.getBoundingClientRect(); const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2); return node.contains(hit); }),
  };
});
const cornered = (at) => at.fromBottom >= 0 && at.fromBottom <= 40 && at.fromRight >= 0 && at.fromRight <= 24 && at.left >= 0 && at.top >= 0;
const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {}))));

const server = await serve();
const browser = await launch();

async function check(colorScheme) {
  const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true, localSessions: 4 }, { width: 1440, height: 900 }, { extra, colorScheme });
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const shot = async (name) => { if (shots) { await settled(page); await page.screenshot({ path: join(shots, `${name}-${colorScheme}.png`) }); } };
  const card = page.getByTestId("agent-updates-card");
  // A conversation that asks for approval: its Allow is in reach of the corner, so the card waits.
  await openConversation(page, "Local long session");
  await page.getByRole("button", { name: /^Allow/ }).first().waitFor();
  await page.waitForTimeout(500);
  const held = (await card.count()) === 0;
  await openConversation(page, "Chat 0");
  await card.waitFor();
  await settled(page);
  const offer = await measure(page);
  const offered = await card.innerText();
  await shot("1-offer");

  await page.setViewportSize({ width: 760, height: 560 });
  await settled(page);
  const narrow = await measure(page);
  await shot("2-narrow");
  await page.setViewportSize({ width: 1440, height: 900 });

  await card.getByRole("button", { name: "Later" }).click();
  await card.waitFor({ state: "detached" });
  const button = page.getByTestId("sidebar-agent-updates");
  await button.click();
  const popover = page.getByRole("dialog", { name: "3 agent updates" });
  await popover.waitFor();
  await shot("3-sidebar");

  await popover.getByRole("button", { name: "Update all" }).click();
  await page.keyboard.press("Escape");
  await card.waitFor();
  const first = await page.evaluate(() => window.__RUNS__.map((run) => run.harness));
  await shot("4-updating");
  const updating = await card.innerText();
  await page.evaluate(() => window.__RUNS__[0].end({ ok: true, version: "2.1.358", reason: null, output: "" }));
  await page.waitForFunction(() => window.__RUNS__.length === 2);
  await page.evaluate(() => window.__RUNS__[1].end({ ok: false, version: "0.176.0", reason: "Still on 0.176.0. It has no permission to write to the folder the agent is in.", output: "npm error code EACCES\nnpm error syscall rename" }));
  await card.getByRole("alert").waitFor();
  const failed = await card.innerText();
  const after = await measure(page);
  await shot("5-failed");
  await card.getByRole("button", { name: "Show output" }).click();
  const output = await page.getByTestId("agent-update-dialog").innerText();
  await shot("6-output");
  await page.keyboard.press("Escape");
  await card.getByRole("button", { name: "Dismiss" }).click();

  await button.click();
  await page.getByRole("button", { name: "Agent settings" }).click();
  const section = page.getByRole("region", { name: "Agent updates", exact: true });
  await section.waitFor();
  await page.waitForTimeout(400);
  const settings = await section.innerText();
  await shot("7-settings");
  await section.getByRole("switch").click();
  await page.waitForTimeout(100);
  const quiet = await button.count();

  const failures = report(`agent updates, ${colorScheme}`, {
    "it waits while an approval is open": held,
    "the card rests in the bottom-right corner, over the composer": cornered(offer) && offer.meetsComposer,
    "every button in it can be pressed, and nothing is cut off or overlaps": offer.reachable && offer.inside && !offer.overlap,
    "it names each agent that is behind, and no other": ["3 agent updates available", "Claude Code", "0.176.0", "0.180.0", "brew upgrade gemini-cli"].every((text) => offered.includes(text)) && !offered.includes("OpenCode"),
    "it keeps to the corner in a small window": cornered(narrow) && narrow.inside && !narrow.overlap,
    "Update all starts one agent, and leaves out the one for a terminal": first.join() === "claude" && updating.includes("0 of 2 done") && updating.includes("Waiting") && !updating.includes("Gemini"),
    "a failure says why, in the same corner": failed.includes("1 agent updated, 1 wasn’t") && failed.includes("no permission") && cornered(after),
    "Show output has what the updater printed": output.includes("npm error code EACCES") && output.includes("npm install -g @openai/codex@latest"),
    "Settings lists what is left and who is current": settings.includes("0.176.0") && settings.includes("Claude Code and OpenCode are up to date.") && settings.includes("Tell me about agent updates"),
    "turning the notices off takes the sidebar's button away": quiet === 0,
    "no browser errors": errors.length === 0,
  }, { held, offer, narrow, after, first, offered, updating, failed, output, settings, quiet, errors });
  await page.close();
  return failures;
}

let failed = 0;
try {
  failed = (await Promise.all(["dark", "light"].map(check))).reduce((sum, count) => sum + count, 0);
} finally {
  await browser.close();
  server.close();
}
assert.equal(failed, 0, `${failed} check(s) failed`);
