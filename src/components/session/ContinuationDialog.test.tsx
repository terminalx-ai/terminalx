import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "@/lib/api";
import type { Project, SessionEntry, TabEntry } from "@/types/session";
import type { ContinuationContext } from "@/lib/continuation";
const mocks = vi.hoisted(() => ({ prepare: vi.fn(), providers: vi.fn(), launch: vi.fn(), move: vi.fn(), submit: vi.fn(), workspaces: vi.fn(), launchDestination: vi.fn(), projects: [] as Project[] }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : () => null) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
}));
vi.mock("@/lib/api", async (original) => ({ ...await original<typeof import("@/lib/api")>(), agent: { prepareContinuation: mocks.prepare, submitWaiting: mocks.submit }, api: { listHarnesses: mocks.providers, listWorkspaces: mocks.workspaces }, errorMessage: String }));
vi.mock("@/lib/continuation", async (original) => ({ ...await original<typeof import("@/lib/continuation")>(), launchContinuation: mocks.launch, launchContinuationInDestination: mocks.launchDestination, moveChatToProject: mocks.move }));
vi.mock("@/lib/sessions", async (original) => ({ ...await original<typeof import("@/lib/sessions")>(), useSessionStore: () => ({ projects: mocks.projects }) }));
const model = (harness: string, id: string, label: string, efforts: string[], isDefault = false): ModelInfo =>
  ({ id, label, harness, efforts, defaultEffort: efforts[1] ?? null, acceptsImages: true, isDefault, upgrade: null, description: null });
const catalog = [
  model("claude", "opus", "Opus", ["low", "medium", "high", "max"], true),
  model("claude", "sonnet", "Sonnet", ["low", "medium", "high"]),
  model("codex", "gpt-6", "GPT-6", ["low", "medium", "high"], true),
  model("codex", "gpt-6-mini", "GPT-6 Mini", ["low", "medium"]),
];
vi.mock("@/lib/models", async (original) => ({
  // The pure helpers stay real; only the list and its loading are stubbed.
  ...(await original<typeof import("@/lib/models")>()),
  loadModels: vi.fn(async () => {}),
  refreshModels: vi.fn(),
  useModels: (harness?: string) => catalog.filter((m) => !harness || m.harness === harness),
}));
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { forgetAgentAccounts } from "@/lib/useSessionAgent";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { continuationPrompt, IN_INPUT } from "@/lib/continuation";
import { ContinuationDialog } from "./ContinuationDialog";
import { openPickerSection } from "@/test/agentPicker";

/** The Autopilot fold, opened. */
const inMore = () => {
  const fold = screen.queryByRole("button", { name: "Autopilot" });
  if (fold?.getAttribute("aria-expanded") === "false") fireEvent.click(fold);
  return screen;
};

const source = { id: "source", harness: "claude", title: "Fix issue", status: "waiting", model: "sonnet", effort: "low", permissionMode: "plan" } as TabEntry;
const session = { id: "workspace", cwd: "/same/cwd", title: "Workspace" } as SessionEntry;
const context: ContinuationContext = { sessionId: session.id, tabId: source.id, title: "Fix issue", cwd: session.cwd, provider: "claude", providerSessionId: "original", sourceActive: true, transcriptPath: "/history.jsonl", fullUnavailableReason: null, lastPrompt: "Fix issue", lastUpdate: "Halfway", partialCapture: null };
const providers = [{ id: "claude", name: "Claude Code", available: true }, { id: "codex", name: "Codex", available: true }];
/** A new session in the same place starts without an all-off pipeline: there is nothing for it to revoke. */
const hereSettings = { harness: "claude", model: "sonnet", effort: "low", permissionMode: "plan" };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.projects = [];
  mocks.prepare.mockResolvedValue(context);
  mocks.workspaces.mockResolvedValue([]);
  mocks.providers.mockResolvedValue(providers);
  // The runtime knows of no automation pipeline bound to these sessions.
  vi.mocked(invoke).mockImplementation(async (command: string) => (command === "issue_pipelines_list" ? [] : undefined) as never);
  setPrefs({ lastAgent: "codex", lastModel: { claude: "opus", codex: "gpt-6-mini" }, lastEffort: { claude: "high", codex: "medium" }, lastMode: "auto", bypassConfirmed: false });
});
afterEach(cleanup);
function open(onClose = vi.fn(), into?: { project: Project; worktree: boolean }) { return { ...render(<ContinuationDialog session={session} source={source} into={into} onClose={onClose} />), onClose }; }
async function loaded(start = "Start New Session") { await waitFor(() => expect(screen.getByRole("button", { name: start }).hasAttribute("disabled")).toBe(false)); }
const shown = () => ["Agent", "Model", "Effort", "Permissions"].map((title) => screen.getByTitle(title).textContent);
async function pickAgent(name: string) {
  fireEvent.click(within(await openPickerSection("Agent")).getByRole("menuitem", { name }));
}
it("preselects the requested counterpart and preserves the source permission mode", async () => {
  mocks.launchDestination.mockResolvedValue({ stage: "delivered" });
  render(<ContinuationDialog session={session} source={source} initialHarness="codex" onClose={vi.fn()} />);
  await loaded();
  expect(shown()).toEqual(["Codex", "GPT-6 Mini", "Medium", "Plan"]);
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledWith(context, null, expect.objectContaining({ harness: "codex", permissionMode: "plan" }), continuationPrompt(context, "focused"), expect.any(Function), undefined, expect.any(Function), context.cwd));
});
it("automatically asks once for a second opinion, without exporting history or carrying automation", async () => {
  mocks.launch.mockResolvedValue({ stage: "delivered" });
  render(<StrictMode><ContinuationDialog session={session} source={{ ...source, permissionMode: "bypassPermissions" }} initialHarness="codex" reviewPrompt="Review this recorded diff" onClose={vi.fn()} /></StrictMode>);
  await waitFor(() => expect(mocks.launch).toHaveBeenCalledTimes(1));
  expect(mocks.launch).toHaveBeenCalledWith(expect.objectContaining({ sessionId: session.id, cwd: session.cwd }), { harness: "codex", model: "gpt-6-mini", effort: "medium", permissionMode: "plan" }, "Review this recorded diff", expect.any(Function), undefined, expect.any(Function), "review");
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.workspaces).not.toHaveBeenCalled();
  expect(screen.queryByRole("group", { name: "New session settings" })).toBeNull();
  expect(screen.getByTestId("review-settings").textContent).toContain("Codex · GPT-6 Mini · Plan (read-only)");
  expect(screen.getByText(/Share the selected turn's prompt, answer and recorded file diffs with Codex/)).toBeTruthy();
});
it("retries a failed turn's prompt as it was in a new tab, in the tab's own mode (PRO-378)", async () => {
  mocks.launch.mockResolvedValue({ stage: "delivered" });
  render(<ContinuationDialog session={session} source={{ ...source, permissionMode: "bypassPermissions" }} initialHarness="codex" reviewPrompt="Fix the flaky test" retry onClose={vi.fn()} />);
  await waitFor(() => expect(mocks.launch).toHaveBeenCalledTimes(1));
  expect(mocks.launch).toHaveBeenCalledWith(expect.objectContaining({ sessionId: session.id }), expect.objectContaining({ harness: "codex", permissionMode: "bypassPermissions" }), "Fix the flaky test", expect.any(Function), undefined, expect.any(Function), "review");
  expect(screen.getByRole("heading", { name: "Retry in a new tab" })).toBeTruthy();
  expect(screen.getByTestId("review-settings").textContent).not.toContain("Plan");
});
it("does not fall back to the source agent when the requested counterpart disappears", async () => {
  mocks.providers.mockResolvedValue([providers[0]]);
  render(<ContinuationDialog session={session} source={source} initialHarness="codex" reviewPrompt="Review" onClose={vi.fn()} />);
  await screen.findByRole("alert");
  expect(mocks.launch).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(true);
});
it("shows accessible source details, the source's launch settings, focused default and active-turn notice", async () => {
  open(); await loaded();
  expect(screen.getByRole("dialog").getAttribute("aria-labelledby")).toBeTruthy();
  expect(shown()).toEqual(["Claude Code", "Sonnet", "Low", "Plan"]);
  expect((inMore().getByRole("radio", { name: /Recent context/ }) as HTMLInputElement).checked).toBe(true);
});
it("starts the new tab with exactly the source conversation's settings", async () => {
  mocks.launchDestination.mockResolvedValue({ stage: "delivered", launched: { sessionId: session.id, tab: { id: "new" } } });
  open(); await loaded();
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledWith(context, null, hereSettings, continuationPrompt(context, "focused"), expect.any(Function), undefined, expect.any(Function), context.cwd));
});
it("switches provider to that provider's saved settings, keeps the mode, and launches exactly that", async () => {
  mocks.launchDestination.mockResolvedValue({ stage: "delivered", launched: { sessionId: session.id, tab: { id: "new" } } });
  open(); await loaded();
  await pickAgent("Codex");
  expect(shown()).toEqual(["Codex", "GPT-6 Mini", "Medium", "Plan"]);
  fireEvent.click(inMore().getByRole("radio", { name: /Full transcript/ }));
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledWith(context, null, { harness: "codex", model: "gpt-6-mini", effort: "medium", permissionMode: "plan" }, continuationPrompt(context, "full"), expect.any(Function), undefined, expect.any(Function), context.cwd));
});
it("keeps the dialog's choices to this launch, leaving the saved preferences as they were", async () => {
  mocks.launchDestination.mockResolvedValue({ stage: "delivered", launched: { sessionId: session.id, tab: { id: "new" } } });
  const saved = { lastAgent: getPrefs().lastAgent, lastModel: getPrefs().lastModel, lastEffort: getPrefs().lastEffort, lastMode: getPrefs().lastMode };
  open(); await loaded();
  await pickAgent("Codex");
  fireEvent.click(within(await openPickerSection("Model")).getByRole("menuitemradio", { name: "GPT-6" }));
  expect(shown()).toEqual(["Codex", "GPT-6", "Medium", "Plan"]);
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledWith(context, null, { harness: "codex", model: "gpt-6", effort: "medium", permissionMode: "plan" }, expect.any(String), expect.any(Function), undefined, expect.any(Function), context.cwd));
  expect(getPrefs()).toMatchObject(saved);
});
it("keeps the recent-or-full choice for the reader, recent first, with the session's history either way", async () => {
  const history = [
    { tabId: "earlier", provider: "antigravity", title: "Fix issue", path: "/logs/earlier.jsonl", kind: "log" as const, current: false },
    { tabId: source.id, provider: "claude", title: "Fix issue", path: "/history.jsonl", kind: "transcript" as const, current: true },
  ];
  const whole = { ...context, history, transcriptPath: null, conversation: "User: Fix issue\n\nClaude: Done." };
  mocks.prepare.mockResolvedValue(whole);
  mocks.launchDestination.mockResolvedValue({ stage: "ready", launched: { sessionId: session.id, tab: { id: "new" } } });
  open(); await loaded();
  expect((inMore().getByRole("radio", { name: /Recent context/ }) as HTMLInputElement).checked).toBe(true);
  // The whole conversation can be chosen even where the source keeps no transcript of its own.
  const full = inMore().getByRole("radio", { name: /Full transcript/ }) as HTMLInputElement;
  expect(full.disabled).toBe(false);
  fireEvent.click(full);
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledWith(whole, null, hereSettings, continuationPrompt(whole, "full"), expect.any(Function), undefined, expect.any(Function), context.cwd));
  expect(mocks.launchDestination.mock.calls[0][3]).toContain("/logs/earlier.jsonl");
});
it("falls back to the configured provider and disables full mode with an explanation", async () => {
  mocks.providers.mockResolvedValue([{ ...providers[0], available: false }, providers[1]]);
  mocks.prepare.mockResolvedValue({ ...context, transcriptPath: null, fullUnavailableReason: "Saved history is unreadable.", partialCapture: "Partial recent history" });
  open(); await loaded();
  expect(shown()).toEqual(["Codex", "GPT-6 Mini", "Medium", "Plan"]);
  expect(inMore().getByRole("radio", { name: /Full transcript/ }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByText("Saved history is unreadable.")).toBeTruthy();
});
it.each(["detection", "none", "context"])("shows %s failure without allowing a launch", async (failure) => {
  if (failure === "detection") mocks.providers.mockRejectedValue(new Error("probe failed"));
  if (failure === "none") mocks.providers.mockResolvedValue([]);
  if (failure === "context") mocks.prepare.mockRejectedValue(new Error("No usable context"));
  open(); await screen.findByRole("alert");
  expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  expect(mocks.launch).not.toHaveBeenCalled();
});
it("allows cancellation while loading and ignores the late result", async () => {
  let resolve!: (value: ContinuationContext) => void;
  mocks.prepare.mockReturnValue(new Promise((done) => { resolve = done; }));
  const view = open();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(view.onClose).toHaveBeenCalledTimes(1);
  view.unmount(); resolve(context);
  expect(mocks.launch).not.toHaveBeenCalled();
});
it("prevents duplicate starts and closes only on delivered success", async () => {
  let resolve!: (value: unknown) => void;
  mocks.launchDestination.mockReturnValue(new Promise((done) => { resolve = done; }));
  const view = open(); await loaded();
  const button = screen.getByRole("button", { name: "Start New Session" });
  fireEvent.click(button); fireEvent.click(button);
  expect(mocks.launchDestination).toHaveBeenCalledTimes(1);
  expect(view.onClose).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByTestId("session-agent-pill").hasAttribute("disabled")).toBe(true);
  resolve({ stage: "delivered", launched: { sessionId: session.id, tab: { id: "new" } } });
  await waitFor(() => expect(view.onClose).toHaveBeenCalledTimes(1));
});
it("retains the dialog on launch failure and resets errors and selection on reopening", async () => {
  mocks.launchDestination.mockResolvedValue({ stage: "launch", error: "Could not launch" });
  const view = open(); await loaded();
  await pickAgent("Codex");
  fireEvent.click(inMore().getByRole("radio", { name: /Full transcript/ }));
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(view.onClose).not.toHaveBeenCalled();
  view.unmount(); open(); await loaded();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(shown()).toEqual(["Claude Code", "Sonnet", "Low", "Plan"]);
  expect((inMore().getByRole("radio", { name: /Recent context/ }) as HTMLInputElement).checked).toBe(true);
});
it.each(["button", "escape"])("allows opening the destination with %s while delivery is pending", async (dismiss) => {
  let resolve!: (value: unknown) => void;
  mocks.launchDestination.mockImplementation((_context, _to, _settings, _prompt, onCreated) => {
    onCreated({ sessionId: session.id, tab: { id: "new" } });
    return new Promise((done) => { resolve = done; });
  });
  const view = open(); await loaded();
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  expect(screen.getByRole("button", { name: "Starting…" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Open New Session" }).hasAttribute("disabled")).toBe(false);
  if (dismiss === "button") fireEvent.click(screen.getByRole("button", { name: "Open New Session" }));
  else fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(view.onClose).toHaveBeenCalledTimes(1);
  view.unmount();
  const reopened = open(); await loaded();
  await act(async () => { resolve({ stage: "delivered", launched: { sessionId: session.id, tab: { id: "new" } } }); });
  expect(view.onClose).toHaveBeenCalledTimes(1);
  expect(reopened.onClose).not.toHaveBeenCalled();
  expect(mocks.launchDestination).toHaveBeenCalledTimes(1);
});
it("makes the destination reachable after delivery failure without offering a duplicate launch", async () => {
  mocks.launchDestination.mockImplementation(async (_context, _to, _settings, _prompt, onCreated) => {
    onCreated({ sessionId: session.id, tab: { id: "new" } });
    return { stage: "delivery", launched: { sessionId: session.id, tab: { id: "new" } }, error: "Context delivery failed; prompt retained" };
  });
  const view = open(); await loaded();
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start New Session" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open New Session" }));
  expect(view.onClose).toHaveBeenCalledTimes(1);
});

describe("linking a chat to a project", () => {
  const repo = { path: "/repos/web", name: "web", kind: "git" } as Project;
  const chat = { id: "chat-1", cwd: "/store/Chats", title: "Plan the login page" } as SessionEntry;
  const chatTab = { ...source, title: "Login page plan" } as TabEntry;
  const chatContext = { ...context, sessionId: chat.id, cwd: chat.cwd };
  const link = (project: Project, worktree: boolean, onClose = vi.fn()) => ({ ...render(<ContinuationDialog session={chat} source={chatTab} into={{ project, worktree }} onClose={onClose} />), onClose });
  beforeEach(() => { mocks.prepare.mockResolvedValue(chatContext); });

  it("shows the destination and the source chat's launch settings, and starts there with exactly what was selected", async () => {
    mocks.move.mockResolvedValue({ stage: "delivered", launched: { sessionId: "work-1", tab: { id: "work-tab" } } });
    const view = link(repo, true); await loaded("Link and Start");
    expect(screen.getByRole("heading", { name: "Link to a Project" })).toBeTruthy();
    expect((screen.getByRole("switch", { name: "Start on a new branch in a worktree" }) as HTMLButtonElement).getAttribute("aria-checked")).toBe("true");
    expect(shown()).toEqual(["Claude Code", "Sonnet", "Low", "Plan"]);
    await pickAgent("Codex");
    fireEvent.click(screen.getByRole("button", { name: "Link and Start" }));
    await waitFor(() => expect(view.onClose).toHaveBeenCalled());
    expect(mocks.move).toHaveBeenCalledExactlyOnceWith(
      { id: "chat-1", title: "Login page plan" },
      { projectPath: "/repos/web", worktree: true },
      { harness: "codex", model: "gpt-6-mini", effort: "medium", permissionMode: "plan", pipeline: { autoMerge: true, resolveConflicts: true, standby: true, on: true } },
      continuationPrompt(chatContext, "focused", "/repos/web"),
      expect.any(Function),
      undefined,
      expect.any(Function),
    );
    expect(mocks.launch).not.toHaveBeenCalled();
  });

  it("can start in the project's main checkout instead, with the full transcript", async () => {
    mocks.move.mockResolvedValue({ stage: "delivered", launched: { sessionId: "work-1", tab: { id: "work-tab" } } });
    link(repo, true); await loaded("Link and Start");
    fireEvent.click(screen.getByRole("switch", { name: "Start on a new branch in a worktree" }));
    expect(screen.getByText("In its main checkout, shared with its other conversations")).toBeTruthy();
    fireEvent.click(inMore().getByRole("radio", { name: /Full transcript/ }));
    fireEvent.click(screen.getByRole("button", { name: "Link and Start" }));
    await waitFor(() => expect(mocks.move).toHaveBeenCalled());
    expect(mocks.move.mock.calls[0][1]).toEqual({ projectPath: "/repos/web", worktree: false });
    expect(mocks.move.mock.calls[0][3]).toBe(continuationPrompt(chatContext, "full", "/repos/web"));
  });

  it("offers no worktree in a folder that is not a Git repository", async () => {
    link({ path: "/notes", name: "notes", kind: "folder" } as Project, false); await loaded("Link and Start");
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText("In the folder · no Git")).toBeTruthy();
  });

  it("offers no retry once the context has arrived, when only the archive failed", async () => {
    const launched = { sessionId: "work-1", tab: { id: "work-tab" } };
    mocks.move.mockImplementation(async (_chat, _to, _settings, _prompt, onCreated) => {
      onCreated(launched);
      return { stage: "archive", launched, error: "The new session started and has the chat's context. The chat could not be archived, so it is still in the list: read-only" };
    });
    const view = link(repo, true); await loaded("Link and Start");
    fireEvent.click(screen.getByRole("button", { name: "Link and Start" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/still in the list/);
    expect(screen.queryByRole("button", { name: /Start/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open New Session" }));
    expect(view.onClose).toHaveBeenCalledTimes(1);
    expect(mocks.move).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a failed start", async () => ({ stage: "launch", launched: { sessionId: "work-1", tab: { id: "work-tab" } }, error: "Could not start the new session: spawn failed The chat has not been archived." }), "Could not start the new session: spawn failed The chat has not been archived."],
    ["a thrown error", async () => { throw new Error("bridge gone"); }, "Error: bridge gone"],
  ])("still reports %s that arrives after the reader opened the new session", async (_case, outcome, reported) => {
    let finish!: () => void;
    mocks.move.mockImplementation(async (_chat, _to, _settings, _prompt, onCreated) => {
      onCreated({ sessionId: "work-1", tab: { id: "work-tab" } });
      await new Promise<void>((done) => { finish = done; });
      return outcome();
    });
    const onLateError = vi.fn();
    const onClose = vi.fn();
    render(<ContinuationDialog session={chat} source={chatTab} into={{ project: repo, worktree: true }} onClose={onClose} onLateError={onLateError} />);
    await loaded("Link and Start");
    fireEvent.click(screen.getByRole("button", { name: "Link and Start" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open New Session" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(onLateError).toHaveBeenCalledExactlyOnceWith(reported);
  });

  it("says when the new session could not start, and retries that session rather than creating another", async () => {
    const launched = { sessionId: "work-1", tab: { id: "work-tab" } };
    mocks.move.mockImplementationOnce(async (_chat, _to, _settings, _prompt, onCreated) => {
      onCreated(launched);
      return { stage: "launch", launched, error: "Could not start the new session: spawn failed The chat has not been archived." };
    });
    const view = link(repo, true); await loaded("Link and Start");
    fireEvent.click(screen.getByRole("button", { name: "Link and Start" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/The chat has not been archived/);
    expect(screen.getByTestId("session-agent-pill").hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("switch", { name: "Start on a new branch in a worktree" }).hasAttribute("disabled")).toBe(true);
    mocks.move.mockResolvedValueOnce({ stage: "delivered", launched });
    fireEvent.click(screen.getByRole("button", { name: "Retry Start" }));
    await waitFor(() => expect(view.onClose).toHaveBeenCalled());
    expect(mocks.move).toHaveBeenCalledTimes(2);
    expect(mocks.move.mock.calls[1][5]).toEqual(launched);
    expect(mocks.move.mock.calls[1][3]).toBe(mocks.move.mock.calls[0][3]);
  });
});

it.each(["delivered", "delivery"])("shows confirmation progress and handles delayed %s without another send", async (stage) => {
  let created!: () => void;
  let confirming!: () => void;
  let finish!: (value: unknown) => void;
  const launched = { sessionId: session.id, tab: { id: "new" } };
  mocks.launchDestination.mockImplementation((_context, _to, _settings, _prompt, onCreated, _existing, onDelivering) => {
    created = () => onCreated(launched);
    confirming = onDelivering;
    return new Promise((resolve) => { finish = resolve; });
  });
  const view = open(); await loaded();
  fireEvent.click(inMore().getByRole("radio", { name: /Full transcript/ }));
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  expect(screen.getByRole("button", { name: "Starting…" }).hasAttribute("disabled")).toBe(true);
  act(created);
  expect(view.onClose).not.toHaveBeenCalled();
  act(confirming);
  const progress = screen.getByRole("button", { name: "Confirming delivery…" });
  expect(progress.hasAttribute("disabled")).toBe(true);
  expect(screen.queryByRole("button", { name: "Starting…" })).toBeNull();
  expect(screen.getByText(/do not send the handoff again/)).toBeTruthy();
  fireEvent.click(progress);
  expect(mocks.launchDestination).toHaveBeenCalledTimes(1);
  await act(async () => { finish(stage === "delivered" ? { stage, launched } : { stage, launched, error: "Uncertain delivery; inspect before retrying" }); });
  if (stage === "delivered") expect(view.onClose).toHaveBeenCalledTimes(1);
  else {
    expect(view.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("Uncertain delivery");
    expect(screen.queryByRole("button", { name: /Start|Confirming/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Open New Session" })).toBeTruthy();
  }
});

/** Lets a test say, as the new tab would, where its handoff has got to. */
function tabTells() {
  const heard: ((event: { payload: unknown }) => void)[] = [];
  vi.mocked(listen).mockImplementation(async (_event, handler) => {
    heard.push(handler as (event: { payload: unknown }) => void);
    return () => {};
  });
  return (stage: string, tabId = "new") => act(() => {
    for (const hear of heard) hear({ payload: { sessionId: session.id, tabId, seq: 3, stage } });
  });
}
const launched = { sessionId: session.id, tab: { id: "new" } };
/** A launch that creates its tab and answers `result`. */
function launchAnswers(result: object) {
  mocks.launchDestination.mockImplementation(async (_context, _to, _settings, _prompt, onCreated) => {
    onCreated(launched);
    return result;
  });
}

it("says where the handoff has got to as the new tab tells it, and closes when it is taken", async () => {
  const tell = tabTells();
  let confirming!: () => void;
  mocks.launchDestination.mockImplementation((_context, _to, _settings, _prompt, onCreated, _existing, onDelivering) => {
    onCreated(launched);
    confirming = onDelivering;
    return new Promise(() => {});
  });
  const view = open(); await loaded();
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  await waitFor(() => expect(listen).toHaveBeenCalledWith("prompt_delivery", expect.any(Function)));
  act(confirming);
  expect(screen.getByText(/Waiting for Claude Code to start…/)).toBeTruthy();
  tell("body_written");
  expect(screen.getByText(/Typing the handoff into Claude Code…/)).toBeTruthy();
  tell("submit_written");
  expect(screen.getByText(/Waiting for Claude Code to take the handoff…/)).toBeTruthy();
  tell("nudged");
  expect(screen.getByText(/Pressed Enter again: Claude Code had not taken the handoff yet…/)).toBeTruthy();
  tell("delivered", "another-tab");
  expect(view.onClose).not.toHaveBeenCalled();
  tell("delivered");
  expect(view.onClose).toHaveBeenCalledTimes(1);
});

it("offers the one Enter a handoff left in the agent's input needs, and calls it no failure", async () => {
  const tell = tabTells();
  launchAnswers({ stage: "input", launched, seq: 3, error: IN_INPUT });
  mocks.submit.mockResolvedValue(true);
  const view = open(); await loaded();
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  expect(await screen.findByText("The handoff is in Claude Code's input but has not been sent yet. Press Enter to send it.")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: /Start/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Press Enter" }));
  await waitFor(() => expect(mocks.submit).toHaveBeenCalledWith(session.id, "new", 3));
  expect(await screen.findByText(/Pressed Enter. Waiting for Claude Code to take the handoff…/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Press Enter Again" })).toBeTruthy();
  expect(view.onClose).not.toHaveBeenCalled();
  tell("delivered");
  expect(view.onClose).toHaveBeenCalledTimes(1);
  expect(mocks.launchDestination).toHaveBeenCalledTimes(1);
});

it("says why the Enter was not written, or that nothing is waiting any more", async () => {
  tabTells();
  launchAnswers({ stage: "input", launched, seq: 3, error: IN_INPUT });
  // A command refused by the backend rejects with its message, as Tauri does.
  mocks.submit.mockRejectedValueOnce("Claude Code has stopped reading its input. Check its terminal.").mockResolvedValueOnce(false);
  open(); await loaded();
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  fireEvent.click(await screen.findByRole("button", { name: "Press Enter" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Claude Code has stopped reading its input. Check its terminal.");
  fireEvent.click(screen.getByRole("button", { name: "Press Enter" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("no longer waiting in the new session's input"));
  expect(screen.queryByRole("button", { name: /Press Enter/ })).toBeNull();
});

it("turns a delivery it could not confirm into success when the agent takes the handoff after all", async () => {
  const tell = tabTells();
  launchAnswers({ stage: "delivery", launched, error: "The new session opened, but prompt delivery could not be confirmed." });
  const view = open(); await loaded();
  fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
  expect((await screen.findByRole("alert")).textContent).toContain("could not be confirmed");
  tell("delivered");
  expect(view.onClose).toHaveBeenCalledTimes(1);
});


describe("continuation project selection", () => {
  const repo = { path: "/repo", name: "Repository", kind: "git" } as Project;
  const other = { path: "/other", name: "Other", kind: "git" } as Project;
  const quick = { ...session, kind: "quick", projectPath: "/scratch", cwd: "/external/work/sub" } as SessionEntry;
  const show = (from: SessionEntry) => {
    mocks.prepare.mockResolvedValue({ ...context, cwd: from.cwd });
    return render(<ContinuationDialog session={from} source={source} onClose={vi.fn()} />);
  };
  beforeEach(() => {
    mocks.projects = [repo, other];
    mocks.workspaces.mockImplementation(async (path) => path === repo.path ? [{ path: "/external/work" }] : []);
    mocks.launchDestination.mockResolvedValue({ stage: "delivered" });
    mocks.launch.mockResolvedValue({ stage: "delivered" });
  });
  it("defaults to the source project and starts a real new session in the same workspace", async () => {
    mocks.workspaces.mockRejectedValue(new Error("unrelated project unavailable"));
    show({ ...session, projectPath: repo.path }); await loaded();
    expect(mocks.workspaces).not.toHaveBeenCalled();
    expect((screen.getByRole("combobox", { name: "Project" }) as HTMLSelectElement).value).toBe(repo.path);
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledTimes(1));
    // A new session beside this one, in the same checkout: this chat stays its own row.
    expect(mocks.launchDestination.mock.calls[0][1]).toEqual({ projectPath: repo.path, worktree: false, cwd: context.cwd });
    expect(mocks.launchDestination.mock.calls[0][3]).toContain("This is the same shared workspace");
    // The source session's automation is not handed to a new session: it starts with its own, on as in any session.
    expect(mocks.launchDestination.mock.calls[0][2].pipeline).toEqual({ autoMerge: true, resolveConflicts: true, standby: true, on: true });
    expect(mocks.launch).not.toHaveBeenCalled();
  });
  it("infers an external worktree for a quick chat and preserves its cwd", async () => {
    show(quick); await loaded();
    expect((screen.getByRole("combobox", { name: "Project" }) as HTMLSelectElement).value).toBe(repo.path);
    expect(screen.queryByRole("switch", { name: "Start on a new branch in a worktree" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalled());
    expect(mocks.launchDestination.mock.calls[0][1]).toEqual({ projectPath: repo.path, worktree: false, cwd: quick.cwd });
    expect(mocks.move).not.toHaveBeenCalled();
  });
  it("keeps a user's choice while asynchronous inference resolves and blocks premature starts", async () => {
    let resolve!: (value: unknown[]) => void;
    const pending = new Promise((done) => { resolve = done; });
    mocks.workspaces.mockReturnValue(pending);
    show(quick);
    await screen.findByRole("group", { name: "New session settings" });
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: other.path } });
    expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(true);
    await act(async () => resolve([{ path: "/external/work" }]));
    await loaded();
    expect((screen.getByRole("combobox", { name: "Project" }) as HTMLSelectElement).value).toBe(other.path);
  });
  it("blocks launch when workspace discovery fails and recovers on retry", async () => {
    mocks.workspaces.mockRejectedValueOnce(new Error("worktrees unavailable"));
    show(quick);
    expect((await screen.findByRole("alert")).textContent).toContain("worktrees unavailable");
    expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await loaded();
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("combobox", { name: "Project" }) as HTMLSelectElement).value).toBe(repo.path);
    expect(mocks.launchDestination).not.toHaveBeenCalled();
  });
  it("preserves matching worktrees for explicit Link to a Project", async () => {
    mocks.move.mockResolvedValue({ stage: "delivered" });
    mocks.prepare.mockResolvedValue({ ...context, cwd: quick.cwd });
    render(<ContinuationDialog session={quick} source={source} into={{ project: repo, worktree: true }} onClose={vi.fn()} />);
    await loaded("Link and Start");
    expect(screen.queryByRole("switch", { name: "Start on a new branch in a worktree" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Link and Start" }));
    await waitFor(() => expect(mocks.move).toHaveBeenCalled());
    expect(mocks.move.mock.calls[0][1]).toEqual({ projectPath: repo.path, worktree: false, cwd: quick.cwd });
    expect(mocks.move.mock.calls[0][3]).toContain("This is the same shared workspace");
  });
  it("routes a different project through its selected new-worktree option", async () => {
    show({ ...session, projectPath: repo.path }); await loaded();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: other.path } });
    await loaded();
    fireEvent.click(screen.getByRole("switch", { name: "Start on a new branch in a worktree" }));
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalled());
    expect(mocks.launchDestination.mock.calls[0][1]).toEqual({ projectPath: other.path, worktree: true });
    expect(mocks.launchDestination.mock.calls[0][3]).not.toContain("This is the same shared workspace");
    expect(mocks.launch).not.toHaveBeenCalled();
  });
  it.each(["quick", "project"])("handles explicit No project from a %s session", async (kind) => {
    show({ ...session, kind: kind as "quick" | "project", projectPath: repo.path }); await loaded();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalled());
    expect(mocks.launchDestination.mock.calls[0][1]).toBeNull();
    // A quick chat pointed at a real folder keeps working there.
    if (kind === "quick") expect(mocks.launchDestination.mock.calls[0][7]).toBe(session.cwd);
    expect(mocks.launch).not.toHaveBeenCalled();
  });

  it("defaults an unmatched quick chat to No project and starts a new quick chat in the same folder", async () => {
    show({ ...quick, cwd: "/scratch" }); await loaded();
    expect((screen.getByRole("combobox", { name: "Project" }) as HTMLSelectElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledTimes(1));
    expect(mocks.launchDestination.mock.calls[0][1]).toBeNull();
    // This chat runs in its own scratch folder, which is deleted with it: the new chat gets
    // its own folder and is told the files it remembers may be elsewhere.
    expect(mocks.launchDestination.mock.calls[0][7]).toBeUndefined();
    expect(mocks.launchDestination.mock.calls[0][3]).not.toContain("This is the same shared workspace");
    expect(mocks.launchDestination.mock.calls[0][3]).toContain("new destination in a quick chat");
    expect(mocks.launch).not.toHaveBeenCalled();
  });

  it("queries only the selected destination and ignores unrelated project failures", async () => {
    mocks.workspaces.mockImplementation(async (path) => {
      if (path !== other.path) throw new Error("source project unavailable");
      return [];
    });
    show({ ...session, projectPath: repo.path }); await loaded();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: other.path } });
    await loaded();
    expect(mocks.workspaces).toHaveBeenCalledExactlyOnceWith(other.path);
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledTimes(1));
    expect(mocks.launchDestination.mock.calls[0][1]).toEqual({ projectPath: other.path, worktree: false });
  });

  it("lets a quick chat explicitly choose No project during inference, ignoring its late result", async () => {
    let resolve!: (value: unknown[]) => void;
    mocks.workspaces.mockReturnValue(new Promise((done) => { resolve = done; }));
    show(quick);
    await screen.findByRole("group", { name: "New session settings" });
    expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: "" } });
    await loaded();
    await act(async () => resolve([{ path: "/external/work", isMain: false }]));
    expect((screen.getByRole("combobox", { name: "Project" }) as HTMLSelectElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledTimes(1));
    expect(mocks.launchDestination.mock.calls[0][1]).toBeNull();
    expect(mocks.launch).not.toHaveBeenCalled();
  });

  it("lets No project bypass failed quick-chat inference", async () => {
    mocks.workspaces.mockRejectedValue(new Error("unavailable"));
    show(quick);
    await screen.findByRole("alert");
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: "" } });
    await loaded();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledTimes(1));
  });

  it("discards stale destination discovery when switching back to the source project", async () => {
    let reject!: (error: Error) => void;
    mocks.workspaces.mockReturnValue(new Promise((_done, fail) => { reject = fail; }));
    show({ ...session, projectPath: repo.path }); await loaded();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: other.path } });
    expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: repo.path } });
    await loaded();
    await act(async () => reject(new Error("old destination unavailable")));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledTimes(1));
    expect(mocks.launchDestination.mock.calls[0][1]).toEqual({ projectPath: repo.path, worktree: false, cwd: context.cwd });
    expect(mocks.launch).not.toHaveBeenCalled();
  });

  it("blocks a newly selected project until its own discovery completes", async () => {
    let finishOther!: (value: unknown[]) => void;
    mocks.workspaces.mockImplementation((path) => path === repo.path
      ? Promise.resolve([{ path: "/external/work", isMain: false }])
      : new Promise((done) => { finishOther = done; }));
    show(quick);
    await screen.findByRole("group", { name: "New session settings" });
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: repo.path } });
    await loaded();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: other.path } });
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    expect(mocks.launchDestination).not.toHaveBeenCalled();
    await act(async () => finishOther([]));
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledTimes(1));
    expect(mocks.launchDestination.mock.calls[0][1]).toEqual({ projectPath: other.path, worktree: false });
  });

  it("preserves a matching worktree when another project's session continues there", async () => {
    const from = { ...session, projectPath: other.path, cwd: quick.cwd };
    const before = structuredClone(from);
    show(from); await loaded();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: repo.path } });
    await loaded();
    expect(screen.queryByRole("switch", { name: "Start on a new branch in a worktree" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledTimes(1));
    expect(mocks.launchDestination.mock.calls[0][1]).toEqual({ projectPath: repo.path, cwd: quick.cwd, worktree: false });
    expect(mocks.launchDestination.mock.calls[0][3]).toContain("Keep this transcript unchanged.");
    expect(from).toEqual(before);
    expect(mocks.move).not.toHaveBeenCalled();
  });

  it("refreshes a reselected destination rather than starting with its old workspace result", async () => {
    let finish!: (value: unknown[]) => void;
    show({ ...session, projectPath: repo.path }); await loaded();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: other.path } });
    await loaded();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: repo.path } });
    await loaded();
    mocks.workspaces.mockReturnValueOnce(new Promise((done) => { finish = done; }));
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: other.path } });
    const button = screen.getByRole("button", { name: "Start New Session" });
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(mocks.launchDestination).not.toHaveBeenCalled();
    await act(async () => finish([]));
    await loaded();
  });

  it("keeps an uncertain cross-project delivery reachable without a second launch", async () => {
    const made = { sessionId: "other-session", tab: { id: "other-tab" } };
    mocks.launchDestination.mockImplementationOnce(async (_context, _to, _settings, _prompt, onCreated) => {
      onCreated(made);
      return { stage: "delivery", launched: made, error: "Delivery could not be confirmed" };
    });
    show({ ...session, projectPath: repo.path }); await loaded();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: other.path } });
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: /Retry Start|Start New Session/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Open New Session" }).hasAttribute("disabled")).toBe(false);
    expect(mocks.launchDestination).toHaveBeenCalledTimes(1);
  });

  it("retries the same destination after startup fails and locks the chosen project", async () => {
    const made = { sessionId: "other-session", tab: { id: "other-tab" } };
    mocks.launchDestination.mockImplementationOnce(async (_context, _to, _settings, _prompt, onCreated) => {
      onCreated(made);
      return { stage: "launch", launched: made, error: "Startup failed" };
    });
    show({ ...session, projectPath: repo.path }); await loaded();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: other.path } });
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("combobox", { name: "Project" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry Start" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledTimes(2));
    expect(mocks.launchDestination.mock.calls[1][5]).toEqual(made);
    expect(mocks.launchDestination.mock.calls[1][3]).toBe(mocks.launchDestination.mock.calls[0][3]);
    expect(mocks.launch).not.toHaveBeenCalled();
  });
});

// #980: a handoff starts on the source conversation's account, or the one picked.
describe("agent accounts", () => {
  const WORK = "0123456789abcdef";
  const account = (id: string, label: string) => ({ id, agent: "claude", kind: "subscription", label, email: null, plan: null, organization: null, local: id === "local", isDefault: id === "local", missing: false, addedAt: null });
  const accounts = (list: ReturnType<typeof account>[]) => {
    forgetAgentAccounts();
    vi.mocked(invoke).mockImplementation(async (command: string) => command === "agent_accounts_list" ? { agent: "claude", accounts: list, defaultAccount: "local", projectDefaults: {} } : []);
  };
  const delivered = () => mocks.launchDestination.mockResolvedValue({ stage: "delivered", launched: { sessionId: session.id, tab: { id: "new" } } });

  it("shows no account and sends none with one account", async () => {
    accounts([account("local", "This Mac's login")]);
    delivered();
    open(); await loaded();
    expect(screen.queryByTitle("Account")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledWith(context, null, hereSettings, expect.any(String), expect.any(Function), undefined, expect.any(Function), context.cwd));
  });

  it("starts on the source conversation's account, and on another when it is picked", async () => {
    accounts([account("local", "This Mac's login"), account(WORK, "work@example.com · Max")]);
    delivered();
    render(<ContinuationDialog session={session} source={{ ...source, launchedAccount: WORK } as TabEntry} onClose={vi.fn()} />);
    await loaded();
    expect((await screen.findByTitle("Account")).textContent).toContain("work@example.com · Max");
    fireEvent.click(within(await openPickerSection("Account")).getByRole("menuitemradio", { name: /This Mac's login/ }));
    await waitFor(() => expect(screen.getByTitle("Account").textContent).toContain("This Mac's login"));
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launchDestination).toHaveBeenCalledWith(context, null, { ...hereSettings, account: "local" }, expect.any(String), expect.any(Function), undefined, expect.any(Function), context.cwd));
  });
});

describe("continuing while the runtime is asked about automation", () => {
  it("keeps Start off until the runtime has answered", async () => {
    let answer!: (value: unknown) => void;
    vi.mocked(invoke).mockImplementation(((command: string) => command === "issue_pipelines_list" ? new Promise((done) => { answer = done; }) : Promise.resolve(undefined)) as never);
    open();
    await screen.findByRole("group", { name: "New session settings" });
    await waitFor(() => expect(vi.mocked(invoke)).toHaveBeenCalledWith("issue_pipelines_list"));
    expect(screen.getByRole("button", { name: "Start New Session" }).hasAttribute("disabled")).toBe(true);
    await act(async () => answer([]));
    await loaded();
  });

  it.each([
    ["the runtime cannot be asked", () => Promise.reject(new Error("runtime unavailable"))],
    ["the runtime's answer is not a list", () => Promise.resolve(null)],
  ])("continues in place when %s, so a pipeline is never left behind", async (_case, reply) => {
    vi.mocked(invoke).mockImplementation(((command: string) => command === "issue_pipelines_list" ? reply() : Promise.resolve(undefined)) as never);
    mocks.launch.mockResolvedValue({ stage: "delivered" });
    open(); await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Start New Session" }));
    await waitFor(() => expect(mocks.launch).toHaveBeenCalledTimes(1));
    expect(mocks.launchDestination).not.toHaveBeenCalled();
  });
});
