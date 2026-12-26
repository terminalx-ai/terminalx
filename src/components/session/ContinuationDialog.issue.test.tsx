import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IssuePipeline } from "@/types/issuePipeline";
import type { SessionEntry, TabEntry } from "@/types/session";

// #700: an issue's session starts set to resolve conflicts and merge when green.
// Continuing it in a new conversation must not take that back unasked: an off
// sent with the continuation revokes the switch on the session's pipeline.
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), prepare: vi.fn(), start: vi.fn(), send: vi.fn(), add: vi.fn(), destination: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/api", async (original) => {
  const actual = await original<typeof import("@/lib/api")>();
  return { ...actual, agent: { ...actual.agent, prepareContinuation: mocks.prepare, ensureStarted: mocks.start, send: mocks.send }, api: { ...actual.api, listHarnesses: async () => [{ id: "claude", name: "Claude Code", available: true }] } };
});
vi.mock("@/lib/continuation", async (original) => ({ ...await original<typeof import("@/lib/continuation")>(), launchContinuationInDestination: mocks.destination }));
// A project that chose nothing for the launch switches.
vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ projects: [{ path: "/repo", kind: "git", issuePipeline: { enabled: true } }, { path: "/other", name: "Other", kind: "folder" }] }),
  addTab: mocks.add,
}));
vi.mock("@/lib/agentEvents", () => ({ applyEvent: vi.fn() }));
vi.mock("@/lib/models", async (original) => ({
  ...await original<typeof import("@/lib/models")>(), loadModels: vi.fn(async () => {}), refreshModels: vi.fn(),
  useModels: () => [{ harness: "claude", id: "opus", label: "Opus", efforts: ["high"], defaultEffort: "high", isDefault: true, acceptsImages: true }],
}));
import { pipelineForSession, upsertPipeline, useIssuePipelines } from "@/lib/issuePipeline";
import { secondOpinionPrompt } from "@/lib/agentHandoff";
import type { Turn } from "@/lib/transcript";
import { ContinuationDialog } from "./ContinuationDialog";

/** The Autopilot fold, opened. */
const inMore = () => {
  const fold = screen.queryByRole("button", { name: "Autopilot" });
  if (fold?.getAttribute("aria-expanded") === "false") fireEvent.click(fold);
  return screen;
};


const source = { id: "source", harness: "claude", model: "opus", effort: "high", permissionMode: "plan", status: "completed" } as TabEntry;
const issue = { provider: "github", id: "700", identifier: "#700", title: "Merge issue sessions when green", url: "https://example.test/issues/700" };
let sessionCount = 0;

/** An issue's session, with its pipeline as given, or none. Each test has its own session: the pipeline store is the app's. */
function issueSession(pipeline: Partial<IssuePipeline> | null): SessionEntry {
  const id = `issue-author-${++sessionCount}`;
  if (pipeline) {
    upsertPipeline({
      id: `pipeline-${id}`, projectPath: "/repo", issue, branch: "raccoon/700", author: { sessionId: id, tabId: "source" }, reviewer: null,
      autoMerge: true, resolveConflicts: true, stopped: false, stage: "work", state: "working", round: 0, maxRounds: 3, events: [],
      created: "2026-11-01T00:00:00Z", modified: "2026-11-01T00:00:00Z", ...pipeline,
    } as IssuePipeline);
  }
  return { id, projectPath: "/repo", cwd: "/repo/.raccoon/worktrees/700", title: "#700 Merge issue sessions when green", issue, tabs: [source] } as SessionEntry;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.add.mockResolvedValue({ ...source, id: "next" });
  mocks.start.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue({ events: [] });
  // `issue_pipeline_continue` answering null: nothing was handed on (the engine's tests cover the handoff).
  // The runtime lists no pipeline; one the app's store holds is still treated as bound.
  mocks.invoke.mockImplementation(async (command: string) => (command === "issue_pipelines_list" ? [] : null));
});
afterEach(cleanup);

async function continueIn(session: SessionEntry) {
  mocks.prepare.mockResolvedValue({ sessionId: session.id, tabId: "source", title: session.title, cwd: session.cwd, provider: "claude", sourceActive: false, transcriptPath: "/history", lastPrompt: "Work", lastUpdate: "Ready" });
  render(<ContinuationDialog session={session} source={source} onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(false));
  const shown = ["Resolve conflicts automatically", "Merge when green"].map((name) => inMore().getByRole("switch", { name }).getAttribute("aria-checked"));
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("issue_pipeline_continue", expect.anything()));
  const [, args] = mocks.invoke.mock.calls.find(([command]) => command === "issue_pipeline_continue")!;
  return { shown, sent: (args as { options: unknown }).options };
}

it("carries both switches on, as the issue's pipeline holds them", async () => {
  const { shown, sent } = await continueIn(issueSession({ autoMerge: true, resolveConflicts: true }));
  expect(shown).toEqual(["true", "true"]);
  expect(sent).toEqual({ autoMerge: true, resolveConflicts: true });
});

it("carries a switch the pipeline turned off as off, and the other as it is", async () => {
  // Whatever the session's chat box had chosen before.
  const { shown, sent } = await continueIn({ ...issueSession({ autoMerge: false, resolveConflicts: true }), autoPr: { autoMerge: true } });
  expect(shown).toEqual(["true", "false"]);
  expect(sent).toEqual({ autoMerge: false, resolveConflicts: true });
});

/** Continue with no pipeline bound here: a real new session in the same checkout. */
async function continueAsNewSession(session: SessionEntry) {
  mocks.destination.mockResolvedValue({ stage: "delivered" });
  mocks.prepare.mockResolvedValue({ sessionId: session.id, tabId: "source", title: session.title, cwd: session.cwd, provider: "claude", sourceActive: false, transcriptPath: "/history", lastPrompt: "Work", lastUpdate: "Ready" });
  render(<ContinuationDialog session={session} source={source} onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(false));
  const shown = ["Resolve conflicts automatically", "Merge when green"].map((name) => inMore().getByRole("switch", { name }).getAttribute("aria-checked"));
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(mocks.destination).toHaveBeenCalledTimes(1));
  const [, target, settings] = mocks.destination.mock.calls[0];
  return { shown, target, settings };
}

it("leaves a merged pipeline as history: nothing to hand on, so it continues as a new session", async () => {
  const session = issueSession({ state: "merged", stage: "merge" });
  const { shown, target, settings } = await continueAsNewSession(session);
  expect(shown).toEqual(["true", "true"]);
  expect(target).toEqual({ projectPath: "/repo", worktree: false, cwd: session.cwd });
  expect(settings.pipeline).toEqual({ autoMerge: true, resolveConflicts: true, standby: true, on: true });
  expect(mocks.invoke.mock.calls.some(([command]) => command === "issue_pipeline_continue")).toBe(false);
  expect(mocks.add).not.toHaveBeenCalled();
});

it("hands nothing on from a session that has no pipeline: the new session starts with Auto PR as any session does", async () => {
  const session = issueSession(null);
  const { shown, target, settings } = await continueAsNewSession(session);
  expect(shown).toEqual(["true", "true"]);
  expect(target).toEqual({ projectPath: "/repo", worktree: false, cwd: session.cwd });
  expect(settings.pipeline).toEqual({ autoMerge: true, resolveConflicts: true, standby: true, on: true });
  expect(mocks.invoke.mock.calls.some(([command]) => command === "issue_pipeline_continue" || command === "issue_pipeline_start")).toBe(false);
  expect(mocks.add).not.toHaveBeenCalled();
});

it("a second opinion creates one tab and sends one diff prompt while keeping the source pipeline", async () => {
  const session = issueSession({});
  const original = { ...source, harness: "codex" };
  session.tabs = [original];
  const { result } = renderHook(() => useIssuePipelines());
  const before = pipelineForSession(result.current, session.id);
  const prompt = secondOpinionPrompt({ key: "turn", seq: 1, ts: "", live: false, toolCount: 1, editedFiles: 1,
    prompt: { text: "Fix the bug", ts: "", seq: 1 }, completed: { status: "ok", ts: "" },
    work: [{ kind: "text", key: "answer", seq: 3, text: "Fixed" }, { kind: "tool", key: "edit", call: { callId: "edit", name: "Edit", toolType: "edit", input: {}, seq: 2, edits: [{ path: "app.ts", kind: "update", unified: "@@ -1 +1 @@\n-bug\n+fix" }] } }],
  } satisfies Turn);
  const onClose = vi.fn();
  render(<ContinuationDialog session={session} source={original} initialHarness="claude" reviewPrompt={prompt} onClose={onClose} />);
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(mocks.add).toHaveBeenCalledExactlyOnceWith(session.id, "claude", "opus", expect.anything(), "plan");
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith(session.id, "next", prompt, undefined, true);
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.invoke.mock.calls.filter(([command]) => command.startsWith("issue_pipeline_"))).toEqual([]);
  expect(pipelineForSession(result.current, session.id)).toEqual(before);
});


it.each(["/other", ""])("choosing destination %j leaves source pipeline authority and switches behind", async (projectPath) => {
  const session = issueSession({ autoMerge: true, resolveConflicts: true });
  const before = structuredClone(session);
  const { result } = renderHook(() => useIssuePipelines());
  const authority = structuredClone(pipelineForSession(result.current, session.id));
  mocks.destination.mockResolvedValue({ stage: "delivered" });
  mocks.prepare.mockResolvedValue({ sessionId: session.id, tabId: source.id, title: session.title, cwd: session.cwd, provider: "claude", sourceActive: false, transcriptPath: "/history", lastPrompt: "Work", lastUpdate: "Ready" });
  render(<ContinuationDialog session={session} source={source} onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(false));
  fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: projectPath } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(mocks.destination).toHaveBeenCalledTimes(1));
  expect(mocks.destination.mock.calls[0][2].pipeline).toBeUndefined();
  expect(mocks.invoke.mock.calls.some(([command]) => command === "issue_pipeline_continue")).toBe(false);
  expect(session).toEqual(before);
  expect(pipelineForSession(result.current, session.id)).toEqual(authority);
});

it("unblocks ContinuationDialog when a reservation clears in the live pipeline store", async () => {
  const session = issueSession({
    stage: "merge",
    state: "working",
    checkingLocally: true,
    modified: "2026-12-25T10:00:00Z",
  });
  const livePipeline = pipelineForSession(renderHook(() => useIssuePipelines()).result.current, session.id)!.pipeline;
  // One-shot runtime snapshot also reports the active reservation.
  mocks.invoke.mockImplementation(async (command: string) => (command === "issue_pipelines_list" ? [livePipeline] : null));
  mocks.prepare.mockResolvedValue({ sessionId: session.id, tabId: "source", title: session.title, cwd: session.cwd, provider: "claude", sourceActive: false, transcriptPath: "/history", lastPrompt: "Work", lastUpdate: "Ready" });
  render(<ContinuationDialog session={session} source={source} onClose={vi.fn()} />);

  await screen.findByTestId("continuation-checkout-reserved");
  // Toggle off new worktree so Start is blocked while checks run.
  fireEvent.click(screen.getByRole("switch", { name: "Start on a new branch in a worktree" }));
  expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(true);

  // Live store clears checkingLocally while the dialog stays open: Start unblocks immediately.
  upsertPipeline({ ...livePipeline, checkingLocally: false, modified: "2026-12-25T10:01:00Z" });
  await waitFor(() => expect(screen.queryByTestId("continuation-checkout-reserved")).toBeNull());
  expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(false);
});
