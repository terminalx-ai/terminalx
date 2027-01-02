import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";
import type { Payload } from "@/types/events";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/mobileDriver", () => ({ useMobileDrivenTabs: () => new Set<string>() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabViews")>()),
  useTabViews: () => ({ views: {}, errors: {}, info: {}, switching: {}, waiting: {} }), isPtyFirst: () => true, startTabAgent: vi.fn(),
}));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => null }));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonScene: () => null, RaccoonRunner: () => null }));
vi.mock("@/components/chat/Composer", () => ({ Composer: () => <div data-testid="composer" /> }));

import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyEvent } from "@/lib/agentEvents";
import type { ExperimentalSettings } from "@/lib/api";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";
import { noteRun, resetRunsForTests } from "@/lib/orchestration";
import { refreshHarnesses, upsertSession } from "@/lib/sessions";
import type { Run } from "@/types/orchestration";

let seq = 0;
let session: SessionEntry;
const emit = (...payloads: Payload[]) => act(() => {
  for (const payload of payloads) applyEvent({ id: `e${++seq}`, seq, sessionId: session.id, tabId: session.tabs[0].id, harness: "claude", ts: new Date().toISOString(), payload });
});
const steps = (...items: [string, string][]): Payload[] => [
  { type: "tool_call_started", callId: `c${seq}`, name: "TodoWrite", toolType: "plan", input: { todos: items.map(([content, status]) => ({ content, status })) } } as Payload,
  { type: "tool_call_completed", callId: `c${seq}`, result: { text: "ok", isError: false } } as Payload,
];
const says = (text: string) => ({ type: "user_message", text, queued: false }) as Payload;
const ended = { type: "turn_completed", status: "ok" } as Payload;
const PLAN: [string, string][] = [["Find the fault", "completed"], ["Mend it", "in_progress"], ["Update the guide", "pending"]];
const view = () => <TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>;
const line = () => screen.queryByTestId("progress-line");
const spoken = () => line()!.querySelector("button[aria-expanded]")!.getAttribute("aria-label");

beforeEach(async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  session = { id: `progress-${++seq}`, projectPath: "/repo", cwd: "/repo/.worktrees/feature", branch: "feature", title: "Work", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: `tab-${seq}`, harness: "claude", model: "claude-opus-5-5", permissionMode: "default", status: "in_progress", created: "", modified: "" }] };
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "list_harnesses") return [{ id: "claude", name: "Claude Code", available: true }];
    if (["load_tab_events", "list_workspaces", "list_models"].includes(command)) return [];
  });
  upsertSession(session);
  await refreshHarnesses();
});
afterEach(() => { cleanup(); vi.useRealTimers(); resetRunsForTests(); resetExperimentalSettingsForTests(); vi.unstubAllGlobals(); });

describe("the standing line over the message box", () => {
  it("says what is done and what the agent is on, once, and unfolds to the steps", async () => {
    render(view());
    await act(async () => {});
    emit(says("Mend it"), { type: "turn_started" } as Payload, ...steps(...PLAN));
    expect(spoken()).toBe("Working · 1 of 3 done · Now: Mend it");
    // One place for a thing: the running turn does not list the steps a second time.
    expect(screen.queryByTestId("running-steps-box")).toBeNull();
    expect(screen.queryByTestId("progress-steps")).toBeNull();
    fireEvent.click(within(line()!).getByRole("button"));
    expect([...screen.getByTestId("progress-steps").querySelectorAll("li")].map((row) => row.dataset.stepStatus)).toEqual(["done", "in_progress", "pending"]);
  });

  it("keeps the open steps after the turn ended and after the person wrote again", async () => {
    session.tabs[0].status = "completed";
    render(view());
    await act(async () => {});
    emit(says("Mend it"), ...steps(...PLAN), ended);
    expect(spoken()).toBe("Ended · 1 of 3 done, 2 open · Next: Mend it");
    emit(says("How is it going?"), ended);
    expect(spoken()).toMatch(/^Ended · 1 of 3 done, 2 open · Next: Mend it · Steps unchanged since /);
  });

  it("names the day of an older change, also in a chat that stays open over midnight", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date(2026, 0, 5, 14, 5) });
    session.tabs[0].status = "completed";
    render(view());
    await act(async () => {});
    emit(says("Mend it"), ...steps(...PLAN), ended, says("How is it going?"), ended);
    expect(spoken()).toMatch(/Steps unchanged since \d/);
    act(() => { vi.setSystemTime(new Date(2026, 0, 6, 0, 1)); vi.advanceTimersByTime(60_000); });
    expect(spoken()).toMatch(/Steps unchanged since yesterday at \d/);
  });

  it("offers Continue where the agent ended with steps open, and sends it once", async () => {
    session.tabs[0].status = "completed";
    render(view());
    await act(async () => {});
    emit(says("Mend it"), ...steps(...PLAN), ended);
    const sent = () => mocks.invoke.mock.calls.filter(([command, args]) => JSON.stringify(args ?? null).includes('"continue"') && !/record|report|incident/.test(command));
    expect(sent()).toEqual([]);
    const press = within(line()!).getByRole("button", { name: "Continue" });
    await act(async () => { fireEvent.click(press); fireEvent.click(press); });
    expect(sent()).toHaveLength(1);
  });

  it("does not offer Continue while the agent works, when all is done, or after a stop", async () => {
    const offer = () => screen.queryByRole("button", { name: "Continue" });
    render(view());
    await act(async () => {});
    emit(says("Mend it"), { type: "turn_started" } as Payload, ...steps(...PLAN));
    expect([line() !== null, offer()]).toEqual([true, null]);
    cleanup();
    session.tabs[0].status = "completed";
    render(view());
    emit({ type: "turn_completed", status: "aborted" } as Payload);
    expect([line() !== null, offer()]).toEqual([true, null]);
    emit(says("Go on"), ...steps(["Find the fault", "completed"], ["Mend it", "completed"]), ended);
    expect([line() !== null, offer()]).toEqual([true, null]);
  });

  it("needs nobody while the chat is about to go on by itself, as its row says", async () => {
    session.tabs[0] = { ...session.tabs[0], status: "waiting", goesOnAt: Date.now() + 10_000 };
    const { rerender } = render(view());
    await act(async () => {});
    emit(says("Mend it"), ...steps(...PLAN), { type: "turn_completed", status: "error" } as Payload, { type: "recovery", kind: "disconnected" } as Payload);
    expect(spoken()).toBe("Working · 1 of 3 done · Now: Mend it");
    // Told not to go on, it waits for the person.
    session = { ...session, tabs: [{ ...session.tabs[0], goesOnAt: null }] };
    act(() => { upsertSession(session); });
    rerender(view());
    expect(spoken()).toBe("Needs you · 1 of 3 done · Now: Mend it");
  });

  it("takes no room when nothing is known", async () => {
    session.tabs[0].status = "completed";
    render(view());
    await act(async () => {});
    emit(says("What is this?"), { type: "assistant_text", text: "All 3 steps are done." } as Payload, ended);
    expect(screen.getByTestId("composer")).toBeTruthy();
    expect(line()).toBeNull();
  });

  it("says the pull request of a chat that never had a plan, with nothing to unfold", async () => {
    session.tabs[0].status = "completed";
    session.rowStatus = { tabs: [], branch: "feature", branchStatus: { branch: "feature", checked: true, headMatches: true, pr: { number: 7, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", checks: "FAILURE", inMergeQueue: false } } };
    render(view());
    await act(async () => {});
    emit(says("Open a pull request"), ended);
    expect(line()?.textContent).toBe("EndedPR #7 checks failing");
    expect(within(line()!).queryByRole("button")).toBeNull();
  });

  const run = (state: string, ...states: string[]) => act(() => noteRun({
    id: "r1", lead: { sessionId: session.id, tabId: session.tabs[0].id }, state, created: "2026-01-05T14:00:00Z", modified: new Date().toISOString(), inTurn: 1, ready: [], waiting: [],
    pieces: ["Parser", "Screens", "Guide"].map((title, at) => ({ id: title, title, state: states[at] })),
  } as unknown as Run));

  it("shows the whole run in the chat that leads it, not only the main agent's own steps", async () => {
    noteExperimentalSettings({ orchestratorRuns: true } as ExperimentalSettings);
    render(view());
    await act(async () => {});
    emit(says("Mend it"), ...steps(...PLAN));
    run("running", "done", "running", "blocked");
    expect(spoken()).toBe("Needs you · Run: 1 of 3 done, 1 needs you, 1 under way · Needs you: Guide · 1 agent working");
  });

  // With runs off the window has no view of one and no way to approve its plan: only a bot's own chat has.
  it("asks for nothing about a run the window does not show", async () => {
    session.tabs[0].status = "completed";
    render(view());
    await act(async () => {});
    emit(says("Mend it"), ...steps(...PLAN), ended);
    run("awaitingApproval", "queued", "queued", "queued");
    expect(spoken()).toBe("Ended · 1 of 3 done, 2 open · Next: Mend it");
    cleanup();
    session = { ...session, bot: { id: "kestrel" } as SessionEntry["bot"] };
    render(view());
    await act(async () => {});
    run("awaitingApproval", "queued", "queued", "queued");
    expect(spoken()).toMatch(/^Needs you · Run: 0 of 3 done/);
  });
});
