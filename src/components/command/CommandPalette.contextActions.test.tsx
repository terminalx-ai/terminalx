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
import type { BranchSnapshot } from "@/lib/branchStep";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openUrl: vi.fn(),
  showPanelTab: vi.fn(),
  branchSnapshot: null as BranchSnapshot | null,
  account: null as object | null,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(), openUrl: mocks.openUrl }));
vi.mock("@/components/layout/AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/lib/panelTab", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/panelTab")>(),
  showPanelTab: mocks.showPanelTab,
}));

const { CommandPalette } = await import("./CommandPalette");
const store = await import("@/lib/sessions");
const dialogs = await import("@/lib/dialogs");
const { registerShortcut } = await import("@/lib/hotkeys");

const makeSession = (extra: Partial<SessionEntry> = {}): SessionEntry => ({
  id: "s1",
  projectPath: "/alpha",
  cwd: "/alpha",
  branch: "feat/palette",
  worktreeRemoved: false,
  title: "Per-project setup and run scripts",
  created: "2026-11-01T00:00:00Z",
  modified: "2026-11-10T00:00:00Z",
  archived: false,
  pinned: false,
  tabs: [],
  ...extra,
});

const unregisters: (() => void)[] = [];

beforeEach(async () => {
  mocks.branchSnapshot = null;
  mocks.openUrl.mockReset().mockResolvedValue(undefined);
  mocks.showPanelTab.mockReset();
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "list_projects") return { projects: [{ path: "/alpha", name: "Alpha", kind: "git" }], lastSelected: "/alpha" };
    if (command === "list_sessions") return [makeSession()];
    if (command === "branch_step_refresh") return mocks.branchSnapshot;
    if (command === "account_status" && mocks.account) return mocks.account;
    if (command === "pr_check_authority") return { token: "auth-1" };
    if (command === "local_sections") return { revision: 1, sections: [] };
    if (command === "list_workspaces" || command === "list_harnesses" || command === "session_summaries") return [];
    if (command === "session_row_statuses") return {};
    return null;
  });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
  await act(async () => {
    await store.refreshEverything();
    store.setShowArchived(false);
    store.selectSession("s1");
  });
});

afterEach(() => {
  while (unregisters.length) unregisters.pop()?.();
  cleanup();
  act(() => dialogs.closeLinkIssue());
});

function openActionsTab(onOpenSettings = vi.fn()) {
  const onOpenChange = vi.fn();
  render(<CommandPalette open onOpenChange={onOpenChange} onOpenSettings={onOpenSettings} onCreated={vi.fn()} />);
  fireEvent.click(screen.getByRole("tab", { name: "Actions" }));
  return { onOpenChange, onOpenSettings, input: screen.getByLabelText("Command palette search") as HTMLInputElement };
}

/** Read the account again, as the app does after a sign-in or a sign-out. */
async function account(state: "signed-in" | "signed-out") {
  const { refreshAccount } = await import("@/lib/account");
  mocks.account = { state, identity: null, expiresAt: null, lastError: null };
  await act(refreshAccount);
}

describe("PRO-201: context-aware session actions and app entries", () => {
  it("leaves Copy link out while signed out, since a session is shared from an account", async () => {
    await account("signed-out");
    openActionsTab();
    const group = await screen.findByRole("group", { name: /^This session/ });
    expect(within(group).getByRole("option", { name: /^Archive session/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /^Copy (a )?link/ })).toBeNull();
  });

  it("shows Create PR and hides Merge PR / Mark ready / Fix checks when session has no PR", async () => {
    mocks.branchSnapshot = {
      revision: 1,
      sessionId: "s1",
      cwd: "/alpha",
      branch: "feat/palette",
      head: "abc",
      base: "main",
      mergeMethod: "squash",
      state: "noPr",
      actions: ["createPr", "commitPush"],
      pr: null,
      behindUpstream: false,
    };
    await account("signed-in");
    openActionsTab();

    const group = await screen.findByRole("group", { name: /^This session/ });
    expect(within(group).getByRole("option", { name: /^Create PR/ })).toBeTruthy();
    expect(within(group).getByRole("option", { name: /^Show changes/ })).toBeTruthy();
    expect(within(group).getByRole("option", { name: /^Commit/ })).toBeTruthy();
    expect(within(group).getByRole("option", { name: /^Link issue/ })).toBeTruthy();
    expect(within(group).getByRole("option", { name: /^Copy link/ })).toBeTruthy();
    expect(within(group).getByRole("option", { name: /^Archive session/ })).toBeTruthy();

    expect(within(group).queryByRole("option", { name: /^Merge PR/ })).toBeNull();
    expect(within(group).queryByRole("option", { name: /^Open pull request/ })).toBeNull();
    expect(within(group).queryByRole("option", { name: /^Mark ready for review/ })).toBeNull();
    expect(within(group).queryByRole("option", { name: /^Fix failing checks/ })).toBeNull();
    // Unbuilt external-editor "Open in" stays hidden.
    expect(within(group).queryByRole("option", { name: /^Open in / })).toBeNull();
  });

  it("shows Merge PR and Open pull request #782 (and hides Create PR) for a ready PR", async () => {
    act(() => {
      store.upsertSession(makeSession({
        rowStatus: {
          tabs: [],
          branch: "feat/palette",
          work: "none",
          branchStatus: {
            branch: "feat/palette",
            checked: true,
            headMatches: true,
            pr: { number: 782, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false },
          },
        },
      }));
    });
    mocks.branchSnapshot = {
      revision: 2,
      sessionId: "s1",
      cwd: "/alpha",
      branch: "feat/palette",
      head: "abc",
      base: "main",
      mergeMethod: "squash",
      state: "ready",
      actions: ["merge"],
      pr: { number: 782, url: "https://github.com/acme/alpha/pull/782", headSha: "abc", state: "OPEN" },
      behindUpstream: false,
    };

    const mergeHandler = vi.fn();
    unregisters.push(registerShortcut("git.merge", mergeHandler));
    openActionsTab();

    const group = await screen.findByRole("group", { name: /^This session/ });
    const mergeRow = await within(group).findByRole("option", { name: /^Merge PR/ });
    expect(within(group).getByRole("option", { name: /^Open pull request #782/ })).toBeTruthy();
    expect(within(group).queryByRole("option", { name: /^Create PR/ })).toBeNull();
    expect(within(group).queryByRole("option", { name: /^Mark ready for review/ })).toBeNull();

    fireEvent.click(mergeRow);
    await waitFor(() => expect(mergeHandler).toHaveBeenCalledTimes(1));
  });

  it("shows Mark ready for review on a draft PR and invokes branch_step_action markReady", async () => {
    act(() => {
      store.upsertSession(makeSession({
        rowStatus: {
          tabs: [],
          branch: "feat/palette",
          work: "none",
          branchStatus: {
            branch: "feat/palette",
            checked: true,
            headMatches: true,
            pr: { number: 780, state: "OPEN", draft: true, mergeable: "MERGEABLE", mergeStateStatus: "DRAFT", checks: "SUCCESS", inMergeQueue: false },
          },
        },
      }));
    });
    mocks.branchSnapshot = {
      revision: 3,
      sessionId: "s1",
      cwd: "/alpha",
      branch: "feat/palette",
      head: "abc",
      base: "main",
      mergeMethod: "squash",
      state: "draft",
      actions: ["markReady"],
      pr: { number: 780, url: "https://github.com/acme/alpha/pull/780", headSha: "abc", state: "OPEN" },
      behindUpstream: false,
    };

    openActionsTab();
    const group = await screen.findByRole("group", { name: /^This session/ });
    const readyRow = await within(group).findByRole("option", { name: /^Mark ready for review/ });
    expect(within(group).queryByRole("option", { name: /^Merge PR/ })).toBeNull();

    fireEvent.click(readyRow);
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith(
        "branch_step_action",
        expect.objectContaining({ sessionId: "s1", request: expect.objectContaining({ action: "markReady" }) }),
      ),
    );
  });

  it("shows Fix failing checks with failing count and detail on a PR with failing checks", async () => {
    act(() => {
      store.upsertSession(makeSession({
        rowStatus: {
          tabs: [],
          branch: "feat/palette",
          work: "none",
          branchStatus: {
            branch: "feat/palette",
            checked: true,
            headMatches: true,
            pr: { number: 781, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE", checks: "FAILURE", inMergeQueue: false },
          },
        },
      }));
    });
    mocks.branchSnapshot = {
      revision: 4,
      sessionId: "s1",
      cwd: "/alpha",
      branch: "feat/palette",
      head: "abc",
      base: "main",
      mergeMethod: "squash",
      state: "checksFailing",
      actions: ["fixChecks"],
      pr: {
        number: 781,
        url: "https://github.com/acme/alpha/pull/781",
        headSha: "abc",
        state: "OPEN",
        checks: [
          { name: "vitest", state: "failure", url: "https://github.com/acme/alpha/runs/1" },
          { name: "clippy", state: "failure", url: "https://github.com/acme/alpha/runs/2" },
        ],
      },
      behindUpstream: false,
    };

    const fixHandler = vi.fn();
    unregisters.push(registerShortcut("session.fixErrors", fixHandler));
    openActionsTab();

    const group = await screen.findByRole("group", { name: /^This session/ });
    const fixRow = await within(group).findByRole("option", { name: /^Fix failing checks/ });
    await waitFor(() => expect(fixRow.textContent).toContain("2 failing on #781"));
    expect(within(group).queryByRole("option", { name: /^Merge PR/ })).toBeNull();

    fireEvent.click(fixRow);
    await waitFor(() => expect(fixHandler).toHaveBeenCalledTimes(1));
  });

  it("wires every required App entry to the same real app actions as its menu or button", async () => {
    const checkUpdates = vi.fn();
    const cheatSheet = vi.fn();
    const feedback = vi.fn();
    const zenMode = vi.fn();
    const nextUnread = vi.fn();
    unregisters.push(
      registerShortcut("app.checkUpdates", checkUpdates),
      registerShortcut("app.shortcutCheatSheet", cheatSheet),
      registerShortcut("app.reportIssue", feedback),
      registerShortcut("app.zenMode", zenMode),
      registerShortcut("app.nextAttention", nextUnread),
    );

    const onOpenSettings = vi.fn();
    openActionsTab(onOpenSettings);
    const appGroup = screen.getByRole("group", { name: "App" });

    // Open changelog opens Settings → About changelog row.
    fireEvent.click(within(appGroup).getByRole("option", { name: /^Open changelog/ }));
    await waitFor(() => expect(onOpenSettings).toHaveBeenCalledWith("about.changelog"));

    // View archived sessions toggles store.showArchived.
    cleanup();
    openActionsTab();
    fireEvent.click(within(screen.getByRole("group", { name: "App" })).getByRole("option", { name: /^View archived sessions/ }));
    await waitFor(() => expect(store.getSessionStore().showArchived).toBe(true));

    // Check for updates, Keyboard shortcuts, Send feedback, Toggle zen mode, Go to next unread all dispatch their real app shortcuts.
    for (const [label, handler] of [
      [/^Check for updates/, checkUpdates],
      [/^Keyboard shortcuts(?! settings)/, cheatSheet],
      [/^Send feedback/, feedback],
      [/^Toggle zen mode/, zenMode],
      [/^Go to next unread/, nextUnread],
    ] as const) {
      cleanup();
      openActionsTab();
      fireEvent.click(within(screen.getByRole("group", { name: "App" })).getByRole("option", { name: label }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    }
  });

  it("runs Show changes via showPanelTab('changes') and Link issue via openLinkIssue", async () => {
    openActionsTab();
    fireEvent.click(within(screen.getByRole("group", { name: /^This session/ })).getByRole("option", { name: /^Show changes/ }));
    await waitFor(() => expect(mocks.showPanelTab).toHaveBeenCalledWith("changes"));

    cleanup();
    let linked: string | null = null;
    function Probe() {
      linked = dialogs.useDialogs().linkIssue;
      return null;
    }
    render(
      <>
        <CommandPalette open onOpenChange={vi.fn()} onOpenSettings={vi.fn()} onCreated={vi.fn()} />
        <Probe />
      </>,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Actions" }));
    fireEvent.click(within(screen.getByRole("group", { name: /^This session/ })).getByRole("option", { name: /^Link issue/ }));
    await waitFor(() => expect(linked).toBe("s1"));
  });
});
