// WebKit parity & regression check for the TerminalX Chat Timeline,
// TurnChanges Summary Bar, Running Background Tasks & Watchers, Pinned Running Steps Box,
// Secret Request Card, Rich Composer, Model Picker, Chat Find, and Voice Mode Bar
// across Dark & Light themes and narrow viewports.

import { launch, open, report, serve, sidebar } from "./harness.mjs";

const FIXED_NOW = "2026-12-08T10:00:00.000Z";

function setupChatParityFixture(opts) {
  if (!window.__PW_STUB__) return;
  const { answers } = window.__PW_STUB__;
  try {
    localStorage.setItem("raccoon.mode", opts.mode);
    localStorage.removeItem("raccoon.theme");
    localStorage.setItem(
      "raccoon.prefs",
      JSON.stringify({
        sidebarOpen: opts.sidebarOpen ?? true,
        sidebarWidth: 268,
        sidebarLayout: "simple",
        panelOpen: false,
        panelWidth: 420,
        lastAgent: "claude",
        branchSessions: "sidebar",
        tabStrip: true,
        animations: false,
        foldToolCalls: true,
        richComposer: true,
        aiEditor: true,
        screenReaderMode: Boolean(opts.screenReaderMode),
        contextQuotaIndicator: "inline",
      }),
    );
  } catch {
    return;
  }

  const now = Date.now();
  const at = (minsAgo) => new Date(now - minsAgo * 60_000).toISOString();

  answers.list_harnesses = [
    { id: "claude", name: "Claude Code", available: true },
    { id: "codex", name: "Codex", available: true },
  ];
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
    {
      id: "claude-sonnet-5-5",
      label: "Sonnet 5.5",
      harness: "claude",
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      acceptsImages: true,
      isDefault: false,
      upgrade: null,
      description: null,
    },
  ];
  answers.list_projects = {
    projects: [{ path: "/repos/terminalx", name: "terminalx", kind: "git" }],
    lastSelected: "/repos/terminalx",
  };

  const session = {
    id: "chat-p3",
    title: "Polish chat composer and pinned running steps box",
    projectPath: "/repos/terminalx",
    cwd: "/repos/terminalx/.raccoon/worktrees/chat-p3",
    worktreeName: "chat-p3",
    branch: "ui/chat-timeline-polish",
    worktreeRemoved: false,
    created: at(30),
    modified: at(1),
    lastMessageAt: at(1),
    hasMessages: true,
    archived: false,
    pinned: false,
    manualStatus: "in_progress",
    activeTab: "chat-p3-tab",
    tabs: [
      {
        id: "chat-p3-tab",
        title: "Polish chat composer and pinned running steps box",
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

  answers.list_sessions = [session];
  answers.list_workspaces = [
    {
      path: session.cwd,
      name: "chat-p3",
      branch: session.branch,
      head: "bb068f9b3" + "a".repeat(31),
      isMain: false,
      managed: true,
      uncommitted: 2,
      additions: 48,
      deletions: 12,
      unpushed: 0,
      ahead: 0,
      behind: 0,
    },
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
  answers.search_files = () => [
    { path: "src/components/chat/Composer.tsx", relative: "src/components/chat/Composer.tsx" },
    { path: "src/components/chat/RunningStepsBox.tsx", relative: "src/components/chat/RunningStepsBox.tsx" },
  ];
  answers.voice_model_status = () => ({
    vadReady: true,
    sttReady: true,
    activeVadModelId: "silero-vad",
    activeSttModelId: "whisper-tiny",
  });
  answers.answer_permission = () => null;
  answers.turn_checkpoint = () => null;

  const ev = (seq, payload, mins) => ({
    id: `p3-e${seq}`,
    sessionId: "chat-p3",
    tabId: "chat-p3-tab",
    harness: "claude",
    seq,
    ts: at(mins),
    payload,
  });

  const events = [
    // Completed Turn 1 with TurnChanges summary bar (2 edited files)
    ev(1, { type: "user_message", text: "Update the per-turn file summary bar and background task stacking.", queued: false }, 12),
    ev(2, { type: "turn_started" }, 12),
    ev(3, {
      type: "tool_call_started",
      callId: "tc-edit-1",
      name: "Edit",
      toolType: "file_edit",
      input: {
        file_path: `${session.cwd}/src/components/chat/TurnChanges.tsx`,
        old_string: 'className="rounded-lg border border-hairline"',
        new_string: 'className="rounded-xl border border-border-subtle bg-surface-subtle/40"',
      },
    }, 11),
    ev(4, { type: "tool_call_completed", callId: "tc-edit-1", result: { content: "Edited TurnChanges.tsx", isError: false } }, 11),
    ev(5, {
      type: "tool_call_started",
      callId: "tc-edit-2",
      name: "Edit",
      toolType: "file_edit",
      input: {
        file_path: `${session.cwd}/src/components/chat/Chat.tsx`,
        old_string: 'className="-mt-4 mb-4"',
        new_string: 'className="relative z-10 mb-4"',
      },
    }, 11),
    ev(6, { type: "tool_call_completed", callId: "tc-edit-2", result: { content: "Edited Chat.tsx", isError: false } }, 11),
    ev(7, {
      type: "assistant_text",
      text: "Updated `TurnChanges.tsx` and `Chat.tsx` so per-turn file summaries and background tasks stay non-overlapping across Dark and Light themes.",
    }, 10),
    ev(8, { type: "turn_completed", status: "ok", authFailed: false, durationMs: 42000 }, 10),
    // Active Turn 2 with RunningStepsBox, tool fold, background tasks/watchers, and optional SecretRequestCard
    ev(9, { type: "user_message", text: "Audit the chat timeline, pinned running steps box, secret request card, and rich composer at narrow widths.", queued: false }, 6),
    ev(10, { type: "turn_started" }, 6),
    ev(11, {
      type: "tool_call_started",
      callId: "tc-steps",
      name: "update_steps",
      toolType: "plan",
      input: {
        steps: [
          { title: "Audit TurnBlock spacing and code fences", status: "done" },
          { title: "Verify pinned running step checklist contrast across themes", status: "in_progress" },
          { title: "Check rich composer wrapping at 420px and 680px", status: "pending" },
        ],
      },
    }, 5),
    ev(12, { type: "tool_call_completed", callId: "tc-steps", result: { content: "OK", isError: false } }, 5),
    ev(13, {
      type: "tool_call_started",
      callId: "tc-read",
      name: "Read",
      toolType: "read",
      input: { file_path: "src/components/chat/RunningStepsBox.tsx" },
    }, 4),
    ev(14, { type: "tool_call_completed", callId: "tc-read", result: { content: "Read 215 lines", isError: false } }, 4),
    ev(15, {
      type: "assistant_text",
      text: "Reviewed `RunningStepsBox.tsx` and `TurnBlock.tsx`. The pinned checklist sits cleanly above the activity fold:\n\n```tsx\nexport const STEP_DENSITY = \"compact\";\n```\n\nNext I am checking focus rings on the rich composer toolbar and voice bar.",
    }, 3),
    ev(16, {
      type: "background_tasks_changed",
      tasks: [
        { id: "bg-vitest", label: "Vitest watch runner (src/components/chat)", kind: "daemon" },
        { id: "bg-ci-watch", label: "CI status watcher · every 2m", kind: "cron" },
      ],
    }, 2),
  ];

  if (opts.withSecretAsk) {
    events.push(
      ev(17, {
        type: "permission_requested",
        requestId: "req-secret-1",
        toolUseId: "tu-secret-1",
        toolName: "terminalx_secrets.secret_request",
        input: {
          requestId: "req-secret-1",
          opUri: "op://Engineering/StagingAPI/credential",
          envVar: "STAGING_API_TOKEN",
          command: "pnpm test:integration --env staging",
          reason: "Run integration verification against staging endpoint.",
          requestingAgent: "Claude Code",
        },
        options: [
          { id: "allow", label: "Approve & Inject", kind: "allow_once" },
          { id: "deny", label: "Deny", kind: "deny" },
        ],
      }, 1),
    );
  }

  answers.load_tab_events = () => events;
}

async function settle(page, ms = 160) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  if (ms > 0) await page.waitForTimeout(ms);
}

const server = await serve();
const browser = await launch();
let failed = 0;

try {
  // 1. Dark & Light wide verification (1280x820): Timeline + RunningStepsBox + SecretRequestCard + Composer + VoiceMode + ModelPicker + ChatFind
  for (const mode of ["dark", "light"]) {
    const pageErrors = [];
    const page = await open(
      browser,
      server.url,
      { cloud: false, localProjects: 1 },
      { width: 1280, height: 820 },
      {
        colorScheme: mode,
        now: FIXED_NOW,
        extra: `(${setupChatParityFixture.toString()})(${JSON.stringify({ mode, sidebarOpen: true, withSecretAsk: true, screenReaderMode: mode === "dark" })});`,
      },
    );
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await sidebar(page);
    await page.locator('[data-testid="conversation-list"]').getByText(/Polish chat composer/).first().click();
    await page.getByTestId("progress-line").waitFor({ timeout: 10000 });
    await page.getByTestId("secret-request-card").waitFor({ timeout: 10000 });
    await page.getByTestId("chat-background-tasks-toggle").waitFor({ timeout: 10000 });
    await settle(page, 200);

    // Assert background tasks toggle (`• 2 tasks running >`) sits cleanly below the last turn with 0px overlap,
    // 0px hover shift, and clicks cleanly without pointer interception (`tasksClickIntercepted: false`).
    const tasksToggle = page.getByTestId("chat-background-tasks-toggle");
    const tasksOverlapBefore = await page.evaluate(() => {
      const turns = [...document.querySelectorAll("[data-turn]")];
      const lastTurn = turns.at(-1);
      const toggle = document.querySelector('[data-testid="chat-background-tasks-toggle"]');
      if (!lastTurn || !toggle) return { hasBoth: false, overlapPx: 999 };
      const lastRect = lastTurn.getBoundingClientRect();
      const toggleRect = toggle.getBoundingClientRect();
      return { hasBoth: true, overlapPx: Math.max(0, lastRect.bottom - toggleRect.top) };
    });
    // Its place at rest: in view, and the same in two readings, so the transcript settling is not read as a hover shift.
    await tasksToggle.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    let tasksBefore = await tasksToggle.boundingBox();
    for (let still = false; !still;) {
      await settle(page, 150);
      const next = await tasksToggle.boundingBox();
      still = JSON.stringify(next) === JSON.stringify(tasksBefore);
      tasksBefore = next;
    }
    await tasksToggle.hover();
    await settle(page, 80);
    const tasksAfter = await tasksToggle.boundingBox();
    const tasksHoverShift =
      tasksBefore && tasksAfter
        ? Math.max(
            Math.abs(tasksBefore.x - tasksAfter.x),
            Math.abs(tasksBefore.y - tasksAfter.y),
            Math.abs(tasksBefore.width - tasksAfter.width),
            Math.abs(tasksBefore.height - tasksAfter.height),
          )
        : 999;

    let tasksClickIntercepted = false;
    try {
      await tasksToggle.click({ timeout: 2500 });
    } catch {
      tasksClickIntercepted = true;
    }
    await settle(page, 120);
    const tasksExpandedMetrics = await page.evaluate(() => {
      const list = document.querySelector('[data-testid="chat-background-tasks-list"]');
      const text = list?.textContent ?? "";
      return {
        listVisible: !!list && list.getBoundingClientRect().height > 0,
        hasDaemonWatcher: /Vitest watch runner/i.test(text),
        hasCronWatcher: /CI status watcher/i.test(text),
        listOverflowX: list ? list.scrollWidth > list.clientWidth + 1 : true,
      };
    });

    // Detach follow-bottom with a real upward wheel event, then align TurnChanges and turn-fold in view
    const scrollerBox = await page.locator("[data-chat-scroller]").boundingBox();
    if (scrollerBox) {
      await page.mouse.move(scrollerBox.x + 40, scrollerBox.y + 40);
      await page.mouse.wheel(0, -500);
      await settle(page, 80);
    }
    await page.evaluate(() => {
      const scroller = document.querySelector("[data-chat-scroller]");
      const changesEl = document.querySelector('[data-testid="turn-changes"]');
      if (scroller && changesEl) {
        const delta = changesEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24;
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
      }
    });
    await settle(page, 120);

    // Measure 0px hover shift and clean expand/collapse on TurnChanges summary bar
    const turnChangesToggle = page.getByTestId("turn-changes-toggle").first();
    const tcBefore = await turnChangesToggle.boundingBox();
    await turnChangesToggle.hover();
    await settle(page, 80);
    const tcAfter = await turnChangesToggle.boundingBox();
    const turnChangesHoverShift =
      tcBefore && tcAfter
        ? Math.max(
            Math.abs(tcBefore.x - tcAfter.x),
            Math.abs(tcBefore.y - tcAfter.y),
            Math.abs(tcBefore.width - tcAfter.width),
            Math.abs(tcBefore.height - tcAfter.height),
          )
        : 999;
    await turnChangesToggle.click();
    await settle(page, 100);
    const turnChangesMetrics = await page.evaluate(() => {
      const card = document.querySelector('[data-testid="turn-changes"]');
      const list = document.querySelector('[data-testid="turn-changes-list"]');
      const reviewBtn = document.querySelector('[data-testid="turn-changes-review"]');
      return {
        present: !!card,
        hasSummaryCount: /2 files changed/i.test(card?.textContent ?? ""),
        listVisible: !!list && list.getBoundingClientRect().height > 0,
        hasReviewBtn: !!reviewBtn,
        cardOverflowX: card ? card.scrollWidth > card.clientWidth + 1 : true,
      };
    });
    await turnChangesToggle.click();
    await settle(page, 80);

    await page.evaluate(() => {
      const scroller = document.querySelector("[data-chat-scroller]");
      const foldEl = document.querySelector('[data-testid="turn-fold"]');
      if (scroller && foldEl) {
        const delta = foldEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
      }
    });
    await settle(page, 120);

    // Measure 0px hover shift on turn-fold button
    const fold = page.getByTestId("turn-fold").first();
    const foldBefore = await fold.boundingBox();
    await fold.hover();
    await settle(page, 100);
    const foldAfter = await fold.boundingBox();
    const foldShift =
      foldBefore && foldAfter
        ? Math.max(
            Math.abs(foldBefore.x - foldAfter.x),
            Math.abs(foldBefore.y - foldAfter.y),
            Math.abs(foldBefore.width - foldAfter.width),
            Math.abs(foldBefore.height - foldAfter.height),
          )
        : 999;

    // Expand and collapse turn-fold
    await fold.click();
    await settle(page, 100);
    const foldExpanded = await page.getByTestId("turn-fold-body").isVisible();
    await fold.click();
    await settle(page, 80);

    // Check SecretRequestCard, RunningStepsBox landmark, screen-reader log, and zero native <select>
    const surfaceMetrics = await page.evaluate(() => {
      const steps = document.querySelector('[data-testid="progress-line"]');
      const secret = document.querySelector('[data-testid="secret-request-card"]');
      const composer = document.querySelector("[data-composer-box]");
      const srAnnouncer = document.querySelector('[data-testid="screen-reader-announcer"]');
      const nativeSelects = [...document.querySelectorAll("select")].filter((el) => el.getBoundingClientRect().width > 0).length;
      const nativeCheckboxes = [...document.querySelectorAll('input[type="checkbox"]')].filter((el) => getComputedStyle(el).appearance !== "none" && el.getBoundingClientRect().width > 0).length;
      return {
        stepsRegionRole: steps?.tagName === "SECTION" && steps.getAttribute("aria-label") ? "region" : null,
        stepsOverflowX: steps ? steps.scrollWidth > steps.clientWidth + 1 : true,
        secretPresent: !!secret,
        secretOverflowX: secret ? secret.scrollWidth > secret.clientWidth + 1 : true,
        composerOverflowX: composer ? composer.scrollWidth > composer.clientWidth + 1 : true,
        docOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        hasSrAnnouncer: !!srAnnouncer,
        nativeSelects,
        nativeCheckboxes,
      };
    });

    // Open + popover -> toggle Voice Mode bar -> verify voice bar renders with 0 overflow -> close it
    await page.getByTestId("composer-options-menu").click();
    await page.getByTestId("composer-plus-popover").waitFor();
    await page.getByTestId("composer-plus-more").click();
    await page.getByTestId("composer-option-voice-mode").click();
    await page.getByTestId("voice-mode-bar").waitFor();
    await settle(page, 120);
    const voiceOverflow = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="voice-mode-bar"]');
      return bar ? bar.scrollWidth > bar.clientWidth + 1 : true;
    });
    await page.getByTestId("voice-mode-close").click();
    await settle(page, 80);

    // Open the Model picker: Favourites above the agent, model and effort panes (866b66997 replaced the loadouts with one Favourites list)
    await page.getByTestId("model-picker").click();
    await page.getByTestId("model-picker-panes").waitFor();
    // Nothing is pinned yet, so the section is not there; the star on a model makes the first one.
    const favouritesAtFirst = await page.getByTestId("model-picker-favourites").count();
    await page.getByTestId("model-picker-model").getByRole("menuitemradio").first().hover();
    await page.locator('[data-testid="model-picker-model"] [data-testid^="favorite-toggle-"]').first().click();
    await page.getByTestId("model-picker-favourites").waitFor();
    const picker = await page.evaluate(() => {
      const box = (id) => document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
      const menu = document.querySelector('[data-testid="model-picker-panes"]').closest('[role="menu"]');
      const [favourites, panes] = [box("model-picker-favourites"), box("model-picker-panes")];
      return { stacked: !!favourites && !!panes && favourites.height > 0 && panes.height > 0 && favourites.bottom <= panes.top + 1, overflows: menu.scrollWidth > menu.clientWidth + 1 };
    });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await settle(page, 80);

    // Open ChatFind (Meta+F) and verify the Checkbox toggles cleanly (no native select)
    await page.locator('[data-find-scope="chat"]').click({ position: { x: 24, y: 24 } });
    await page.keyboard.press("Meta+f");
    await page.getByTestId("chat-find").waitFor({ timeout: 5000 });
    const findCheckboxCheckedBefore = await page
      .getByTestId("chat-find")
      .getByRole("checkbox", { name: "Tool output" })
      .isChecked();
    await page
      .getByTestId("chat-find")
      .getByRole("checkbox", { name: "Tool output" })
      .click();
    const findCheckboxCheckedAfter = await page
      .getByTestId("chat-find")
      .getByRole("checkbox", { name: "Tool output" })
      .isChecked();
    await page.keyboard.press("Escape");

    failed += report(
      `chat-composer-parity (${mode} 1280px)`,
      {
        "no page errors": pageErrors.length === 0,
        "zero native <select> and checkbox elements":
          surfaceMetrics.nativeSelects === 0 && surfaceMetrics.nativeCheckboxes === 0,
        "background tasks toggle clicks without pointer interception and shows daemon + cron watchers":
          !tasksClickIntercepted &&
          tasksOverlapBefore.hasBoth &&
          tasksOverlapBefore.overlapPx <= 1 &&
          tasksHoverShift <= 0.5 &&
          tasksExpandedMetrics.listVisible &&
          tasksExpandedMetrics.hasDaemonWatcher &&
          tasksExpandedMetrics.hasCronWatcher &&
          !tasksExpandedMetrics.listOverflowX,
        "TurnChanges summary bar has 0px hover shift and expands cleanly without overflow":
          turnChangesHoverShift <= 0.5 &&
          turnChangesMetrics.present &&
          turnChangesMetrics.hasSummaryCount &&
          turnChangesMetrics.listVisible &&
          turnChangesMetrics.hasReviewBtn &&
          !turnChangesMetrics.cardOverflowX,
        "RunningStepsBox exposes region landmark without overflow":
          surfaceMetrics.stepsRegionRole === "region" && !surfaceMetrics.stepsOverflowX,
        "SecretRequestCard renders cleanly without overflow":
          surfaceMetrics.secretPresent && !surfaceMetrics.secretOverflowX,
        "composer and document have zero horizontal overflow":
          !surfaceMetrics.composerOverflowX && !surfaceMetrics.docOverflowX,
        "turn-fold has 0px hover shift and expands cleanly": foldShift <= 0.5 && foldExpanded,
        "VoiceModeBar opens with zero overflow": !voiceOverflow,
        "the model picker has no empty Favourites, and stacks a starred model above its panes, without overflow": favouritesAtFirst === 0 && picker.stacked && !picker.overflows,
        "ChatFind checkbox toggles Tool output cleanly":
          findCheckboxCheckedBefore === true && findCheckboxCheckedAfter === false,
        "screen reader announcer mounts when enabled": mode !== "dark" || surfaceMetrics.hasSrAnnouncer,
      },
      {
        pageErrors,
        surfaceMetrics,
        tasksClickIntercepted,
        tasksOverlapBefore,
        tasksHoverShift,
        tasksExpandedMetrics,
        turnChangesHoverShift,
        turnChangesMetrics,
        foldShift,
        foldExpanded,
        voiceOverflow,
        picker,
        findCheckboxCheckedBefore,
        findCheckboxCheckedAfter,
      },
    );

    await page.close();
  }

  // 2. Narrow viewport verification (680px & 420px): Chat Timeline + RunningStepsBox + SecretRequestCard + Composer + VoiceModeBar
  for (const [label, width, mode] of [
    ["narrow-680", 680, "light"],
    ["narrow-420", 420, "dark"],
  ]) {
    const pageErrors = [];
    const page = await open(
      browser,
      server.url,
      { cloud: false, localProjects: 1 },
      { width, height: 820 },
      {
        colorScheme: mode,
        now: FIXED_NOW,
        extra: `(${setupChatParityFixture.toString()})(${JSON.stringify({ mode, sidebarOpen: false, withSecretAsk: true })});`,
      },
    );
    page.on("pageerror", (e) => pageErrors.push(e.message));

    // Open session directly via native open_session event when sidebar is closed
    await page.waitForFunction(() => window.__PW_STUB__.listeners("open_session") > 0, null, { timeout: 10000 });
    await page.evaluate(() => window.__PW_STUB__.emit("open_session", { sessionId: "chat-p3" }));
    await page.getByTestId("progress-line").waitFor({ timeout: 10000 });
    await page.getByTestId("chat-background-tasks-toggle").waitFor({ timeout: 10000 });
    await settle(page, 220);

    // Detach follow-bottom with a real upward wheel event when SecretRequestCard pushes the tasks toggle above the fold,
    // then align and click the running tasks toggle without interception and verify the list fits cleanly.
    const narrowScrollerBox = await page.locator("[data-chat-scroller]").boundingBox();
    if (narrowScrollerBox) {
      await page.mouse.move(narrowScrollerBox.x + 40, narrowScrollerBox.y + 40);
      await page.mouse.wheel(0, -400);
      await settle(page, 80);
    }
    await page.evaluate(() => {
      const scroller = document.querySelector("[data-chat-scroller]");
      const toggle = document.querySelector('[data-testid="chat-background-tasks-toggle"]');
      if (scroller && toggle) {
        const delta = toggle.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 48;
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
      }
    });
    await settle(page, 120);

    let narrowTasksIntercepted = false;
    try {
      await page.getByTestId("chat-background-tasks-toggle").click({ timeout: 2500 });
    } catch {
      narrowTasksIntercepted = true;
    }
    await settle(page, 120);

    // Open Voice Mode Bar at narrow width to verify wrap & zero overflow
    await page.getByTestId("composer-options-menu").click();
    await page.getByTestId("composer-plus-popover").waitFor();
    await page.getByTestId("composer-plus-more").click();
    await page.getByTestId("composer-option-voice-mode").click();
    await page.getByTestId("voice-mode-bar").waitFor();
    await settle(page, 150);

    const narrowMetrics = await page.evaluate(() => {
      const steps = document.querySelector('[data-testid="progress-line"]');
      const secret = document.querySelector('[data-testid="secret-request-card"]');
      const tasks = document.querySelector('[data-testid="chat-background-tasks"]');
      const tasksList = document.querySelector('[data-testid="chat-background-tasks-list"]');
      const turnChanges = document.querySelector('[data-testid="turn-changes"]');
      const composer = document.querySelector("[data-composer-box]");
      const toolbar = document.querySelector("[data-composer-toolbar]");
      const voice = document.querySelector('[data-testid="voice-mode-bar"]');
      return {
        docOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        stepsOverflowX: steps ? steps.scrollWidth > steps.clientWidth + 1 : true,
        secretOverflowX: secret ? secret.scrollWidth > secret.clientWidth + 1 : true,
        tasksOverflowX: tasks ? tasks.scrollWidth > tasks.clientWidth + 1 : true,
        tasksListVisible: !!tasksList && tasksList.getBoundingClientRect().height > 0,
        turnChangesOverflowX: turnChanges ? turnChanges.scrollWidth > turnChanges.clientWidth + 1 : true,
        composerOverflowX: composer ? composer.scrollWidth > composer.clientWidth + 1 : true,
        toolbarOverflowX: toolbar ? toolbar.scrollWidth > toolbar.clientWidth + 1 : true,
        voiceOverflowX: voice ? voice.scrollWidth > voice.clientWidth + 1 : true,
        nativeSelects: [...document.querySelectorAll("select")].filter((el) => el.getBoundingClientRect().width > 0).length,
        nativeCheckboxes: [...document.querySelectorAll('input[type="checkbox"]')].filter((el) => getComputedStyle(el).appearance !== "none" && el.getBoundingClientRect().width > 0).length,
      };
    });

    failed += report(
      `chat-composer-parity (${label} ${mode})`,
      {
        "no page errors": pageErrors.length === 0,
        "zero native <select> and checkbox elements":
          narrowMetrics.nativeSelects === 0 && narrowMetrics.nativeCheckboxes === 0,
        "zero document horizontal overflow": !narrowMetrics.docOverflowX,
        "background tasks toggle clicks cleanly and fits without overflow":
          !narrowTasksIntercepted && narrowMetrics.tasksListVisible && !narrowMetrics.tasksOverflowX,
        "TurnChanges, RunningStepsBox, and SecretRequestCard fit without overflow":
          !narrowMetrics.turnChangesOverflowX && !narrowMetrics.stepsOverflowX && !narrowMetrics.secretOverflowX,
        "Composer box, toolbar, and VoiceModeBar wrap without overflow":
          !narrowMetrics.composerOverflowX &&
          !narrowMetrics.toolbarOverflowX &&
          !narrowMetrics.voiceOverflowX,
      },
      { pageErrors, narrowTasksIntercepted, narrowMetrics },
    );

    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

process.exit(failed ? 1 : 0);
