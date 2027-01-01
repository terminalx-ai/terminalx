import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import type { AccountStatus } from "@/lib/api";
import type { Project, SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  account: {
    state: "signed-in",
    identity: { name: "Alice", email: "alice@procyon.ai", organization: "Procyon", organizationId: "org-1" },
    expiresAt: null,
    lastError: null,
  } as AccountStatus,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(), openUrl: vi.fn() }));
vi.mock("@/components/layout/AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: mocks.account, ready: true, busy: false }),
  getAccount: () => ({ status: mocks.account, ready: true, busy: false }),
  subscribeAccount: () => () => undefined,
  refreshAccount: vi.fn(),
}));

const pipelines = vi.hoisted(() => ({ map: new Map<string, unknown>() }));
vi.mock("@/lib/issuePipeline", async (original) => ({ ...await original<typeof import("@/lib/issuePipeline")>(), useSessionPipelines: () => pipelines.map }));

const { CommandPalette } = await import("./CommandPalette");
const store = await import("@/lib/sessions");

const projects: Project[] = [
  { path: "/code/terminalx", name: "terminalx", kind: "git" },
  { path: "/code/docs", name: "docs", kind: "git" },
];

const sessions: SessionEntry[] = [
  {
    id: "s-needs",
    projectPath: "/code/terminalx",
    cwd: "/code/terminalx",
    branch: "feat/api-fix",
    worktreeRemoved: false,
    title: "api-fix",
    created: "2026-11-01T00:00:00Z",
    modified: "2026-11-10T10:00:00Z",
    archived: false,
    pinned: false,
    issue: { provider: "linear", id: "1", identifier: "tx-24", title: "Fix API", url: "https://linear.app/p/issue/tx-24" },
    rowStatus: { tabs: [{ status: "waiting", activity: "needs_permission" }] },
    tabs: [
      { id: "t-codex", harness: "codex", title: "Review the card layout", model: "gpt-5", permissionMode: "auto", status: "waiting", markedUnread: true, created: "2026-11-01T00:00:00Z", modified: "2026-11-10T10:00:00Z" },
      { id: "t-claude", harness: "claude", title: "Audit hooks", model: "sonnet", permissionMode: "auto", status: "idle", created: "2026-11-01T00:00:00Z", modified: "2026-11-10T09:00:00Z" },
    ],
  },
  {
    id: "s-working",
    projectPath: "/code/docs",
    cwd: "/code/docs",
    branch: "docs/refresh",
    worktreeRemoved: false,
    title: "Docs refresh",
    created: "2026-11-02T00:00:00Z",
    modified: "2026-11-10T09:30:00Z",
    archived: false,
    pinned: false,
    rowStatus: { tabs: [{ status: "in_progress" }] },
    tabs: [
      { id: "t-docs", harness: "claude", title: "Write sidebar guide", model: "opus", permissionMode: "auto", status: "in_progress", created: "2026-11-02T00:00:00Z", modified: "2026-11-10T09:30:00Z" },
    ],
  },
  {
    id: "s-review",
    projectPath: "/code/terminalx",
    cwd: "/code/terminalx",
    branch: "feat/palette",
    worktreeRemoved: false,
    title: "Command palette polish",
    created: "2026-11-03T00:00:00Z",
    modified: "2026-11-10T08:00:00Z",
    archived: false,
    pinned: false,
    rowStatus: {
      tabs: [{ status: "idle" }],
      branch: "feat/palette",
      branchStatus: {
        branch: "feat/palette",
        checked: true,
        headMatches: true,
        pr: { number: 781, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false },
      },
    },
    tabs: [],
  },
  {
    id: "s-archived",
    projectPath: "/code/docs",
    cwd: "/code/docs",
    branch: "old/cleanup",
    worktreeRemoved: false,
    title: "Old cleanup",
    created: "2026-10-01T00:00:00Z",
    modified: "2026-10-02T00:00:00Z",
    archived: true,
    pinned: false,
    tabs: [],
  },
];

beforeEach(async () => {
  localStorage.clear();
  mocks.account = {
    state: "signed-in",
    identity: { name: "Alice", email: "alice@procyon.ai", organization: "Procyon", organizationId: "org-1" },
    expiresAt: null,
    lastError: null,
  };
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "list_projects") return { projects, lastSelected: "/code/terminalx" };
    if (command === "list_sessions") return sessions;
    if (command === "list_harnesses") {
      return [
        { id: "codex", name: "Codex", binary: "codex", available: true, installHint: "", installUrl: "", caps: {} },
        { id: "claude", name: "Claude Code", binary: "claude", available: true, installHint: "", installUrl: "", caps: {} },
      ];
    }
    if (command === "session_row_statuses") return {};
    if (command === "list_workspaces" || command === "session_summaries") return [];
    if (command === "local_sections") return { revision: 1, sections: [] };
    return null;
  });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
  await act(async () => {
    await store.refreshEverything();
    await store.refreshHarnesses();
    store.selectSession(null);
  });
});

afterEach(() => {
  cleanup();
});

function openPalette() {
  const onOpenChange = vi.fn();
  render(<CommandPalette open onOpenChange={onOpenChange} onOpenSettings={vi.fn()} onCreated={vi.fn()} />);
  return { onOpenChange, input: screen.getByLabelText("Command palette search") as HTMLInputElement };
}

describe("PRO-197: command palette tabs, richer session rows, tab results, chips, item actions and stack", () => {
  it("renders sidebar-matching status marks, unread dots, issue ids and project glyphs on session rows", async () => {
    openPalette();
    const needsRow = document.getElementById("session:s-needs")!;
    expect(needsRow).toBeTruthy();
    expect(within(needsRow).getByTestId("status-needs-approval")).toBeTruthy();
    expect(within(needsRow).getByLabelText("Unread")).toBeTruthy();
    expect(needsRow.textContent).toContain("tx-24");

    const workingRow = document.getElementById("session:s-working")!;
    expect(within(workingRow).getByTestId("status-working")).toBeTruthy();
    expect(within(workingRow).queryByLabelText("Unread")).toBeNull();
  });

  it("counts a session that waits because of its run under Needs you, unless its agent is actively working", async () => {
    const idleRun: SessionEntry = {
      id: "s-run-needs",
      projectPath: "/code/terminalx",
      cwd: "/code/terminalx",
      branch: "feat/run-needs",
      worktreeRemoved: false,
      title: "Run waiting for merge",
      created: "2026-11-03T00:00:00Z",
      modified: "2026-11-10T08:30:00Z",
      archived: false,
      pinned: false,
      tabs: [{ id: "t-run", harness: "claude", title: "Ready", model: "opus", permissionMode: "auto", status: "completed", created: "2026-11-03T00:00:00Z", modified: "2026-11-10T08:30:00Z" }],
    };
    act(() => store.upsertSession(idleRun));
    pipelines.map = new Map([["s-run-needs", { group: "needs" }], ["s-working", { group: "needs" }]]);
    try {
      openPalette();
      fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
      const chip = within(screen.getByRole("toolbar", { name: "Session filters" })).getByRole("button", { name: /Needs you/ });
      expect(chip.textContent).toContain("· 2");
      fireEvent.click(chip);
      expect(document.getElementById("session:s-run-needs")).toBeTruthy();
      expect(document.getElementById("session:s-working")).toBeNull();
      expect(document.getElementById("session:s-review")).toBeNull();
      fireEvent.click(within(screen.getByRole("toolbar", { name: "Session filters" })).getByRole("button", { name: /^All/ }));
    } finally { pipelines.map = new Map(); }
  });

  it("groups Sessions tab by status with nested tab rows and filter chips remembered per account", async () => {
    const { input } = openPalette();
    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));

    const groups = screen.getAllByRole("group").map((group) => group.getAttribute("aria-labelledby"));
    expect(groups).toEqual([
      "palette-group-sessions-needs",
      "palette-group-sessions-working",
      "palette-group-sessions-review",
      "palette-group-sessions-archived",
    ]);

    // Nested tab rows appear under the parent session.
    const nestedTab = document.getElementById("session-tab:s-needs:t-codex")!;
    expect(nestedTab).toBeTruthy();
    expect(nestedTab.getAttribute("data-nested-tab")).toBe("true");

    // Filter chips: Needs you shows count, filters list, and persists for this account.
    const toolbar = screen.getByRole("toolbar", { name: "Session filters" });
    const needsChip = within(toolbar).getByRole("button", { name: /Needs you/ });
    expect(needsChip.textContent).toContain("· 1");
    fireEvent.click(needsChip);
    expect(screen.getAllByRole("group").map((group) => group.getAttribute("aria-labelledby"))).toEqual([
      "palette-group-sessions-needs",
    ]);

    // Save a custom filter chip and verify it is remembered for Alice, not Bob.
    fireEvent.change(input, { target: { value: "api" } });
    fireEvent.click(within(toolbar).getByRole("button", { name: "Save filter" }));
    const nameInput = within(toolbar).getByLabelText("Filter name");
    fireEvent.change(nameInput, { target: { value: "API urgent" } });
    fireEvent.click(within(toolbar).getByRole("button", { name: "Confirm save filter" }));
    expect(within(toolbar).getByRole("button", { name: "API urgent" }).getAttribute("aria-pressed")).toBe("true");

    // Switching accounts starts with a clean chip state.
    cleanup();
    mocks.account = {
      state: "signed-in",
      identity: { name: "Bob", email: "bob@procyon.ai", organization: "Procyon", organizationId: "org-1" },
      expiresAt: null,
      lastError: null,
    };
    openPalette();
    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
    const bobToolbar = screen.getByRole("toolbar", { name: "Session filters" });
    expect(within(bobToolbar).queryByRole("button", { name: "API urgent" })).toBeNull();
    expect(within(bobToolbar).getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("opens the matched tab directly when searching a tab's title", async () => {
    const { input, onOpenChange } = openPalette();
    fireEvent.change(input, { target: { value: "Review the card layout" } });

    const tabRow = await screen.findByRole("option", { name: /api-fix › Review the card layout/ });
    expect(tabRow.id).toBe("session-tab:s-needs:t-codex");

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    await waitFor(() => expect(store.getSessionStore().selectedSessionId).toBe("s-needs"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("set_active_tab", { sessionId: "s-needs", tabId: "t-codex" }));
  });

  it("renames a session inline on ⌘E and cancels on Escape without closing the palette", async () => {
    const { input, onOpenChange } = openPalette();
    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
    // First selectable row is s-needs.
    fireEvent.keyDown(input, { key: "e", metaKey: true });

    const renameInput = await screen.findByLabelText("Rename session") as HTMLInputElement;
    expect(renameInput.value).toBe("api-fix");

    // Escape cancels inline rename and leaves palette open.
    fireEvent.keyDown(renameInput, { key: "Escape" });
    expect(screen.queryByLabelText("Rename session")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    // Re-enter rename, change title, and submit.
    fireEvent.keyDown(input, { key: "e", metaKey: true });
    const renameAgain = await screen.findByLabelText("Rename session");
    fireEvent.change(renameAgain, { target: { value: "api-fix v2" } });
    fireEvent.submit(renameAgain.closest("form")!);

    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("rename_session", { sessionId: "s-needs", title: "api-fix v2" }));
    expect(screen.queryByLabelText("Rename session")).toBeNull();
  });

  it("asks for confirmation on ⌘⌫ and never archives or deletes on a single key press", async () => {
    const { input, onOpenChange } = openPalette();
    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));

    // Single ⌘⌫ must NEVER invoke archive or delete.
    fireEvent.keyDown(input, { key: "Backspace", metaKey: true });
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_session_archived", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("delete_session", expect.anything());

    // Confirmation sub-view is now on top of the stack.
    expect(await screen.findByRole("option", { name: /^Archive session/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /^Delete session permanently/ })).toBeTruthy();

    // Pressing Escape pops the confirmation sub-view without closing the palette or mutating.
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("option", { name: /^Delete session permanently/ })).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_session_archived", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("delete_session", expect.anything());

    // Open confirmation again and explicitly confirm Archive.
    fireEvent.keyDown(input, { key: "Backspace", metaKey: true });
    fireEvent.click(await screen.findByRole("option", { name: /^Archive session/ }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("set_session_archived", { sessionId: "s-needs", archived: true }));

    // Open confirmation on another session and explicitly confirm Delete.
    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
    fireEvent.keyDown(input, { key: "Backspace", metaKey: true });
    fireEvent.click(await screen.findByRole("option", { name: /^Delete session permanently/ }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("delete_session", { sessionId: expect.any(String) }));
  });

  it("shows per-tab empty states and offers 'Search settings instead' on All tab no-results", async () => {
    const { input } = openPalette();
    fireEvent.change(input, { target: { value: "kubernetes-nonexistent-xyz" } });
    expect((await screen.findByRole("status")).textContent).toBe("No results for “kubernetes-nonexistent-xyz”");

    fireEvent.click(screen.getByRole("button", { name: "Search settings instead" }));
    expect(screen.getByRole("tab", { name: "Settings" }).getAttribute("aria-selected")).toBe("true");
    expect(input.value).toBe("kubernetes-nonexistent-xyz");
    expect((await screen.findByRole("status")).textContent).toBe("No settings match kubernetes-nonexistent-xyz");
  });

  it("pre-populates recent sessions, projects, and top actions on empty query without collapsing results height", () => {
    openPalette();
    const dialog = screen.getByTestId("command-palette-dialog");
    const listbox = screen.getByRole("listbox", { name: "Results" });
    expect(listbox.classList.contains("flex-auto")).toBe(true);
    expect(listbox.classList.contains("flex-1")).toBe(false);
    // In WebKit/WKWebView, any flex-1 (flex-basis: 0%) ancestor inside an h-fit flex column collapses to 0px
    // and lets the results list bleed into the footer.
    const wrapper = listbox.parentElement;
    expect(wrapper).toBeTruthy();
    expect(wrapper!.classList.contains("flex-auto")).toBe(true);
    expect(wrapper!.classList.contains("overflow-hidden")).toBe(true);
    for (let el = wrapper; el && el !== dialog; el = el.parentElement) {
      expect(el.classList.contains("flex-1")).toBe(false);
    }
    expect(screen.getByRole("group", { name: "Recent sessions" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Recent projects" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "App" })).toBeTruthy();
    expect(screen.getAllByRole("option").length).toBeGreaterThan(0);

    // Same layout invariant holds on the Sessions tab when SessionFilterChips is rendered.
    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
    expect(screen.getByRole("toolbar", { name: "Session filters" })).toBeTruthy();
    const sessionsListbox = screen.getByRole("listbox", { name: "Results" });
    for (let el: HTMLElement | null = sessionsListbox; el && el !== dialog; el = el.parentElement) {
      expect(el.classList.contains("flex-1")).toBe(false);
    }
  });

  it("nests session tabs via pre-grouped map and preserves exact search filtering across keystrokes and clear cycles", async () => {
    const { input } = openPalette();
    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));

    // Empty query shows both nested tabs under s-needs and no nested tabs under archived sessions.
    expect(document.getElementById("session:s-needs")).toBeTruthy();
    expect(document.getElementById("session-tab:s-needs:t-codex")).toBeTruthy();
    expect(document.getElementById("session-tab:s-needs:t-claude")).toBeTruthy();
    expect(document.getElementById("session-tab:s-working:t-docs")).toBeTruthy();

    // Typing character-by-character narrows accurately to the matching tab without duplicating sibling tabs.
    for (const partial of ["a", "au", "aud", "audi", "audit"]) {
      fireEvent.change(input, { target: { value: partial } });
    }
    await waitFor(() => expect(document.getElementById("session-tab:s-needs:t-claude")).toBeTruthy());
    expect(document.getElementById("session-tab:s-needs:t-codex")).toBeNull();
    expect(document.getElementById("session:s-working")).toBeNull();

    // Clearing the query restores all sessions and nested tabs cleanly.
    fireEvent.change(input, { target: { value: "" } });
    await waitFor(() => expect(document.getElementById("session-tab:s-needs:t-codex")).toBeTruthy());
    expect(document.getElementById("session-tab:s-working:t-docs")).toBeTruthy();
  });
});
