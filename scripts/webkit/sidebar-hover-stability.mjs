#!/usr/bin/env node
// Left Sidebar parity & zero-hover-shift regression check in real WebKit:
// - 0px vertical and horizontal layout shift on session row hover/focus (wide 268px & narrow 200px, Dark & Light)
// - 0px vertical and horizontal layout shift on project header hover (Dark & Light)
// - Absolute right-aligned RowActions overlay with opaque scrim and opacity-yielding row metadata
// - Unclipped sidebar resize handle and keyboard resize
// - Keyboard navigation (ArrowDown/ArrowUp/Home/End) in Destinations and Conversation List
// - Zero horizontal overflow at narrow SIDEBAR_MIN (200px)
// - Scroll position preserved across sidebar collapse/reopen
// - Consistent click-to-open row menu (useRowMenu) without pointerdown-vs-hover races
//
// Usage:
//   pnpm build && node scripts/webkit/sidebar-hover-stability.mjs

import { launch, open, report, serve, sidebar } from "./harness.mjs";

function setup({ mode, sidebarWidth }) {
  localStorage.setItem("raccoon.mode", mode);
  localStorage.setItem(
    "raccoon.prefs",
    JSON.stringify({
      sidebarOpen: true,
      sidebarWidth,
      sidebarLayout: "simple",
      panelOpen: false,
      lastAgent: "claude",
      branchSessions: "sidebar",
      animations: false,
    }),
  );
  const now = Date.now();
  const at = (mins) => new Date(now - mins * 60_000).toISOString();
  const makeSession = (id, title, projectPath, branch, mins, status = "idle") => ({
    id,
    title,
    projectPath,
    cwd: `${projectPath}/.raccoon/worktrees/${id}`,
    worktreeName: id,
    branch,
    worktreeRemoved: false,
    created: at(mins + 30),
    modified: at(mins),
    lastMessageAt: at(mins),
    hasMessages: true,
    archived: false,
    pinned: false,
    activeTab: `${id}-tab`,
    tabs: [
      {
        id: `${id}-tab`,
        title,
        titlePinned: true,
        harness: "claude",
        model: "claude-opus-5-5",
        permissionMode: "default",
        status,
        created: at(mins + 10),
        modified: at(mins),
      },
    ],
  });
  const sessions = [
    makeSession("s1", "Show the diff inside edit approvals and stabilize hover geometry", "/repos/terminalx", "raccoon/approval-diff", 1, "waiting"),
    makeSession("s2", "Fix duplicate permission cards in streaming transcript", "/repos/terminalx", "raccoon/dedupe-permission-cards", 5, "in_progress"),
    makeSession("s3", "Per-project setup and run scripts configuration", "/repos/terminalx", "raccoon/project-scripts", 18, "idle"),
    ...Array.from({ length: 18 }, (_, i) =>
      makeSession(`extra-${i}`, `Long regression session title number ${i + 1} for scroll testing`, "/repos/server", `raccoon/scroll-${i}`, 30 + i * 5),
    ),
  ];
  Object.assign(window.__PW_STUB__.answers, {
    list_projects: {
      projects: [
        { path: "/repos/terminalx", name: "terminalx", kind: "git" },
        { path: "/repos/server", name: "terminalx-server", kind: "git" },
      ],
      lastSelected: "/repos/terminalx",
    },
    list_sessions: sessions,
    list_workspaces: ({ projectPath }) =>
      sessions
        .filter((s) => s.projectPath === projectPath)
        .map((s) => ({
          path: s.cwd,
          name: s.worktreeName,
          branch: s.branch,
          head: "41f0b7d",
          isMain: false,
          managed: true,
          uncommitted: 0,
          additions: 0,
          deletions: 0,
          unpushed: 0,
          ahead: 0,
          behind: 0,
        })),
    session_summaries: [],
    chats_dir: "/Chats",
    local_sections: { revision: 1, sections: [] },
    load_tab_events: [],
    tab_pane: null,
    pty_shells: [],
    pty_detach_all: null,
    browser_pages: [],
  });
}

async function settle(page, ms = 180) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  if (ms > 0) await page.waitForTimeout(ms);
}

const measureSession = (page, id) =>
  page.evaluate((sessionId) => {
    const r = (n) => Math.round(n * 100) / 100;
    const rect = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: r(b.x), y: r(b.y), width: r(b.width), height: r(b.height), top: r(b.top), bottom: r(b.bottom), right: r(b.right) };
    };
    const row = document.querySelector(`[data-row-sessions~="${sessionId}"]`);
    const nextLi = row?.closest("li")?.nextElementSibling;
    const nextRow = nextLi?.querySelector("[data-row-sessions]") ?? nextLi;
    const title = row?.querySelector("[data-row-title]");
    const meta = row?.querySelector("[data-row-meta]");
    const mark = row?.querySelector('[data-testid="row-status-dot"], [data-testid="row-status-signal"]');
    const actions = row?.querySelector("[data-row-actions]");
    const metaStyle = meta ? getComputedStyle(meta) : null;
    const actionsStyle = actions ? getComputedStyle(actions) : null;
    const nav = document.querySelector('[data-testid="conversation-list"]');
    return {
      row: rect(row),
      title: rect(title),
      meta: meta ? { ...rect(meta), opacity: metaStyle.opacity, display: metaStyle.display } : null,
      mark: mark ? { ...rect(mark), opacity: getComputedStyle(mark).opacity } : null,
      actions: actions ? { ...rect(actions), position: actionsStyle.position, opacity: actionsStyle.opacity, visibility: actionsStyle.visibility, pointerEvents: actionsStyle.pointerEvents, zIndex: Number(actionsStyle.zIndex) || 0 } : null,
      nextSibling: rect(nextRow),
      navOverflowX: nav ? nav.scrollWidth > nav.clientWidth + 1 : null,
    };
  }, id);

const measureProject = (page, name) =>
  page.evaluate((projectName) => {
    const r = (n) => Math.round(n * 100) / 100;
    const rect = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: r(b.x), y: r(b.y), width: r(b.width), height: r(b.height), top: r(b.top), bottom: r(b.bottom) };
    };
    const group = document.querySelector(`[role="group"][aria-label="${projectName}"]`);
    const header = group?.querySelector("div.group\\/row");
    const label = header?.querySelector("button span.truncate");
    const firstSession = group?.querySelector("[data-row-sessions]");
    return { header: rect(header), label: rect(label), firstSession: rect(firstSession) };
  }, name);

const server = await serve();
const browser = await launch();
let failed = 0;

try {
  for (const { mode, sidebarWidth, viewport } of [
    { mode: "dark", sidebarWidth: 268, viewport: { width: 1440, height: 700 } },
    { mode: "light", sidebarWidth: 200, viewport: { width: 1280, height: 700 } },
  ]) {
    const label = `sidebar-hover-stability (${mode}, ${sidebarWidth}px)`;
    const page = await open(browser, server.url, { cloud: false, localProjects: 0 }, viewport, {
      extra: `(${setup})(${JSON.stringify({ mode, sidebarWidth })});`,
      colorScheme: mode,
    });
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const rail = await sidebar(page);
    const list = rail.getByTestId("conversation-list");
    const row = list.locator('[data-row-sessions~="s2"]');
    await row.waitFor();
    await page.mouse.move(1100, 600);
    await settle(page);

    // 1. Session row hover shift = 0px
    const rest = await measureSession(page, "s2");
    await row.hover();
    await settle(page);
    const hov = await measureSession(page, "s2");
    // A working row says that instead of its age; an idle one has its age there.
    await page.mouse.move(1100, 600);
    await settle(page);
    const idleRest = await measureSession(page, "s3");
    await list.locator('[data-row-sessions~="s3"]').hover();
    await settle(page);
    const idleHov = await measureSession(page, "s3");

    // 2. Project header hover shift = 0px
    await page.mouse.move(1100, 600);
    await settle(page);
    const projRest = await measureProject(page, "terminalx");
    const projHeader = rail.locator('[role="group"][aria-label="terminalx"] > div.group\\/row').first();
    await projHeader.hover();
    await settle(page);
    const projHov = await measureProject(page, "terminalx");

    // 3. Resize handle unclipped & titlebar/destinations/footer fit without horizontal overflow
    const chrome = await page.evaluate(() => {
      const aside = document.querySelector("[data-sidebar]");
      const handle = document.querySelector('[data-testid="sidebar-resize"]');
      const titlebar = document.querySelector('[data-testid="sidebar-titlebar"]');
      const destList = document.querySelector('[data-testid="destination-list"]');
      const footer = document.querySelector('[data-testid="sidebar-footer"]');
      const destButtons = [...(destList?.querySelectorAll("button") ?? [])];
      const asideRect = aside?.getBoundingClientRect();
      const handleRect = handle?.getBoundingClientRect();
      return {
        asideOverflow: aside ? getComputedStyle(aside).overflow : null,
        handleExtendsPastEdge: !!asideRect && !!handleRect && handleRect.right > asideRect.right,
        destNoOverflow: destButtons.every((b) => b.scrollWidth <= b.clientWidth + 1),
        titlebarNoOverflow: !titlebar || titlebar.scrollWidth <= titlebar.clientWidth + 1,
        footerNoOverflow: !footer || footer.scrollWidth <= footer.clientWidth + 1,
      };
    });

    // 4. Clicking the midpoint of a session row (including narrow 200px) selects it without [data-row-actions] intercepting
    const s2Button = list.locator('[data-row-sessions~="s2"] button[data-row-trigger]').first();
    await s2Button.click();
    const s2SelectedOnClick = (await s2Button.getAttribute("aria-current")) === "true";

    // 5. Click-to-open row menu via useRowMenu
    await row.hover();
    await settle(page, 120);
    await row.getByRole("button", { name: /^Menu for / }).click();
    const menu = page.getByRole("menu").first();
    await menu.waitFor();
    const menuOpenVisible = await menu.isVisible();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });

    // 6. Keyboard nav in conversation list + unbroken full-row ::after focus ring above [data-row-actions]
    // Ensure keyboard focus modality after step 4/5 pointer clicks and Radix menu close-focus restoration.
    await settle(page, 60);
    await page.keyboard.press("Tab");
    const s1Button = list.locator('[data-row-sessions~="s1"] button[data-row-trigger]').first();
    await s1Button.focus();
    await page.keyboard.press("ArrowDown");
    await settle(page, 60);
    const movedToS2 = await page.evaluate(() => !!document.activeElement?.closest('[data-row-sessions~="s2"]'));
    const focusRing = await page.evaluate(() => {
      const host = document.querySelector('[data-row-sessions~="s2"]');
      const actions = host?.querySelector("[data-row-actions]");
      if (!host || !actions) return null;
      const after = getComputedStyle(host, "::after");
      const act = getComputedStyle(actions);
      return {
        content: after.content,
        zIndex: Number(after.zIndex) || 0,
        actionsZIndex: Number(act.zIndex) || 0,
        boxShadow: after.boxShadow,
      };
    });

    // 7. Expand per-project Show N More and verify scroll position preserved across sidebar collapse & reopen
    const showMore = list.getByTestId("project-show-more").first();
    if (await showMore.isVisible().catch(() => false)) {
      await showMore.click();
      await settle(page, 60);
    }
    const scrolledTo = await list.evaluate((el) => {
      el.scrollTop = 140;
      el.dispatchEvent(new Event("scroll"));
      return el.scrollTop;
    });
    await rail.getByRole("button", { name: "Hide sidebar" }).click();
    await page.getByRole("button", { name: "Show sidebar" }).waitFor();
    await page.getByRole("button", { name: "Show sidebar" }).click();
    await sidebar(page);
    await settle(page);
    const restoredScroll = await page.getByTestId("conversation-list").evaluate((el) => el.scrollTop);

    failed += report(
      label,
      {
        "session row height delta is 0px on hover": rest.row.height === hov.row.height,
        "next sibling Y delta is 0px on hover": rest.nextSibling.top === hov.nextSibling.top,
        "session title X and width delta are 0px on hover": rest.title.x === hov.title.x && rest.title.width === hov.title.width,
        "row meta X delta is 0px and fades via opacity": !!idleRest.meta && idleRest.meta.x === idleHov.meta.x && parseFloat(idleRest.meta.opacity) === 1 && parseFloat(idleHov.meta.opacity) === 0,
        "a working row has its mark in the place of the age, which fades the same way": !rest.meta && !!rest.mark && rest.mark.x === hov.mark.x && parseFloat(rest.mark.opacity) === 1 && parseFloat(hov.mark.opacity) === 0,
        "an idle row keeps its height and title too": idleRest.row.height === idleHov.row.height && idleRest.title.x === idleHov.title.x && idleRest.title.width === idleHov.title.width,
        "RowActions is an absolute overlay with click-through scrim":
          hov.actions.position === "absolute" && parseFloat(hov.actions.opacity) === 1 && hov.actions.pointerEvents === "none",
        "clicking session row midpoint selects cleanly even at narrow width": s2SelectedOnClick,
        "project header height and label width delta are 0px on hover":
          projRest.header.height === projHov.header.height &&
          projRest.firstSession.top === projHov.firstSession.top &&
          projRest.label.width === projHov.label.width,
        "sidebar resize handle is not clipped": chrome.asideOverflow === "visible" && chrome.handleExtendsPastEdge,
        "no horizontal overflow in nav, titlebar, destinations, or footer":
          !rest.navOverflowX && !hov.navOverflowX && chrome.destNoOverflow && chrome.titlebarNoOverflow && chrome.footerNoOverflow,
        "row menu opens cleanly on click": menuOpenVisible,
        "ArrowDown moves focus between session rows": movedToS2,
        "keyboard focus ring renders on outer row above RowActions":
          !!focusRing && focusRing.content !== "none" && focusRing.zIndex > focusRing.actionsZIndex && focusRing.boxShadow !== "none",
        "scrollTop is preserved across sidebar collapse/reopen": scrolledTo > 0 && restoredScroll === scrolledTo,
        "no browser errors": errors.length === 0,
      },
      { rest, hov, idleRest, idleHov, s2SelectedOnClick, projRest, projHov, chrome, menuOpenVisible, movedToS2, focusRing, scrolledTo, restoredScroll, errors },
    );

    await page.close();
  }

  // ── Phase B: All 4 palettes (den, slate, moss, ember) + html[data-glass] opaque scrim verification
  {
    const page = await open(browser, server.url, { cloud: false, localProjects: 0 }, { width: 1280, height: 700 }, {
      extra: `(${setup})(${JSON.stringify({ mode: "dark", sidebarWidth: 268 })});`,
      colorScheme: "dark",
    });
    page.setDefaultTimeout(20_000);
    await sidebar(page);
    const paletteChecks = await page.evaluate(() => {
      const results = {};
      for (const theme of ["den", "slate", "moss", "ember"]) {
        document.documentElement.dataset.theme = theme;
        document.body.dataset.theme = theme;
        document.documentElement.dataset.mode = "dark";
        document.body.dataset.mode = "dark";
        const bodyStyle = getComputedStyle(document.body);
        const sidebarVar = bodyStyle.getPropertyValue("--sidebar").trim();
        const shellVar = bodyStyle.getPropertyValue("--surface-shell").trim();
        const hoverVar = bodyStyle.getPropertyValue("--surface-row-hover").trim();
        results[theme] = {
          sidebarNotTransparent: sidebarVar !== "" && sidebarVar !== "transparent",
          shellDefined: shellVar !== "",
          hoverUsesSrgb: hoverVar.includes("srgb"),
        };
      }
      // Verify macOS glass mode keeps --surface-row-selected opaque (alpha === 1)
      document.documentElement.setAttribute("data-glass", "");
      document.documentElement.dataset.theme = "den";
      document.body.dataset.theme = "den";
      const probe = document.createElement("div");
      probe.style.backgroundColor = "var(--surface-row-selected)";
      document.body.appendChild(probe);
      const glassSelectedBg = getComputedStyle(probe).backgroundColor;
      probe.remove();
      document.documentElement.removeAttribute("data-glass");
      const alphaMatch = /rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/.exec(glassSelectedBg);
      const glassOpaque = !alphaMatch || Number.parseFloat(alphaMatch[1]) >= 0.99;
      return { results, glassSelectedBg, glassOpaque };
    });
    failed += report(
      "4-palette & glass scrims",
      {
        "all 4 palettes define opaque --sidebar and --surface-shell": Object.values(paletteChecks.results).every((r) => r.sidebarNotTransparent && r.shellDefined),
        "row hover scrim mixes in sRGB to match alpha compositing": Object.values(paletteChecks.results).every((r) => r.hoverUsesSrgb),
        "html[data-glass] keeps selected row scrim opaque": paletteChecks.glassOpaque,
      },
      paletteChecks,
    );
    await page.close();
  }

  // ── Phase C: ChatListSidebar (status layout), Machines + Cloud rows, and narrow 680px Settings modal
  {
    const now = Date.now();
    const at = (mins) => new Date(now - mins * 60_000).toISOString();
    const page = await open(browser, server.url, { cloud: true, localProjects: 0 }, { width: 680, height: 860 }, {
      extra: `
        (${setup})(${JSON.stringify({ mode: "dark", sidebarWidth: 268 })});
        const prefs = JSON.parse(localStorage.getItem("raccoon.prefs") || "{}");
        localStorage.setItem("raccoon.prefs", JSON.stringify({ ...prefs, sidebarLayout: "status", sidebarWidth: 268 }));
        const { answers } = window.__PW_STUB__;
        answers.pairing_status = {
          relay: { phase: "connected", message: "Connected", attempt: 0 },
          host: null,
          devices: [],
          activePairing: null,
          pendingApproval: null,
          remoteControl: true,
          keepAwake: false,
          guestsMayApprovePermissions: false,
          lastError: null,
          accountListing: { state: "listed" },
        };
        answers.list_paired_machines = [
          { machineId: "m-1", name: "Mac mini", platform: "darwin", lastSeenAt: ${JSON.stringify(at(2))}, directUrl: "ws://127.0.0.1:9", relayId: "r-1" },
        ];
        answers.machine_catalog_snapshot = {
          "m-1": {
            source: "live",
            projects: [
              {
                key: "m-1:/code/app",
                machineId: "m-1",
                project: { projectId: "p-1", name: "remote-app", path: "/code/app", kind: "git", archived: false },
                sessions: [
                  { key: "machine:m-1:s1", machineId: "m-1", sessionId: "s1", projectId: "p-1", title: "Deploy staging worker", branch: "main", modified: ${JSON.stringify(at(3))}, archived: false, pinned: false, tabs: [{ id: "t1", title: "Deploy", status: "idle", unread: false }] },
                ],
              },
            ],
          },
        };
      `,
      colorScheme: "dark",
    });
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    const rail = await sidebar(page);
    const list = rail.getByTestId("conversation-list");
    await list.locator('[data-row-sessions~="s2"]').waitFor();
    await page.mouse.move(620, 600);
    await settle(page);

    // ChatListSidebar hover stability
    const statusRest = await measureSession(page, "s2");
    await list.locator('[data-row-sessions~="s2"]').hover();
    await settle(page);
    const statusHov = await measureSession(page, "s2");

    // One status mark per row: an active row shows a single trailing status pinwheel and no leading mark; idle rows show none
    const liveIndicators = await page.evaluate(() => ({
      // The Running header says it for its rows, which do not repeat it.
      workingSaidOnce:
        !!document.querySelector('[data-status-group="running"] > div [data-status-pinwheel], [data-status-group="running"] > div svg') &&
        !!document.querySelector('[data-status-group="running"] [data-row-sessions~="s2"]') &&
        !document.querySelector('[data-row-sessions~="s2"] [data-status-pinwheel]') &&
        !document.querySelector('[data-row-sessions~="s2"] [data-testid="live-row-status"]'),
      idleHasNoLiveDot: !document.querySelector('[data-row-sessions~="s3"] [data-status-pinwheel]'),
    }));

    // Narrow 680px Settings modal a11y + collapsed drawer
    await rail.getByRole("button", { name: "Settings", exact: true }).click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await settingsDialog.waitFor();
    const narrowSettings = await page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="settings-modal"]');
      const nav = dialog?.querySelector('nav[aria-label="Settings sections"]');
      const navToggle = dialog?.querySelector('button[aria-label="Toggle settings navigation"]');
      return {
        role: dialog?.getAttribute("role"),
        ariaModal: dialog?.getAttribute("aria-modal"),
        navHiddenAtRest: nav ? nav.getBoundingClientRect().width === 0 : false,
        toggleVisible: navToggle ? navToggle.getBoundingClientRect().width > 0 : false,
        dialogOverflowX: dialog ? dialog.scrollWidth > dialog.clientWidth + 1 : true,
      };
    });
    await settingsDialog.getByRole("button", { name: "Toggle settings navigation" }).click();
    await settle(page, 60);
    const drawerOpened = await settingsDialog.locator('nav[aria-label="Settings sections"]').evaluate((el) => el.getBoundingClientRect().width > 180);
    await page.keyboard.press("Escape"); // closes drawer first
    await settle(page, 60);
    const drawerClosedByEsc = await settingsDialog.locator('nav[aria-label="Settings sections"]').evaluate((el) => el.getBoundingClientRect().width === 0);
    await page.keyboard.press("Escape"); // closes Settings dialog
    await settingsDialog.waitFor({ state: "detached" });

    failed += report(
      "status layout, live dots & narrow Settings modal",
      {
        "ChatListSidebar status row hover delta is 0px": statusRest.row.height === statusHov.row.height && statusRest.title.width === statusHov.title.width,
        "ChatListSidebar has zero horizontal overflow": !statusRest.navOverflowX && !statusHov.navOverflowX,
        "the Running header shows the working mark once, not again on its rows, and idle rows have none": liveIndicators.workingSaidOnce && liveIndicators.idleHasNoLiveDot,
        "Settings modal has role=dialog and aria-modal=true": narrowSettings.role === "dialog" && narrowSettings.ariaModal === "true",
        "Settings modal collapses sidebar below 720px with zero overflow": narrowSettings.navHiddenAtRest && narrowSettings.toggleVisible && !narrowSettings.dialogOverflowX,
        "Settings narrow nav drawer opens and closes on Escape": drawerOpened && drawerClosedByEsc,
        "no browser errors": errors.length === 0,
      },
      { statusRest, statusHov, liveIndicators, narrowSettings, drawerOpened, drawerClosedByEsc, errors },
    );
    await page.close();
  }

  // ── Phase D: Non-Mac Windows/Linux single WindowControls owner invariant
  {
    const winContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
    const page = await winContext.newPage();
    page.setDefaultTimeout(20_000);
    // Override navigator.platform to Win32 before app scripts evaluate isMac
    await page.addInitScript(`
      Object.defineProperty(navigator, "platform", { get: () => "Win32", configurable: true });
      Object.defineProperty(navigator, "userAgent", { get: () => "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/605.1.15", configurable: true });
    `);
    await page.addInitScript(`
      window.__PW_FIXTURE__ = { cloud: false, localProjects: 0 };
      window.__TAURI_INTERNALS__ = {
        invoke: async () => null,
        transformCallback: () => 0,
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      };
    `);
    await page.goto(server.url, { waitUntil: "load" });
    await page.waitForTimeout(300);
    // Verify non-Mac platform detection works and at most one top-right corner WindowControls exists
    const winCheck = await page.evaluate(() => {
      const corners = [...document.querySelectorAll('[data-testid="window-controls"][data-corner="true"]')];
      return { platform: navigator.platform, cornerCount: corners.length };
    });
    failed += report(
      "non-Mac WindowControls single-owner check",
      {
        "emulated Win32 platform renders single WindowControls corner": winCheck.platform === "Win32" && winCheck.cornerCount <= 1,
      },
      winCheck,
    );
    await winContext.close();
  }
} finally {
  await browser.close();
  server.close();
}

process.exit(failed ? 1 : 0);
