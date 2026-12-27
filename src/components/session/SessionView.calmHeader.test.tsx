import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchSnapshot } from "@/lib/branchStep";

// The calm local header (#1764/#1765) draws no Git pill, Open In split button or tab strip for one tab. What
// those carried must still work: the Git keys and the palette rows that run them, ⇧⌘O's menu, and a "+" for a
// new tab. The real session stores run against the in-memory backend of `@/test/tabsBackend`.
const git = vi.hoisted(() => ({ snapshot: null as BranchSnapshot | null }));
vi.mock("@tauri-apps/api/core", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return {
    Channel: class {},
    convertFileSrc: (path: string) => path,
    invoke: async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "repo_mirror_status") return { source: null, root: "/repo", active: false, error: null };
      if (command === "work_status") return { isRepo: true, dirty: true, branch: "raccoon/Quiet-Fox", upstream: null, ahead: 0, behind: 0, defaultBranch: "origin/main", aheadOfBase: 0, head: "abc" };
      if (command === "branch_step_refresh") return git.snapshot;
      if (command === "pr_check_authority") return { owner: "fixture", epoch: 1 };
      if (command === "branch_step_account") return { login: "alice", destination: "git@github.com:example/repo.git", approved: true };
      if (command === "branch_step_action") { backend.calls.push({ command, args }); return "Committed and pushed"; }
      if (command === "external_apps_list") return [{ id: "cursor", name: "Cursor", category: "editor", bundleId: "com.cursor", icon: null, supportsLine: true }];
      return backend.invoke(command, args);
    },
  };
});
vi.mock("@tauri-apps/api/event", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return { listen: backend.listen };
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(async () => true), message: vi.fn(async () => undefined), open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => undefined), openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({ isPermissionGranted: async () => true, requestPermission: async () => "granted", sendNotification: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: async () => undefined, label: "main" }) }));
vi.mock("@/lib/account", () => {
  const account = { status: { state: "signed-out", identity: null, expiresAt: null, lastError: null, organizations: [] } };
  return { useAccount: () => account, getAccount: () => account, subscribeAccount: () => () => undefined, refreshAccount: vi.fn() };
});
vi.mock("@/lib/theme", () => ({ useTheme: () => ({ resolvedMode: "dark" }) }));
vi.mock("@/lib/mobileDriver", () => ({ useMobileDrivenTabs: () => new Set<string>() }));
vi.mock("@/lib/models", async (original) => ({ ...(await original<typeof import("@/lib/models")>()), useModels: () => [], loadModels: vi.fn() }));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: ({ id }: { id: string }) => <div data-testid="xterm">{id}</div>, createTerminal: () => undefined }));
vi.mock("@/components/browser/BrowserView", () => ({ BrowserView: () => <div data-testid="browser-view" /> }));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonRunner: () => null, RaccoonScene: () => null }));
vi.mock("@/components/chat/Composer", () => ({ Composer: () => <div data-testid="composer" /> }));

const { backend, FEATURE, session: sessionEntry, tab } = await import("@/test/tabsBackend");
const { bootSessions, refreshEverything, getSessionStore } = await import("@/lib/sessions");
const { getPrefs, setPrefs } = await import("@/lib/prefs");
const { clearNewSessionOverview, prepareNewSessionOverview } = await import("@/lib/newSessionOverview");
const { runShortcut } = await import("@/lib/hotkeys");
const { SessionView } = await import("./SessionView");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { noteExperimentalSettings, resetExperimentalSettingsForTests } = await import("@/lib/experimentalSettings");

const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

function snapshot(): BranchSnapshot {
  return { revision: 1, sessionId: "calm", cwd: FEATURE, branch: "raccoon/Quiet-Fox", head: "abc", base: "main", mergeMethod: "squash", state: "uncommitted",
    actions: ["commitPush"], pr: null, behindUpstream: false } as BranchSnapshot;
}

async function show(props: { showLegacyHeaderActions?: boolean; chrome?: { compact?: boolean } } = {}, seed = true) {
  if (seed) backend.sessions = [sessionEntry("calm", FEATURE, [tab("t1", 1)], { title: "Fix login", branch: "raccoon/Quiet-Fox", worktreeName: "Quiet-Fox" })];
  await bootSessions();
  await act(async () => { await refreshEverything(); });
  const session = getSessionStore().sessions.find((entry) => entry.id === "calm")!;
  render(<TooltipProvider><SessionView session={session} sidebarOpen onToggleSidebar={() => undefined} {...props} /></TooltipProvider>);
  await flush();
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  clearNewSessionOverview();
  backend.reset();
  // One agent tab and nothing else: the strip hides itself.
  backend.pages = [];
  git.snapshot = snapshot();
  noteExperimentalSettings({ nativeCodex: false });
  setPrefs({ tabStrip: true, panelOpen: false, zenMode: false, shortcuts: {} });
});

afterEach(() => { clearNewSessionOverview(); cleanup(); resetExperimentalSettingsForTests(); });

describe("the calm local header", () => {
  it("draws no Git pill, yet the commit and push key and the palette row open the commit dialog and run the step", async () => {
    await show();
    expect(screen.getByTestId("session-menu-trigger")).toBeTruthy();
    expect(screen.queryByTestId("branch-git-button")).toBeNull();

    // The palette's "Commit and push" row runs the shortcut action.
    act(() => runShortcut("git.commitPush"));
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Commit and push", { selector: "h2" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // The key itself (mod is Ctrl off a Mac, as under jsdom).
    fireEvent.keyDown(window, { key: "Y", code: "KeyY", ctrlKey: true, shiftKey: true });
    dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Commit message" }), { target: { value: "Fix login" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Commit and push" }));
    await waitFor(() => expect(backend.callsOf("branch_step_action")).toHaveLength(1));
    expect(backend.callsOf("branch_step_action")[0]).toMatchObject({ sessionId: "calm", request: { action: "commitPush", message: "Fix login" } });
    // The result says itself quietly in the header, as the pill's line did.
    expect(await screen.findByText("Committed and pushed")).toBeTruthy();
  });

  it("keeps Open In as one quiet icon whose menu ⇧⌘O opens", async () => {
    await show();
    expect(screen.queryByTestId("open-in-split-button")).toBeNull();
    const trigger = screen.getByRole("button", { name: "Open in external app menu" });
    expect(trigger.textContent).toBe("");
    fireEvent.keyDown(window, { key: "O", code: "KeyO", ctrlKey: true, shiftKey: true });
    expect(await screen.findByTestId("open-in-menu")).toBeTruthy();
    expect(await screen.findByTestId("open-in-app-cursor")).toBeTruthy();
  });

  it("places a Context Handoff button right beside Open In and opens ContinuationDialog", async () => {
    await show();
    const openIn = screen.getByTestId("open-in-menu-trigger");
    const handoff = screen.getByTestId("header-context-handoff");
    expect(handoff.getAttribute("aria-label")).toBe("Hand off context…");
    expect(openIn.nextElementSibling).toBe(handoff);

    fireEvent.click(handoff);
    const dialog = await screen.findByRole("dialog", { name: "Continue in New Session" });
    expect(dialog).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("never renders a center New tab button or center tab strip (sessions live in the left sidebar)", async () => {
    await show();
    expect(screen.queryByTestId("header-tab-actions")).toBeNull();
    expect(screen.queryByTestId("workspace-tab-strip")).toBeNull();
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull();
  });

  it("places the Session Overview button immediately to the left of the right-panel toggle and opens the Overview popover", async () => {
    await show();
    const overviewBtn = screen.getByTestId("session-overview-menu-button");
    expect(overviewBtn.getAttribute("aria-label")).toBe("Session overview");
    expect(overviewBtn.nextElementSibling).toBe(screen.getByTestId("header-panel-toggle-slot"));

    fireEvent.click(overviewBtn);
    const popover = await screen.findByTestId("session-overview-menu");
    expect(within(popover).getByText("Overview")).toBeTruthy();
    expect(within(popover).getByTestId("overview-action-review")).toBeTruthy();
    expect(within(popover).getByTestId("overview-action-files")).toBeTruthy();
    expect(within(popover).getByTestId("overview-action-terminal")).toBeTruthy();
    expect(within(popover).getByTestId("overview-action-plugins")).toBeTruthy();
  });

  it("reads ⋮ first, then a divider, then terminal, Zen, and overview immediately left of Show panel", async () => {
    await show();
    const actions = screen.getByTestId("session-header-actions");
    const trigger = screen.getByTestId("session-menu-trigger");
    // ⋮ opens the group and says what it holds; its menu lines up with its right edge.
    expect(actions.firstElementChild).toBe(trigger);
    expect(trigger.querySelector("svg")?.getAttribute("data-icon")).toBe("ellipsis-vertical");
    expect(trigger.nextElementSibling?.getAttribute("data-testid")).toBe("session-header-actions-divider");
    expect(trigger.className).toContain("focus-visible:ring-2");
    const order = [...actions.children].map((child) => child.getAttribute("data-testid") ?? child.getAttribute("aria-label"));
    const at = (id: string) => order.indexOf(id);
    expect(at("header-terminal-drawer-toggle")).toBeGreaterThan(at("session-header-actions-divider"));
    expect(at("Zen mode")).toBe(at("header-terminal-drawer-toggle") + 1);
    expect(at("session-overview-menu-button")).toBe(at("Zen mode") + 1);
    expect(at("header-panel-toggle-slot")).toBe(at("session-overview-menu-button") + 1);
    expect(actions.lastElementChild).toBe(screen.getByTestId("header-panel-toggle-slot"));
    expect(screen.getAllByRole("button", { name: "Show panel" })).toHaveLength(1);
  });

  it("names ⋮ More actions in its tooltip and opens its menu at its end edge", async () => {
    await show();
    const trigger = screen.getByTestId("session-menu-trigger");
    fireEvent.focus(trigger);
    expect((await screen.findAllByText("More actions")).length).toBeGreaterThan(0);
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    await flush();
    expect(screen.getByTestId("session-menu").getAttribute("data-align")).toBe("end");
  });

  it("drops the Show panel toggle once the panel opens, and brings it back when it closes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show();
      const slot = screen.getByTestId("header-panel-toggle-slot");
      const toggle = screen.getByRole("button", { name: "Show panel" });
      expect(toggle.hasAttribute("aria-pressed")).toBe(false);
      expect(slot.className).toContain("w-7");
      fireEvent.click(toggle);
      await flush();
      // Folding: out of reach at once, and its width and opacity ease to nothing.
      expect(screen.queryByRole("button", { name: "Show panel" })).toBeNull();
      expect(slot.getAttribute("data-state")).toBe("folded");
      expect(slot.className).toContain("w-0");
      expect(slot.className).toContain("opacity-0");
      expect(slot.className).toContain("duration-(--duration-panel)");
      expect(slot.className).toContain("ease-(--ease-out-soft)");
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(screen.queryByTestId("header-panel-toggle")).toBeNull();
      act(() => setPrefs({ panelOpen: false }));
      await flush();
      expect(screen.getByRole("button", { name: "Show panel" })).toBeTruthy();
      expect(slot.getAttribute("data-state")).toBe("shown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows and hides the bottom terminal from the header, with the right panel's kind of icon", async () => {
    const { getPrefs } = await import("@/lib/prefs");
    act(() => setPrefs({ terminalDrawerOpen: false }));
    await show();
    const terminal = screen.getByTestId("header-terminal-drawer-toggle");
    const icon = () => terminal.querySelector("svg")?.getAttribute("data-icon");
    expect(terminal.getAttribute("aria-label")).toBe("Show terminal drawer");
    expect(icon()).toBe("panel-bottom");
    expect(terminal.className).toContain("size-7");
    fireEvent.click(terminal);
    expect(getPrefs().terminalDrawerOpen).toBe(true);
    await flush();
    expect(terminal.getAttribute("aria-label")).toBe("Hide terminal drawer");
    expect(icon()).toBe("panel-bottom-filled");
  });

  it("gives a compact window no drawer, no terminal toggle and no live Ctrl+` that would start a shell", async () => {
    const { getPrefs } = await import("@/lib/prefs");
    setPrefs({ terminalDrawerOpen: false });
    await show({ chrome: { compact: true } });
    expect(screen.queryByTestId("terminal-drawer")).toBeNull();
    expect(screen.queryByTestId("header-terminal-drawer-toggle")).toBeNull();
    act(() => runShortcut("session.toggleTerminalDrawer"));
    expect(getPrefs().terminalDrawerOpen).toBe(false);
  });

  it("opens the drawer, never the right panel, for the latest shell and the overview's Terminal", async () => {
    const { getPrefs } = await import("@/lib/prefs");
    setPrefs({ terminalDrawerOpen: false, panelOpen: false });
    await show();
    expect(screen.getByTestId("terminal-drawer")).toBeTruthy();
    act(() => runShortcut("session.latestShell"));
    expect(getPrefs().terminalDrawerOpen).toBe(true);
    expect(getPrefs().panelOpen).toBe(false);

    act(() => setPrefs({ terminalDrawerOpen: false }));
    fireEvent.click(screen.getByTestId("session-overview-menu-button"));
    fireEvent.click(within(await screen.findByTestId("session-overview-menu")).getByTestId("overview-action-terminal"));
    expect(getPrefs().terminalDrawerOpen).toBe(true);
    expect(getPrefs().panelOpen).toBe(false);
  });

  it("keeps the last button's focus ring inside the legacy header", async () => {
    await show({ showLegacyHeaderActions: true });
    const header = document.querySelector<HTMLElement>("[data-conversation-column] > header")!;
    expect(header.className).toContain("pr-2");
  });

  it("holds the star reminder's notice in the page flow right under the header, which stays at the top", async () => {
    const { createPortal } = await import("react-dom");
    const { StarNagCard } = await import("@/components/ui/StarReminder");
    await show();
    const slot = document.querySelector<HTMLElement>("[data-star-reminder-slot]")!;
    expect(slot).toBeTruthy();
    const view = { revision: 1, visible: true, mode: "direct" as const, busy: false, error: null };
    render(<>{createPortal(<StarNagCard variant="notice" view={view} onAction={() => undefined} onDismiss={() => undefined} />, slot)}</>);
    const notice = within(slot).getByRole("complementary");
    const header = document.querySelector<HTMLElement>("[data-conversation-column] > header")!;
    const column = header.parentElement!;
    // The header stays the column's first child, so the window's corner and drag strip stay where they were.
    expect(column.firstElementChild).toBe(header);
    expect(header.nextElementSibling).toBe(slot);
    expect(notice.closest(".absolute, .fixed")).toBeNull();
    // Keyboard order: the header's controls, then the notice.
    expect(header.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("offers Zen mode before the Session Overview and Show panel toggles, sized like them, and turns zen mode on", async () => {
    const { getPrefs } = await import("@/lib/prefs");
    await show();
    const toggle = screen.getByRole("button", { name: "Show panel" });
    const zen = screen.getByRole("button", { name: "Zen mode" });
    expect(zen.nextElementSibling).toBe(screen.getByTestId("session-overview-menu-button"));
    expect(zen.nextElementSibling?.nextElementSibling).toBe(screen.getByTestId("header-panel-toggle-slot"));
    expect(zen.getAttribute("aria-pressed")).toBe("false");
    // One header icon size, the same as the toggle's.
    expect(toggle.className).toContain("size-7");
    expect(zen.className).toContain("size-7");
    fireEvent.click(zen);
    expect(getPrefs().zenMode).toBe(true);
    // Zen mode draws its own quiet bar in place of the header.
    expect(await screen.findByTestId("zen-mode-bar")).toBeTruthy();
    // It has a Restore button, as a maximized panel does, of the size of the one that was pressed.
    const restore = screen.getByRole("button", { name: "Restore split view" });
    expect(restore.className).toContain("size-7");
    fireEvent.click(restore);
    expect(getPrefs().zenMode).toBe(false);
    expect(await screen.findByRole("button", { name: "Zen mode" })).toBeTruthy();
  });

  it("extends the calm single-row header to paired-machine sessions with only the machine chip, title, overview menu, and panel toggle", async () => {
    const { pairedMachine } = await import("@/components/machines/machineFixtures.test-utils");
    const machineRecord = pairedMachine({ machineId: "m-1", name: "Ubuntu-resolute" });
    const remoteSession = sessionEntry("machine:m-1:p-1:s-1", "/root/projects/cloud-demo", [tab("t1", 1)], { title: "Remote task", branch: "main" });
    const cloudModel = {
      session: remoteSession,
      workspaceKey: "machine:m-1",
      workspaceId: "m-1",
      orgId: "",
      workspaceName: "Ubuntu-resolute",
      projectName: "cloud-demo",
      root: "/root/projects/cloud-demo",
      connected: true,
      manage: true,
      canAddTabs: true,
      locked: null,
      asleep: false,
      unavailable: null,
      client: null,
      agents: [{ id: "claude", name: "Claude Code" }],
      terminals: [],
      terminalBase: () => ({}),
      mayControlTerminals: true,
      openAgentTab: vi.fn(async () => undefined),
      openTerminal: vi.fn(async () => undefined),
      recheckAccess: vi.fn(),
      selectRepository: vi.fn(),
      repositories: null,
      repository: null,
      fileSource: undefined,
      gitSource: undefined,
      removableWorkspace: undefined,
      location: { provider: "ssh", org: "Ubuntu-resolute" },
      connection: { label: "Live", tone: "live" as const },
      collab: { live: false, key: "machine:m-1", you: null },
      ports: { offered: true, connectionId: "conn-1", state: { state: "connected", capabilities: ["machine/1", "pty/1"] } },
      backend: {
        logSessionId: "s-1",
        generation: 1,
        caps: { local: false },
        openTab: () => () => undefined,
        send: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        respond: vi.fn(async () => undefined),
        configure: vi.fn(async () => undefined),
        markRead: vi.fn(async () => undefined),
      },
      machine: {
        machineId: "m-1",
        projectId: "p-1",
        name: "Ubuntu-resolute",
        record: machineRecord,
        state: { state: "direct", route: { kind: "lan", endpoint: "ws://127.0.0.1:51234/machine/1" }, since: 1, rttMs: 9 },
        branchGit: null,
        checkoutGitSource: undefined,
      },
    } as never;

    render(
      <TooltipProvider>
        <SessionView session={remoteSession} cloud={cloudModel} sidebarOpen onToggleSidebar={() => undefined} />
      </TooltipProvider>,
    );
    await flush();

    expect(screen.getByTestId("machine-chip")).toBeTruthy();
    expect(screen.getByTestId("session-title").textContent).toBe("Remote task");
    expect(screen.getByTestId("session-overview-menu-button")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show panel" })).toBeTruthy();
    expect(screen.queryByTestId("header-tab-actions")).toBeNull();
    expect(screen.getByTestId("port-forward-chip")).toBeTruthy();
    // Redundant legacy chrome and single-tab strips stay hidden in calm mode.
    expect(screen.queryByTestId("machine-tab-strip")).toBeNull();
    expect(screen.queryByTestId("machine-location")).toBeNull();
    expect(screen.queryByTestId("machine-branch-button")).toBeNull();
    expect(screen.queryByTestId("run-menu-trigger")).toBeNull();
  });

  it("progressively collapses local header right-bar icons via @container/session-header and keeps overflow actions in SessionMenu", async () => {
    const { getPrefs } = await import("@/lib/prefs");
    await show();
    const header = document.querySelector<HTMLElement>("[data-conversation-column] > header")!;
    expect(header.className).toContain("@container/session-header");

    // The chat's own maximize never gives way: beside an open side panel, which has its own, it is always there.
    expect(screen.getByRole("button", { name: "Zen mode" }).className).not.toMatch(/session-header:hidden/);
    expect(screen.getByTestId("header-context-handoff").className).toContain("@max-[640px]/session-header:hidden");
    expect(screen.getByTestId("open-in-menu-trigger").className).toContain("@max-[540px]/session-header:hidden");
    expect(screen.queryByTestId("header-tab-actions")).toBeNull();

    // SessionMenu stays visible at narrow widths and exposes overflow actions (including Zen mode).
    fireEvent.pointerDown(screen.getByTestId("session-menu-trigger"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    await flush();
    const menu = screen.getByTestId("session-menu");
    const zenItem = within(menu).getByTestId("session-menu-zen-mode");
    expect(zenItem.textContent).toContain("Zen mode");
    fireEvent.click(zenItem);
    expect(getPrefs().zenMode).toBe(true);
  });

  // jsdom lays nothing out: these hold the rules that do it, and scripts/webkit/tab-strip.mjs measures the result.
  it("lets everything beside the title give way before it, so a narrow header still says which session it is", async () => {
    backend.sessions = [sessionEntry("calm", FEATURE, [tab("t1", 1), tab("t2", 2)], {
      title: "Fix login", branch: "raccoon/Quiet-Fox", worktreeName: "Quiet-Fox",
      issue: { provider: "github", id: "12", identifier: "#12", title: "Login loops", url: "https://example.test/12" },
    })];
    await show({}, false);
    const crumb = screen.getByTestId("session-breadcrumb");
    const shrink = (element: Element) => Number(/(?:^|\s)shrink-\[(\d+)\]/.exec(element.className)?.[1] ?? (/(?:^|\s)shrink-0(?:\s|$)/.test(element.className) ? 0 : 1));
    const title = within(crumb).getByTestId("session-title");
    const place = within(crumb).getByTestId("session-place");
    const chats = within(crumb).getByTestId("session-chat-tab-menu-root");
    const issue = within(crumb).getByRole("button", { name: "#12" });

    expect(place.contains(within(crumb).getByTestId("session-project"))).toBe(true);
    // The slash goes with the name it follows, never left on its own.
    expect(place.textContent).toMatch(/\/$/);
    expect(shrink(issue)).toBeGreaterThan(shrink(place));
    expect(shrink(place)).toBeGreaterThan(shrink(chats));
    expect(shrink(chats)).toBeGreaterThan(shrink(title));
    expect(shrink(title)).toBe(1);
    expect(title.className).toContain("truncate");
  });

  it("keeps Project shared memory in the ⋮ menu, where a narrow header leaves its button out", async () => {
    await show();
    expect(screen.getByTestId("session-shared-memory-button").className).toContain("@max-[640px]/session-header:hidden");
    fireEvent.pointerDown(screen.getByTestId("session-menu-trigger"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    await flush();
    fireEvent.click(within(screen.getByTestId("session-menu")).getByRole("menuitem", { name: "Project shared memory" }));
    await flush();
    expect(screen.getByRole("dialog", { name: /shared memory/i })).toBeTruthy();
  });

  it("leaves the terminal's button to the ⋮ menu in the narrowest header, and the overview's only while the panel has it", async () => {
    setPrefs({ terminalDrawerOpen: false });
    await show();
    expect(screen.getByTestId("header-terminal-drawer-toggle").className).toContain("@max-[350px]/session-header:hidden");
    expect(screen.getByRole("button", { name: "Session overview" }).className).not.toContain("@max-[350px]/session-header:hidden");
    fireEvent.pointerDown(screen.getByTestId("session-menu-trigger"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    await flush();
    fireEvent.click(within(screen.getByTestId("session-menu")).getByRole("menuitem", { name: "Show terminal" }));
    expect(getPrefs().terminalDrawerOpen).toBe(true);
    act(() => { setPrefs({ panelOpen: true }); });
    expect(screen.getByRole("button", { name: "Session overview" }).className).toContain("@max-[350px]/session-header:hidden");
  });

  it("keeps the right panel closed and opens Session Overview in the clicked state for a newly started session", async () => {
    // Even if the right sidebar was open in an earlier session, starting a new session closes it
    // and presents the Session Overview popover instead.
    setPrefs({ panelOpen: true });
    prepareNewSessionOverview("calm");

    await show();

    expect(getPrefs().panelOpen).toBe(false);
    expect(document.querySelector("[data-right-panel]")).toBeNull();

    const overviewBtn = screen.getByTestId("session-overview-menu-button");
    expect(overviewBtn.getAttribute("aria-expanded")).toBe("true");
    const popover = await screen.findByTestId("session-overview-menu");
    expect(within(popover).getByTestId("overview-action-review")).toBeTruthy();
    expect(within(popover).getByTestId("overview-action-files")).toBeTruthy();
    expect(within(popover).getByTestId("overview-action-terminal")).toBeTruthy();
  });

  it("keeps the pipeline pinwheel centered inside the 24px chip and aligns header chips with the chat switcher", async () => {
    const { upsertPipeline } = await import("@/lib/issuePipeline");
    backend.sessions = [sessionEntry("calm", FEATURE, [tab("t1", 1), tab("t2", 2)], {
      title: "Add toggle for merge gate policy",
      branch: "raccoon/Quiet-Fox",
      worktreeName: "Quiet-Fox",
      worktreeBase: { commit: "123456789abcdef", fetched: false, warning: "Fetch timed out. This worktree may be out of date." },
    })];
    upsertPipeline({
      id: "pipe-calm-align",
      projectPath: "/repo",
      branch: "raccoon/Quiet-Fox",
      author: { sessionId: "calm", tabId: "t1" },
      reviewer: null,
      autoMerge: false,
      stopped: false,
      stage: "review",
      state: "working",
      note: "Reviewing changes.",
      pr: { number: 42, url: "https://example.test/pull/42", base: "main" },
      round: 1,
      maxRounds: 3,
      securityAreas: [],
      events: [],
      created: "2026-12-27T00:00:00Z",
      modified: "2026-12-27T00:00:00Z",
    });

    await show({}, false);

    const chatTrigger = screen.getByTestId("session-chat-tab-menu-trigger");
    const pipelineChip = screen.getByTestId("session-pipeline");
    const baseWarning = screen.getByTestId("session-base-warning");
    const pinwheel = pipelineChip.querySelector('[data-status-pinwheel="working"]');

    // All sibling header chips share one 24px height so the top bar sits on a single baseline.
    expect(chatTrigger.className).toContain("h-6");
    expect(pipelineChip.className).toContain("h-6");
    expect(pipelineChip.className).toContain("leading-6");
    expect(baseWarning.className).toContain("h-6");
    expect(baseWarning.className).toContain("shrink-[2000]");

    // A 12px working pinwheel inside a 24px yielding chip must not inherit the 6px dot's margin or negative -m-[3px].
    expect(pinwheel).toBeTruthy();
    const pinwheelClass = pinwheel!.getAttribute("class") ?? "";
    expect(pinwheelClass).toContain("my-1.5");
    expect(pinwheelClass).not.toContain("my-[7px]");
    expect(pinwheelClass).not.toContain("-m-[3px]");

    // A non-working pipeline renders a 6px dot sized to fill the same 24px line (9 + 6 + 9).
    act(() => {
      upsertPipeline({
        id: "pipe-calm-align",
        projectPath: "/repo",
        branch: "raccoon/Quiet-Fox",
        author: { sessionId: "calm", tabId: "t1" },
        reviewer: null,
        autoMerge: false,
        stopped: false,
        stage: "review",
        state: "needsYou",
        note: "Needs approval.",
        pr: { number: 42, url: "https://example.test/pull/42", base: "main" },
        round: 1,
        maxRounds: 3,
        securityAreas: [],
        events: [],
        created: "2026-12-27T00:00:00Z",
        modified: "2026-12-27T00:00:01Z",
      });
    });
    const dot = pipelineChip.querySelector("span.rounded-full");
    expect(dot).toBeTruthy();
    expect(dot!.className).toContain("my-[9px]");
  });
});
