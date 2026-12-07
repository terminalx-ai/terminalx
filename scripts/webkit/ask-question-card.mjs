// WebKit regression & parity check for the redesigned calm multi-step QuestionCard
// (Dark & Light): 1/4 stepper, Continue -> Answer progression, Multi-select pill &
// multi-toggle, 0px hover/selection layout shift, inline numbered Other row,
// collapse/expand toggle, zero horizontal overflow, and keyboard 1/->/Enter flow.
//
// Pass `--capture-after` to also write Dark & Light AFTER proof screenshots to
// `pr-proof/after/ask-question-card-{dark,light}.png`.

import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, open, report, serve, sidebar } from "./harness.mjs";

const FIXED_NOW = "2026-12-05T10:00:00.000Z";
const captureAfter = process.argv.includes("--capture-after");
const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const afterDir = join(repoRoot, "pr-proof", "after");

function setupAskFixture(mode) {
  if (!window.__PW_STUB__) return;
  const { answers } = window.__PW_STUB__;
  try {
    localStorage.setItem("raccoon.mode", mode);
    localStorage.removeItem("raccoon.theme");
    localStorage.setItem(
      "raccoon.prefs",
      JSON.stringify({
        sidebarOpen: true,
        sidebarWidth: 268,
        sidebarLayout: "simple",
        panelOpen: false,
        panelWidth: 420,
        lastAgent: "claude",
        branchSessions: "sidebar",
        tabStrip: true,
        animations: false,
      }),
    );
  } catch {
    return;
  }

  const now = Date.now();
  const at = (minsAgo) => new Date(now - minsAgo * 60_000).toISOString();

  answers.list_harnesses = [{ id: "claude", name: "Claude Code", available: true }];
  answers.list_models = [
    {
      id: "claude-opus-5-5",
      label: "Opus 5.5",
      harness: "claude",
      efforts: ["low", "medium", "high"],
      defaultEffort: "high",
      acceptsImages: true,
      isDefault: true,
      upgrade: null,
      description: null,
    },
  ];
  answers.list_projects = {
    projects: [{ path: "/repos/terminalx", name: "terminalx", kind: "git" }],
    lastSelected: "/repos/terminalx",
  };

  const session = {
    id: "ask-s1",
    title: "TerminalX UI/UX Parity",
    projectPath: "/repos/terminalx",
    cwd: "/repos/terminalx/.raccoon/worktrees/ask-s1",
    worktreeName: "ask-s1",
    branch: "ui/antimatter-parity-pass2-hardening",
    worktreeRemoved: false,
    created: at(30),
    modified: at(1),
    lastMessageAt: at(1),
    hasMessages: true,
    archived: false,
    pinned: false,
    manualStatus: "in_progress",
    activeTab: "ask-tab-1",
    tabs: [
      {
        id: "ask-tab-1",
        title: "TerminalX UI/UX Parity",
        titlePinned: true,
        harness: "claude",
        model: "claude-opus-5-5",
        permissionMode: "default",
        status: "waiting",
        created: at(30),
        modified: at(1),
      },
    ],
  };
  const otherSessions = [
    {
      ...session,
      id: "ask-s2",
      cwd: "/repos/terminalx/.raccoon/worktrees/ask-s2",
      worktreeName: "ask-s2",
      branch: "ui/middle-chat",
      title: "Upgrade TerminalX Middle Chat Section",
      activeTab: "ask-tab-2",
      tabs: [{ ...session.tabs[0], id: "ask-tab-2", title: "Upgrade TerminalX Middle Chat Section", status: "idle" }],
    },
    {
      ...session,
      id: "ask-s3",
      cwd: "/repos/terminalx/.raccoon/worktrees/ask-s3",
      worktreeName: "ask-s3",
      branch: "ui/parity-impl",
      title: "TerminalX UI Parity Implementation",
      activeTab: "ask-tab-3",
      tabs: [{ ...session.tabs[0], id: "ask-tab-3", title: "TerminalX UI Parity Implementation", status: "idle" }],
    },
  ];

  answers.list_sessions = [session, ...otherSessions];
  answers.list_workspaces = [
    { path: session.cwd, name: "ask-s1", branch: session.branch, head: "41f0b7d" + "a".repeat(33), isMain: false, managed: true, uncommitted: 2, additions: 14, deletions: 3, unpushed: 0, ahead: 0, behind: 0 },
    { path: otherSessions[0].cwd, name: "ask-s2", branch: otherSessions[0].branch, head: "41f0b7d" + "a".repeat(33), isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 },
    { path: otherSessions[1].cwd, name: "ask-s3", branch: otherSessions[1].branch, head: "41f0b7d" + "a".repeat(33), isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 },
  ];
  answers.session_summaries = [];
  answers.chats_dir = "/Chats";
  answers.local_sections = { revision: 1, sections: [] };
  answers.set_active_tab = null;
  answers.tab_pane = null;
  answers.pane_agents = [];
  answers.ensure_tab_started = null;
  answers.pty_shells = [];
  answers.pty_detach_all = null;
  answers.browser_pages = [];
  answers.answer_questions = (args) => {
    window.__PW_LAST_ANSWERS__ = args;
    return null;
  };
  answers.interrupt_tab = () => {
    window.__PW_CANCELLED__ = (window.__PW_CANCELLED__ || 0) + 1;
    return null;
  };

  const ev = (seq, payload, mins) => ({
    id: `ask-e${seq}`,
    sessionId: "ask-s1",
    tabId: "ask-tab-1",
    harness: "claude",
    seq,
    ts: at(mins),
    payload,
  });

  const questions = [
    {
      header: "Tracks",
      question: "Which tracks do you want to tackle next (in a fresh worktree off merged main)?",
      multiSelect: true,
      freeText: true,
      options: [
        {
          label: "(Recommended) Track A: Full Test & CI Hardening",
          description: "Fix 3 failing WebKit scripts, register new suites in CI, add right-panel-parity + 4-palette + Windows controls coverage",
        },
        {
          label: "Track B: Remaining Left Sidebar & Global Shell fixes",
          description: "4-palette/glass scrims, Settings focus-trap & narrow layout, StatusBar conflict, Windows ProjectFilterMenu",
        },
        {
          label: "Track C: Remaining Right Panel & Workbench Panes parity",
          description: "SplitPaneTree tabs, Side Question, CombinedDiffView chrome, Cloud hub/panels, SwarmBoardView polish",
        },
        {
          label: "Track D: Remaining Local, Org & Cloud Automations parity",
          description: "Onyx CloudSchedulesDialog, Org local-row actions, Advanced fields, live timers, narrow actions",
        },
        {
          label: "Track E: Next unaudited Desktop UI surfaces",
          description: "Chat Timeline, Rich Composer, Home, Settings, Command Palette, Bots/Issues",
        },
      ],
    },
    {
      header: "Verification",
      question: "How should we verify visual parity before merging?",
      multiSelect: false,
      freeText: true,
      options: [
        { label: "Automated WebKit screenshots + metric assertions", description: "Capture Dark & Light BEFORE/AFTER proofs with zero hover shift" },
        { label: "Unit tests only" },
      ],
    },
    {
      header: "Themes",
      question: "Which target themes should be audited?",
      multiSelect: true,
      freeText: false,
      options: [
        { label: "Onyx Dark (Den)" },
        { label: "Onyx Light (Den)" },
        { label: "Slate & Ember palettes" },
      ],
    },
    {
      header: "Token",
      question: "Enter an optional preview API token",
      multiSelect: false,
      freeText: true,
      secret: true,
      options: [{ label: "Use local environment token" }],
    },
  ];

  answers.load_tab_events = () => [
    ev(1, { type: "user_message", text: "Plan Pass 2 UI/UX hardening across TerminalX.", queued: false }, 5),
    ev(2, { type: "turn_started" }, 5),
    ev(3, { type: "assistant_text", text: "Before starting Pass 2 in a fresh worktree, please confirm which tracks and verification options you want." }, 4),
    ev(4, { type: "questions_asked", requestId: "req-ask-1", toolUseId: "tu-ask-1", questions }, 3),
  ];
}

async function settle(page, ms = 150) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  if (ms > 0) await page.waitForTimeout(ms);
}

async function measureRow(page, index) {
  return page.evaluate((idx) => {
    const el = document.querySelector(`[data-question-option="${idx}"]`);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  }, index);
}

const server = await serve();
const browser = await launch();
let failed = 0;

if (captureAfter) {
  await mkdir(afterDir, { recursive: true });
}

try {
  for (const mode of ["dark", "light"]) {
    const pageErrors = [];
    const page = await open(
      browser,
      server.url,
      { cloud: false, localProjects: 1 },
      { width: 1280, height: 820 },
      { colorScheme: mode, now: FIXED_NOW, extra: `(${setupAskFixture.toString()})(${JSON.stringify(mode)});` },
    );
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await sidebar(page);
    await page.locator('[data-testid="conversation-list"]').getByText("TerminalX UI/UX Parity").first().click();

    const card = page.locator("[data-ask-card]").first();
    await card.waitFor({ timeout: 10000 });
    await card.scrollIntoViewIfNeeded();
    await page.mouse.move(1240, 780);
    await settle(page, 250);

    if (captureAfter) {
      const shotPath = join(afterDir, `ask-question-card-${mode}.png`);
      await page.screenshot({ path: shotPath });
      console.log(`saved ${shotPath}`);
    }

    // 1. Geometry, overflow, initial stepper + Multi-select badge + inline Other row (6)
    const initial = await page.evaluate(() => {
      const c = document.querySelector("[data-ask-card]");
      const stepper = document.querySelector('[data-testid="question-stepper"]');
      const multi = document.querySelector('[data-testid="question-multi-select"]');
      const otherNum = document.querySelector('[data-testid="question-other-number"]');
      const primary = document.querySelector('[data-testid="question-primary-action"]');
      const prev = document.querySelector('[data-testid="question-prev"]');
      return {
        cardOverflowX: c ? c.scrollWidth > c.clientWidth + 1 : true,
        docOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        cardHeight: c ? Math.round(c.getBoundingClientRect().height) : 0,
        stepperText: stepper?.textContent?.trim() ?? null,
        prevDisabled: prev instanceof HTMLButtonElement ? prev.disabled : false,
        multiText: multi?.textContent?.trim() ?? null,
        otherNumText: otherNum?.textContent?.trim() ?? null,
        primaryText: primary?.textContent?.trim() ?? null,
      };
    });

    // 2. Measure 0px hover shift and 0px selection shift on option row 0
    const beforeHover = await measureRow(page, 0);
    await page.locator('[data-question-option="0"]').hover();
    await settle(page, 120);
    const duringHover = await measureRow(page, 0);
    await page.locator('[data-question-option="0"]').click();
    await settle(page, 120);
    const afterSelect = await measureRow(page, 0);

    const maxDelta = (a, b) =>
      a && b
        ? Math.max(
            Math.abs(a.x - b.x),
            Math.abs(a.y - b.y),
            Math.abs(a.width - b.width),
            Math.abs(a.height - b.height),
          )
        : 999;
    const hoverShiftPx = maxDelta(beforeHover, duringHover);
    const selectShiftPx = maxDelta(beforeHover, afterSelect);

    // 3. Multi-select second choice via keyboard '2' + type into inline Other row
    await page.keyboard.press("2");
    await settle(page, 80);
    const multiPressed = await page.evaluate(() => {
      const b0 = document.querySelector('[data-question-option="0"] button[data-choice]');
      const b1 = document.querySelector('[data-question-option="1"] button[data-choice]');
      return {
        opt0: b0?.getAttribute("aria-pressed"),
        opt1: b1?.getAttribute("aria-pressed"),
      };
    });

    // Focus Other row via '6' (N+1) and type custom note
    await page.keyboard.press("6");
    await page.keyboard.type("Also verify glass contrast");
    await settle(page, 80);
    const otherTyped = await page.locator('[data-question-other] input').inputValue();

    // 4. Collapse & Expand toggle
    const expandedHeight = await card.evaluate((el) => Math.round(el.getBoundingClientRect().height));
    await page.getByTestId("question-collapse").click();
    await settle(page, 120);
    const collapsedState = await page.evaluate(() => {
      const c = document.querySelector("[data-ask-card]");
      const btn = document.querySelector('[data-testid="question-collapse"]');
      const body = document.querySelector('[data-testid="question-body"]');
      return {
        ariaExpanded: btn?.getAttribute("aria-expanded"),
        bodyPresent: !!body,
        height: c ? Math.round(c.getBoundingClientRect().height) : 0,
      };
    });
    await page.getByTestId("question-collapse").click();
    await settle(page, 120);
    const reexpandedBody = await page.locator('[data-testid="question-body"]').isVisible();

    // 5. Continue -> 2/4 -> ArrowRight -> 3/4 -> Enter -> 4/4 -> Enter (Answer!)
    await page.getByTestId("question-primary-action").click();
    await settle(page, 100);
    const step2 = await page.getByTestId("question-stepper").textContent();

    // Keyboard '1' picks option 1 on Q2, then ArrowRight moves to Q3
    await page.keyboard.press("1");
    await page.keyboard.press("ArrowRight");
    await settle(page, 100);
    const step3 = await page.getByTestId("question-stepper").textContent();

    // Keyboard '1' and '2' pick multi-select choices on Q3, then Enter advances to Q4 (4/4)
    await page.keyboard.press("1");
    await page.keyboard.press("2");
    await page.keyboard.press("Enter");
    await settle(page, 100);
    const step4 = await page.evaluate(() => ({
      stepper: document.querySelector('[data-testid="question-stepper"]')?.textContent?.trim() ?? null,
      primary: document.querySelector('[data-testid="question-primary-action"]')?.textContent?.trim() ?? null,
      nextDisabled: document.querySelector('[data-testid="question-next"]')?.disabled ?? false,
      secretType: document.querySelector('[data-question-other] input')?.getAttribute("type") ?? null,
    }));

    // Pick option 1 on Q4 and press Enter to submit Answer
    await page.keyboard.press("1");
    await page.keyboard.press("Enter");
    await settle(page, 150);

    const submitted = await page.evaluate(() => window.__PW_LAST_ANSWERS__ ?? null);
    const answersMap = submitted?.answers ?? {};

    failed += report(
      `ask-question-card (${mode})`,
      {
        "no page errors": pageErrors.length === 0,
        "no horizontal overflow": !initial.cardOverflowX && !initial.docOverflowX,
        "starts at 1/4 with prev disabled": initial.stepperText === "1/4" && initial.prevDisabled === true,
        "shows Multi-select pill on Q1": initial.multiText === "Multi-select",
        "inline Other row numbered 6": initial.otherNumText === "6",
        "shows Continue on Q1": /^Continue/.test(initial.primaryText ?? ""),
        "0px hover shift on option row": hoverShiftPx <= 0.5,
        "0px selection shift on option row": selectShiftPx <= 0.5,
        "multi-select toggles multiple options": multiPressed.opt0 === "true" && multiPressed.opt1 === "true",
        "key 6 focuses inline Other input": otherTyped === "Also verify glass contrast",
        "collapse shrinks card and hides body":
          collapsedState.ariaExpanded === "false" &&
          !collapsedState.bodyPresent &&
          collapsedState.height < expandedHeight * 0.4,
        "expand restores body": reexpandedBody,
        "Continue advances 1/4 -> 2/4": step2?.trim() === "2/4",
        "ArrowRight advances 2/4 -> 3/4": step3?.trim() === "3/4",
        "Enter advances 3/4 -> 4/4 showing Answer & masked secret":
          step4.stepper === "4/4" &&
          /^Answer/.test(step4.primary ?? "") &&
          step4.nextDisabled === true &&
          step4.secretType === "password",
        "Enter on 4/4 submits exact questionAnswers wire payload":
          submitted?.requestId === "req-ask-1" &&
          answersMap["Which tracks do you want to tackle next (in a fresh worktree off merged main)?"] ===
            "Also verify glass contrast" &&
          answersMap["How should we verify visual parity before merging?"] === "Automated WebKit screenshots + metric assertions" &&
          answersMap["Which target themes should be audited?"] === "Onyx Dark (Den), Onyx Light (Den)" &&
          answersMap["Enter an optional preview API token"] === "Use local environment token",
      },
      { pageErrors, initial, hoverShiftPx, selectShiftPx, multiPressed, otherTyped, collapsedState, expandedHeight, step2, step3, step4, submitted },
    );

    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

process.exit(failed ? 1 : 0);
