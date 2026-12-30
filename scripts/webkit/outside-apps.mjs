#!/usr/bin/env node
// "Use TerminalX in another app" in WebKit, light and dark: the command palette finds it by "mcp", the dialog connects an app on
// this computer with one press and takes one on the web from address to connected, a sign-in asks for its number over whatever is
// open and takes no press at first, and Settings → MCP servers lists what is connected. Nothing overlaps or runs out of the window,
// in a wide one and in the smallest.
// pnpm build && node scripts/webkit/outside-apps.mjs
// Set OUTSIDE_APPS_SHOTS to a directory to also save screenshots.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, report, serve } from "./harness.mjs";

const shots = process.env.OUTSIDE_APPS_SHOTS;
if (shots) await mkdir(shots, { recursive: true });

const extra = `(() => {
  const answers = window.__PW_STUB__.answers;
  const now = () => Math.floor(Date.now() / 1000);
  let apps = [
    { app: "chatgpt", installed: true, file: "~/.codex/config.toml", connection: "none" },
    { app: "claudeDesktop", installed: true, file: "~/Library/Application Support/Claude/claude_desktop_config.json", connection: "none" },
    { app: "claudeCode", installed: true, file: "~/.claude.json", connection: "none" },
    { app: "cursor", installed: true, file: "~/.cursor/mcp.json", connection: "outdated", access: { work: false, machines: false, cloud: false } },
  ];
  let status = { running: false, tunnelRunning: false, cloudflaredAvailable: true, authorizedClients: [], recentAudit: [], signInRequests: [],
    settings: { enabled: false, port: 7742, readOnly: true, allowPairedMachines: false, allowCloud: false } };
  answers.outside_apps_list = () => apps;
  answers.outside_apps_connect = ({ app, access }) => { apps = apps.map((row) => row.app === app ? { ...row, connection: "connected", access } : row); return apps.find((row) => row.app === app); };
  answers.external_mcp_status = () => status;
  answers.external_mcp_go_online = () => new Promise((resolve) => { window.__ONLINE__ = () => {
    status = { ...status, running: true, tunnelRunning: true, addressAnswers: true, bindUrl: "http://127.0.0.1:7742/mcp", effectiveUrl: "https://quiet-river-stone-lamp.trycloudflare.com/mcp", settings: { ...status.settings, enabled: true, readOnly: false } };
    resolve(status);
  }; });
  answers.external_mcp_answer_sign_in = ({ number }) => {
    status = { ...status, signInRequests: [], authorizedClients: [{ clientId: "c1", clientName: "Claude", scopes: ["mcp:read", "mcp:write"], createdAt: now() + 1, accessExpiresAt: now() + 3600, address: "https://quiet-river-stone-lamp.trycloudflare.com", goesTo: { kind: "website", name: "claude.ai" } }] };
    window.__ANSWERED__ = number;
    return status;
  };
  window.__SIGN_IN__ = (goesTo) => {
    status = { ...status, signInRequests: [{ id: "r1", clientName: "Claude", goesTo, outside: true, numbers: [17, 42, 88], expiresAt: now() + 300 }] };
    window.__PW_STUB__.emit("external_mcp_changed", null);
  };
})();`;

/** What runs out of the dialog or the window, and which controls lie over each other. */
const measure = (page, selector) => page.evaluate((selector) => {
  const root = [...document.querySelectorAll(selector)].at(-1);
  // A list's rows hang a little over their column for the background under the pointer, so what counts is the part that scrolls.
  let scroller = root;
  while (scroller.parentElement && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  const box = scroller.getBoundingClientRect();
  const controls = [...root.querySelectorAll("button, input, [role=radio], [role=checkbox]")].filter((node) => node.getBoundingClientRect().width > 1);
  const overlaps = [];
  for (const [i, a] of controls.entries()) for (const b of controls.slice(i + 1)) {
    if (a.contains(b) || b.contains(a)) continue;
    const one = a.getBoundingClientRect(), two = b.getBoundingClientRect();
    if (one.left < two.right - 1 && two.left < one.right - 1 && one.top < two.bottom - 1 && two.top < one.bottom - 1) overlaps.push([a.textContent, b.textContent]);
  }
  const outside = [...root.querySelectorAll("button, p, h2")].filter((node) => { const rect = node.getBoundingClientRect(); return rect.width > 1 && (rect.left < box.left - 1 || rect.right > box.right + 1); }).map((node) => node.textContent);
  return { overlaps, outside, inWindow: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight, sideways: scroller.scrollWidth > scroller.clientWidth + 1 };
}, selector);
const sound = (at) => at.overlaps.length === 0 && at.outside.length === 0 && at.inWindow && !at.sideways;
const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {}))));

const server = await serve();
const browser = await launch();
let failed = 0;

async function check(colorScheme, viewport, name) {
  const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true, localSessions: 4 }, viewport, { extra, colorScheme });
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const places = {};
  let firstResult = "";
  const look = async (step, selector) => {
    await settled(page);
    places[step] = await measure(page, selector);
    if (shots) await page.screenshot({ path: join(shots, `${name}-${step}-${colorScheme}.png`) });
  };
  const dialog = page.getByTestId("connect-app");
  const fromPalette = async (first) => {
    await page.keyboard.press("Meta+k");
    await page.getByRole("combobox").last().fill("mcp");
    await page.getByRole("option", { name: /^MCP: use TerminalX in another app/ }).waitFor();
    if (first) {
      firstResult = await page.getByRole("option").first().innerText();
      await look("1-palette", "[role=dialog]");
    }
    // Return opens the first result.
    await page.keyboard.press("Enter");
    await dialog.getByRole("radio", { name: "ChatGPT app and Codex" }).waitFor();
  };

  // The app takes the shortcut only once it has started: pressed at once on a busy machine, the key is lost.
  await page.waitForFunction(() => window.__PW_STUB__.listeners("open_session") > 0);
  await fromPalette(true);
  await look("2-choose", "[data-testid=connect-app]");
  // The second Return: from the command palette to a connected app without the mouse.
  await page.keyboard.press("Enter");
  await page.getByText("ChatGPT app and Codex can use TerminalX").waitFor();
  await look("3-connected", "[data-testid=connect-app]");
  await dialog.getByRole("button", { name: "Done" }).click();

  await fromPalette(false);
  await dialog.getByRole("radio", { name: "Claude", exact: true }).click();
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await dialog.getByText("Making it").waitFor();
  await look("4-address", "[data-testid=connect-app]");
  await page.evaluate(() => window.__ONLINE__());
  await dialog.getByRole("button", { name: "Open Claude" }).click();
  await dialog.getByText("Waiting for the sign-in").waitFor();
  await look("5-waiting", "[data-testid=connect-app]");

  await page.evaluate(() => window.__SIGN_IN__({ kind: "website", name: "claude.ai" }));
  const question = page.getByTestId("sign-in-request");
  await question.waitFor();
  const heldAtFirst = await question.getByRole("button", { name: "42" }).isDisabled();
  await page.waitForFunction(() => [...document.querySelectorAll("[data-testid=sign-in-request] button")].some((node) => node.textContent === "42" && !node.disabled));
  await look("6-sign-in", "[data-testid=sign-in-request]");
  await question.getByRole("button", { name: "42" }).click();
  await dialog.getByText("Claude is connected.").waitFor();
  const answered = await page.evaluate(() => window.__ANSWERED__);
  await look("7-web-connected", "[data-testid=connect-app]");
  await dialog.getByRole("button", { name: "Done" }).click();

  await page.evaluate(() => window.__SIGN_IN__({ kind: "website", name: "claude.ai.example.net" }));
  await question.getByText("TerminalX does not know this app").waitFor();
  await look("8-unknown", "[data-testid=sign-in-request]");
  await page.keyboard.press("Escape");
  await question.waitFor({ state: "detached" });

  let listed = "";
  if (viewport.width > 1000) {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "MCP servers", exact: true }).click();
    const section = page.getByTestId("outside-apps");
    await section.getByText("Connected").first().waitFor();
    listed = await section.innerText();
    await look("9-settings", "[data-testid=outside-apps]");
  }

  failed += report(`${colorScheme}, ${viewport.width}px`, {
    "every step stays in its place": Object.values(places).every(sound),
    "it is the first result for “mcp”": firstResult.startsWith("MCP: use TerminalX"),
    "a sign-in takes no press at first": heldAtFirst,
    "the pressed number is what is sent": answered === 42,
    "Settings lists what is connected, and what is out of date": viewport.width <= 1000 || ["Use TerminalX in another app", "ChatGPT app and Codex", "Starts and steers work", "Out of date", "claude.ai"].every((text) => listed.includes(text)),
    "no browser errors": errors.length === 0,
  }, { places: Object.fromEntries(Object.entries(places).filter(([, at]) => !sound(at))), listed, errors });
  await page.close();
}

try {
  assert.ok(server.url);
  for (const colorScheme of ["light", "dark"]) {
    await check(colorScheme, { width: 1440, height: 900 }, "wide");
    await check(colorScheme, { width: 760, height: 560 }, "small");
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
