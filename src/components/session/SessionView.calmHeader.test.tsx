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

async function show() {
  backend.sessions = [sessionEntry("calm", FEATURE, [tab("t1", 1)], { title: "Fix login", branch: "raccoon/Quiet-Fox", worktreeName: "Quiet-Fox" })];
  await bootSessions();
  await act(async () => { await refreshEverything(); });
  const session = getSessionStore().sessions.find((entry) => entry.id === "calm")!;
  render(<TooltipProvider><SessionView session={session} sidebarOpen onToggleSidebar={() => undefined} /></TooltipProvider>);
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

  it("places the Session Overview button beside the Right Panel toggle and opens the Overview popover", async () => {
    await show();
    const overviewBtn = screen.getByTestId("session-overview-menu-button");
    expect(overviewBtn.getAttribute("aria-label")).toBe("Session overview");
    expect(overviewBtn.nextElementSibling?.getAttribute("aria-label")).toBe("Toggle panel");

    fireEvent.click(overviewBtn);
    const popover = await screen.findByTestId("session-overview-menu");
    expect(within(popover).getByText("Overview")).toBeTruthy();
    expect(within(popover).getByTestId("overview-action-review")).toBeTruthy();
    expect(within(popover).getByTestId("overview-action-files")).toBeTruthy();
    expect(within(popover).getByTestId("overview-action-terminal")).toBeTruthy();
    expect(within(popover).getByTestId("overview-action-plugins")).toBeTruthy();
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

  it("offers Zen mode right after the Right Panel toggle, sized like it, and turns zen mode on", async () => {
    const { getPrefs } = await import("@/lib/prefs");
    await show();
    const toggle = screen.getByRole("button", { name: "Toggle panel" });
    const zen = screen.getByRole("button", { name: "Zen mode" });
    expect(toggle.nextElementSibling).toBe(zen);
    expect(zen.getAttribute("aria-pressed")).toBe("false");
    // The calm header's small icon size, the same as the toggle's.
    expect(toggle.className).toContain("size-6");
    expect(zen.className).toContain("size-6");
    fireEvent.click(zen);
    expect(getPrefs().zenMode).toBe(true);
    // Zen mode draws its own quiet bar in place of the header.
    expect(await screen.findByTestId("zen-mode-bar")).toBeTruthy();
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
    expect(screen.getByRole("button", { name: "Toggle panel" })).toBeTruthy();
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

    expect(screen.getByRole("button", { name: "Zen mode" }).className).toContain("@max-[640px]/session-header:hidden");
    expect(screen.getByTestId("header-context-handoff").className).toContain("@max-[580px]/session-header:hidden");
    expect(screen.getByTestId("open-in-menu-trigger").className).toContain("@max-[500px]/session-header:hidden");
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
});
