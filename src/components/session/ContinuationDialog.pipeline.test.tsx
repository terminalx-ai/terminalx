import { pendingHandoff, releaseHandoff } from "@/lib/pendingHandoffs";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
import type { SessionEntry, TabEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), prepare: vi.fn(), start: vi.fn(), send: vi.fn(), add: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/api", async (original) => {
  const actual = await original<typeof import("@/lib/api")>();
  return { ...actual, agent: { ...actual.agent, prepareContinuation: mocks.prepare, ensureStarted: mocks.start, send: mocks.send }, api: { ...actual.api, listHarnesses: async () => [{ id: "claude", name: "Claude Code", available: true }] } };
});
vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ projects: [{ path: "/repo", kind: "git", issuePipeline: { enabled: true, autoMerge: true, resolveConflicts: true } }] }),
  addTab: mocks.add,
  upsertSession: vi.fn(),
  selectSession: vi.fn(),
  getSessions: () => ({ sessions: [] }),
  patchSession: vi.fn(),
}));
vi.mock("@/lib/agentEvents", () => ({ applyEvent: vi.fn() }));
// The app's pipeline list holds none of these pipelines, so the switches start
// at the project's choice (on) and are turned off by hand. Continuing with a
// pipeline the list holds starts at its switches: ContinuationDialog.issue.test.tsx.
vi.mock("@/lib/issuePipeline", async (original) => ({ ...await original<typeof import("@/lib/issuePipeline")>(), useIssuePipelines: () => [] }));
vi.mock("@/lib/models", async (original) => ({
  ...await original<typeof import("@/lib/models")>(), loadModels: vi.fn(async () => {}), refreshModels: vi.fn(),
  useModels: () => [{ harness: "claude", id: "opus", label: "Opus", efforts: ["high"], defaultEffort: "high", isDefault: true, acceptsImages: true }],
}));
import { ContinuationDialog } from "./ContinuationDialog";

/** The Autopilot fold, opened. */
const inMore = () => {
  const fold = screen.queryByRole("button", { name: "Autopilot" });
  if (fold?.getAttribute("aria-expanded") === "false") fireEvent.click(fold);
  return screen;
};

const source = { id: "source", harness: "claude", model: "opus", effort: "high", permissionMode: "plan", status: "completed" } as TabEntry;
const session = { id: "author", projectPath: "/repo", cwd: "/repo/work", title: "Work", tabs: [source] } as SessionEntry;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.prepare.mockResolvedValue({ sessionId: "author", tabId: "source", title: "Work", cwd: session.cwd, provider: "claude", sourceActive: false, transcriptPath: "/history", lastPrompt: "Work", lastUpdate: "Ready" });
  mocks.add.mockResolvedValue({ ...source, id: "next" });
  mocks.start.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue({ events: [] });
});
afterEach(cleanup);

const prior = { id: "p", projectPath: "/repo", author: { sessionId: "author", tabId: "source" }, autoMerge: true, resolveConflicts: true, events: [], stage: "work", state: "working" };

async function startWithEverySwitchOff(launchSession: SessionEntry) {
  render(<ContinuationDialog session={launchSession} source={source} onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(false));
  for (const name of ["Merge when green", "Resolve conflicts automatically"]) {
    const toggle = inMore().getByRole("switch", { name });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  }
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
}

// A pipeline the runtime still binds to this session is handed on in place, so it
// never keeps running for a session nobody is in. The app's own list may not hold it
// yet; the dialog asks the runtime (issue_pipelines_list) before it lets Start run.
it.each(["existing", "refused", "stopped"])("carries both off choices through the real continuation flow: %s pipeline", async (state) => {
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "issue_pipelines_list") return [{ ...prior, state: state === "stopped" ? "stopped" : "working" }];
    if (command !== "issue_pipeline_continue") return null;
    // This is the native boundary, not a stub of launchContinuation or its
    // preparation helper. Engine tests exercise the command's state transition.
    expect(args).toEqual({ sessionId: "author", tabId: "next", options: { autoMerge: false, resolveConflicts: false } });
    if (state === "refused") throw new Error("Author is busy; permissions revoked, handoff refused");
    if (state === "stopped") throw new Error("Resume this pipeline before handing it to a new author conversation.");
    return { pipeline: { ...prior, author: { sessionId: "author", tabId: "next" }, ...args.options }, authorBrief: "PIPELINE HANDOFF" };
  });
  await startWithEverySwitchOff(session);
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("issue_pipeline_continue", expect.anything()));
  expect(mocks.invoke.mock.calls.some(([command]) => command === "issue_pipeline_start")).toBe(false);
  expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
  if (state === "refused" || state === "stopped") {
    await screen.findByText(state === "refused" ? /Author is busy/ : /Resume this pipeline/);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(mocks.send).toHaveBeenCalled());
    expect(mocks.invoke.mock.invocationCallOrder[mocks.invoke.mock.calls.findIndex(([command]) => command === "issue_pipeline_continue")]).toBeLessThan(mocks.start.mock.invocationCallOrder[0]);
    expect(mocks.send.mock.calls[0][2].includes("PIPELINE HANDOFF")).toBe(true);
    expect(mocks.send.mock.calls[0].slice(0, 2)).toEqual(["author", "next"]);
    expect(mocks.send.mock.calls[0][2]).toContain('"workingDirectory": "' + session.cwd + '"');
    expect(mocks.send.mock.calls[0][2]).toContain("/history");
  }
});

// With no pipeline bound here (none, merged, or its worktree cleaned up), Continue in
// New Session starts a real new session in the same checkout: nothing is handed on, and
// with every switch off no automation starts.
it.each(["absent", "merged", "cleaned"])("starts a real new session in the same checkout when no pipeline is bound: %s pipeline", async (state) => {
  const launchSession = state === "cleaned" ? { ...session, cwd: session.projectPath, worktreeRemoved: true, branch: "main", baseRef: null } : session;
  mocks.prepare.mockResolvedValue({ sessionId: "author", tabId: "source", title: "Work", cwd: launchSession.cwd, provider: "claude", sourceActive: false, transcriptPath: "/history", lastPrompt: "Work", lastUpdate: "Ready" });
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "issue_pipelines_list") return state === "merged" ? [{ ...prior, state: "merged" }] : [];
    if (command === "create_session") return { id: "fresh", projectPath: "/repo", cwd: args.req.cwd, title: args.req.title, tabs: [{ ...source, id: "next" }] };
    return null;
  });
  await startWithEverySwitchOff(launchSession);
  // The new session opens and waits for the reader: its history is held for their first message.
  await waitFor(() => expect(pendingHandoff("next")).toBeTruthy());
  const created = mocks.invoke.mock.calls.find(([command]) => command === "create_session");
  expect(created?.[1].req).toMatchObject({ projectPath: "/repo", cwd: launchSession.cwd, useWorktree: false, title: "Work (fork)" });
  expect(mocks.invoke.mock.calls.some(([command]) => command === "issue_pipeline_continue")).toBe(false);
  expect(mocks.invoke.mock.calls.some(([command]) => command === "issue_pipeline_start")).toBe(false);
  // Kept with the new session, or its first message would start what was switched off here.
  expect(mocks.invoke).toHaveBeenCalledWith("set_session_auto_pr", { sessionId: "fresh", choice: { autoMerge: false, resolveConflicts: false, on: false } });
  expect(mocks.add).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
  const held = pendingHandoff("next")!;
  expect(held).not.toContain("PIPELINE HANDOFF");
  expect(held).toContain('"workingDirectory": "' + launchSession.cwd + '"');
  expect(held).toContain("/history");
  releaseHandoff("next");
});

it("continues in place when this session reviews a pipeline", async () => {
  mocks.invoke.mockImplementation(async (command) => {
    if (command === "issue_pipelines_list") return [{ ...prior, author: { sessionId: "someone-else", tabId: "t" }, reviewer: { sessionId: "author", tabId: "source" } }];
    return null;
  });
  await startWithEverySwitchOff(session);
  await waitFor(() => expect(mocks.add).toHaveBeenCalled());
  expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
});

it("starts nothing for the new session before the reader writes there, with everything on by default", async () => {
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "issue_pipelines_list") return [];
    if (command === "create_session") return { id: "fresh", projectPath: "/repo", cwd: args.req.cwd, title: args.req.title, tabs: [{ ...source, id: "next" }] };
    return null;
  });
  render(<ContinuationDialog session={session} source={source} onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(pendingHandoff("next")).toBeTruthy());
  releaseHandoff("next");
  expect(mocks.send).not.toHaveBeenCalled();
  // Nor is a choice nobody made written down as one.
  for (const name of ["issue_pipeline_start", "issue_pipeline_continue", "set_session_auto_pr"]) expect(mocks.invoke.mock.calls.some(([command]) => command === name), name).toBe(false);
});

it("takes what a person had chosen for the chat along to the session that continues it", async () => {
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "issue_pipelines_list") return [];
    if (command === "create_session") return { id: "fresh", projectPath: "/repo", cwd: args.req.cwd, title: args.req.title, tabs: [{ ...source, id: "next" }] };
    return null;
  });
  render(<ContinuationDialog session={{ ...session, autoPr: { autoMerge: false } }} source={source} onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(false));
  // Shown off, and left alone.
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(pendingHandoff("next")).toBeTruthy());
  releaseHandoff("next");
  expect(mocks.invoke).toHaveBeenCalledWith("set_session_auto_pr", { sessionId: "fresh", choice: { autoMerge: false } });
});

it("does not take a run that only stands by for one that is bound here", async () => {
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "issue_pipelines_list") return [{ ...prior, state: "working", standby: true }];
    if (command === "create_session") return { id: "fresh", projectPath: "/repo", cwd: args.req.cwd, title: args.req.title, tabs: [{ ...source, id: "next" }] };
    return null;
  });
  render(<ContinuationDialog session={session} source={source} onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(pendingHandoff("next")).toBeTruthy());
  releaseHandoff("next");
  expect(mocks.add).not.toHaveBeenCalled();
});

it("defaults same-project handoff to a new worktree when the checkout is reserved for conflict resolution", async () => {
  const resolving = {
    ...prior,
    stage: "resolve" as const,
    state: "working" as const,
    standby: true,
    resolver: { sessionId: session.id, tabId: "resolver-tab" },
    resolution: { head: "aaaa", base: "main", baseCommit: "bbbb" },
  };
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "issue_pipelines_list") return [resolving];
    if (command === "create_session") return { id: "fresh-wt", projectPath: "/repo", cwd: "/repo/.raccoon/worktrees/new", title: args.req.title, tabs: [{ ...source, id: "next-wt" }] };
    return null;
  });
  render(<ContinuationDialog session={session} source={source} onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByTestId("continuation-checkout-reserved")).toBeTruthy());
  const toggle = screen.getByRole("switch", { name: "Start on a new branch in a worktree" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");

  // Turning off the new worktree toggle blocks starting in the reserved checkout instead of opening a broken tab.
  fireEvent.click(toggle);
  expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(true);

  // Turning it back on creates a fresh worktree session instead of reusing the reserved checkout.
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(pendingHandoff("next-wt")).toBeTruthy());
  releaseHandoff("next-wt");
  expect(mocks.add).not.toHaveBeenCalled();
  expect(mocks.invoke).toHaveBeenCalledWith("create_session", expect.objectContaining({
    req: expect.objectContaining({ projectPath: "/repo", useWorktree: true, onMain: false }),
  }));
});

it("uses local-checks copy instead of conflict-resolver copy when checkingLocally reserves the checkout", async () => {
  const checking = {
    ...prior,
    id: "p-checks-copy",
    stage: "merge" as const,
    state: "working" as const,
    checkingLocally: true,
    modified: "2026-12-25T10:00:00Z",
  };
  mocks.invoke.mockImplementation(async (command) => (command === "issue_pipelines_list" ? [checking] : null));
  render(<ContinuationDialog session={session} source={source} onClose={vi.fn()} />);

  const notice = await screen.findByTestId("continuation-checkout-reserved");
  expect(notice.textContent).toContain("TerminalX is running checks on this checkout.");
  expect(notice.textContent).toContain("without waiting for checks to finish");
  expect(notice.textContent).not.toContain("resolver");
});

