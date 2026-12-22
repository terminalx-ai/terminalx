#!/usr/bin/env node
// WebKit layout check for a cloud session (the live sharing test's bugs):
//
// - the app never scrolls out of the window: with a long transcript, while
//   another person's turn streams, when a permission request appears and when
//   the notes input takes focus, the document and every ancestor of the
//   transcript stay unscrolled, the app shell stays at the window's top, and
//   the header and the composer stay inside the window;
// - the transcript follows the bottom through a turn someone else drives;
// - a terminal someone else opens joins the session's tabs without reopening
//   it: its panel arrives, the latest-shell shortcut shows it (and hides the
//   chat), and switching to tab 1 shows the agent tab again;
// - the session header at 960 px with the side panel open: the title keeps
//   its first 12 characters and the chips give way to their icons;
// - the composer's toolbar at 1000x520 and 1280x760, with the Notes drawer
//   open and a turn running: no control overlaps another or leaves the
//   composer, and each keeps its icons;
// - a modal dialog (the bypass-permissions confirmation) dims the whole
//   window, the Notes drawer included;
// - the permission mode at 960 px with the side panel open, and at every
//   width from 960 to 1400 px: the More options button that holds it stays in
//   the toolbar and wide enough to press, carries no dot (since #838 the mode
//   is in its tooltip), and its menu names the mode whole, behind the mode's
//   shield: red for an unguarded mode, blue for plan;
// - a tab whose agent cannot sign in (PRO-110): its notice and the Agent
//   logins button sit above the transcript, inside the window.
// - the Phase 2 cloud header pauses and resumes forwards with ⌘Y, and
//   announces a native automatic forward while the popover is closed;
// - the Phase 2 details card fits in a short viewport, samples CPU, and the
//   workspace menu and header reflect readiness and queued restart feedback.
//
// A cloud session is reached through the command palette ("Go to cloud
// session…", then its title): the chat-first sidebar lists no cloud sessions.
//
// Not checked since the chat-first sidebar (#484): the session's sidebar row
// with its location, access and share chips, the terminal rows under a
// session and the "Workspace terminals" group of an older runtime. The
// sidebar draws a cloud session as it draws a local conversation (its name,
// state, and branch or age, with its menu), with no tab or terminal rows;
// its tabs are reached from the session itself.
//
//   pnpm build && npx playwright install webkit && pnpm test:webkit-layout
import { launch, open, openAgentTab, openCloudSession, openComposerPlus, openConversation, report, serve, sidebar } from "./harness.mjs";

const VIEWPORT = { width: 1280, height: 700 };
const SLACK = 1;
/**
 * The session is joined and its composer drawn. Not told by the bar that says who drives the tab: since 3808040da a
 * manager alone in the workspace has none.
 */
const joined = async (page) => {
  await page.getByTestId("session-connection").filter({ hasText: "Live" }).waitFor();
  await page.locator("main [data-composer-toolbar]").waitFor();
};
const painted = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

const measure = (page) =>
  page.evaluate(() => {
    const box = (element) => {
      const rect = element?.getBoundingClientRect();
      return rect ? { top: Math.round(rect.top), bottom: Math.round(rect.bottom), height: Math.round(rect.height) } : null;
    };
    const scroller = document.querySelector("[data-chat-scroller]");
    const scrolledAncestors = [];
    for (let node = scroller?.parentElement; node; node = node.parentElement) {
      if (node.scrollTop !== 0 || node.scrollLeft !== 0) scrolledAncestors.push(`${node.tagName.toLowerCase()}.${node.className}`.slice(0, 80));
    }
    return {
      viewport: innerHeight,
      documentTop: document.scrollingElement.scrollTop,
      bodyTop: document.body.scrollTop,
      rootTop: document.getElementById("root").scrollTop,
      shell: box(document.querySelector("[data-app-shell]")),
      header: box(document.querySelector("main header")),
      sidebar: box(document.querySelector('[data-testid="sidebar-rail"]')),
      composer: box(document.querySelector("main textarea[placeholder]")?.closest("form, div")),
      banner: box(document.querySelector('[data-ask-card]')),
      notes: box(document.querySelector('[aria-label="Note for teammates"]')),
      scroller: scroller ? { ...box(scroller), fromBottom: Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight), overflows: scroller.scrollHeight > scroller.clientHeight } : null,
      scrolledAncestors,
    };
  });

/** The window is where it should be: nothing above the transcript's own scroller has moved. */
function inPlace(layout, also = {}) {
  const inside = (rect) => !!rect && rect.top >= -SLACK && rect.bottom <= layout.viewport + SLACK;
  return {
    "the document is not scrolled": layout.documentTop === 0 && layout.bodyTop === 0 && layout.rootTop === 0,
    "the app shell's top stays at 0 and it fills the window": !!layout.shell && layout.shell.top === 0 && Math.abs(layout.shell.bottom - layout.viewport) <= SLACK,
    "no ancestor of the transcript is scrolled": layout.scrolledAncestors.length === 0,
    "the session header is inside the window": inside(layout.header),
    "the sidebar starts at the window's top": !!layout.sidebar && layout.sidebar.top >= -SLACK,
    "the composer is inside the window": inside(layout.composer),
    "the transcript scrolls in its own container": !!layout.scroller && layout.scroller.overflows && layout.scroller.bottom <= layout.viewport + SLACK,
    ...also,
  };
}

const server = await serve();
const browser = await launch();
let failed = 0;

for (const ready of [false, true]) {
  const viewport = { width: 960, height: 450 };
  const page = await open(browser, server.url, { cloud: true, localProjects: 0, session: { role: "viewer", lines: 4, title: "share-demo" } }, viewport, {
    extra: `(() => {
      const { answers, emit } = window.__PW_STUB__;
      const row = answers.cloud_catalog_load.orgs["org-a"].workspaces[0];
      row.workspace.state = "provisioning";
      row.workspace.launch = {
        launchId: "launch-1", phase: "booting", state: "pending", sessionId: "s1", tabId: null,
        agent: "claude", workBranch: "tx/share-demo", hasPrompt: true,
        timings: { requestedAt: 1000, bootingAt: 4000 },
      };
      row.latestOperation = { id: "op-1", workspaceId: row.workspace.id, type: "create", action: null, state: "running", stage: "bootstrapping" };
      answers.cloud_workspace_start_progress = {
        organizationId: "org-a", workspaceId: row.workspace.id, operation: { id: "op-1" },
        steps: [
          { key: "preflight", startedAt: 1000, finishedAt: 4000, durationMs: 3000 },
          { key: "runtime-installation", startedAt: 5000, finishedAt: null, durationMs: null },
        ],
        events: [{ id: "event-1", state: "running", stage: "bootstrapping", milestone: "credentials-ready", occurredAt: 5000 }],
      };
      if (${ready}) answers.account_status.phase2Readiness = { "org-a": ["cloud.workspaces.start-progress.v1"] };
      answers.cloud_remote_attach = () => {
        setTimeout(() => emit("cloud_remote_event", { kind: "state", connectionId: "conn-1", state: { state: "waitingForRuntime" } }), 0);
        return "conn-1";
      };
    })()`,
  });
  await openCloudSession(page, await page.evaluate(() => window.__PW_RUNTIME__.sessionTitle));
  if (!(await page.locator("main aside").count())) await page.getByRole("button", { name: "Toggle panel" }).click();
  const card = page.getByTestId("cloud-start-progress");
  if (!ready) {
    await page.getByTestId("cloud-session-loading").waitFor();
    await page.getByTestId("cloud-panel-offline").waitFor();
    failed += report("In-session cloud start held", {
      "the old loading view and panel still render": await page.getByTestId("cloud-panel-offline").isVisible() && (await card.count()) === 0,
      "the dock is absent": (await page.getByTestId("cloud-start-log").count()) === 0,
    });
  } else {
    await card.waitFor();
    await page.getByTestId("cloud-start-panel").waitFor();
    // The first step took 3 seconds: said as a clock since 36243ddef.
    await card.getByRole("listitem").filter({ hasText: "Check workspace requirements" }).getByText("00:00:03", { exact: true }).waitFor();
    const conversation = await page.locator("[data-conversation-column]").boundingBox();
    const cardBox = await card.boundingBox();
    const log = page.getByTestId("cloud-start-log");
    const dockBox = await log.boundingBox();
    failed += report("In-session cloud start at narrow chat width", {
      "the checklist fits the conversation column": !!cardBox && !!conversation && cardBox.x >= conversation.x &&
        cardBox.x + cardBox.width <= conversation.x + conversation.width + SLACK,
      "the start log stays at the bottom of the conversation": !!dockBox && dockBox.y + dockBox.height <= viewport.height + SLACK,
      "the dock shows member-safe events": await log.getByText("Workspace credentials ready", { exact: false }).isVisible(),
      "the current phase and finished duration are visible": await card.locator('[aria-current="step"]').getByText("Install the workspace runtime").isVisible() &&
        await card.getByText("00:00:03", { exact: true }).isVisible(),
      "the right panel has its empty state": await page.getByTestId("cloud-start-panel").getByText("Nothing to show yet").isVisible(),
      "a viewer has no cancel or follow-up composer": (await card.getByRole("button", { name: "Cancel" }).count()) === 0 &&
        (await page.locator("main textarea[placeholder]").count()) === 0,
    });
  }
  await page.close();
}

for (const ready of [false, true]) {
  const viewport = { width: 960, height: 450 };
  const page = await open(browser, server.url, { cloud: true, localProjects: 0, session: { role: "manager", lines: 4 } }, viewport, {
    extra: `(() => {
      const { answers, emit } = window.__PW_STUB__;
      const org = answers.cloud_catalog_load.orgs["org-a"];
      const row = org.workspaces[0];
      org.sessions.w1.capabilities.push("lifecycle/1");
      const check = window.__PW_DETAILS__ = { requests: [], copied: [], opened: [], polls: [], restarts: [], done: false };
      if (${ready}) answers.account_status.phase2Readiness = { "org-a": ["cloud.workspaces.restart-details.v1"] };
      const url = "https://console.example/organizations/org-a";
      answers.cloud_workspace_details = (args) => {
        check.requests.push(args);
        return { workspace: row.workspace, details: {
          organizationId: "org-a", workspaceId: "w1", createdBy: "u-owner", provider: row.workspace.provider,
          repositories: [{ fullName: "demo/repo", ref: "main" }], machineId: "machine-w1",
          environmentVersionId: "env-2", environmentVersion: { id: "env-2", versionNumber: 2, toolchainVersion: 4 },
          runtime: { sha256: "fixture-sha", protocol: 1, installedAt: Date.now() },
          provisioningLog: { url, operationId: null },
        } };
      };
      answers.copy_text = ({ text }) => { check.copied.push(text); };
      answers["plugin:opener|open_url"] = ({ url }) => { check.opened.push(url); };
      const snapshot = (state) => {
        row.latestOperation = {
          id: "restart-op", workspaceId: "w1", action: "restart", type: "create", state, cancelable: false,
          createdAt: Date.now(), updatedAt: Date.now(),
        };
        return { workspace: row.workspace, operation: row.latestOperation };
      };
      answers.cloud_workspace_restart = (args) => { check.restarts.push(args); return snapshot("queued"); };
      answers.cloud_workspace_operation = (args) => {
        check.polls.push(args);
        return snapshot(check.done ? "succeeded" : "running");
      };
      const send = answers.cloud_remote_send;
      answers.cloud_remote_send = (args) => {
        if (args.frame.method !== "lifecycle.resources") return send(args);
        const result = {
          v: 1, observedAt: Date.now(), cpu: { cores: 4, usage: 0.25 },
          memory: { totalBytes: 4294967296, availableBytes: 2147483648 },
          storage: { totalBytes: 21474836480, availableBytes: 10737418240, totalInodes: 100, availableInodes: 90 },
        };
        const message = { id: args.frame.id, ok: true, result };
        setTimeout(() => emit("cloud_remote_event", { kind: "message", connectionId: "conn-1", message }), 0);
        return true;
      };
    })()`,
  });
  await openCloudSession(page, await page.evaluate(() => window.__PW_RUNTIME__.sessionTitle));
  const menu = page.getByTestId("session-location");
  await menu.waitFor();
  // The header has no details button of its own (3808040da): the workspace's menu opens them.
  const details = page.getByRole("menuitem", { name: "Workspace details…" });
  await menu.click();
  const copyMachine = page.getByRole("menuitem", { name: "Copy machine ID" });
  const copyInfo = page.getByRole("menuitem", { name: "Copy workspace info" });
  const log = page.getByRole("menuitem", { name: "Open provisioning log" });
  const restartMenu = page.getByRole("menuitem", { name: "Restart workspace…" });
  if (!ready) {
    await page.getByRole("menuitem", { name: "Share…" }).waitFor();
    failed += report("Phase 2 workspace details held", {
      "the header and menu stay held by default": (await details.count()) === 0 && (await copyMachine.count()) === 0 &&
        (await copyInfo.count()) === 0 && (await log.count()) === 0 && (await restartMenu.count()) === 0,
      "no details or restart calls": await page.evaluate(() => !window.__PW_DETAILS__.requests.length && !window.__PW_DETAILS__.restarts.length),
    });
    await page.close();
    continue;
  }
  await restartMenu.waitFor();
  await copyMachine.click();
  await page.getByText("Copied machine ID", { exact: true }).waitFor();
  await menu.click();
  await copyInfo.click();
  await page.getByText("Copied workspace info", { exact: true }).waitFor();
  await menu.click();
  await details.click();
  const popover = page.getByRole("dialog", { name: "Workspace details" });
  await popover.getByText("4 cores · 25% used").waitFor();
  await popover.getByRole("button", { name: "Open provisioning log" }).click();
  await page.waitForFunction(() => window.__PW_DETAILS__.opened.length === 1);
  const health = popover.getByRole("region", { name: "Workspace health" });
  const resourceReadings = (await health.getByText("2.0 GB used of 4.0 GB").count()) === 1
    && (await health.getByText("10 GB used of 20 GB").count()) === 1;
  const cardBounds = await popover.boundingBox();
  const fits = cardBounds && cardBounds.x >= 0 && cardBounds.y >= 0 &&
    cardBounds.x + cardBounds.width <= viewport.width + SLACK && cardBounds.y + cardBounds.height <= viewport.height + SLACK;
  await health.getByRole("button", { name: "Restart", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "Restart share-demo?" });
  const submit = confirmation.getByRole("button", { name: "Restart workspace", exact: true });
  const requiresConfirmation = await submit.isDisabled();
  await confirmation.getByRole("checkbox").check();
  await submit.click();
  await confirmation.getByText(/Restart pending/).waitFor();
  await confirmation.getByRole("button", { name: "Close", exact: true }).click();
  await confirmation.waitFor({ state: "hidden" });
  // The header's Restarting chip went with its details button (3808040da): the details say it, under Workspace health.
  await menu.click();
  await details.click();
  await popover.getByText("Restarting", { exact: true }).waitFor();
  await page.waitForFunction(() => window.__PW_DETAILS__.polls.length > 0);
  const noEarlySuccess = (await page.getByText("Restarted workspace", { exact: true }).count()) === 0;
  await page.evaluate(() => { window.__PW_DETAILS__.done = true; });
  await page.getByText("Restarted workspace", { exact: true }).waitFor();
  await popover.getByText("Restarting", { exact: true }).waitFor({ state: "hidden" });
  const check = await page.evaluate(() => window.__PW_DETAILS__);
  failed += report("Phase 2 workspace details and restart", {
    "short viewport contains the details dialog with live CPU, memory and disk": fits && resourceReadings,
    "copy actions and provision log use the returned workspace details": check.copied[0] === "machine-w1" &&
      /Organisation ID: org-a[\s\S]+Workspace ID: w1[\s\S]+Runtime SHA256: fixture-sha/.test(check.copied[1]) &&
      check.opened[0] === "https://console.example/organizations/org-a" && check.requests.length === 4 &&
      check.requests.every((request) => request.orgId === "org-a" && request.workspaceId === "w1"),
    "restart waits for confirmation and a matching terminal operation": requiresConfirmation && noEarlySuccess &&
      JSON.stringify(check.restarts) === JSON.stringify([{ workspaceId: "w1", orgId: "org-a" }]) &&
      check.polls.every((poll) => poll.orgId === "org-a" && poll.operationId === "restart-op"),
  }, { cardBounds, check });
  await page.close();
}

for (const role of ["manager", "viewer"]) {
  const name = `cloud session (${role})`;
  const page = await open(browser, server.url, { cloud: true, localProjects: 0, session: { role, lines: 25, teammate: true } }, VIEWPORT);
  const title = await page.evaluate(() => window.__PW_RUNTIME__.sessionTitle);

  // ---- repro: a long transcript
  await openCloudSession(page, title);
  await page.getByText("chunk 25 of 25", { exact: true }).waitFor();
  await joined(page);
  await painted(page);
  let layout = await measure(page);
  failed += report(`${name}, long transcript`, inPlace(layout, { "the transcript starts at its bottom": layout.scroller?.fromBottom <= SLACK }), layout);

  // ---- another person's turn streams: the transcript follows it
  await page.evaluate(() => window.__PW_RUNTIME__.prompt("slow:4:100"));
  for (let i = 1; i <= 4; i++) {
    await page.evaluate((n) => window.__PW_RUNTIME__.chunk(`streamed ${n} of 4`), i);
    await painted(page);
  }
  await page.getByText("streamed 4 of 4", { exact: true }).waitFor();
  await painted(page);
  layout = await measure(page);
  const lastLine = await page.getByText("streamed 4 of 4", { exact: true }).evaluate((node) => Math.round(node.getBoundingClientRect().bottom));
  failed += report(
    `${name}, another person's turn streams`,
    inPlace(layout, {
      "the transcript followed the turn to its bottom": layout.scroller?.fromBottom <= SLACK,
      "the newest line is above the composer": !!layout.composer && lastLine <= layout.composer.top + SLACK,
    }),
    { ...layout, lastLine },
  );

  // ---- repro A: a permission request appears above the composer
  await page.evaluate(() => window.__PW_RUNTIME__.ask());
  await page.locator('[data-ask-card]').waitFor();
  await painted(page);
  layout = await measure(page);
  failed += report(
    `${name}, permission request`,
    inPlace(layout, { "the permission banner is inside the window": !!layout.banner && layout.banner.top >= -SLACK && layout.banner.bottom <= layout.viewport + SLACK }),
    layout,
  );

  // ---- repro B: Notes, and its input takes focus
  await page.getByRole("button", { name: "Notes" }).click();
  const note = page.getByLabel("Note for teammates");
  await note.waitFor();
  await note.click();
  await page.keyboard.type("looks right to me");
  await note.evaluate((element) => {
    element.blur();
    element.focus();
    element.scrollIntoView();
  });
  await painted(page);
  layout = await measure(page);
  failed += report(
    `${name}, notes input focused`,
    inPlace(layout, {
      "the notes input has focus": await note.evaluate((element) => document.activeElement === element),
      "the notes input is inside the window": !!layout.notes && layout.notes.top >= -SLACK && layout.notes.bottom <= layout.viewport + SLACK,
    }),
    layout,
  );
  // A scroll forced on the shell itself does not stick either.
  const forced = await page.evaluate(() => {
    const moved = [];
    for (const element of [document.scrollingElement, document.body, document.getElementById("root"), document.querySelector("[data-app-shell]")]) {
      element.scrollTop = 200;
      moved.push(element.scrollTop);
      element.scrollTop = 0;
    }
    return moved;
  });
  failed += report(`${name}`, { "the document, body, root and app shell cannot be scrolled": forced.every((top) => top === 0) }, forced);

  // ---- a terminal someone else opens joins the session's tabs
  // A cloud session draws no tab strip: its tabs are the panels, one shown
  // (`aria-hidden="false"`) and the rest hidden, switched by shortcut. The
  // terminal's panel arrives through the terminal poll, without reopening.
  const agentPanel = page.locator('[role="tabpanel"][id^="session-agent-panel"]');
  const terminalPanel = page.locator('[role="tabpanel"][id^="session-terminal-panel"]');
  const before = await terminalPanel.count();
  await page.evaluate(() => window.__PW_RUNTIME__.openTerminal(true));
  const appeared = await terminalPanel.waitFor({ timeout: 12_000, state: "attached" }).then(() => true, () => false);
  const selection = async () => ({
    agent: await agentPanel.getAttribute("aria-hidden"),
    terminal: appeared ? await terminalPanel.getAttribute("aria-hidden") : null,
    terminalShown: await page.locator('[data-testid="cloud-terminal"]').isVisible(),
    chatShown: await page.locator("[data-chat-scroller]").isVisible(),
  });
  const atFirst = await selection();
  // "Activate latest shell tab" (session.latestShell), then "Switch to tab 1" (session.tab1),
  // which is Shift+Cmd+1 since Overview took Cmd+1 (94f8e9d0).
  await page.keyboard.press("Meta+J");
  await page.locator('[data-testid="cloud-terminal"]').waitFor({ state: "visible" });
  const onTerminal = await selection();
  await page.keyboard.press("Meta+Shift+1");
  await page.locator("[data-chat-scroller]").waitFor({ state: "visible" });
  const onAgent = await selection();
  failed += report(
    `${name}, terminals among the tabs`,
    {
      "a terminal opened by someone else gets a tab panel without reopening the session": before === 0 && appeared,
      "the agent tab shows at first, the terminal's panel hidden": atFirst.agent === "false" && atFirst.terminal === "true" && atFirst.chatShown && !atFirst.terminalShown,
      "the latest-shell shortcut shows the terminal, and only it": onTerminal.terminal === "false" && onTerminal.agent === "true" && onTerminal.terminalShown && !onTerminal.chatShown,
      "switching to tab 1 shows the agent tab again": onAgent.agent === "false" && onAgent.terminal === "true" && onAgent.chatShown && !onAgent.terminalShown,
    },
    { before, appeared, atFirst, onTerminal, onAgent },
  );
  layout = await measure(page);
  failed += report(`${name}, after switching tabs`, inPlace(layout), layout);
  if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await page.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/cloud-session-${role}.png` });
  await page.close();
}

// The composer's toolbar at the two window sizes of the live test, with the
// Notes drawer open and a turn running (Stop in Send's place): the worst case
// for room. At 1000x520 the audio input picker used to collapse to a chevron
// drawn over the model picker's icon. Since #584 the permission mode lives in
// the More options menu and Stop and Send share one button, so the toolbar is
// attach, model, dictate, more options and Stop or Send. No control may
// overlap another, leave the toolbar, or lose an icon; and a modal dialog dims
// the drawer too.
const toolbarLayout = (page) =>
  page.evaluate(() => {
    const toolbar = document.querySelector("main [data-composer-toolbar]");
    if (!toolbar) return null;
    const round = (rect) => ({ left: Math.round(rect.left * 10) / 10, right: Math.round(rect.right * 10) / 10, top: Math.round(rect.top * 10) / 10, bottom: Math.round(rect.bottom * 10) / 10 });
    const box = toolbar.closest("[data-composer-box], .rounded-2xl");
    const controls = [...toolbar.querySelectorAll("button")]
      .filter((button) => button.getClientRects().length > 0)
      .map((button) => {
        const rect = button.getBoundingClientRect();
        // What the control paints: its own box, and any child that is not clipped by it.
        const clips = getComputedStyle(button).overflow !== "visible";
        const parts = [...button.querySelectorAll("svg, span")].map((part) => part.getBoundingClientRect()).filter((part) => part.width > 0 && part.height > 0);
        const painted = clips ? rect : parts.reduce((all, part) => ({ left: Math.min(all.left, part.left), right: Math.max(all.right, part.right), top: all.top, bottom: all.bottom }), rect);
        const icons = [...button.querySelectorAll("svg")].map((icon) => icon.getBoundingClientRect());
        return {
          name: (button.getAttribute("aria-label") || button.textContent || "").trim().slice(0, 40),
          ...round(painted),
          width: Math.round(rect.width * 10) / 10,
          iconsInside: icons.every((icon) => icon.width > 0 && icon.left >= rect.left - 0.5 && icon.right <= rect.right + 0.5),
        };
      });
    return { toolbar: round(toolbar.getBoundingClientRect()), box: box ? round(box.getBoundingClientRect()) : null, controls, viewport: { width: innerWidth, height: innerHeight } };
  });

function toolbarChecks(measured) {
  if (!measured) return { "the composer toolbar is there": false };
  const { controls, toolbar, box, viewport } = measured;
  const overlapping = [];
  for (let i = 0; i < controls.length; i++) {
    for (let j = i + 1; j < controls.length; j++) {
      const [a, b] = [controls[i], controls[j]];
      if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) overlapping.push(`${a.name} / ${b.name}`);
    }
  }
  measured.overlapping = overlapping;
  const names = controls.map((control) => control.name);
  const hasPlusMenu = names.some((found) => found === "Add context and options" || found.startsWith("More composer actions"));
  return {
    "the toolbar has its controls: + options, model, and Stop or Send": hasPlusMenu && names.some((found) => found === "Stop" || found === "Send") && controls.length >= 3,
    "no two controls of the composer toolbar overlap": overlapping.length === 0,
    "every control is inside the toolbar, and the toolbar inside the composer and the window": controls.every((control) => control.left >= toolbar.left - SLACK && control.right <= toolbar.right + SLACK) && !!box && toolbar.left >= box.left - SLACK && toolbar.right <= box.right + SLACK && box.right <= viewport.width + SLACK && toolbar.bottom <= viewport.height + SLACK,
    "every control keeps its icons inside its own box, and is wide enough to press": controls.every((control) => control.iconsInside && control.width >= 20),
  };
}

for (const session of [
  // A driver who may approve, as in the live test: long picker labels, and the pickers enabled.
  { role: "driver", canApprove: true, lines: 12, model: "Opus 5 Medium", permissionMode: "acceptEdits" },
  { role: "manager", lines: 12, model: "claude-opus-5-thinking", permissionMode: "bypassPermissions", teammate: true },
]) {
  const page = await open(browser, server.url, { cloud: true, localProjects: 0, session }, { width: 1000, height: 520 });
  await openCloudSession(page, await page.evaluate(() => window.__PW_RUNTIME__.sessionTitle));
  await joined(page);
  await page.locator("main [data-composer-toolbar]").waitFor();
  await page.locator('main [data-composer-toolbar] [data-testid="composer-options-menu"]').waitFor();
  for (const viewport of [{ width: 1000, height: 520 }, { width: 1280, height: 760 }]) {
    await page.setViewportSize(viewport);
    await painted(page);
    const name = `composer toolbar (${viewport.width}x${viewport.height}, ${session.role})`;
    let measured = await toolbarLayout(page);
    const wide = toolbarChecks(measured);
    failed += report(`${name}, idle`, wide, measured);
  }

  // The tightest it gets: the Notes drawer takes 18rem, and a running turn adds Stop.
  await page.getByRole("button", { name: "Notes" }).click();
  await page.getByLabel("Note for teammates").waitFor();
  await page.evaluate(() => window.__PW_RUNTIME__.prompt("ask:rm -rf /tmp/build-cache"));
  await page.locator("main [data-composer-toolbar]").getByRole("button", { name: "Stop" }).waitFor();
  for (const viewport of [{ width: 1000, height: 520 }, { width: 1280, height: 760 }]) {
    await page.setViewportSize(viewport);
    await painted(page);
    const name = `composer toolbar (${viewport.width}x${viewport.height}, ${session.role})`;
    const measured = await toolbarLayout(page);
    failed += report(`${name}, notes open and a turn running`, toolbarChecks(measured), measured);
    if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await page.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/composer-toolbar-${viewport.width}-${session.role}.png` });

    // The bypass confirmation is modal: its overlay covers the whole window, the Notes drawer included.
    if (session.permissionMode !== "bypassPermissions") {
      const inlineMode = page.locator('main [data-composer-toolbar] [data-testid="permission-mode"]');
      if (await inlineMode.isVisible()) {
        await inlineMode.click();
      } else {
        const plus = await openComposerPlus(page, page.locator("main"));
        await plus.locator('[data-testid="permission-mode"]').click();
      }
      await page.getByRole("menuitemradio", { name: /^Bypass\b/ }).click();
      const dialog = page.getByRole("dialog");
      const opened = await dialog.waitFor({ timeout: 5_000 }).then(() => true, () => false);
      // Measure the overlay once its fade-in is over: on a loaded runner 300 ms can end mid-fade (opacity 0.996).
      if (opened) await page.evaluate(() => Promise.all((document.querySelector("[data-dialog-overlay]")?.getAnimations() ?? []).map((animation) => animation.finished.catch(() => undefined))));
      const modal = opened
        ? await page.evaluate(() => {
            const overlay = document.querySelector("[data-dialog-overlay]");
            const content = document.querySelector('[role="dialog"]');
            const drawer = document.querySelector('[data-testid="cloud-agent-notes"]');
            if (!overlay || !content || !drawer) return null;
            const rect = overlay.getBoundingClientRect();
            const style = getComputedStyle(overlay);
            const inside = (element) => {
              const box = element.getBoundingClientRect();
              return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
            };
            // The drawer's own middle, its input and its button: whatever is topmost there must be the overlay (or the dialog), never the drawer.
            const probes = [drawer, drawer.querySelector("textarea"), [...drawer.querySelectorAll("button")].pop()].filter(Boolean).map(inside);
            const hits = probes.map(({ x, y }) => {
              const hit = document.elementFromPoint(x, y);
              return hit === overlay ? "overlay" : content.contains(hit) ? "dialog" : drawer.contains(hit) ? "drawer" : (hit?.tagName ?? "nothing");
            });
            const alpha = Number((style.backgroundColor.match(/rgba?\(([^)]+)\)/)?.[1] ?? "").split(/[,/ ]+/).filter(Boolean)[3] ?? 1);
            const drawerRect = drawer.getBoundingClientRect();
            return {
              overlay: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, position: style.position, zIndex: Number(style.zIndex), alpha, opacity: Number(style.opacity) },
              drawer: { left: drawerRect.left, right: drawerRect.right, top: drawerRect.top, bottom: drawerRect.bottom },
              // Nothing of the drawer is lifted above the overlay: no ancestor or part of it makes a higher layer.
              raised: [drawer, ...drawer.querySelectorAll("*")].filter((node) => Number(getComputedStyle(node).zIndex) >= Number(style.zIndex)).length,
              hits,
              viewport: { width: innerWidth, height: innerHeight },
            };
          })
        : null;
      failed += report(
        `${name}, bypass confirmation`,
        {
          "choosing Bypass permissions asks first, in a dialog": opened && !!modal,
          "the dialog's overlay covers the whole window": !!modal && modal.overlay.position === "fixed" && modal.overlay.left <= 0 && modal.overlay.top <= 0 && modal.overlay.right >= modal.viewport.width && modal.overlay.bottom >= modal.viewport.height,
          "the overlay dims what is under it": !!modal && modal.overlay.alpha >= 0.3 && modal.overlay.opacity === 1,
          "the Notes drawer is under the overlay: its middle, its input and its button are all covered": !!modal && modal.hits.length === 3 && modal.hits.every((hit) => hit === "overlay" || hit === "dialog") && modal.raised === 0,
        },
        modal,
      );
      if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await page.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/bypass-confirm-${viewport.width}.png` });
      if (opened) {
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
      }
    }
  }
  await page.close();
}

// A runtime without pty/2: its terminals belong to no session, so none is
// put among the session's tabs. (Where they are listed instead, the sidebar's
// "Workspace terminals" group, is gone with the cloud tree.)
{
  const name = "cloud session (older runtime)";
  const page = await open(browser, server.url, { cloud: true, localProjects: 0, session: { role: "manager", lines: 3, sessionTerminals: false } }, VIEWPORT);
  await openCloudSession(page, await page.evaluate(() => window.__PW_RUNTIME__.sessionTitle));
  await joined(page);
  await page.evaluate(() => window.__PW_RUNTIME__.openTerminal(false));
  // Past the terminal poll (3 s): a session terminal would have arrived by now.
  const putUnderSession = await page.locator('[role="tabpanel"][id^="session-terminal-panel"]').waitFor({ timeout: 3_500, state: "attached" }).then(() => true, () => false);
  failed += report(name, { "no terminal with no session is put among the session's tabs": !putUnderSession });
  await page.close();
}

// PRO-110: a session's tab whose agent has no way to sign in says so over its
// chat, with the way to the organization's Agent logins. The notice is one
// more bar above the transcript: it, the header and the composer stay inside
// the window, and the transcript still scrolls in its own container.
{
  const signIn = { provider: "claude", state: "not-connected", reason: null };
  const page = await open(browser, server.url, { cloud: true, localProjects: 0, session: { role: "manager", lines: 25, signIn } }, { width: 1000, height: 520 });
  await openCloudSession(page, await page.evaluate(() => window.__PW_RUNTIME__.sessionTitle));
  const shown = await page.locator('main [data-testid="cloud-agent-sign-in"]').waitFor({ timeout: 8_000 }).then(() => true, () => false);
  await page.getByText("chunk 25 of 25", { exact: true }).waitFor();
  for (const viewport of [{ width: 1000, height: 520 }, VIEWPORT]) {
    await page.setViewportSize(viewport);
    await painted(page);
    const name = `cloud session (${viewport.width}x${viewport.height}, needs sign-in)`;
    const layout = await measure(page);
    const bar = await page.evaluate(() => {
      const box = (element) => {
        const rect = element?.getBoundingClientRect();
        return rect ? { top: Math.round(rect.top), bottom: Math.round(rect.bottom), left: Math.round(rect.left), right: Math.round(rect.right) } : null;
      };
      const notice = document.querySelector('main [data-testid="cloud-agent-sign-in"]');
      return { notice: box(notice), link: box(notice?.querySelector('[data-testid="open-agent-logins"]')), scroller: box(document.querySelector("[data-chat-scroller]")), width: innerWidth };
    });
    const { notice, link, scroller } = bar;
    failed += report(
      name,
      inPlace(layout, {
        "the notice shows over the tab": shown && !!notice,
        "the notice is inside the window, above the transcript": !!notice && !!scroller && notice.top >= -SLACK && notice.right <= bar.width + SLACK && notice.bottom <= scroller.top + SLACK,
        "its Open Agent logins button is inside the notice": !!notice && !!link && link.left >= notice.left - SLACK && link.right <= notice.right + SLACK && link.top >= notice.top - SLACK && link.bottom <= notice.bottom + SLACK,
      }),
      { ...layout, bar },
    );
    if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await page.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/cloud-session-sign-in-${viewport.width}.png` });
  }
  await page.close();
}

// Local sessions keep the same frame: a PTY-first agent tab, and one that is not.
{
  const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true }, VIEWPORT);
  await sidebar(page);
  await openConversation(page, "Local long session");
  for (const label of ["claude tab", "gemini tab"]) {
    const name = `local session (${label})`;
    await openAgentTab(page, label);
    const panel = page.locator('[role="tabpanel"]:not([aria-hidden="true"])');
    await panel.getByText("chunk 30 of 30", { exact: true }).waitFor();
    await panel.locator('[data-ask-card]').waitFor();
    await painted(page);
    const layout = await page.evaluate(() => {
      const shown = document.querySelector('[role="tabpanel"]:not([aria-hidden="true"])');
      const box = (element) => {
        const rect = element?.getBoundingClientRect();
        return rect ? { top: Math.round(rect.top), bottom: Math.round(rect.bottom) } : null;
      };
      const scroller = shown.querySelector("[data-chat-scroller]");
      const scrolledAncestors = [];
      for (let node = scroller?.parentElement; node; node = node.parentElement) if (node.scrollTop !== 0) scrolledAncestors.push(node.className.slice(0, 60));
      return {
        viewport: innerHeight,
        documentTop: document.scrollingElement.scrollTop,
        rootTop: document.getElementById("root").scrollTop,
        shell: box(document.querySelector("[data-app-shell]")),
        header: box(document.querySelector("main header")),
        banner: box(shown.querySelector('[data-ask-card]')),
        composer: box(shown.querySelector("textarea[placeholder]")),
        scroller: scroller ? { ...box(scroller), fromBottom: Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight), overflows: scroller.scrollHeight > scroller.clientHeight } : null,
        scrolledAncestors,
      };
    });
    const inside = (rect) => !!rect && rect.top >= -SLACK && rect.bottom <= layout.viewport + SLACK;
    failed += report(
      name,
      {
        "the document is not scrolled": layout.documentTop === 0 && layout.rootTop === 0 && layout.scrolledAncestors.length === 0,
        "the app shell's top stays at 0": layout.shell?.top === 0 && Math.abs(layout.shell.bottom - layout.viewport) <= SLACK,
        "the header, the permission banner and the composer are inside the window": inside(layout.header) && inside(layout.banner) && inside(layout.composer),
        "the transcript scrolls in its own container, at its bottom": !!layout.scroller && layout.scroller.overflows && layout.scroller.fromBottom <= SLACK && layout.scroller.bottom <= layout.viewport + SLACK,
      },
      layout,
    );
  }
  await page.close();
}

// The session header in a narrow window with the side panel open (the live
// test at about 960 px read "s.. / s.. te… C…"): the title keeps its first 12
// characters, the branch and location chips give way to their icons first
// (each still with its tooltip), and nothing in the header overlaps.
const headerLayout = (page) =>
  page.evaluate(() => {
    const round = (rect) => ({ left: Math.round(rect.left * 10) / 10, right: Math.round(rect.right * 10) / 10, top: Math.round(rect.top * 10) / 10, bottom: Math.round(rect.bottom * 10) / 10, width: Math.round(rect.width * 10) / 10 });
    const header = document.querySelector("main header");
    const title = header.querySelector('[data-testid="session-title"]');
    const probe = document.createElement("span");
    probe.textContent = title.textContent.slice(0, 12);
    probe.style.cssText = `position:fixed;left:-9999px;top:0;white-space:pre;font:${getComputedStyle(title).font}`;
    document.body.append(probe);
    const needed = probe.getBoundingClientRect().width;
    probe.remove();
    const crumb = header.querySelector('[data-testid="session-breadcrumb"]');
    const status = [...header.querySelectorAll('[data-testid="session-connection"], [data-testid="cloud-access-chip"]')].map((chip) => ({ id: chip.dataset.testid, text: chip.textContent.trim(), ...round(chip.getBoundingClientRect()) }));
    const shown = (element) => element.getClientRects().length > 0;
    const chips = [...header.querySelectorAll('[data-testid="session-location"], [data-testid="session-branch"]')].filter(shown).map((chip) => {
      const rect = chip.getBoundingClientRect();
      const icon = chip.querySelector("svg").getBoundingClientRect();
      const label = chip.querySelector("span.truncate").getBoundingClientRect();
      return {
        id: chip.dataset.testid,
        ...round(rect),
        tooltip: chip.title.length > 0,
        iconInside: icon.width > 0 && icon.left >= rect.left - 0.5 && icon.right <= rect.right + 0.5 && icon.top >= rect.top - 0.5 && icon.bottom <= rect.bottom + 0.5,
        // The label is either on the chip's one line, or wrapped out of sight below it.
        labelShown: label.top < rect.top + rect.height / 2 ? Math.round(label.width) : 0,
      };
    });
    // Everything the header paints on its one line: the crumbs, the chips and the buttons on the right.
    const parts = [...crumb.children, ...crumb.nextElementSibling.children].filter((part) => part.getClientRects().length > 0).map((part) => ({ name: (part.dataset.testid || part.getAttribute("aria-label") || part.textContent || "").trim().slice(0, 30), ...round(part.getBoundingClientRect()) }));
    return {
      viewport: innerWidth,
      panel: !!document.querySelector("main aside") && header.getBoundingClientRect().right < innerWidth - 100,
      header: round(header.getBoundingClientRect()),
      crumb: round(crumb.getBoundingClientRect()),
      right: round(crumb.nextElementSibling.getBoundingClientRect()),
      title: { text: title.textContent, shown: Math.round(title.getBoundingClientRect().width), needed: Math.round(needed), ...round(title.getBoundingClientRect()) },
      // With the row of tabs (#1325), the switch is at the right end of the pane's strip (PRO-381), not in the header.
      stripSwitch: [...document.querySelectorAll('main [data-testid="strip-terminal-view"]')].filter(shown).map((button) => ({ label: button.getAttribute("aria-label"), ...round(button.getBoundingClientRect()) }))[0] ?? null,
      project: shown(header.querySelector('[data-testid="session-project"]')) ? Math.round(header.querySelector('[data-testid="session-project"]').getBoundingClientRect().width) : null,
      chips,
      status,
      parts,
    };
  });

function headerChecks(measured, { collapsed, terminalSwitch = false }) {
  const overlapping = [];
  const { parts } = measured;
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      if (Math.min(parts[i].right, parts[j].right) - Math.max(parts[i].left, parts[j].left) > 0.5) overlapping.push(`${parts[i].name} / ${parts[j].name}`);
    }
  }
  measured.overlapping = overlapping;
  const switchShown = measured.parts.some((part) => part.name === "Show terminal view") || measured.stripSwitch?.label === "Show terminal view";
  const checks = {
    // The switch is drawn exactly where the session offers it: once, in the header or at the strip's end, and never without a terminal to show.
    [terminalSwitch ? "the terminal switch is shown once, in the header or at the end of the tab strip, inside the window" : "no terminal switch is shown without the agent's terminal"]: terminalSwitch
      ? switchShown && !(measured.stripSwitch && measured.parts.some((part) => part.name === "Show terminal view")) && (!measured.stripSwitch || (measured.stripSwitch.width >= 20 && measured.stripSwitch.right <= measured.viewport + SLACK))
      : !switchShown,
    "the session title shows at least its first 12 characters": measured.title.text.length >= 12 && measured.title.shown >= measured.title.needed,
    "the title is inside the breadcrumb, which stops before the buttons on the right": measured.title.right <= measured.crumb.right + SLACK && measured.crumb.right <= measured.right.left + SLACK,
    // A working terminal-view switch in the header takes the location chip's place in a header this narrow. With the
    // row of tabs (#1325) it is at the end of the pane's strip instead, so the header keeps the location chip.
    [terminalSwitch && collapsed && !measured.stripSwitch ? "the terminal switch is there, and every chip shown keeps its icon and tooltip, wide enough to press" : "the location chip is there, and every chip shown keeps its icon and tooltip, wide enough to press"]:
      (terminalSwitch && collapsed && !measured.stripSwitch ? measured.parts.some((part) => part.name === "Show terminal view") : measured.chips.some((chip) => chip.id === "session-location")) &&
      measured.chips.every((chip) => chip.tooltip && chip.iconInside && chip.width >= 20),
    "the connection and role chips are whole: Live and Driver, inside the breadcrumb": measured.status.map((chip) => chip.text).join(",") === "Live,Driver" && measured.status.every((chip) => chip.width > 20 && chip.right <= measured.crumb.right + SLACK),
    "nothing in the header overlaps": overlapping.length === 0,
    "the header is inside the window": measured.header.right <= measured.viewport + SLACK && measured.right.right <= measured.viewport + SLACK,
  };
  // Calm header keeps legacy Run, Git, Share and branch chips tucked away behind Session Overview and the location chip.
  const actions = measured.parts.filter((part) => ["cloud-run-menu-unavailable", "cloud-git-button", "cloud-share-button"].includes(part.name));
  const overviewButton = measured.parts.find((part) => part.name === "session-overview-menu-button");
  if (collapsed) checks["Run, Git and Share stay tucked away in the calm header"] = actions.length === 0;
  else checks["calm header hides legacy Run, Git and Share pills and shows Session overview"] = actions.length === 0 && !!overviewButton && overviewButton.right <= measured.header.right + SLACK;
  if (collapsed) checks["the chips gave way to the title: no chip shows a clipped stub of its label"] = measured.chips.every((chip) => chip.labelShown === 0 || chip.labelShown >= 14);
  else checks["with room, the project and location chip show with their labels"] = measured.project > 20 && measured.chips.length === 1 && measured.chips[0].id === "session-location" && measured.chips[0].labelShown >= 30;
  return checks;
}

// Each width without and with a working terminal-view switch (PRO-86): the
// switch is one more button on the right, and the title keeps its room.
for (const terminalSwitch of [false, true]) {
  const page = await open(browser, server.url, { cloud: true, localProjects: 0, session: { role: "driver", canApprove: true, lines: 4, branch: "terminalx/share-demo-57f2a9c0", agentTerminal: terminalSwitch } }, { width: 960, height: 700 });
  await openCloudSession(page, await page.evaluate(() => window.__PW_RUNTIME__.sessionTitle));
  await joined(page);
  // The side panel is the one `aside` inside the main slot, next to the header.
  if (!(await page.locator("main aside").count())) await page.getByRole("button", { name: "Toggle panel" }).click();
  await page.locator("main aside").first().waitFor();
  await page.locator('main [data-testid="panel-presence"][data-side="right"][data-state="open"]').waitFor();
  for (const { viewport, collapsed } of [
    { viewport: { width: 960, height: 700 }, collapsed: true },
    { viewport: { width: 1100, height: 700 }, collapsed: true },
    { viewport: { width: 1680, height: 800 }, collapsed: false },
  ]) {
    await page.setViewportSize(viewport);
    await painted(page);
    const name = `session header (${viewport.width}x${viewport.height}, side panel open${terminalSwitch ? ", terminal switch" : ""})`;
    const measured = await headerLayout(page);
    failed += report(name, { "the side panel is open": measured.panel, ...headerChecks(measured, { collapsed, terminalSwitch }) }, measured);
    if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await page.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/cloud-header-${viewport.width}${terminalSwitch ? "-terminal-switch" : ""}.png` });
  }
  await page.close();
}

// The permission mode in a narrow composer. It was a picker in the toolbar
// whose label was cut to "B" at 960 px with the side panel open, then (#584) a
// submenu of More options. Since PRO-397 it is a chip beside the model again,
// with a short word for the long modes: what must hold at every width is that
// the chip stays in the toolbar and pressable, with its shield and its word
// whole, and that its menu names the mode in full.
const permissionButton = (page) =>
  page.evaluate(() => {
    const inlineButton = document.querySelector('main [data-composer-toolbar] [data-testid="permission-mode"]');
    const button = inlineButton ?? document.querySelector('[data-testid="composer-plus-popover"] [data-testid="permission-mode"]');
    const anchor = inlineButton ?? document.querySelector('main [data-composer-toolbar] [data-testid="composer-options-menu"]');
    if (!button || !anchor) return null;
    const rect = button.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    const toolbar = anchor.closest("[data-composer-toolbar]").getBoundingClientRect();
    const icon = button.querySelector('[data-testid="permission-mode-icon"]');
    const shield = icon?.getBoundingClientRect();
    const label = button.querySelector('[data-testid="permission-mode-label"]');
    const inside = (part) => !!part && part.width > 0 && part.left >= rect.left - 0.5 && part.right <= rect.right + 0.5 && part.top >= rect.top - 0.5 && part.bottom <= rect.bottom + 0.5;
    return {
      viewport: innerWidth,
      panel: !!document.querySelector("main aside"),
      width: Math.round(rect.width * 10) / 10,
      icon: inside(shield),
      tone: icon?.classList.contains("text-warning") || icon?.classList.contains("text-destructive") ? "danger" : icon?.classList.contains("text-info") ? "plan" : "guarded",
      name: button.getAttribute("aria-label"),
      label: label?.textContent ?? null,
      whole: !!label && label.scrollWidth <= label.clientWidth + 1 && inside(label.getBoundingClientRect()),
      inToolbar: anchorRect.left >= toolbar.left - 1 && anchorRect.right <= toolbar.right + 1 && anchorRect.top >= toolbar.top - 1 && anchorRect.bottom <= toolbar.bottom + 1,
    };
  });

function permissionChecks(measured) {
  if (!measured) return { "the permission chip is there": false };
  return {
    "the permission chip is inside the composer toolbar": measured.inToolbar,
    "it keeps its shield and is wide enough to press": measured.icon && measured.width >= 20,
    "its word is whole, not cut": measured.whole,
  };
}

const MODE_TONE = { bypassPermissions: "danger", manual: "guarded", plan: "plan" };
const MODE_LABEL = { bypassPermissions: "Bypass permissions", manual: "Ask every time", plan: "Plan" };
const MODE_MENU_TITLE = { bypassPermissions: "Bypass", manual: "Ask every time", plan: "Plan" };
const MODE_SHORT = { bypassPermissions: "Bypass", manual: "Ask", plan: "Plan" };
for (const permissionMode of ["bypassPermissions", "manual", "plan"]) {
  const page = await open(browser, server.url, { cloud: true, localProjects: 0, session: { role: "manager", lines: 4, permissionMode } }, { width: 960, height: 700 });
  await openCloudSession(page, await page.evaluate(() => window.__PW_RUNTIME__.sessionTitle));
  await joined(page);
  if (!(await page.locator("main aside").count())) await page.getByRole("button", { name: "Toggle panel" }).click();
  await page.locator("main aside").first().waitFor();
  await page.locator('main [data-testid="panel-presence"][data-side="right"][data-state="open"]').waitFor();
  const chip = page.locator('main [data-composer-toolbar] [data-testid="permission-mode"]');
  await chip.waitFor();
  let measured = await permissionButton(page);
  await chip.click();
  const picked = page.getByRole("menuitemradio", { checked: true });
  await picked.waitFor();
  const item = await picked.evaluate((node) => {
    const label = node.querySelector("span > span > span") ?? node.querySelector("span");
    return { label: label?.textContent ?? null, whole: !!label && label.scrollWidth <= label.clientWidth + 1 };
  });
  await page.keyboard.press("Escape");
  failed += report(
    `permission mode (960x700, side panel open, ${permissionMode})`,
    {
      "the side panel is open": !!measured?.panel,
      ...permissionChecks(measured),
      "the chip wears the mode's shield": !!measured && measured.icon && measured.tone === MODE_TONE[permissionMode],
      "the chip says the mode in a short word": !!measured && measured.label === MODE_SHORT[permissionMode],
      "the chip's accessible name says which mode is in force": !!measured && measured.name === `Permission mode: ${MODE_LABEL[permissionMode]}`,
      "its menu names the mode in force, whole": item.label === MODE_MENU_TITLE[permissionMode] && item.whole,
    },
    { button: measured, item },
  );
  if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await page.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/permission-mode-960-${permissionMode}.png` });

  // Sample widths across the range: the chip never leaves the toolbar, loses its shield, cuts its word, or gets too narrow to press.
  const failures = [];
  for (let width = 960; width <= 1400; width += 40) {
    await page.setViewportSize({ width, height: 700 });
    await painted(page);
    measured = await permissionButton(page);
    const checks = permissionChecks(measured);
    if (Object.values(checks).some((ok) => !ok)) failures.push(measured ?? { viewport: width, missing: true });
  }
  await page.setViewportSize({ width: 1680, height: 800 });
  await painted(page);
  measured = await permissionButton(page);
  failed += report(
    `permission mode (960 to 1400 px, side panel open, ${permissionMode})`,
    {
      "at every width the chip stays in the toolbar, pressable, with its shield and its word whole": failures.length === 0,
      "with room (1680 px) the same holds": Object.values(permissionChecks(measured)).every(Boolean),
    },
    { failures, wide: measured },
  );
  await page.close();
}

{
  const page = await open(browser, server.url, { cloud: true, localProjects: 0, session: { role: "manager", lines: 4 } }, VIEWPORT, {
    extra: `(() => {
      const { answers, emit } = window.__PW_STUB__;
      answers.cloud_catalog_load.orgs["org-a"].sessions.w1.capabilities.push("ports/1");
      answers.phase2_desktop_contracts_available = true;
      const send = answers.cloud_remote_send;
      const ports = [{ port: 5173, process: { name: "vite", pid: 9 } }];
      answers.cloud_remote_send = (args) => {
        if (args.frame.method !== "ports.list") return send(args);
        const message = { id: args.frame.id, ok: true, result: { detected: true, ports, streams: [] } };
        setTimeout(() => emit("cloud_remote_event", { kind: "message", connectionId: "conn-1", message }), 0);
        return true;
      };
      const forwarder = window.__PW_CLOUD_PORTS__ = { forwards: [], settings: { enabled: true, auto: false }, calls: [] };
      const announce = (opened = []) => emit("cloud_port_forwards_changed", { connectionId: "conn-1", forwards: forwarder.forwards, settings: forwarder.settings, opened });
      answers.cloud_port_settings = () => forwarder.settings;
      answers.cloud_port_forwards = () => forwarder.forwards;
      answers.cloud_port_set_settings = ({ enabled, auto }) => {
        forwarder.calls.push({ enabled, auto });
        forwarder.settings = { enabled: enabled ?? forwarder.settings.enabled, auto: auto ?? forwarder.settings.auto };
        forwarder.forwards = forwarder.forwards.map((forward) => ({ ...forward, state: forwarder.settings.enabled ? "open" : "waiting" }));
        announce();
        return forwarder.settings;
      };
      forwarder.start = () => {
        const vite = { port: 5173, localPort: 5173, reassigned: false, state: "open", auto: true };
        forwarder.forwards = [vite];
        announce([vite]);
      };
    })()`,
  });
  await openCloudSession(page, await page.evaluate(() => window.__PW_RUNTIME__.sessionTitle));
  const chip = page.getByTestId("port-forward-chip");
  await chip.click();
  const popover = page.getByTestId("ports-popover");
  const shortcut = popover.locator('[aria-keyshortcuts="Meta+Y"]');
  await shortcut.waitFor();
  const auto = popover.getByRole("switch", { name: "Forward new ports automatically" });
  const defaultOff = (await auto.getAttribute("aria-checked")) === "false";
  await auto.click();
  await page.waitForFunction(() => window.__PW_CLOUD_PORTS__.settings.auto);
  await page.keyboard.press("Escape");
  await popover.waitFor({ state: "hidden" });
  await page.evaluate(() => window.__PW_CLOUD_PORTS__.start());
  const toast = page.getByTestId("port-toast");
  await toast.waitFor({ timeout: 5_000 });
  const announcedVite = /Port 5173 forwarded to 127\.0\.0\.1:5173/.test(await toast.textContent()) &&
    (await toast.getByRole("button", { name: "Open" }).count()) === 1 && (await toast.getByRole("button", { name: "Copy" }).count()) === 1;
  await page.keyboard.press("Meta+y");
  await page.waitForFunction(() => window.__PW_CLOUD_PORTS__.forwards[0]?.state === "waiting");
  await chip.click();
  await popover.getByText(/Port forwarding is off for this workspace/).waitFor();
  await page.keyboard.press("Meta+y");
  await popover.locator('[data-port="5173"][data-state="open"]').waitFor();
  const calls = await page.evaluate(() => window.__PW_CLOUD_PORTS__.calls);
  failed += report("Phase 2 cloud workspace ports", {
    "automatic forwarding starts off": defaultOff,
    "the native watcher announces 5173 with Open and Copy": announcedVite,
    "⌘Y pauses and resumes the active connection": JSON.stringify(calls) === JSON.stringify([
      { enabled: null, auto: true }, { enabled: false, auto: null }, { enabled: true, auto: null },
    ]),
  }, calls);
  await page.close();
}

await browser.close();
server.close();
process.exit(failed ? 1 : 0);
