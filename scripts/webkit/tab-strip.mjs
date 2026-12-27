#!/usr/bin/env node
// WebKit layout check for a session's title bar, and the shortcuts between its chats (#438, #584):
//
// - the title bar does not overflow the window, with the sidebar open and hidden, down to a narrow window with the side
//   panel open; the window controls' inset is left clear, and the issue, automation and pipeline chips stay reachable
//   down to a 360 px title bar, which leaves them out below that;
// - it names the workspace (its project, and its branch or the conversation's title), and its actions sit at its right
//   edge at every width without covering each other;
// - the session's title can be read at every width: whole, or cut with at least 50 px of it left, however many chats the
//   session has (62ee1e937, #2067);
// - Hand off context stays visible in the floating window at its narrowest, clear of the window controls (#590);
// - the empty part of the title bar drags the window;
// - the tab shortcuts go between the session's chats.
//
// 3a43c2eda removed the row of tabs this check was named for, and with it what was measured of the row itself: equal
// widths, titles cut and shown whole on hover, the scrolling row and its All tabs menu, dragging a tab to a new place,
// the arrow keys along it, and the + and its menu. A chat's own menu is in the header's list of chats now (2c52fed2a,
// #2060), and context-menus.mjs checks it.
//
//   pnpm build && npx playwright install webkit && node scripts/webkit/tab-strip.mjs
//   Set TAB_STRIP_SHOTS to a directory to also save screenshots.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, report, serve, sidebar } from "./harness.mjs";

const stub = `${await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8")}`;
const shots = process.env.TAB_STRIP_SHOTS;
const SLACK = 1;
/** What has to be left of a session's title that does not fit: about seven letters, and the ellipsis. */
const TITLE_MIN = 50;

/** The app with one worktree that two sessions share, and a session in the project's own checkout. */
const setup = ({ tabs, prefs }) => {
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, sidebarOpen: true, ...prefs }));
  const answers = window.__PW_STUB__.answers;
  const at = (n) => new Date(Date.UTC(2026, 9, 1, 10, 0, n)).toISOString();
  const WORKTREE = "/repos/p0/.raccoon/worktrees/tab-strip";
  const titles = [
    "Refactor the authentication middleware to use the new token service everywhere",
    "Fix flaky checkout test",
    "Investigate why the nightly export job times out on large accounts",
    "Docs",
    "Add keyboard navigation to the settings list and keep focus after selection",
    "Review",
  ];
  const tab = (id, n, harness, status = "idle") => ({ id, harness, title: titles[n % titles.length] + (n >= titles.length ? ` ${n + 1}` : ""), model: "", permissionMode: "default", status, created: at(n), modified: at(n) });
  const statuses = ["idle", "in_progress", "waiting", "completed"];
  const session = (id, title, cwd, sessionTabs, extra = {}) => ({ id, projectPath: "/repos/p0", cwd, worktreeRemoved: false, title, created: at(0), modified: at(0), archived: false, pinned: false, tabs: sessionTabs, activeTab: sessionTabs[0]?.id ?? null, ...extra });
  const first = Array.from({ length: tabs }, (_, n) => tab(`a${n + 1}`, n, n % 2 ? "codex" : "claude", statuses[n % statuses.length]));
  Object.assign(answers, {
    list_harnesses: [{ id: "claude", name: "Claude Code", available: true }, { id: "codex", name: "Codex", available: true }],
    list_sessions: [
      session("s-a", "Tab strip in the title bar", WORKTREE, first, {
        modified: at(2),
        worktreeName: "tab-strip",
        branch: "raccoon/438-browser-style-tab-strip",
        issue: { provider: "github", id: "438", identifier: "#438", title: "Browser-style tab strip in the title bar", url: "https://example.test/438" },
        automation: { id: "auto", name: "Nightly triage", runId: "run", runNumber: 12 },
      }),
      session("s-b", "Second session, same worktree", WORKTREE, [tab("b1", tabs, "codex")], { worktreeName: "tab-strip", branch: "raccoon/438-browser-style-tab-strip", modified: at(1) }),
      session("s-other", "Another workspace", "/repos/p0", [{ ...tab("other1", 0, "claude"), title: "A tab of another workspace" }]),
    ],
    list_workspaces: [
      { path: "/repos/p0", name: "main", branch: "main", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 },
      { path: WORKTREE, name: "tab-strip", branch: "raccoon/438-browser-style-tab-strip", head: "def", isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 },
    ],
    // The session reviews its issue's pull request: the chip that says so is one more thing beside the tabs.
    issue_pipelines_list: [
      {
        id: "pipeline",
        projectPath: "/repos/p0",
        issue: { provider: "github", id: "438", identifier: "#438", title: "Browser-style tab strip in the title bar", url: "https://example.test/438" },
        branch: "raccoon/438-browser-style-tab-strip",
        author: { sessionId: "s-author", tabId: "t" },
        reviewer: { sessionId: "s-a", tabId: "a1" },
        autoMerge: false,
        stopped: false,
        stage: "address",
        state: "working",
        note: "The author is addressing two findings.",
        pr: { number: 453, url: "https://example.test/pull/453", base: "main" },
        round: 1,
        maxRounds: 3,
        securityAreas: [],
        events: [],
        created: at(0),
        modified: at(0),
      },
    ],
    load_tab_events: [],
    tab_pane: null,
    pty_shells: [],
    pty_detach_all: null,
    browser_pages: [],
    set_active_tab: null,
    work_status: { isRepo: true, dirty: false, branch: "raccoon/438-browser-style-tab-strip", defaultBranch: "main", head: "def" },
  });
  window.__LAYOUTS__ = [];
  const save = answers.set_tab_layout;
  answers.set_tab_layout = (args) => {
    window.__LAYOUTS__.push(args);
    return save(args);
  };
};

const server = await serve();
const browser = await launch();
let failed = 0;
let shot = 0;

const painted = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations().filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime)).map((a) => a.finished.catch(() => null))));

async function app(fixture, viewport, colorScheme) {
  const page = await browser.newPage({ viewport, ...(colorScheme ? { colorScheme } : {}) });
  await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 1 };\n${stub}\n(${setup})(${JSON.stringify(fixture)});`);
  await page.goto(server.url);
  // The two sessions share a branch, whose row in the sidebar unfolds to list them. The one opened is the first, whose
  // issue, automation and pipeline chips the header shows; found by its id, since a session of one chat is named by that
  // chat. The branch may be unfolded already: a click would fold it.
  const list = (await sidebar(page)).locator('[data-testid="conversation-list"]');
  const groupBtn = list.getByRole("button", { name: /^raccoon\/438-browser-style-tab-strip/ }).first();
  const session = list.locator('[data-row-sessions~="s-a"] button[data-row-trigger]').first();
  await groupBtn.waitFor({ state: "visible" });
  if (!(await session.waitFor({ timeout: 2_000 }).then(() => true, () => false))) await groupBtn.click();
  await session.click();
  await page.locator('main [role="tabpanel"][aria-hidden="false"]').first().waitFor();
  await painted(page);
  return page;
}

async function snap(page, name) {
  if (!shots) return;
  await page.screenshot({ path: join(shots, `${String(++shot).padStart(2, "0")}-${name}.png`) });
}

/** Everything the checks read, measured in the page. */
const measure = (page) =>
  page.evaluate(() => {
    const rect = (element) => {
      const box = element?.getBoundingClientRect();
      return box ? { left: Math.round(box.left), right: Math.round(box.right), top: Math.round(box.top), bottom: Math.round(box.bottom), width: Math.round(box.width) } : null;
    };
    const visible = (element) => !!element && element.getClientRects().length > 0 && element.getBoundingClientRect().width > 0;
    const header = document.querySelector("main header");
    const actions = header.lastElementChild;
    // What Tauri's own script decides for a press at a point of the title bar.
    const clickable = (el) => ["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY"].includes(el.tagName) || (el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1") || ["button", "link", "menuitem", "tab", "checkbox", "radio", "switch", "option"].includes(el.getAttribute("role"));
    const drags = (element) => {
      for (let el = element; el; el = el.parentElement) {
        const attr = el.getAttribute("data-tauri-drag-region");
        if (clickable(el) && attr === null) return false;
        if (attr === null) continue;
        if (attr === "false") return false;
        if (attr === "deep") return true;
        return el === element;
      }
      return false;
    };
    // The title bar's empty stretch, just before its actions: where the window is dragged from.
    const headerBox = header.getBoundingClientRect();
    const actionsBox = actions.getBoundingClientRect();
    const emptyAt = document.elementFromPoint(actionsBox.left - 12, (headerBox.top + headerBox.bottom) / 2);
    return {
      window: innerWidth,
      sidebarVisible: visible(document.querySelector('[data-testid="sidebar-rail"]')),
      header: rect(header),
      headerOverflows: header.scrollWidth > header.clientWidth + 1,
      first: rect(header.firstElementChild),
      breadcrumbParts: [...header.querySelector('[data-testid="session-breadcrumb"]').children].filter(visible).map(rect),
      content: Math.round(header.clientWidth - parseFloat(getComputedStyle(header).paddingLeft) - parseFloat(getComputedStyle(header).paddingRight)),
      share: header.querySelector('[aria-label="Share…"]')?.textContent.trim() && visible(header.querySelector('[aria-label="Share…"] span')),
      actions: rect(actions),
      actionButtons: [...actions.querySelectorAll("button")].filter(visible).map((button) => {
        const box = button.getBoundingClientRect();
        return { name: button.getAttribute("aria-label"), ...rect(button), visible: visible(button), reachable: button.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2)) };
      }),
      headerDrags: emptyAt ? drags(emptyAt) : null,
      // #584: the title bar names the workspace again, by its branch or the conversation's title.
      named: ['[data-testid="session-branch"]', '[data-testid="session-title"]', '[data-testid="session-project"]'].some((selector) => visible(header.querySelector(selector))),
      title: (() => {
        const title = header.querySelector('[data-testid="session-title"]');
        return title && { ...rect(title), needs: title.scrollWidth, text: title.textContent };
      })(),
      paddingRight: Math.round(parseFloat(getComputedStyle(header).paddingRight)),
      issue: visible([...header.querySelectorAll("button")].find((button) => button.textContent.trim() === "#438")),
      automation: visible(header.querySelector('[data-testid="session-automation"]')),
      chatMenu: rect(header.querySelector('[data-testid="session-chat-tab-menu-trigger"]')),
      pipeline: (() => {
        const chip = header.querySelector('[data-testid="session-pipeline"]');
        if (!visible(chip)) return null;
        const box = chip.getBoundingClientRect();
        const center = (part) => (part.top + part.bottom) / 2;
        const shown = (part) => !!part && part.width > 0 && part.top < box.bottom - 1 && part.right <= box.right + 1;
        const centered = (part) => !!part && part.top >= box.top - 1 && part.bottom <= box.bottom + 1 && Math.abs(center(part) - center(box)) <= 1.5;
        // The chip is "Reviewer ·", then the pipeline's dot and its words (`PipelineStatus`).
        const dotNode = chip.querySelector("span.rounded-full, svg, [role='img']");
        const dot = dotNode?.getBoundingClientRect() ?? null;
        const label = dotNode?.nextElementSibling?.getBoundingClientRect() ?? null;
        // Its words are a label that is in view (whole, or cut with an ellipsis) or out of it; `slack` is what is left empty at the chip's end.
        return {
          ...rect(chip),
          height: Math.round(box.height),
          text: chip.textContent.replace(/\s*·\s*/, " · ").trim(),
          dot: shown(dot),
          dotCentered: centered(dot),
          label: shown(label) ? Math.round(label.width) : 0,
          labelCentered: !shown(label) || centered(label),
          slack: Math.round(box.right - (shown(label) ? label.right : (dot?.right ?? box.left))),
        };
      })(),
    };
  });

/** The title bar is in one piece: nothing over the window controls, nothing off the edge. */
function fits(layout, { sidebarHidden = false } = {}) {
  const sessionActions = layout.actionButtons.find((button) => button.name === "Session actions");
  // With the side panel open its toggle is in the panel's own header, and the terminal's ends this one. A title bar at or
  // under 350 px leaves that to ⋮ → View, which then is all there is.
  const narrowest = layout.header.width <= 350;
  const last = layout.actionButtons.find((button) => /^(Show|Hide) panel$/.test(button.name)) ?? layout.actionButtons.find((button) => /^(Show|Hide) terminal drawer$/.test(button.name)) ?? (narrowest ? sessionActions : undefined);
  return {
    "the header does not overflow the window": !layout.headerOverflows && layout.actions.right <= layout.window + SLACK,
    "every action is inside the header": layout.actionButtons.length >= (narrowest ? 1 : 2) && layout.actionButtons.every((button) => button.left >= layout.header.left - SLACK && button.right <= layout.header.right + SLACK),
    ...(sidebarHidden ? {
      "the hidden sidebar has released its layout space": !layout.sidebarVisible,
      "the window controls' inset is left clear": layout.first.left >= 78 - SLACK,
    } : {}),
    // The chips give way to their icons, and a title bar at or under 430 px leaves them out (HEADER_TIGHT), as it does the cloud header's chips.
    ...(layout.header.width > 430
      ? {
          "the issue and automation chips are still there": layout.issue && layout.automation,
          "the pipeline chip is still there, with the dot that says where it stands": !!layout.pipeline && layout.pipeline.dot,
          "the pipeline chip's mark and label sit vertically centered inside the chip": !!layout.pipeline && layout.pipeline.dotCentered && layout.pipeline.labelCentered,
          ...(layout.chatMenu ? { "the pipeline chip matches the chat switcher's height and vertical center": !!layout.pipeline && Math.abs(layout.pipeline.height - (layout.chatMenu.bottom - layout.chatMenu.top)) <= SLACK && Math.abs((layout.pipeline.top + layout.pipeline.bottom) / 2 - (layout.chatMenu.top + layout.chatMenu.bottom) / 2) <= SLACK } : {}),
          "it is that dot alone, or the dot and its words up to the chip's edge": !!layout.pipeline && (layout.pipeline.label ? layout.pipeline.slack <= 7 : layout.pipeline.width <= 38),
        }
      : { "a title bar at or under 430 px leaves the issue, automation and pipeline chips out": !layout.issue && !layout.automation && !layout.pipeline }),
    // The crumb gives way to the chips and the actions when the title bar is tight.
    ...(layout.content >= 600 ? { "with room, the title bar names the workspace, by its branch or the conversation's title": layout.named } : {}),
    // One of the others is not enough: the title says which session this is.
    "the session's title is whole, or at least 50 px of it is left": !!layout.title && layout.title.width >= Math.min(TITLE_MIN, layout.title.needs) - SLACK && layout.title.left >= layout.header.left - SLACK && layout.title.right <= layout.actions.left + SLACK,
    "calm header actions sit at the right edge": !!sessionActions && !!last && last.right >= layout.header.right - layout.paddingRight - SLACK && last === layout.actionButtons.at(-1) && sessionActions.visible && sessionActions.reachable && last.visible && last.reachable,
    "the actions do not overlap each other": layout.actionButtons.every((button, index, buttons) => index === 0 || button.left >= buttons[index - 1].right - SLACK),
    ...(sidebarHidden ? { "the header actions leave the window controls' inset clear": !!sessionActions && sessionActions.left >= 78 - SLACK } : {}),
  };
}

// ---- a roomy window, and the shortcuts between three chats
{
  const page = await app({ tabs: 3 }, { width: 1360, height: 800 });
  const layout = await measure(page);
  await snap(page, "roomy");
  failed += report(
    "a roomy window",
    {
      ...fits(layout),
      "the pipeline chip says the session's part and where the pipeline stands": layout.pipeline?.text === "Reviewer · Addressing findings" && layout.pipeline.label > 0,
      "the empty title bar drags the window": layout.headerDrags === true,
      "no row of tabs is drawn, whatever the saved preference says": (await page.locator('[data-testid="workspace-tab-strip"]').count()) === 0,
    },
    layout,
  );

  const front = () => page.evaluate(() => document.querySelector('main [role="tabpanel"][aria-hidden="false"]')?.id.replace("session-agent-panel-", "") ?? null);
  const press = async (keys) => { await page.keyboard.press(keys); await page.waitForTimeout(250); return front(); };
  const said = {
    first: await front(),
    second: await press("Meta+Shift+2"),
    last: await press("Meta+Shift+9"),
    none: await press("Meta+Shift+7"),
    previous: await press("Meta+Shift+BracketLeft"),
    next: await press("Meta+Shift+BracketRight"),
  };
  failed += report(
    "the keyboard",
    {
      "the session opens on its first chat": said.first === "a1",
      "⇧⌘2 shows the second chat": said.second === "a2",
      "⇧⌘9 shows the last chat of the session, not another session's": said.last === "a3",
      "a position with no chat does nothing": said.none === "a3",
      "⇧⌘[ and ⇧⌘] go to the chat before and after": said.previous === "a2" && said.next === "a3",
    },
    said,
  );
  await page.close();
}

// ---- the header as the window narrows, with the sidebar open and hidden, and the side panel open
const narrowGroups = [
  {
    tabs: 6,
    prefs: { panelOpen: true },
    views: [
      ["1360 wide", { width: 1360, height: 800 }, false],
      ["1100 wide with the side panel", { width: 1100, height: 760 }, true],
      ["960 wide with the side panel", { width: 960, height: 700 }, true],
    ],
  },
  {
    tabs: 1,
    prefs: { panelOpen: true },
    views: [["960 wide with the side panel, one tab", { width: 960, height: 700 }, true]],
  },
  {
    tabs: 8,
    prefs: {},
    views: [["760 wide, no side panel", { width: 760, height: 600 }, false]],
  },
];
for (const group of narrowGroups) {
  const page = await app({ tabs: group.tabs, prefs: group.prefs }, group.views[0][1]);
  for (const [name, viewport, wantPanel] of group.views) {
    await page.setViewportSize(viewport);
    const hasPanel = (await page.locator("main aside").count()) > 0;
    if (hasPanel !== wantPanel) {
      await page.getByRole("button", { name: /^(Show|Hide) panel$/ }).click();
      if (wantPanel) await page.locator('main [data-testid="panel-presence"][data-side="right"][data-state="open"]').waitFor();
      else await page.locator('main [data-testid="panel-presence"][data-side="right"]').waitFor({ state: "detached" });
    }
    if ((await page.locator('[data-testid="sidebar-rail"]').count()) === 0) {
      await page.locator('main header [aria-label="Show sidebar"]').click();
      await page.locator('[data-testid="panel-presence"][data-side="left"][data-state="open"]').waitFor();
    }
    await painted(page);
    for (const sidebarHidden of [false, true]) {
      if (sidebarHidden) {
        await page.getByRole("button", { name: /^(Hide|Toggle) sidebar/ }).first().click();
        await page.locator('main header [aria-label="Show sidebar"]').waitFor();
        // The toggle changes before the closing animation releases the sidebar's
        // width. Measure the hidden layout only once that space is actually gone.
        await page.locator('[data-testid="panel-presence"][data-side="left"]').waitFor({ state: "detached" });
      }
      const layout = await measure(page);
      await snap(page, `${name.replaceAll(" ", "-").replaceAll(",", "")}${sidebarHidden ? "-no-sidebar" : ""}`);
      failed += report(
        `${name}${sidebarHidden ? ", sidebar hidden" : ""}`,
        {
          ...fits(layout, { sidebarHidden }),
          "the crumb and its chips are inside the title bar, before the actions, not under each other": layout.breadcrumbParts.every((part, index, parts) => part.right <= layout.actions.left + SLACK && (index === 0 || part.left >= parts[index - 1].right - SLACK)),
        },
        layout,
      );
    }
  }
  await page.close();
}

// The floating window has no Share or workspace menu, but keeps the same
// continuation button before its tab actions and window controls (#590).
{
  const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true, floating: true }, { width: 460, height: 700 });
  const button = page.getByRole("button", { name: "Hand off context…" });
  await button.waitFor();
  for (const width of [460, 360]) {
    await page.setViewportSize({ width, height: 700 });
    await painted(page);
    const layout = await button.evaluate((button) => {
      const header = button.closest("header");
      const actions = [...header.lastElementChild.querySelectorAll("button")];
      const boxes = actions.map((action) => action.getBoundingClientRect());
      const box = button.getBoundingClientRect();
      return {
        first: actions[0] === button,
        share: !!header.querySelector('[aria-label="Share…"]'),
        visible: box.width >= 28 && box.left >= 78 && box.right <= innerWidth,
        reachable: button.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2)),
        fits: header.scrollWidth <= header.clientWidth + 1 && boxes.every((box, index) => box.right <= innerWidth && (index === 0 || box.left >= boxes[index - 1].right)),
      };
    });
    failed += report(`floating window at ${width}px`, {
      "Continue in a new session is first, without Share": layout.first && !layout.share,
      "the button is visible, reachable, and clear of the window controls": layout.visible && layout.reachable,
      "the actions fit without overlapping": layout.fits,
    }, layout);
    await snap(page, `floating-${width}`);
  }
  await page.close();
}

await browser.close();
server.close();
if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("title bar and chat shortcuts: all checks passed");
