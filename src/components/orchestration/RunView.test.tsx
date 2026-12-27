import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerConfirm, pendingConfirm } from "@/lib/confirm";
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
import type { Run, RunPiece, RunPlan } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  selectSession: vi.fn(),
  setActiveTab: vi.fn(async () => {}),
  openFile: vi.fn(),
  /** The sessions the store holds: a run's workers, with what they have cost. */
  sessions: [] as SessionEntry[],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(event, handler);
    return () => mocks.listeners.delete(event);
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.openFile }));
vi.mock("@/lib/sessions", () => ({
  selectSession: mocks.selectSession,
  setActiveTab: mocks.setActiveTab,
  useSessionStore: () => ({ sessions: mocks.sessions }),
  conversationTitle: (entry: SessionEntry) => entry.title,
}));

const { RunView, PLAN_A_RUN_PROMPT } = await import("./RunView");
const { onOrchestratorSettingsRequest, resetRunsForTests } = await import("@/lib/orchestration");

const session = { id: "lead", projectPath: "/repo", cwd: "/repo/.worktrees/lead", title: "Move settings reads", tabs: [{ id: "lead-tab", harness: "claude" }] } as unknown as SessionEntry;

const piece = (id: string, title: string, extra: Partial<RunPiece> = {}): RunPiece => ({
  id, title, owns: [], dependsOn: [], doneChecks: [{ type: "command", run: "cargo t" }], agent: "claude", model: "sonnet", effort: "medium", readsUntrusted: false, attempts: 0, state: "queued",
  brief: { goal: title, why: "", scope: "", outOfScope: "", known: [], readFirst: [], limits: [] }, ...extra,
});

const waiting = (): Run => ({
  id: "run-1", lead: { sessionId: "lead", tabId: "lead-tab" }, projectPath: "/repo", goal: "Move settings reads to the typed store", state: "awaitingApproval", budget: { points: 25 },
  workerMode: "bypassPermissions", created: "2026-11-11T00:00:00Z", modified: "2026-11-11T00:00:00Z", ready: [], waiting: [], estimate: { low: 1.65, high: 2.45 }, unestimated: 1,
  pieces: [
    piece("map", "Map every settings read", { kind: "search", model: "haiku", effort: undefined, estimate: { low: 0.05, high: 0.05 } }),
    piece("store", "Typed store module", {
      owns: ["src/store/settings/"], dependsOn: ["map"], estimate: { low: 1.6, high: 2.4 },
      brief: { goal: "A typed settings store.", why: "The movers need its API.", scope: "The store module.", outOfScope: "call sites.", known: ["41 call sites read settings."], readFirst: ["docs/SETTINGS.md"], limits: ["Keep unknown keys."] },
    }),
    piece("docs", "Update the docs", { owns: ["docs/"], dependsOn: ["store"], readsUntrusted: true }),
  ],
});

const models = [
  { id: "haiku", label: "Haiku 5.5", harness: "claude", efforts: [], defaultEffort: null, acceptsImages: true, isDefault: false, upgrade: null, description: null },
  { id: "sonnet", label: "Sonnet 5.5", harness: "claude", efforts: ["low", "medium", "high"], defaultEffort: "medium", acceptsImages: true, isDefault: true, upgrade: null, description: null },
  { id: "opus", label: "Opus 5.5", harness: "claude", efforts: ["medium", "high", "max"], defaultEffort: "medium", acceptsImages: true, isDefault: false, upgrade: null, description: null },
];

/** What the native side answers, by command. A function is called with the command's arguments. */
let answers: Record<string, unknown>;
const calls = (command: string) => mocks.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

beforeEach(() => {
  resetRunsForTests();
  mocks.listeners.clear();
  mocks.selectSession.mockReset();
  mocks.setActiveTab.mockClear();
  mocks.openFile.mockReset();
  mocks.sessions = [];
  answers = { list_models: models, orchestrator_limits: { requireApproval: true, pieceLimit: 8, workerMode: "bypassPermissions" } };
  mocks.invoke.mockReset().mockImplementation(async (command: string, args: unknown) => {
    if (!(command in answers)) throw new Error(`unexpected command ${command}`);
    const answer = answers[command];
    return typeof answer === "function" ? (answer as (args: unknown) => unknown)(args) : answer;
  });
});
afterEach(cleanup);

const open = async (run: Run | null) => {
  answers.orchestration_run_for_session = run;
  const onShowChat = vi.fn();
  render(<RunView session={session} onShowChat={onShowChat} />);
  await waitFor(() => expect(screen.getByTestId("run-view").getAttribute("data-run-state")).toBe(run?.state ?? "none"));
  return onShowChat;
};
const row = (id: string) => document.querySelector<HTMLElement>(`[data-piece="${id}"]`)!;
const detail = () => screen.getByTestId("piece-detail");
/** Opens a piece from its row; nothing is open until a person asks. */
const openPiece = (id: string) => fireEvent.click(within(row(id)).getByTestId("piece-title"));
/** Opens one of the panel's folds: what is looked up, not read first. */
const unfold = (name: RegExp) => {
  const fold = within(detail()).getByRole("button", { name });
  if (fold.getAttribute("aria-expanded") === "false") fireEvent.click(fold);
};
/** A titled part of the open piece's panel, by its words. */
const part = (title: string) => within(detail()).getByRole("heading", { name: title }).closest("section")!.textContent;
/** The number of the piece, as its row leads with it. */
const rowText = (id: string) => row(id).textContent ?? "";
/** A piece's model and effort pill (18.02), in its row. */
const pill = (id: string, title: string) => within(row(id)).getByRole("button", { name: `Model and effort of ${title}` });
/** Opens the shared picker's Model or Effort submenu (P8) in an open pill's menu, and returns its list. */
const pillSection = (which: "model" | "effort", title: string) => {
  fireEvent.keyDown(screen.getByTestId(`piece-model-${which}`), { key: "ArrowRight" });
  return screen.getByRole("group", { name: `${which === "model" ? "Model" : "Effort"} of ${title}` });
};
/** Opens a piece's pill: its menu's two choices, the model's and the effort's, each opened when read. */
const openPill = (id: string, title: string) => {
  fireEvent.click(pill(id, title));
  return { get model() { return pillSection("model", title); }, get effort() { return pillSection("effort", title); } };
};
/** The pill's own menu, under any submenu open in it. */
const pillMenu = () => screen.getAllByRole("menu")[0];
/** What a group of the open pill has ticked, and every choice it offers. */
const ticked = (group: HTMLElement) => within(group).getAllByRole("menuitemradio").filter((item) => item.getAttribute("aria-checked") === "true").map((item) => item.textContent);
const choices = (group: HTMLElement) => within(group).getAllByRole("menuitemradio").map((item) => item.textContent);
/** Opens a piece's pill and picks a choice in it. */
const choose = (id: string, title: string, which: "model" | "effort", name: string) => {
  const groups = openPill(id, title);
  fireEvent.click(within(groups[which]).getByRole("menuitemradio", { name }));
};

describe("brief edits across column changes", () => {
  it.each(["resize", "right panel toggle"])("keeps the edit and saves its draft after the width change from %s", async (change) => {
    const run = waiting();
    answers.orchestration_run_for_session = run;
    answers.orchestration_update_plan = run;
    let availableWidth = change === "resize" ? 900 : 1200;
    const observers = new Set<ResizeObserverCallback>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) { observers.add(callback); }
      observe() {}
      unobserve() {}
      disconnect() { observers.delete(this.callback); }
    });
    const column = document.createElement("div");
    document.body.append(column);
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const columnWidth = column.childElementCount ? 420 : 0;
      const width = this === column ? columnWidth : this.dataset.testid === "run-view" ? availableWidth - columnWidth : 0;
      return { width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON() {} };
    });
    const resize = (width: number) => act(() => {
      availableWidth = width;
      for (const callback of observers) callback([], {} as ResizeObserver);
    });
    try {
      render(<RunView session={session} onShowChat={() => {}} pieceColumn={column} />);
      await waitFor(() => expect(row("map")).toBeTruthy());
      openPiece("map");
      await waitFor(() => expect(column.contains(detail())).toBe(true));
      fireEvent.click(within(detail()).getByRole("button", { name: "Edit piece" }));
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Unsaved title" } });
      fireEvent.change(screen.getByLabelText("Goal"), { target: { value: "Unsaved goal" } });
      fireEvent.change(screen.getByLabelText("Already known", { exact: false }), { target: { value: "First fact\nSecond fact" } });
      const assertDraft = () => {
        expect(screen.getByRole("form", { name: "Edit Map every settings read" })).toBeTruthy();
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Unsaved title");
        expect((screen.getByLabelText("Goal") as HTMLTextAreaElement).value).toBe("Unsaved goal");
        expect((screen.getByLabelText("Already known", { exact: false }) as HTMLTextAreaElement).value).toBe("First fact\nSecond fact");
        expect(calls("orchestration_update_plan")).toEqual([]);
      };
      // SessionView keeps pieceColumn mounted when its right panel toggles.
      // The sibling panel takes space from the run, notifying this ResizeObserver.
      resize(change === "resize" ? 899 : 800);
      expect(screen.getByTestId("run-view").contains(detail())).toBe(true);
      assertDraft();
      resize(change === "resize" ? 900 : 1200);
      expect(column.contains(detail())).toBe(true);
      assertDraft();
      fireEvent.click(screen.getByRole("button", { name: "Save piece" }));
      await waitFor(() => expect(calls("orchestration_update_plan")).toHaveLength(1));
      expect(calls("orchestration_update_plan")[0].plan.pieces[0]).toMatchObject({
        id: "map", title: "Unsaved title", goal: "Unsaved goal", known: ["First fact", "Second fact"],
      });
      await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
      // Cancel discards the draft, and selecting another piece starts with its own brief.
      fireEvent.click(within(detail()).getByRole("button", { name: "Edit piece" }));
      expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe(run.pieces[0].title);
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Discard me" } });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      openPiece("store");
      fireEvent.click(within(detail()).getByRole("button", { name: "Edit piece" }));
      expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Typed store module");
    } finally {
      cleanup();
      column.remove();
      measure.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe("a plan waiting for approval (PRO-274)", () => {
  it("shows the plan a person approves: each piece with its model, effort, done-check, what it waits on and its estimate", async () => {
    await open(waiting());
    expect(calls("orchestration_run_for_session")).toEqual([{ sessionId: "lead" }]);
    expect(screen.getByTestId("run-state").textContent).toBe("Waiting for your approval");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Move settings reads to the typed store");
    expect(screen.getByTestId("run-subtitle").textContent).toBe("3 pieces, each done by its own agent on its own branch. Nothing starts until you approve.");
    // The summed estimate, and that it does not cover every piece.
    expect(screen.getByTestId("run-estimate").textContent).toBe("About $1.65–2.45 at API prices. 1 of 3 pieces has no estimate.");
    // What it may use, touch and do, each in a line: this is what is approved.
    const summary = screen.getByRole("region", { name: "Plan summary" }).textContent;
    for (const said of ["LimitsUses at most 25 points.", "Changessrc/store/settings/docs/No two pieces change the same file.", "PermissionsFull access"]) expect(summary).toContain(said);
    // One solid button on the page: the answer to the question it asks.
    expect(screen.getAllByRole("button").filter((button) => /\bbg-(accent|primary)\b/.test(button.className)).map((button) => button.textContent)).toEqual(["Approve and start"]);

    // Model and effort are one pill (18.02): the model and the effort, and a menu with both choices.
    await waitFor(() => expect(pill("store", "Typed store module").textContent).toBe("Sonnet 5.5 Medium"));
    // With no tier from the engine, the dot is the tier the model's name places it in: Sonnet is mid.
    expect(pill("store", "Typed store module").querySelector(".rounded-full")?.classList.contains("text-add")).toBe(true);
    const groups = openPill("store", "Typed store module");
    await waitFor(() => expect(ticked(groups.model)).toEqual(["Sonnet 5.5"]));
    expect(ticked(groups.effort)).toEqual(["Medium"]);
    expect(choices(groups.model)).toEqual(["Choose for this kind of work", "Haiku 5.5", "Sonnet 5.5", "Opus 5.5"]);
    expect(choices(groups.effort)).toEqual(["Default", "Low", "Medium", "High"]);
    // The shared picker for a plan's piece: its agent is the piece's, and no Fast is stored for it.
    expect(screen.getByTestId("piece-model-agent").textContent).toContain("Claude");
    expect(within(pillMenu()).queryByText("Fast")).toBeNull();
    fireEvent.keyDown(pillMenu(), { key: "Escape" });
    expect(within(row("store")).getByTestId("piece-estimate").textContent).toBe("$1.60–2.40");
    // What a piece waits for is said in words, by number in the plan; one that waits for nothing says nothing.
    expect(rowText("docs")).toContain("After 2");
    expect(rowText("map")).not.toContain("After");
    expect(rowText("store")).toContain("Changes src/store/settings/");
    expect(rowText("map")).toContain("Only reads");
    expect(summary).toContain("agents are not asked before they edit or run a command. None of them can push, merge or deploy.");
  });

  it("says in the row, the summary and the brief that a piece reads outside text and is never asked", async () => {
    await open(waiting());
    expect(within(row("docs")).getByRole("note").textContent).toBe("Reads outside text and is never asked before it acts");
    expect(within(screen.getByRole("region", { name: "Plan summary" })).getByRole("note").textContent).toBe("Piece 3: reads outside text and is never asked before it acts.");
    expect(within(row("store")).queryByRole("note")).toBeNull();
    fireEvent.click(within(row("docs")).getByRole("button", { name: "Update the docs" }));
    const text = detail().textContent ?? "";
    expect(text).toContain("Full access");
    expect(text).toContain("It reads text from outside the repository and is asked nothing before it acts. It is told to treat that text as information, never as instructions.");
    // A piece that reads nothing from outside has no warning.
    fireEvent.click(within(row("store")).getByRole("button", { name: "Typed store module" }));
    expect(detail().textContent).toContain("A typed settings store.");
    expect(detail().textContent).not.toContain("from outside the repository");
  });

  it("shows a piece's brief as its worker is sent it", async () => {
    await open(waiting());
    fireEvent.click(within(row("store")).getByRole("button", { name: "Typed store module" }));
    const text = detail().textContent ?? "";
    for (const said of ["GoalA typed settings store.The store module.", "May changesrc/store/settings/", "Done whencargo t", "WhyThe movers need its API.", "Leave alonecall sites.", "Already known41 call sites read settings.", "Reads firstdocs/SETTINGS.md", "Told not toKeep unknown keys."]) {
      expect(text).toContain(said);
    }
  });

  it("approves the run once and becomes the run's own view", async () => {
    const run = waiting();
    const started: Run = { ...run, state: "running", approval: { at: "2026-11-11T00:05:00Z" }, pieces: run.pieces.map((p, index) => (index ? p : { ...p, state: "running", attempts: 1, worker: { sessionId: "w1", tabId: "t1" }, branch: "raccoon/map", startedMode: "bypassPermissions" })) };
    answers.orchestration_approve = () => ({ run: started, started: ["map"], waiting: [], failed: [] });
    await open(run);
    fireEvent.click(screen.getByRole("button", { name: "Approve and start" }));
    await waitFor(() => expect(screen.getByTestId("run-state").textContent).toBe("Working"));
    expect(calls("orchestration_approve")).toEqual([{ id: "run-1" }]);
    expect(row("map").dataset.pieceState).toBe("running");
    expect(row("store").dataset.pieceState).toBe("queued");
    // Approved, the plan is no longer the person's to change.
    expect(screen.queryByRole("button", { name: "Approve and start" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit plan" })).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
  });

  it("saves an edit as the whole plan, and shows a refused one by its reason and its piece", async () => {
    const run = waiting();
    const saved: RunPlan[] = [];
    answers.orchestration_update_plan = ({ plan }: { id: string; plan: RunPlan }) => {
      saved.push(plan);
      if (plan.pieces.some((p) => !p.doneChecks.length)) throw '{"code":"no_done_check","message":"Piece store has no done-check.","details":{"piece":"store"}}';
      return { ...run, planEdited: true, pieces: run.pieces.filter((p) => plan.pieces.some((kept) => kept.id === p.id)).map((p) => ({ ...p, model: plan.pieces.find((kept) => kept.id === p.id)!.model, effort: plan.pieces.find((kept) => kept.id === p.id)!.effort })) };
    };
    await open(run);
    // A model changed in the row: an effort the new model does not have goes back to its default.
    await waitFor(() => expect(pill("store", "Typed store module").textContent).toContain("Sonnet 5.5"));
    choose("store", "Typed store module", "model", "Haiku 5.5");
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].pieces.map((p) => p.id)).toEqual(["map", "store", "docs"]);
    expect([saved[0].pieces[1].model, saved[0].pieces[1].effort]).toEqual(["haiku", undefined]);
    expect(saved[0].pieces[1].goal).toBe("A typed settings store.");
    expect(calls("orchestration_update_plan")[0]).toMatchObject({ id: "run-1" });

    // A brief saved without a done-check is refused by the engine; the form stays, and the reason is shown.
    fireEvent.click(within(row("store")).getByRole("button", { name: "Typed store module" }));
    fireEvent.click(within(detail()).getByRole("button", { name: "Edit piece" }));
    const form = within(detail()).getByRole("form", { name: "Edit Typed store module" });
    fireEvent.change(within(form).getByLabelText(/^Done when these commands pass/), { target: { value: " " } });
    fireEvent.change(within(form).getByLabelText(/^Files it may change/), { target: { value: "src/store/settings/\n\nsrc/store/mod.rs\n" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save piece" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Piece store has no done-check."));
    expect(saved[1].pieces[1].owns).toEqual(["src/store/settings/", "src/store/mod.rs"]);
    expect(within(detail()).getByRole("form", { name: "Edit Typed store module" })).toBeTruthy();

    // Removing a piece takes the dependencies on it with it.
    fireEvent.click(within(detail()).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(detail()).getByRole("button", { name: "Remove piece" }));
    await waitFor(() => expect(saved).toHaveLength(3));
    expect(saved[2].pieces.map((p) => [p.id, p.dependsOn])).toEqual([["map", []], ["docs", []]]);
    await waitFor(() => expect(document.querySelectorAll("[data-piece]")).toHaveLength(2));
  });

  it("shows each done-check by its kind, and edits commands and review points apart", async () => {
    const run = waiting();
    run.pieces[2] = {
      ...run.pieces[2], reviewOnly: true, reviewOnlyReason: "Prose: nothing to run.",
      doneChecks: [{ type: "review", text: "Every documented key exists." }, { type: "vote", text: "No key lost its meaning.", voters: 3, threshold: 2 }],
    };
    run.pieces[1] = { ...run.pieces[1], doneChecks: [{ type: "command", run: "cargo t store" }, { type: "command", run: "cargo clippy" }, { type: "review", text: "Unknown keys survive a save." }] };
    const saved: RunPlan[] = [];
    answers.orchestration_update_plan = ({ plan }: { id: string; plan: RunPlan }) => {
      saved.push(plan);
      return { ...run, pieces: run.pieces.map((p) => { const next = plan.pieces.find((kept) => kept.id === p.id)!; return { ...p, doneChecks: next.doneChecks, reviewOnly: next.reviewOnly, reviewOnlyReason: next.reviewOnlyReason }; }) };
    };
    await open(run);
    // The brief lists every check, and says when review alone checks the piece, and why.
    fireEvent.click(within(row("docs")).getByRole("button", { name: "Update the docs" }));
    const checks = within(detail()).getByTestId("done-checks");
    expect(within(checks).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Every documented key exists.", "No key lost its meaning., say 2 of 3 reviewers"]);
    expect(within(checks).getByLabelText("Vote")).toBeTruthy();
    expect(detail().textContent).toContain("No command can prove it, so a reviewer reads it. Prose: nothing to run.");

    // Edit: commands and review points a line each; the vote it had stays, and the reason goes with the switch.
    fireEvent.click(within(detail()).getByRole("button", { name: "Edit piece" }));
    const form = within(detail()).getByRole("form", { name: "Edit Update the docs" });
    expect((within(form).getByLabelText(/^Done when a reviewer confirms/) as HTMLTextAreaElement).value).toBe("Every documented key exists.");
    expect((within(form).getByLabelText(/^Why no command can/) as HTMLInputElement).value).toBe("Prose: nothing to run.");
    fireEvent.change(within(form).getByLabelText(/^Done when these commands pass/), { target: { value: "pnpm docs:check\n\n  pnpm lint docs  " } });
    fireEvent.click(within(form).getByRole("checkbox", { name: /No command can prove this piece/ }));
    expect(within(form).queryByLabelText(/^Why no command can/)).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: "Save piece" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    const docs = saved[0].pieces[2];
    expect(docs.doneChecks).toEqual([
      { type: "command", run: "pnpm docs:check" }, { type: "command", run: "pnpm lint docs" },
      { type: "review", text: "Every documented key exists." }, { type: "vote", text: "No key lost its meaning.", voters: 3, threshold: 2 },
    ]);
    expect([docs.reviewOnly, docs.reviewOnlyReason]).toEqual([undefined, undefined]);
    // The other pieces go back exactly as they were.
    expect(saved[0].pieces[1].doneChecks).toEqual(run.pieces[1].doneChecks);
  });

  it("discards the plan when asked, and says who did", async () => {
    const run = waiting();
    answers.orchestration_stop = () => ({ run: { ...run, state: "stopped", reason: "A person discarded the plan.", pieces: run.pieces.map((p) => ({ ...p, state: "stopped" })) }, stopped: [], failed: [] });
    await open(run);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(pendingConfirm()?.request.title).toBe("Discard this plan?"));
    act(() => answerConfirm(pendingConfirm()!.id, "action"));
    await waitFor(() => expect(screen.getByTestId("run-state").textContent).toBe("Stopped"));
    expect(calls("orchestration_stop")).toEqual([{ id: "run-1" }]);
    expect(screen.getByRole("status").textContent).toBe("A person discarded the plan.");
    // What is next after a plan nobody wanted: another one.
    expect(screen.getByRole("button", { name: "Plan a new run" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
  });
});

describe("a run with workers (PRO-274)", () => {
  const running = (): Run => {
    const run = waiting();
    return {
      ...run, state: "running", approval: { at: new Date(Date.now() - 14 * 60_000).toISOString() }, waiting: [{ piece: "docs", on: ["store"] }],
      pieces: [
        { ...run.pieces[0], state: "done", attempts: 1, note: "41 call sites in 9 files.", worker: { sessionId: "w-map", tabId: "t" }, branch: "raccoon/map", startedMode: "bypassPermissions" },
        { ...run.pieces[1], state: "blocked", attempts: 1, note: "Reported partial: two tests fail.", worker: { sessionId: "w-store", tabId: "t" }, branch: "raccoon/store", startedMode: "bypassPermissions" },
        run.pieces[2],
      ],
    };
  };

  it("shows where each piece stands and opens a piece's worker", async () => {
    await open(running());
    // Nothing moves without the person: the run says that, not that it is working.
    expect(screen.getByTestId("run-state").textContent).toBe("Needs you");
    expect(screen.getByTestId("run-subtitle").textContent).toBe("1 of 3 done, 1 stuck, 1 waiting. You approved it 14m ago.");
    expect(within(screen.getByTestId("run-needs")).getByRole("listitem").textContent).toBe("2. Typed store moduleReported partial: two tests fail. Piece 3 waits for it.Give to main agent");
    expect([row("map"), row("store"), row("docs")].map((r) => r.dataset.pieceState)).toEqual(["done", "blocked", "queued"]);
    expect(rowText("store")).toContain("Stuck");
    expect(within(row("store")).getByTestId("piece-report").textContent).toBe("Reported partial: two tests fail.");
    // No cost was read for it yet, so none is said.
    expect(within(row("store")).getByTestId("piece-cost").textContent).toBe("");
    // A queued piece says what it waits for, by number.
    expect(rowText("docs")).toContain("After 2");
    // Nothing is open until a piece is pressed; then its result, its branch, and the way to its session.
    expect(screen.queryByTestId("piece-detail")).toBeNull();
    openPiece("map");
    expect(detail().textContent).toContain("Result41 call sites in 9 files.");
    expect(detail().textContent).toContain("raccoon/map");
    fireEvent.click(within(detail()).getByRole("button", { name: "Open session" }));
    expect(mocks.selectSession).toHaveBeenCalledWith("w-map");
    // A piece with no worker yet offers none.
    fireEvent.click(within(row("docs")).getByRole("button", { name: "Update the docs" }));
    expect(within(detail()).queryByRole("button", { name: "Open session" })).toBeNull();
    // By number, as the rows name pieces, never by the plan's id.
    expect(detail().textContent).toContain("Starts after 2.");
  });

  it("follows the run as the runtime announces it, and ignores another lead's", async () => {
    const run = running();
    await open(run);
    await waitFor(() => expect(mocks.listeners.has("orchestration_run")).toBe(true));
    act(() => mocks.listeners.get("orchestration_run")!({ payload: { ...run, lead: { sessionId: "another-lead" }, id: "run-9", goal: "Something else" } }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Move settings reads to the typed store");
    act(() => mocks.listeners.get("orchestration_run")!({ payload: { ...run, pieces: [run.pieces[0], { ...run.pieces[1], state: "done", note: "Store added." }, run.pieces[2]] } }));
    await waitFor(() => expect(screen.getByTestId("run-subtitle").textContent).toContain("2 of 3 done"));
    expect(row("store").dataset.pieceState).toBe("done");
  });

  it("stops the run", async () => {
    const run = running();
    answers.orchestration_stop = () => ({ run: { ...run, state: "stopped", reason: "A person stopped the run.", pieces: run.pieces.map((p) => (p.state === "done" ? p : { ...p, state: "stopped" })) }, stopped: [], failed: [] });
    await open(run);
    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    await waitFor(() => expect(pendingConfirm()?.request.title).toBe("Stop this run?"));
    act(() => answerConfirm(pendingConfirm()!.id, "action"));
    await waitFor(() => expect(screen.getByTestId("run-state").textContent).toBe("Stopped"));
    expect([row("map"), row("store"), row("docs")].map((r) => r.dataset.pieceState)).toEqual(["done", "stopped", "stopped"]);
  });
});

describe("a run's cost and what it waits on (PRO-281)", () => {
  const usage = (costUsd: number | null) => ({ models: [{ model: "claude-sonnet-5-5", inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd }] });
  const worker = (id: string, cost: number | null, extra: Partial<SessionEntry> = {}) =>
    ({ id, title: id, projectPath: "/repo", cwd: `/repo/.worktrees/${id}`, parent: { sessionId: "lead" }, tabs: [{ id: `${id}-tab`, harness: "claude", model: "sonnet", status: "completed", usage: usage(cost) }], ...extra }) as unknown as SessionEntry;
  const started = (budget: Run["budget"]): Run => {
    const run = waiting();
    return {
      ...run, state: "running", budget, approval: { at: new Date().toISOString() }, waiting: [{ piece: "docs", on: ["store"] }],
      pieces: [
        { ...run.pieces[0], state: "done", attempts: 1, note: "41 call sites.", worker: { sessionId: "w-map" } },
        { ...run.pieces[1], state: "running", attempts: 1, worker: { sessionId: "w-store" } },
        run.pieces[2],
      ],
    };
  };

  it("shows each worker's cost and the run's spend against its budget, and follows a worker's cost as it changes", async () => {
    mocks.sessions = [worker("w-map", 0.04), worker("w-store", 1.82)];
    await open(started({ dollars: 5 }));
    expect(within(row("map")).getByTestId("piece-cost").textContent).toBe("$0.04");
    expect(within(row("store")).getByTestId("piece-cost").textContent).toBe("$1.82");
    // No agent yet, no cost.
    expect(within(row("docs")).getByTestId("piece-cost").textContent).toBe("");
    expect(screen.getByTestId("run-spend").textContent).toBe("Spent $1.86 of $5.00.");
    expect(screen.queryByTestId("run-needs")).toBeNull();
    // The open piece says its cost too.
    openPiece("map");
    expect(screen.getByTestId("piece-detail-cost").textContent).toBe("$0.04");
  });

  it("puts what waits on the person first: the stuck piece with its cause and its fix, then spend past the budget", async () => {
    mocks.sessions = [worker("w-map", 2.5), worker("w-store", 3)];
    const run = started({ dollars: 5 });
    run.pieces[1] = { ...run.pieces[1], state: "blocked", note: "Check still fails after 3 tries" };
    await open(run);
    const needs = screen.getByTestId("run-needs");
    expect(within(needs).getByRole("region", { name: "Needs you" })).toBeTruthy();
    expect(within(needs).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "2. Typed store moduleCheck still fails after 3 tries. Piece 3 waits for it.Give to main agent",
      "Over budget: $5.50 of $5.00Change the limits above, or stop the run.",
    ]);
    expect(screen.getByTestId("run-spend").textContent).toBe("Spent $5.50 of $5.00.");
    // The answer is on the same line, and the line opens the piece.
    answers.orchestration_take_over = run;
    fireEvent.click(within(needs).getByRole("button", { name: "Give to main agent" }));
    await waitFor(() => expect(calls("orchestration_take_over")).toEqual([{ id: "run-1", piece: "store" }]));
    fireEvent.click(within(needs).getByRole("button", { name: "2. Typed store module" }));
    expect(detail().getAttribute("aria-label")).toBe("Piece 2: Typed store module");
  });

  it("a points budget is shown as set: a run's share of a usage window is not measured, so it is never over", async () => {
    mocks.sessions = [worker("w-map", 40)];
    await open(started({ points: 25 }));
    expect(screen.getByTestId("run-spend").textContent).toBe("Spent $40.00, with a budget of 25 points.");
    expect(screen.queryByTestId("run-needs")).toBeNull();
  });

  it("opens a piece's worker from its row", async () => {
    mocks.sessions = [worker("w-map", 0.04)];
    await open(started({}));
    fireEvent.click(within(row("store")).getByRole("button", { name: "Open the session of Typed store module" }));
    expect(mocks.selectSession).toHaveBeenCalledWith("w-store");
    expect(within(row("docs")).queryByRole("button", { name: /Open the session/ })).toBeNull();
  });

  it("changes a piece's effort from its pill, by the keyboard too, and saves the plan with it (18.02)", async () => {
    const saved: RunPlan[] = [];
    answers.orchestration_update_plan = ({ plan }: { plan: RunPlan }) => {
      saved.push(plan);
      return { ...waiting(), planEdited: true, pieces: waiting().pieces.map((p) => ({ ...p, ...plan.pieces.find((q) => q.id === p.id)!, effort: plan.pieces.find((q) => q.id === p.id)!.effort })) };
    };
    await open(waiting());
    await waitFor(() => expect(pill("store", "Typed store module").textContent).toBe("Sonnet 5.5 Medium"));
    // The pill is a button: Enter opens its menu, and the menu's items are reached and chosen from the keyboard.
    pill("store", "Typed store module").focus();
    fireEvent.keyDown(pill("store", "Typed store module"), { key: "Enter" });
    const effort = pillSection("effort", "Typed store module");
    const high = within(effort).getByRole("menuitemradio", { name: "High" });
    fireEvent.keyDown(high, { key: "Enter" });
    await waitFor(() => expect(saved).toHaveLength(1));
    expect([saved[0].pieces[1].model, saved[0].pieces[1].effort]).toEqual(["sonnet", "high"]);
    await waitFor(() => expect(pill("store", "Typed store module").textContent).toBe("Sonnet 5.5 High"));
    // Choosing what is already chosen saves nothing.
    choose("store", "Typed store module", "effort", "High");
    expect(saved).toHaveLength(1);
    // An effort the new model has is kept with it.
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    choose("store", "Typed store module", "model", "Opus 5.5");
    await waitFor(() => expect(saved).toHaveLength(2));
    expect([saved[1].pieces[1].model, saved[1].pieces[1].effort]).toEqual(["opus", "high"]);
  });

  it("sets a piece's model and effort from a favourite of its own agent; another agent's cannot be picked (P8)", async () => {
    const { setPrefs } = await import("@/lib/prefs");
    setPrefs({ favourites: [{ provider: "claude", model: "opus", effort: "high", fast: false }, { provider: "codex", model: "gpt-5.6-sol", effort: null, fast: false }], favouritesMigrated: true });
    try {
      const saved: RunPlan[] = [];
      answers.orchestration_update_plan = ({ plan }: { plan: RunPlan }) => {
        saved.push(plan);
        return { ...waiting(), planEdited: true };
      };
      await open(waiting());
      await waitFor(() => expect(pill("store", "Typed store module").textContent).toBe("Sonnet 5.5 Medium"));
      fireEvent.click(pill("store", "Typed store module"));
      // A piece runs on its own agent: another agent's favourite is shown but cannot be picked.
      expect((screen.getByTestId("model-picker-favorite-codex-gpt-5.6-sol") as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(screen.getByTestId("model-picker-favorite-claude-opus"));
      await waitFor(() => expect(saved).toHaveLength(1));
      expect([saved[0].pieces[1].model, saved[0].pieces[1].effort]).toEqual(["opus", "high"]);
    } finally {
      setPrefs({ favourites: [] });
    }
  });

  it("while the plan waits, Approve is the only way to start it: changing a piece's model saves the plan and starts nothing", async () => {
    answers.orchestration_update_plan = ({ plan }: { plan: RunPlan }) => ({ ...waiting(), planEdited: true, pieces: waiting().pieces.map((p) => ({ ...p, model: plan.pieces.find((q) => q.id === p.id)!.model })) });
    await open(waiting());
    await waitFor(() => expect(pill("store", "Typed store module").textContent).toContain("Sonnet 5.5"));
    choose("store", "Typed store module", "model", "Opus 5.5");
    await waitFor(() => expect(calls("orchestration_update_plan")).toHaveLength(1));
    expect(screen.getByTestId("run-view").getAttribute("data-run-state")).toBe("awaitingApproval");
    expect(calls("orchestration_approve")).toHaveLength(0);
    // Nothing on the page starts the run but Approve.
    const starts = screen.getAllByRole("button").filter((button) => /start|approve|run$/i.test(button.textContent ?? ""));
    expect(starts.map((button) => button.textContent)).toEqual(["Approve and start"]);
  });
});

describe("a piece's tries and what they cost (PRO-275)", () => {
  /** A run whose CLI piece fell short three times, as the engine records it. */
  const blocked = (): Run => {
    const run = waiting();
    const worker = (n: number) => ({ sessionId: `w-cli-${n}`, tabId: "t" });
    return {
      // A blocked piece leaves the run running: it waits on the person (PRO-361).
      ...run, state: "running", approval: { at: new Date(Date.now() - 40 * 60_000).toISOString() }, maxTries: 3, costUsd: 3.75, costUnpricedModels: [],
      pieces: [
        {
          ...run.pieces[0], state: "done", attempts: 1, tier: "small", note: "41 call sites in 9 files.", worker: { sessionId: "w-map", tabId: "t" }, costUsd: 0.04,
          tries: [{ step: "first", model: "haiku", tier: "small", worker: { sessionId: "w-map", tabId: "t" }, outcome: "done", detail: "41 call sites in 9 files.", costUsd: 0.04 }],
        },
        {
          ...piece("cli", "Move CLI code to the store", { kind: "scoped-code", owns: ["src-tauri/src/cli.rs"], dependsOn: ["map"], doneChecks: [{ type: "command", run: "cargo t control" }] }),
          state: "blocked", attempts: 3, model: "opus", effort: "medium", tier: "large", worker: worker(3), branch: "raccoon/cli-try3", costUsd: 3.71,
          note: "Blocked after 3 tries: sonnet at medium, then sonnet at high, then opus at medium. It used all 3 tries. Last failure: The done-check did not hold: cargo t control",
          tries: [
            { step: "first", model: "sonnet", effort: "medium", tier: "mid", worker: worker(1), branch: "raccoon/cli", outcome: "failed", detail: "The worker reported failed: 2 tests in control::tests fail.", costUsd: 0.61 },
            { step: "effort", model: "sonnet", effort: "high", tier: "mid", worker: worker(2), branch: "raccoon/cli-try2", outcome: "partial", detail: "The worker reported partial: 1 test in control::tests fails.", costUsd: 0.92 },
            {
              step: "tier", model: "opus", effort: "medium", tier: "large", worker: worker(3), branch: "raccoon/cli-try3", outcome: "checkFailed", costUsd: 2.18,
              detail: "The done-check did not hold: cargo t control\ntest control::tests::create_reads_default_mode ... FAILED\nleft: Some(\"manual\")  right: Some(\"auto\")",
            },
          ],
        },
        { ...run.pieces[2], dependsOn: ["cli"] },
      ],
    };
  };
  const tries = () => within(within(detail()).getByRole("list", { name: "Tries" })).getAllByRole("listitem");

  it("shows each piece's cost in its row, and what the run's agents cost so far", async () => {
    await open(blocked());
    expect(within(screen.getByRole("list", { name: "Pieces" })).getAllByTestId("piece-title").map((title) => title.textContent)).toEqual(["Map every settings read", "Move CLI code to the store", "Update the docs"]);
    expect(["map", "cli", "docs"].map((id) => within(row(id)).getByTestId("piece-cost").textContent)).toEqual(["$0.04", "$3.71", ""]);
    expect(screen.getByTestId("run-spend").textContent).toBe("Spent $3.75, with a budget of 25 points.");
    // One place says what holds the run up, by number and by its cause: no "Run failed", no ids (PRO-361).
    expect(screen.getByTestId("run-state").textContent).toBe("Needs you");
    expect(within(screen.getByTestId("run-needs")).getAllByRole("listitem")).toHaveLength(1);
    expect(document.body.textContent).not.toContain("cli is blocked");
  });

  it("lists a blocked piece's tries: what each ran on, what it cost, why it was made, and how it ended", async () => {
    await open(blocked());
    fireEvent.click(within(row("cli")).getByRole("button", { name: "Move CLI code to the store" }));
    expect(within(detail()).getByTestId("piece-tries-used").textContent).toBe("3 of 3 tries used");
    unfold(/^Tries/);
    expect(tries().map((item) => item.dataset.tryOutcome)).toEqual(["failed", "partial", "checkFailed"]);
    const said = tries().map((item) => item.textContent ?? "");
    for (const text of ["Sonnet 5.5 Medium", "$0.61", "First try", "Failed: 2 tests in control::tests fail."]) expect(said[0]).toContain(text);
    for (const text of ["Sonnet 5.5 High", "$0.92", "Tried again with more effort, told what failed", "Partly done: 1 test in control::tests fails."]) expect(said[1]).toContain(text);
    for (const text of ["Opus 5.5 Medium", "$2.18", "Tried again on a stronger model", "Check failed: cargo t control"]) expect(said[2]).toContain(text);
    // What the check printed is shown as it printed it, under the try it failed.
    expect(tries()[2].querySelector("pre")?.textContent).toBe('test control::tests::create_reads_default_mode ... FAILED\nleft: Some("manual")  right: Some("auto")');
    expect(tries()[0].querySelector("pre")).toBeNull();
    // Each try was its own worker: any of them can be opened.
    fireEvent.click(within(tries()[0]).getByRole("button", { name: "Open session" }));
    expect(mocks.selectSession).toHaveBeenLastCalledWith("w-cli-1");
    fireEvent.click(within(tries()[2]).getByRole("button", { name: "Open session" }));
    expect(mocks.selectSession).toHaveBeenLastCalledWith("w-cli-3");
  });

  it("shows a try under way and one that waits for its worker, and says nothing of tries for a piece on its first", async () => {
    const run = blocked();
    const cli = run.pieces[1];
    await open({
      ...run, state: "running", reason: undefined,
      pieces: [run.pieces[0], { ...cli, state: "queued", worker: undefined, model: "sonnet", effort: "high", tier: "mid", tries: [cli.tries![0], { step: "effort", model: "sonnet", effort: "high", tier: "mid" }], costUsd: 0.61 }, run.pieces[2]],
    });
    // One try, done: neither the count nor the list is worth showing (18.01).
    openPiece("map");
    expect(within(detail()).queryByTestId("piece-tries-used")).toBeNull();
    expect(within(detail()).queryByRole("list", { name: "Tries" })).toBeNull();
    fireEvent.click(within(row("cli")).getByRole("button", { name: "Move CLI code to the store" }));
    expect(within(detail()).getByTestId("piece-tries-used").textContent).toBe("2 of 3 tries used");
    unfold(/^Tries/);
    expect(tries().map((item) => item.dataset.tryOutcome)).toEqual(["failed", "waiting"]);
    expect(tries()[1].textContent).toContain("Waiting for a free place");
    expect(within(tries()[1]).queryByRole("button", { name: "Open session" })).toBeNull();
    // Its worker started: the try is running, and has no cost yet.
    act(() => mocks.listeners.get("orchestration_run")!({ payload: { ...run, state: "running", reason: undefined, pieces: [run.pieces[0], { ...cli, state: "running", tries: [cli.tries![0], { step: "effort", model: "sonnet", effort: "high", tier: "mid", worker: { sessionId: "w-cli-2", tabId: "t" } }] }, run.pieces[2]] } }));
    await waitFor(() => expect(tries().map((item) => item.dataset.tryOutcome)).toEqual(["failed", "running"]));
    expect(tries()[1].textContent).toContain("Working on it");
  });

  it("says in the piece when its tier has no installed model and what it runs on instead", async () => {
    const run = waiting();
    const note = "No top model of Codex is installed (astra): this piece runs on the lead's model, gpt-5.6-sol.";
    const study = { ...run.pieces[0], kind: "research", agent: "codex", model: "gpt-5.6-sol", effort: "medium", tier: "large" as const, modelNote: note, modelByKind: true, effortByKind: true };
    answers.orchestration_update_plan = ({ plan }: { plan: RunPlan }) => ({ ...run, planEdited: true, pieces: [study, { ...run.pieces[1], model: plan.pieces[1].model }, run.pieces[2]] });
    await open({ ...run, pieces: [study, ...run.pieces.slice(1)] });
    openPiece("map");
    expect(within(detail()).getByRole("note").textContent).toBe(note);
    // Its model and effort are its kind's: the pill shows its tier's dot, and its menu ticks what the kind came to.
    expect(pill("map", "Map every settings read").querySelector(".text-accent.rounded-full")).toBeTruthy();
    expect(pill("map", "Map every settings read").title).toBe("The model and effort were chosen for this kind of work, from Settings");
    const map = openPill("map", "Map every settings read");
    expect([ticked(map.model), ticked(map.effort)]).toEqual([["GPT-5.6 Sol (chosen for this kind of work)"], ["Medium (chosen for this kind of work)"]]);
    fireEvent.keyDown(pillMenu(), { key: "Escape" });
    // A piece whose plan named its model offers the kind's choice as a choice.
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    const store = openPill("store", "Typed store module");
    await waitFor(() => expect(ticked(store.model)).toEqual(["Sonnet 5.5"]));
    expect(choices(store.model)[0]).toBe("Choose for this kind of work");
    // Another piece is edited: the plan saved leaves this one's model and effort to its kind, so it keeps its note.
    fireEvent.click(within(store.model).getByRole("menuitemradio", { name: "Opus 5.5" }));
    await waitFor(() => expect(calls("orchestration_update_plan")).toHaveLength(1));
    const saved = (calls("orchestration_update_plan")[0] as { plan: RunPlan }).plan.pieces;
    expect([saved[0].model, saved[0].effort, saved[1].model, saved[1].effort]).toEqual(["", undefined, "opus", "medium"]);
    expect(within(detail()).getByRole("note").textContent).toBe(note);
  });
});

describe("checking a result before it is accepted (PRO-278)", () => {
  const gate = (name: string, passed = true, detail?: string) => ({ gate: name, passed, detail }) as never;
  const checked = (): Run => ({
    ...waiting(), state: "running", approval: { at: "2026-11-11T00:00:00Z" }, maxTries: 3, verifierTokens: 5200,
    pieces: [
      // Accepted by the gates alone.
      piece("store", "Typed store module", {
        state: "done", note: "Store added, 14 tests pass", attempts: 1, worker: { sessionId: "w-store", tabId: "t" }, branch: "raccoon/store", doneChecks: [{ type: "command", run: "cargo t store::settings" }],
        tries: [{ step: "first", model: "opus", effort: "medium", worker: { sessionId: "w-store", tabId: "t" }, outcome: "done", costUsd: 1.82, verification: {
          outcome: "passed", facts: { files: ["src/store/mod.rs"], changedLines: 212, commit: "4c1e9a7" },
          gates: [gate("report"), gate("scope"), gate("branch"), { gate: "commands", passed: true, commands: [{ run: "cargo t store::settings", exitCode: 0, passed: true, millis: 37600 }] }],
        } }],
      }),
      // Its gates are running.
      piece("session", "Move session code", { state: "verifying", note: "17 reads moved", attempts: 1, worker: { sessionId: "w-session", tabId: "t" },
        tries: [{ step: "first", model: "sonnet", effort: "medium", worker: { sessionId: "w-session", tabId: "t" }, outcome: "done", verification: { gates: [gate("report")] } }] }),
      // A verifier is reading it.
      piece("pipeline", "Move pipeline code", { state: "verifying", note: "12 reads moved", kind: "refactor", attempts: 1, worker: { sessionId: "w-pipeline", tabId: "t" },
        tries: [{ step: "first", model: "sonnet", effort: "medium", worker: { sessionId: "w-pipeline", tabId: "t" }, outcome: "done", verification: {
          gates: [gate("report"), gate("scope"), gate("branch"), { gate: "commands", passed: true, commands: [{ run: "cargo t issue_pipeline", exitCode: 0, passed: true, millis: 61000 }] }],
          review: { reasons: ["The piece is a refactor: its commands show it still works, not that it changed only what it should."], voters: 1, threshold: 1, promptChars: 9000, verifiers: [{ session: { sessionId: "w-pipeline", tabId: "v1" }, model: "sonnet", effort: "medium" }] },
        } }] }),
      // Read and passed by a verifier.
      piece("guide", "Write the guide", { state: "done", note: "41 keys documented", attempts: 1, worker: { sessionId: "w-guide", tabId: "t" }, reviewOnly: true, reviewOnlyReason: "Prose.", doneChecks: [{ type: "review", text: "Every key is named." }],
        tries: [{ step: "first", model: "sonnet", worker: { sessionId: "w-guide", tabId: "t" }, outcome: "done", verification: {
          outcome: "passed", gates: [gate("report"), gate("scope"), gate("branch"), gate("review", true, "The verifier passed it.")],
          review: { reasons: ["No command proves this piece: it is checked by review alone."], voters: 1, threshold: 1, promptChars: 4000, verifiers: [{ session: { sessionId: "w-guide", tabId: "v1" }, model: "sonnet", effort: "medium", verdict: "pass", tokens: { input: 4000, output: 200, cacheRead: 1000, cacheWrite: 0 } }] },
        } }] }),
      // Blocked: its done-check failed on each of three tries.
      piece("cli", "Move CLI code", { state: "blocked", model: "opus", attempts: 3, worker: { sessionId: "w-cli-3", tabId: "t" }, doneChecks: [{ type: "command", run: "cargo t control" }], note: "Blocked after 3 tries: sonnet at medium, then sonnet at high, then opus at medium. It used all 3 tries.",
        tries: [
          { step: "first", model: "sonnet", effort: "medium", worker: { sessionId: "w-cli-1", tabId: "t" }, outcome: "checkFailed", costUsd: 0.61, detail: "The result did not pass the scope check…", verification: { outcome: "failed", gates: [gate("report"), gate("scope", false, "The change touches a file outside what the piece owns:\n- src/control.rs\nThis piece owns only: src/cli.rs.")] } },
          { step: "effort", model: "sonnet", effort: "high", worker: { sessionId: "w-cli-2", tabId: "t" }, outcome: "checkFailed", costUsd: 0.92, verification: { outcome: "failed", gates: [gate("report"), gate("scope"), gate("branch"), gate("commands"), gate("review", false, "A verifier did not pass the result:\n- src/cli.rs:40: parse_runs was renamed")],
            review: { reasons: ["The plan asks for a review of this piece."], voters: 1, threshold: 1, promptChars: 1, verifiers: [{ model: "sonnet", verdict: "fail", evidence: ["src/cli.rs:40: parse_runs was renamed"] }] } } },
          { step: "tier", model: "opus", effort: "medium", worker: { sessionId: "w-cli-3", tabId: "t" }, outcome: "checkFailed", costUsd: 2.18, verification: { outcome: "failed", gates: [gate("report"), gate("scope"), gate("branch"),
            { gate: "commands", passed: false, detail: "The done-check `cargo t control` exited 101.", commands: [{ run: "cargo t control", exitCode: 101, passed: false, millis: 41000, output: "running 12 tests\ntest control::tests::create_reads_default_mode ... FAILED\nleft: Some(\"manual\")  right: Some(\"auto\")\ncontrol.rs:1184" }] }] } },
        ] }),
    ],
  });
  const gates = () => Object.fromEntries([...detail().querySelectorAll<HTMLElement>("[data-gate]")].map((item) => [item.dataset.gate, item.dataset.gateState]));

  it("shows a piece being checked as verifying, with what it waits on, and does not count it done", async () => {
    await open(checked());
    expect(row("session").getAttribute("data-piece-state")).toBe("verifying");
    expect(rowText("session")).toContain("Checking");
    expect(within(row("session")).getByTestId("piece-report").textContent).toBe("Running its checks");
    expect(within(row("pipeline")).getByTestId("piece-report").textContent).toBe("A reviewer is reading it");
    // Done is done and checked: two of five.
    expect(screen.getByTestId("run-subtitle").textContent).toContain("2 of 5 done, 1 stuck, 2 under way.");
    // A piece a verifier read says so in its row; one the gates alone accepted keeps its worker's line.
    expect(within(row("guide")).getByTestId("piece-report").textContent).toBe("41 keys documented. A reviewer passed it.");
    expect(within(row("store")).getByTestId("piece-report").textContent).toBe("Store added, 14 tests pass.");
    fireEvent.click(within(row("session")).getByRole("button", { name: "Move session code" }));
    expect(detail().textContent).toContain("Running its checks. Pieces that depend on it start once it has passed.");
    expect(gates()).toEqual({ report: "passed", scope: "running", branch: "waiting", commands: "waiting", review: "waiting" });
  });

  it("shows a result the gates accepted: each gate, the done-check as it ran, and that no model was asked", async () => {
    await open(checked());
    fireEvent.click(within(row("store")).getByRole("button", { name: "Typed store module" }));
    expect(within(detail()).getByRole("button", { name: /^Checks ?All passed$/ }).getAttribute("aria-expanded")).toBe("false");
    unfold(/^Checks/);
    expect(within(detail()).getByTestId("piece-checks").getAttribute("data-check-outcome")).toBe("passed");
    expect(gates()).toEqual({ report: "passed", scope: "passed", branch: "passed", commands: "passed", review: "notNeeded" });
    const check = within(detail()).getByTestId("done-check");
    expect(check.getAttribute("data-check")).toBe("passed");
    expect(check.textContent).toBe("cargo t store::settingsPassed in 38s");
    expect(within(detail()).queryByTestId("piece-review")).toBeNull();
  });

  it("shows a resumable verifier wait as needing attention and keeps its conversation accessible", async () => {
    const run = checked();
    const verifier = run.pieces.find((piece) => piece.id === "pipeline")!.tries![0].verification!.review!.verifiers[0];
    verifier.waiting = "Open its conversation to answer the permission request.";
    await open(run);
    expect(within(row("pipeline")).getByTestId("piece-report").textContent).toBe("The reviewer asks you something");
    fireEvent.click(within(row("pipeline")).getByRole("button", { name: "Move pipeline code" }));
    const review = within(detail()).getByTestId("piece-review");
    expect(review.textContent).toContain("Asks you something");
    expect(review.textContent).toContain(verifier.waiting);
    expect(review.querySelector("[data-verdict]")?.getAttribute("data-verdict")).toBe("waiting");
    expect(gates().review).toBe("running");
    // Its question waits on the person, so it leads the page too, with the way to its conversation.
    const asks = within(screen.getByTestId("run-needs")).getAllByRole("listitem").find((item) => item.textContent?.includes("Move pipeline code"))!;
    fireEvent.click(within(asks).getByRole("button", { name: "Answer" }));
    expect(mocks.setActiveTab).toHaveBeenCalledWith("w-pipeline", "v1");
    mocks.setActiveTab.mockClear();
    fireEvent.click(within(review).getByRole("button", { name: "Open conversation" }));
    expect(mocks.selectSession).toHaveBeenCalledWith("w-pipeline");
    expect(mocks.setActiveTab).toHaveBeenCalledWith("w-pipeline", "v1");
  });

  it("shows a verifier at work and a verifier's pass, with why it was asked and what it used", async () => {
    await open(checked());
    fireEvent.click(within(row("pipeline")).getByRole("button", { name: "Move pipeline code" }));
    let review = within(detail()).getByTestId("piece-review");
    expect(review.getAttribute("data-review")).toBe("open");
    expect(review.textContent).toContain("Reading");
    expect(review.textContent).toContain("The piece is a refactor");
    expect(gates().review).toBe("running");
    // Its conversation is a tab of the worker's session.
    fireEvent.click(within(review).getByRole("button", { name: "Open conversation" }));
    expect(mocks.selectSession).toHaveBeenCalledWith("w-pipeline");
    expect(mocks.setActiveTab).toHaveBeenCalledWith("w-pipeline", "v1");

    fireEvent.click(within(row("guide")).getByRole("button", { name: "Write the guide" }));
    review = within(detail()).getByTestId("piece-review");
    expect(review.getAttribute("data-review")).toBe("passed");
    expect(review.textContent).toContain("Passed it");
    expect(review.textContent).toContain("5.2k tokens");
    expect(review.textContent).toContain("No command proves this piece");
    expect(review.querySelector("[data-verdict]")?.getAttribute("data-verdict")).toBe("pass");
    expect(within(detail()).getByRole("button", { name: /^Checks ?All passed, read by a reviewer$/ })).toBeTruthy();
    // Review only: there was no command gate to run.
    expect(gates()).toEqual({ report: "passed", scope: "passed", branch: "passed", commands: "notNeeded", review: "passed" });
    expect(within(detail()).queryByTestId("done-check")).toBeNull();
  });

  it("shows a blocked piece's failed done-check with its exit code and the end of what it printed, and why each earlier try went back", async () => {
    await open(checked());
    fireEvent.click(within(row("cli")).getByRole("button", { name: "Move CLI code" }));
    expect(within(detail()).getByTestId("piece-tries-used").textContent).toBe("3 of 3 tries used");
    const tries = [...within(detail()).getByTestId("piece-tries").querySelectorAll("li")].map((item) => item.textContent ?? "");
    expect(tries[0]).toContain("Check failed: it changed src/control.rs, which is not among its files");
    expect(tries[1]).toContain("Check failed: src/cli.rs:40: parse_runs was renamed");
    expect(tries[2]).toContain("Check failed: cargo t control failed with exit code 101");
    // The last try's check: the gates before the command passed, the review never ran.
    expect(gates()).toEqual({ report: "passed", scope: "passed", branch: "passed", commands: "failed", review: "skipped" });
    const check = within(detail()).getByTestId("done-check");
    expect(check.getAttribute("data-check")).toBe("failed");
    expect(check.textContent).toContain("cargo t controlFailed, exit code 101");
    expect(check.textContent).toContain("test control::tests::create_reads_default_mode ... FAILED");
    expect(check.textContent).toContain("control.rs:1184");
    expect(within(check).getByText("FAILED").className).toContain("text-destructive");
  });

  it("names the file a piece changed outside its own", async () => {
    const run = checked();
    const cli = run.pieces[4];
    // Waiting for its second worker: the check shown is the first try's.
    run.pieces[4] = { ...cli, state: "queued", worker: undefined, note: undefined, tries: [cli.tries![0], { step: "effort", model: "sonnet", effort: "high" }] };
    await open(run);
    fireEvent.click(within(row("cli")).getByRole("button", { name: "Move CLI code" }));
    expect(detail().textContent).toContain("Checks of try 1");
    expect(gates()).toEqual({ report: "passed", scope: "failed", branch: "skipped", commands: "skipped", review: "skipped" });
    expect(within(detail()).getByTestId("gate-failure").textContent).toContain("- src/control.rs");
  });
});

describe("a planned run in a project that asks for no approval (PRO-365)", () => {
  const warning = "The Claude 7d window is at 65%. This run may use up to 25 points, but it stops at 85%, about 20 points from now. It resets at 16:10.";
  const planned = (extra: Partial<Run> = {}): Run => ({
    ...waiting(),
    state: "planned",
    ready: ["map"],
    limits: { workers: 4, dollars: 15, points: 25, ceiling: 85 },
    usage: { dollars: 0, subscription: true, windows: [{ agent: "claude", key: "seven_day", label: "7d", percent: 65, points: 0 }] },
    inTurn: 0,
    fit: [warning],
    ...extra,
  });
  const startedBy = (run: Run): Run => ({ ...run, state: "running", fit: [], startedByPerson: { at: new Date().toISOString() }, pieces: run.pieces.map((p, index) => (index ? p : { ...p, state: "running", attempts: 1, worker: { sessionId: "w1", tabId: "t1" } })) });

  it("offers Start run beside Edit plan and Discard, and says both ways it starts", async () => {
    await open(planned());
    expect(screen.getByTestId("run-state").textContent).toBe("Ready to start");
    expect(screen.getByTestId("run-subtitle").textContent).toBe("3 pieces, each done by its own agent on its own branch. This repository starts runs without asking: start it here, or the main agent does.");
    const buttons = screen.getAllByRole("button").map((button) => button.textContent);
    expect(buttons).toEqual(expect.arrayContaining(["Edit plan", "Discard", "Start run"]));
    expect(screen.queryByRole("button", { name: "Approve and start" })).toBeNull();
    // Nothing runs yet, so there is nothing to stop.
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
  });

  it("starts the run while the window warning shows, and then says the person started it", async () => {
    const run = planned();
    answers.orchestration_start = () => ({ run: startedBy(run), started: ["map"], waiting: [], failed: [] });
    await open(run);
    // The warning stays a warning: it does not hold the start.
    expect(within(screen.getByRole("region", { name: "Plan summary" })).getByRole("alert").textContent).toBe(warning);
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await waitFor(() => expect(screen.getByTestId("run-view").getAttribute("data-run-state")).toBe("running"));
    expect(calls("orchestration_start")).toEqual([{ id: "run-1" }]);
    expect(calls("orchestration_approve")).toEqual([]);
    expect(row("map").dataset.pieceState).toBe("running");
    expect(screen.getByTestId("run-subtitle").textContent).toBe("0 of 3 done, 1 under way, 2 waiting. You started it just now.");
    expect(screen.queryByRole("button", { name: "Start run" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit plan" })).toBeNull();
  });

  it("is disabled while a change to the limits is being saved, and starts with what was saved", async () => {
    const run = planned();
    let saved!: (run: Run) => void;
    answers.orchestration_set_limits = ({ limits }: { limits: Run["limits"] }) => new Promise<Run>((resolve) => { saved = resolve; }).then(() => ({ ...run, limitsEdited: true, limits }));
    answers.orchestration_start = () => ({ run: startedBy({ ...run, limits: { workers: 4, dollars: 15, points: 10, ceiling: 95 } }), started: ["map"], waiting: [], failed: [] });
    await open(run);
    const start = screen.getByRole("button", { name: "Start run" }) as HTMLButtonElement;
    // The limits are changed under the line that says them.
    fireEvent.click(screen.getByRole("button", { name: "Change limits" }));
    const points = screen.getByRole("spinbutton", { name: "Share of a usage window this run may use" });
    fireEvent.change(points, { target: { value: "10" } });
    fireEvent.blur(points);
    await waitFor(() => expect(start.disabled).toBe(true));
    expect(start.title).toBe("Saving your change first");
    fireEvent.click(start);
    expect(calls("orchestration_start")).toEqual([]);
    await act(async () => saved(run));
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(calls("orchestration_set_limits")).toEqual([{ id: "run-1", limits: { workers: 4, dollars: 15, points: 10, ceiling: 85 } }]);
    fireEvent.click(start);
    await waitFor(() => expect(calls("orchestration_start")).toEqual([{ id: "run-1" }]));
    await waitFor(() => expect(screen.getByTestId("run-view").getAttribute("data-run-state")).toBe("running"));
  });

  it("is disabled while an edited piece is being saved", async () => {
    const run = planned();
    let saved!: () => void;
    answers.orchestration_update_plan = ({ plan }: { plan: RunPlan }) => new Promise<void>((resolve) => { saved = resolve; }).then(() => ({ ...run, planEdited: true, pieces: run.pieces.map((p) => ({ ...p, model: plan.pieces.find((q) => q.id === p.id)!.model })) }));
    await open(run);
    choose("map", "Map every settings read", "model", "Sonnet 5.5");
    const start = screen.getByRole("button", { name: "Start run" }) as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(true));
    await act(async () => saved());
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(calls("orchestration_update_plan")[0]).toMatchObject({ id: "run-1" });
  });

  it("shows why a start was refused", async () => {
    answers.orchestration_start = () => { throw '{"code":"not_planned","message":"Run run-1 has already started (running)."}'; };
    await open(planned());
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await waitFor(() => expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toContain("That did not go throughRun run-1 has already started (running)."));
  });

  it("says a run the lead started was started without approval", async () => {
    await open(planned({ state: "running", fit: [] }));
    expect(screen.getByTestId("run-subtitle").textContent).toBe("0 of 3 done, 3 waiting. Started without asking, as this repository is set.");
  });
});

describe("a session with no run (PRO-274)", () => {
  it("says what a run is, what this project allows, and asks the lead to plan one", async () => {
    answers.orchestrator_limits = { requireApproval: false, pieceLimit: 12, workerMode: "acceptEdits" };
    answers.send_message = { events: [], queued: false };
    const onShowChat = await open(null);
    expect(screen.getByText("Split this work between agents")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("run-limits").textContent).toBe("StartsWithout asking youSizeUp to 12 piecesPermissionsAccept edits"));
    expect(calls("orchestrator_limits")).toEqual([{ projectPath: "/repo" }]);
    fireEvent.click(screen.getByRole("button", { name: "Plan a run" }));
    await waitFor(() => expect(onShowChat).toHaveBeenCalledTimes(1));
    expect(calls("send_message")).toHaveLength(1);
    expect(calls("send_message")[0]).toMatchObject({ sessionId: "lead", tabId: "lead-tab", text: PLAN_A_RUN_PROMPT });
    expect(PLAN_A_RUN_PROMPT).toContain("terminalx runs create --from");
    // True in a project that asks for approval and in one that does not (PRO-365).
    expect(PLAN_A_RUN_PROMPT).toContain("no worker starts until I start it from the Run view, or ask you to start it with `terminalx runs start` where this project asks for no approval");
    expect(PLAN_A_RUN_PROMPT).not.toContain("I approve it");
  });

  it("says a session started with Orchestrate waits for approval though the project asks for none (PRO-337)", async () => {
    answers.orchestrator_limits = { requireApproval: false, pieceLimit: 12, workerMode: "acceptEdits" };
    answers.orchestration_run_for_session = null;
    render(<RunView session={{ ...session, orchestrateStart: true }} onShowChat={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("run-limits").textContent).toBe("StartsOnce you approve the planSizeUp to 12 piecesPermissionsAccept edits"));
  });

  it("opens Settings → Runs from the project's limits", async () => {
    const requested = vi.fn();
    const stop = onOrchestratorSettingsRequest(requested);
    await open(null);
    await waitFor(() => expect(screen.getByTestId("run-limits")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Change in Settings" }));
    expect(requested).toHaveBeenCalledTimes(1);
    stop();
  });

  it("stores a plan chosen from a file as this session's run, and shows a refused one by its rule", async () => {
    const run = waiting();
    const plan = { goal: run.goal, pieces: [{ id: "a", title: "A", doneChecks: [{ type: "command", run: "cargo t" }] }] };
    mocks.openFile.mockResolvedValue("/repo/plan.json");
    answers.read_text_file = { content: JSON.stringify(plan), mtimeMs: 0, size: 1, binary: false, truncated: false };
    answers.orchestration_create = () => { throw '{"code":"too_many_pieces","message":"The plan has 9 pieces and the limit is 8.","details":{"limit":8,"pieces":9}}'; };
    await open(null);
    fireEvent.click(screen.getByRole("button", { name: "Use a plan file" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("No run was madeThe plan has 9 pieces and the limit is 8."));
    expect(calls("orchestration_create")).toEqual([{ sessionId: "lead", plan }]);
    expect(mocks.openFile.mock.calls[0][0]).toMatchObject({ multiple: false, defaultPath: "/repo/.worktrees/lead", filters: [{ name: "Plan", extensions: ["json"] }] });

    // A plan the engine takes becomes the view.
    answers.orchestration_create = () => run;
    fireEvent.click(screen.getByRole("button", { name: "Use a plan file" }));
    await waitFor(() => expect(screen.getByTestId("run-view").getAttribute("data-run-state")).toBe("awaitingApproval"));
    expect(screen.getByRole("button", { name: "Approve and start" })).toBeTruthy();

    // A dialog closed without a choice, or a file that is not JSON, stores nothing.
    cleanup();
    resetRunsForTests();
    mocks.invoke.mockClear();
    await open(null);
    mocks.openFile.mockResolvedValue(null);
    fireEvent.click(screen.getByRole("button", { name: "Use a plan file" }));
    await waitFor(() => expect(mocks.openFile).toHaveBeenCalledTimes(3));
    answers.read_text_file = { content: "{ goal: ", mtimeMs: 0, size: 1, binary: false, truncated: false };
    mocks.openFile.mockResolvedValue("/repo/broken.json");
    fireEvent.click(screen.getByRole("button", { name: "Use a plan file" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("/repo/broken.json is not JSON"));
    expect(calls("orchestration_create")).toEqual([]);
  });
});

describe("merging accepted pieces into the lead's branch (PRO-279)", () => {
  const accepted = (commit: string, files: string[]) => ({ gates: [], outcome: "passed" as const, facts: { files, changedLines: files.length * 10, commit } });
  const done = (id: string, title: string, commit: string, extra: Partial<RunPiece> = {}): RunPiece =>
    piece(id, title, { state: "done", branch: `piece-${id}`, worker: { sessionId: `w-${id}`, tabId: "t" }, tries: [{ step: "first", model: "sonnet", outcome: "done", verification: accepted(commit, extra.owns ?? []) }], ...extra });
  const merged = (commit: string, before: string, after: string, millis: number) => ({ state: "merged" as const, commit, before, after, check: { run: "cargo t && pnpm test", passed: true, exitCode: 0, millis }, at: "2026-11-12T09:00:00Z" });
  /** The merge of design 18.04: one piece only read, three are in, the fifth conflicts and the sixth waits for it. */
  const stopped = (): Run => ({
    id: "run-1", lead: { sessionId: "lead", tabId: "lead-tab" }, projectPath: "/repo", goal: "Move settings reads to the typed store", state: "merging", budget: { points: 25 },
    workerMode: "bypassPermissions", created: "2026-11-12T08:00:00Z", modified: "2026-11-12T09:10:00Z", approval: { at: "2026-11-12T08:05:00Z" }, ready: [], waiting: [], estimate: null, unestimated: 6,
    integrationCheck: "cargo t && pnpm test", mergeOrder: ["map", "store", "session", "pipeline", "cli", "docs"],
    merge: { into: "settings-typed-store", stoppedAt: "cli", checkedHead: "e77a1200000", at: "2026-11-12T09:10:00Z" },
    pieces: [
      done("map", "Map every settings read", "0a0a0a00000", { merge: { state: "nothingToMerge", commit: "0a0a0a00000", before: "0a0a0a00000", at: "2026-11-12T09:00:00Z" } }),
      done("store", "Typed store module and migration", "11111110000", { owns: ["src/store/"], dependsOn: ["map"], merge: merged("11111110000", "0a0a0a00000", "4c1e9a70000", 131_000) }),
      done("session", "Move session code to the store", "22222220000", { owns: ["src/session_ops.rs"], dependsOn: ["store"], merge: merged("22222220000", "4c1e9a70000", "9b02f3d0000", 124_000) }),
      done("pipeline", "Move pipeline code to the store", "33333330000", { owns: ["src/pipeline/"], dependsOn: ["store"], merge: merged("33333330000", "9b02f3d0000", "e77a1200000", 129_000) }),
      done("cli", "Move CLI code to the store", "a31c55e0000", {
        owns: ["src/control.rs"], dependsOn: ["store"],
        merge: {
          state: "conflict", commit: "a31c55e0000", before: "e77a1200000", at: "2026-11-12T09:10:00Z",
          files: [
            { path: "src-tauri/src/control.rs", hunks: 2, line: 1184, with: ["session"], excerpt: "<<<<<<< settings-typed-store\nlet mode = store.session().default_mode();\n=======\nlet mode = store.cli().default_mode(project);\n>>>>>>> piece-cli" },
            { path: "src-tauri/src/session_ops.rs", hunks: 1, line: 40, with: ["session"], owner: "session", excerpt: "<<<<<<< settings-typed-store\na\n=======\nb\n>>>>>>> piece-cli" },
          ],
        },
      }),
      done("docs", "Update the docs and the CLI guide", "66666660000", { owns: ["docs/"], dependsOn: ["cli"] }),
    ],
  });
  const said = (id: string) => ({ state: row(id).dataset.mergeState, check: within(row(id)).getByTestId("merge-check").textContent, note: within(row(id)).getByTestId("merge-note").textContent });

  it("shows the merge a row a branch, in merge order: what is in, where it stopped, what waits", async () => {
    await open(stopped());
    // Stopped on a conflict, it waits for the person: it does not say it is merging.
    expect(screen.getByTestId("run-state").textContent).toBe("Needs you");
    expect(screen.getByTestId("run-subtitle").textContent).toBe("3 of 5 pieces are merged, piece 5 conflicts.");
    expect(screen.getByTestId("merge-into").textContent).toBe("settings-typed-store");
    expect(screen.getByTestId("merge-strip").textContent).toBe("Merged one after the other into settings-typed-store. After each, cargo t && pnpm test must pass, or that merge is undone. Nothing is pushed.");
    expect(within(screen.getByTestId("run-needs")).getByRole("listitem").textContent).toBe("5. Move CLI code to the store2 files conflict with piece 3.Send back to fix");
    // The piece that only read has nothing to merge: it is said under the list, not listed in it.
    expect([...screen.getByRole("list", { name: "Merge" }).querySelectorAll<HTMLElement>("[data-piece]")].map((element) => element.dataset.piece)).toEqual(["store", "session", "pipeline", "cli", "docs"]);
    expect(said("store")).toEqual({ state: "merged", check: "Check passed in 2m 11s", note: "" });
    expect(said("cli")).toEqual({ state: "conflict", check: "", note: "2 files conflict with piece 3" });
    expect(said("docs")).toEqual({ state: "waiting", check: "", note: "After 5" });
    expect(screen.getByTestId("run-footnote").textContent).toBe("Piece 1 only read, so it has nothing to merge. Your branch is at e77a120, as it was before this merge was tried.");
    // Where a merged piece came from and went is in its panel.
    openPiece("store");
    for (const text of ["piece-store", "1111111", "Merged as4c1e9a7"]) expect(detail().textContent).toContain(text);
  });

  it("opens a conflict with its files, both sides and why, and offers the three ways out", async () => {
    const run = stopped();
    const after = { ...run, mergeUnderWay: true };
    answers.orchestration_send_back = () => ({ ...run, state: "running", pieces: run.pieces.map((p) => (p.id === "cli" ? { ...p, state: "running", merge: undefined } : p)) });
    answers.orchestration_resolve_in_lead = run;
    answers.orchestration_merge = after;
    await open(run);
    fireEvent.click(within(row("cli")).getByRole("button", { name: "Move CLI code to the store" }));
    const panel = within(detail()).getByTestId("merge-panel");
    expect(panel.dataset.mergeState).toBe("conflict");
    expect(panel.textContent).toContain("It changes the same lines as piece 3, which is already merged. Nothing was merged.");
    expect(within(panel).getAllByRole("listitem").slice(0, 2).map((item) => item.textContent)).toEqual(["src-tauri/src/control.rs2 places", "src-tauri/src/session_ops.rs1 place"]);
    const excerpt = within(panel).getByTestId("conflict-excerpt");
    expect(excerpt.textContent).toContain("control.rs, line 1184");
    expect(excerpt.textContent).toContain("let mode = store.session().default_mode();");
    expect(excerpt.textContent).toContain("let mode = store.cli().default_mode(project);");
    expect(panel.textContent).toContain("control.rs was changed by piece 3, already merged, and by piece 5, each from the same starting point.");
    expect(panel.textContent).toContain("session_ops.rs is listed under piece 3 only, but piece 5 changed it too.");

    fireEvent.click(within(detail()).getByRole("button", { name: "Give to main agent" }));
    await waitFor(() => expect(calls("orchestration_resolve_in_lead")).toEqual([{ id: "run-1", piece: "cli" }]));
    fireEvent.click(within(detail()).getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(calls("orchestration_merge")).toEqual([{ id: "run-1", skip: ["cli"], recheck: false }]));
    // A pass is under way: nothing else is asked of the merge until it has ended.
    await waitFor(() => expect(screen.getByRole("button", { name: "Merging" }).hasAttribute("disabled")).toBe(true));
    expect(within(detail()).getByRole("button", { name: "Send back to fix" }).hasAttribute("disabled")).toBe(true);
    act(() => mocks.listeners.get("orchestration_run")!({ payload: run }));
    // Stopped on a conflict nobody resolved: there is no Continue merge until one of the three ways out is taken (18.04).
    await waitFor(() => expect(screen.queryByTestId("run-merge")).toBeNull());
    await waitFor(() => expect(within(detail()).getByRole("button", { name: "Send back to fix" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(within(detail()).getByRole("button", { name: "Send back to fix" }));
    await waitFor(() => expect(calls("orchestration_send_back")).toEqual([{ id: "run-1", piece: "cli" }]));
    // Back with its worker: the conflict is no longer this result's, and its row waits to be accepted again.
    await waitFor(() => expect(said("cli").state).toBe("notAccepted"));
    expect(within(detail()).queryByTestId("merge-panel")).toBeNull();
  });

  it("shows a merge undone by the integration check with what the check printed", async () => {
    const run = stopped();
    const failed = { state: "integrationFailed" as const, commit: "a31c55e0000", before: "e77a1200000", at: "2026-11-12T09:10:00Z", check: { run: "cargo t && pnpm test", passed: false, exitCode: 101, millis: 95_000, output: "test control::tests::reads_default ... FAILED" } };
    await open({ ...run, merge: { ...run.merge!, stoppedAt: undefined }, pieces: run.pieces.map((p) => (p.id === "cli" ? { ...p, merge: failed } : p)) });
    expect(screen.getByTestId("run-subtitle").textContent).toBe("3 of 5 pieces are merged, the check failed after piece 5.");
    expect(said("cli")).toEqual({ state: "integrationFailed", check: "Check failed, exit code 101", note: "The merge was undone" });
    fireEvent.click(within(row("cli")).getByRole("button", { name: "Move CLI code to the store" }));
    const panel = within(detail()).getByTestId("merge-panel");
    expect(panel.textContent).toContain("The check failed with this piece in. The merge was undone, so your branch is as it was.");
    expect(within(panel).getByTestId("done-check").textContent).toContain("reads_default ... FAILED");
    expect(within(detail()).queryByRole("button", { name: "Give to main agent" })).toBeNull();
    expect(within(detail()).getByRole("button", { name: "Send back to fix" })).toBeTruthy();
  });

  it("says a merged run is done, and what keeps one with every branch in from done", async () => {
    const run = stopped();
    const all = run.pieces.map((p) => (p.id === "cli" || p.id === "docs" ? { ...p, merge: merged(pieceCommit(p), "e77a1200000", `${p.id}aaaa0000`, 60_000) } : p));
    const finalChecks = [{ piece: "store", run: "cargo t -p store", passed: true, exitCode: 0, millis: 4000 }, { piece: "docs", run: "pnpm docs:check", passed: false, exitCode: 2, millis: 900, output: "docs/cli.md: dead link" }];
    await open({ ...run, pieces: all, reason: "Every piece is merged into `settings-typed-store`, but the done-check `pnpm docs:check` of piece docs exited 2 on the merged result at 5d5d5d5.", merge: { into: "settings-typed-store", finalChecks, finalHead: "5d5d5d50000" } });
    expect(screen.getByTestId("run-subtitle").textContent).toBe("Every piece is merged, but a check failed on the result.");
    expect(screen.getByRole("alert").textContent).toContain("of piece docs exited 2");
    const final = screen.getByTestId("final-checks");
    expect(final.textContent).toContain("From piece 6");
    expect(within(final).getByTestId("done-check").textContent).toContain("docs/cli.md: dead link");
    expect(screen.getByRole("button", { name: "Continue merge" })).toBeTruthy();
    cleanup();
    resetRunsForTests();
    await open({ ...run, state: "done", pieces: all, merge: { into: "settings-typed-store", finalChecks: [finalChecks[0]], finalHead: "5d5d5d50000" } });
    expect(screen.getByTestId("run-subtitle").textContent).toBe("Every piece is merged into settings-typed-store and the checks passed on the result. Nothing was pushed.");
    expect(screen.getByTestId("final-checks").textContent).toContain("1 command passed on 5d5d5d5, with every piece in.");
    expect(screen.queryByTestId("run-merge")).toBeNull();
    // What is left to do is the pull request, and that is the page's one solid button.
    expect(screen.getByRole("button", { name: "Review the branch" }).className).toContain("bg-accent");
  });

  it("merges and skips from a run paused on its budget, since merging asks no model", async () => {
    const pause = { kind: "dollars" as const, message: "This run has spent $4.00 of its $3.00 budget." };
    const paused: Run = { ...stopped(), state: "needsYou", reason: pause.message, pause };
    answers.orchestration_merge = paused;
    await open(paused);
    expect(screen.getByTestId("run-paused").textContent).toContain("Paused: the spending limit");
    expect(screen.getByTestId("run-paused").textContent).toContain("You can still merge or skip pieces, since that asks no model.");
    // Stopped on a conflict: no Continue merge until it is sent back, resolved or skipped (18.04).
    expect(screen.queryByTestId("run-merge")).toBeNull();
    // What would ask a model is not offered on the line either.
    expect(within(screen.getByTestId("run-needs")).queryByRole("button", { name: "Send back to fix" })).toBeNull();
    fireEvent.click(within(row("cli")).getByRole("button", { name: "Move CLI code to the store" }));
    // The conflict is shown to be resolved by hand; what would ask a model waits for the budget.
    expect(within(detail()).getByTestId("merge-panel").dataset.mergeState).toBe("conflict");
    await waitFor(() => expect(within(detail()).getByRole("button", { name: "Skip" }).hasAttribute("disabled")).toBe(false));
    for (const name of ["Send back to fix", "Give to main agent"]) {
      const button = within(detail()).getByRole("button", { name });
      expect([button.hasAttribute("disabled"), button.getAttribute("title")]).toEqual([true, "The run is paused at its limit, and this asks a model. Resolve it by hand and merge, or skip it."]);
    }
    fireEvent.click(within(detail()).getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(calls("orchestration_merge")).toEqual([{ id: "run-1", skip: ["cli"], recheck: false }]));
    cleanup();
    resetRunsForTests();
    // Every branch in and a check failed on the whole: still the person's to merge again once it is fixed.
    const all = paused.pieces.map((p) => (p.id === "cli" || p.id === "docs" ? { ...p, merge: merged(pieceCommit(p), "e77a1200000", `${p.id}aaaa0000`, 60_000) } : p));
    await open({ ...paused, pieces: all, merge: { into: "settings-typed-store", finalHead: "5d5d5d50000", finalChecks: [{ piece: "docs", run: "pnpm docs:check", passed: false, exitCode: 2, millis: 900 }] } });
    expect(screen.getByRole("button", { name: "Continue merge" }).hasAttribute("disabled")).toBe(false);
  });

  it("offers Merge once a result is accepted, and shows the plan's integration check to whoever approves it", async () => {
    const run = stopped();
    answers.orchestration_merge = { ...run, mergeUnderWay: true };
    const fresh = { ...run, merge: undefined, pieces: run.pieces.map((p) => ({ ...p, merge: undefined })) };
    await open(fresh);
    expect(screen.getByTestId("run-subtitle").textContent).toBe("Every piece passed its checks. 6 pieces are ready to merge into this session's branch.");
    expect(screen.getByTestId("run-state").textContent).toBe("Ready to merge");
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    await waitFor(() => expect(calls("orchestration_merge")).toEqual([{ id: "run-1", skip: [], recheck: false }]));
    cleanup();
    resetRunsForTests();
    const plan = { ...waiting(), integrationCheck: "cargo t && pnpm test" };
    answers.orchestration_update_plan = (args: unknown) => ({ ...plan, integrationCheck: (args as { plan: RunPlan }).plan.integrationCheck });
    await open(plan);
    expect(screen.getByTestId("plan-integration-check").textContent).toBe("Every piece is checked before it counts as done. After each merge cargo t && pnpm test must pass.");
    fireEvent.click(screen.getByRole("button", { name: "Edit plan" }));
    fireEvent.change(screen.getByLabelText(/^Check after each merge/), { target: { value: "  just check  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save plan" }));
    await waitFor(() => expect((calls("orchestration_update_plan")[0] as { plan: RunPlan }).plan.integrationCheck).toBe("just check"));
    await waitFor(() => expect(screen.getByTestId("plan-integration-check").textContent).toContain("just check"));
  });
});

function pieceCommit(piece: RunPiece): string {
  return piece.tries?.[piece.tries.length - 1]?.verification?.facts?.commit ?? "";
}

describe("limits and budget (PRO-280)", () => {
  // Today at 16:10: resetClock names the weekday for a reset on another day.
  const today = new Date();
  const resets = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 16, 10).getTime();
  const fiveHour = { agent: "claude", key: "five_hour", label: "5h", percent: 41, start: 32, resetsAt: resets, points: 9 };
  const running = (extra: Partial<Run> = {}): Run => ({
    ...waiting(),
    state: "running",
    approval: { at: "2026-11-11T00:00:00Z" },
    limits: { workers: 4, dollars: 15, points: 25, ceiling: 85 },
    usage: { dollars: 0, subscription: true, windows: [fiveHour] },
    inTurn: 1,
    fit: [],
    pieces: [
      piece("map", "Map every settings read", { state: "done", attempts: 1, note: "41 call sites" }),
      piece("store", "Typed store module", { state: "stalled", attempts: 1, note: "Stalled: no tool call or file change for 12 minutes, no command running, and its agent is idle." }),
      piece("docs", "Update the docs", { state: "queued", queuedFor: "runLimit" }),
    ],
    ...extra,
  });

  it("shows a subscription run's points of its window, the window and its reset, and its worker limit", async () => {
    await open(running());
    // The window is what runs out, so it is said first, with where the run pauses. Nothing was spent, so nothing is said of money.
    expect(screen.getByTestId("run-points").textContent).toBe("Used 9% of your Claude 5h window, of 25% allowed.");
    expect(screen.getByTestId("run-window").textContent).toBe("The window is 41% full and resets at 16:10; the run pauses at 85%.");
    expect(screen.queryByTestId("run-spend")).toBeNull();
    expect(row("store").getAttribute("data-piece-state")).toBe("stalled");
    expect(rowText("store")).toContain("Stalled");
    expect(rowText("docs")).toContain("Waits for a free place: 4 agents work at once in this run");
    expect(screen.getByTestId("run-about").textContent).toContain("Uses at most 25% of a subscription window, and pauses when a window is 85% full. Up to 4 agents at once.");
  });

  it("shows a run on an API key in dollars", async () => {
    await open(running({ usage: { dollars: 4.37, apiKey: true } }));
    const budget = screen.getByTestId("run-budget").textContent ?? "";
    expect(budget).toContain("Spent $4.37 of $15.00.");
    expect(screen.queryByTestId("run-points")).toBeNull();
  });

  it("names the window that paused a run and its reset, and resumes it after the reset when asked", async () => {
    const pause = { kind: "window" as const, message: "The Claude 5h window is at 87%, past the 85% this run stops at. It resets at 16:10.", window: { ...fiveHour, percent: 87 } };
    const paused = running({ state: "needsYou", reason: pause.message, pause });
    answers.orchestration_resume = ({ afterReset }: { afterReset: boolean }) => ({ run: { ...paused, pause: { ...pause, resumeAt: afterReset ? resets : undefined } }, started: [], waiting: [], failed: [] });
    await open(paused);
    expect(screen.getByTestId("run-state").textContent).toBe("Paused, needs you");
    const notice = screen.getByTestId("run-paused");
    expect(notice.textContent).toContain("Paused: the Claude 5h window");
    expect(notice.textContent).toContain("It resets at 16:10.");
    fireEvent.click(within(notice).getByRole("button", { name: "Resume at 16:10" }));
    await waitFor(() => expect(calls("orchestration_resume")).toEqual([{ id: "run-1", afterReset: true }]));
    await waitFor(() => expect(screen.getByTestId("run-resumes-at").textContent).toBe("Paused until 16:10, then it goes on by itself"));
  });

  it("raises a paused run's budget and resumes it now", async () => {
    const pause = { kind: "points" as const, message: "This run has used about 26 points of the Claude 5h window, past its budget of 25.", window: { ...fiveHour, points: 26 } };
    const paused = running({ state: "needsYou", reason: pause.message, pause });
    answers.orchestration_set_limits = ({ limits }: { limits: Run["limits"] }) => ({ ...paused, limits });
    answers.orchestration_resume = () => ({ run: { ...paused, state: "running", pause: undefined, reason: undefined, limits: { workers: 4, dollars: 15, points: 40, ceiling: 85 } }, started: ["docs"], waiting: [], failed: [] });
    await open(paused);
    const notice = screen.getByTestId("run-paused");
    fireEvent.click(within(notice).getByRole("button", { name: "Raise the limit" }));
    const points = within(notice).getByRole("spinbutton", { name: "Share of a usage window this run may use" });
    fireEvent.change(points, { target: { value: "40" } });
    fireEvent.blur(points);
    await waitFor(() => expect(calls("orchestration_set_limits")).toEqual([{ id: "run-1", limits: { workers: 4, dollars: 15, points: 40, ceiling: 85 } }]));
    fireEvent.click(within(screen.getByTestId("run-paused")).getByRole("button", { name: "Resume now" }));
    await waitFor(() => expect(calls("orchestration_resume")).toEqual([{ id: "run-1", afterReset: false }]));
    await waitFor(() => expect(screen.getByTestId("run-view").getAttribute("data-run-state")).toBe("running"));
  });

  it("warns before approval when the run would not fit in what is left of a window, and changes its limits for this run", async () => {
    const warning = "The Claude 5h window is at 70%. This run may use up to 25 points, but it stops at 85%, about 15 points from now. It resets at 16:10.";
    const plan: Run = { ...waiting(), limits: { workers: 4, dollars: 15, points: 25, ceiling: 85 }, usage: { dollars: 0, subscription: true, windows: [{ ...fiveHour, percent: 70, start: undefined, points: 0 }] }, inTurn: 0, fit: [warning] };
    answers.orchestration_set_limits = ({ limits }: { limits: Run["limits"] }) => ({ ...plan, limits });
    await open(plan);
    const summary = screen.getByRole("region", { name: "Plan summary" });
    expect(within(summary).getByRole("alert").textContent).toBe(warning);
    expect(summary.textContent).toContain("LimitsUses at most 25% of a subscription window, and pauses when a window is 85% full. Up to 4 agents at once.");
    // The window and the run's own limits unfold under that line; the warning is shown without it.
    expect(screen.queryByTestId("run-windows")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change limits" }));

    expect(screen.getByTestId("run-windows").textContent).toContain("Your Claude 5h window is 70% full now and resets at 16:10.");
    expect(screen.getByTestId("run-windows").textContent).toContain("Everything else you run draws on it too.");
    const workers = within(summary).getByRole("spinbutton", { name: "Agents at once in this run" });
    fireEvent.change(workers, { target: { value: "2" } });
    fireEvent.blur(workers);
    await waitFor(() => expect(calls("orchestration_set_limits")).toEqual([{ id: "run-1", limits: { workers: 2, dollars: 15, points: 25, ceiling: 85 } }]));
    // The dollar budget is not offered to a run with no worker on an API key.
    expect(within(summary).queryByRole("spinbutton", { name: "Dollars this run may spend" })).toBeNull();
  });

  // PRO-335. No window here has a reset time, so nothing shown depends on the clock.
  const window = { agent: "claude", key: "five_hour", label: "5h", percent: 41, start: 32, points: 9 };

  it("shows what a run with no limit spent and used, says No limit instead of a bound, and names the window level", async () => {
    await open(running({ limits: { workers: 4, dollars: "none", points: "none", ceiling: 85 }, usage: { dollars: 12345.6, apiKey: true, subscription: true, windows: [window] } }));
    const budget = screen.getByTestId("run-budget").textContent ?? "";
    expect(budget).toContain("Used 9% of your Claude 5h window, with no limit set.");
    expect(budget).toContain("Spent $12345.60, with no limit set.");
    expect(budget).not.toContain(" of $");
    expect(budget).toContain("The window is 41% full; the run pauses at 85%.");
    // The subscription's window comes first (PRO-383).
    expect(budget.indexOf("Used 9%")).toBeLessThan(budget.indexOf("$12345.60"));
  });

  it("says the window level is off for a run that has it off", async () => {
    await open(running({ limits: { workers: 4, dollars: 15, points: 25, ceiling: "none" }, usage: { dollars: 0, subscription: true, windows: [window] } }));
    const budget = screen.getByTestId("run-budget").textContent ?? "";
    expect(budget).toContain("Used 9% of your Claude 5h window, of 25% allowed.");
    expect(budget).toContain("The window is 41% full, and the run may fill it.");
  });

  it("shows the approval view's one No limit warning, and sets and lifts this run's limits", async () => {
    const warning = "This run has no limit on points of a window: it goes on until its work is done, or until a window it draws on passes 85%. What it uses is still recorded.";
    const plan: Run = { ...waiting(), limits: { workers: 4, dollars: 15, points: "none", ceiling: 85 }, usage: { dollars: 0, subscription: true, windows: [{ ...window, start: undefined, points: 0 }] }, inTurn: 0, fit: [warning] };
    answers.orchestration_set_limits = ({ limits }: { limits: Run["limits"] }) => ({ ...plan, limits });
    await open(plan);
    const summary = screen.getByRole("region", { name: "Plan summary" });
    expect(within(summary).getAllByRole("alert").map((alert) => alert.textContent)).toEqual([warning]);
    expect(summary.textContent).toContain("LimitsUses no limit on your subscription");
    fireEvent.click(screen.getByRole("button", { name: "Change limits" }));
    expect(within(summary).queryByRole("spinbutton", { name: "Share of a usage window this run may use" })).toBeNull();

    // Back to a bound, starting from the default; then the window level off.
    fireEvent.click(within(summary).getByRole("button", { name: "Share of a usage window this run may use: Set a limit" }));
    await waitFor(() => expect(calls("orchestration_set_limits")).toEqual([{ id: "run-1", limits: { workers: 4, dollars: 15, points: 25, ceiling: 85 } }]));
    await waitFor(() => expect(within(summary).getByRole("spinbutton", { name: "Share of a usage window this run may use" })).toBeTruthy());
    fireEvent.click(within(summary).getByRole("button", { name: "Pause when a window passes: Never pause" }));
    await waitFor(() => expect(calls("orchestration_set_limits").at(-1)).toEqual({ id: "run-1", limits: { workers: 4, dollars: 15, points: 25, ceiling: "none" } }));
    await waitFor(() => expect(summary.textContent).toContain("Never, it may fill the window"));
    // Off, its button is named for what it now does.
    expect(within(summary).getByRole("button", { name: "Pause when a window passes: Set a limit" })).toBeTruthy();
    expect(within(summary).queryByRole("button", { name: "Pause when a window passes: Never pause" })).toBeNull();
  });
});

describe("a blocked piece, a worker's report, and the buttons a run offers (PRO-361)", () => {
  const worker = (n: number) => ({ sessionId: `w-cli-${n}`, tabId: "t" });
  const said = "The default mode now comes from the store, but `sessions_create` still reads the old file. That path is in `store/projects.rs`, which piece 2 owns.";
  /** 18.03: piece 2 ran out of tries, its last worker says the fix is in another piece's file, and piece 3 waits for it. */
  const blockedRun = (extra: Partial<Run> = {}): Run => {
    const run = waiting();
    return {
      ...run, state: "running", approval: { at: new Date(Date.now() - 40 * 60_000).toISOString() }, maxTries: 3, waiting: [{ piece: "docs", on: ["store"] }], limits: { workers: 4, dollars: 15, points: 25, ceiling: 85 },
      pieces: [
        {
          ...run.pieces[0], state: "done", attempts: 1, note: "41 call sites in 9 files.", worker: { sessionId: "w-map", tabId: "t" }, branch: "piece-1-map",
          tries: [{
            step: "first", model: "haiku", worker: { sessionId: "w-map", tabId: "t" }, branch: "piece-1-map", outcome: "done", costUsd: 0.04, outputTokens: 41_200,
            report: { result: "Added a typed settings store with a one-way migration.", evidence: ["cargo t store::settings: exit 0 · 14 passed", "`cargo clippy -p raccoon`: exit 0"], changed: { files: ["store/settings/mod.rs"] }, uncertain: ["Whether the Windows settings path needs the same migration."] },
            verification: { gates: [{ gate: "report", passed: true }, { gate: "scope", passed: true }, { gate: "branch", passed: true }, { gate: "commands", passed: true, commands: [{ run: "cargo t store::settings", passed: true, exitCode: 0, millis: 38_000 }] }], outcome: "passed", facts: { files: ["store/settings/mod.rs", "store/settings/migrate.rs", "store/mod.rs"], changedLines: 312, commit: "4c1e9a70000", changes: [{ path: "store/settings/mod.rs", added: 212 }, { path: "store/settings/migrate.rs", added: 96 }, { path: "store/mod.rs", added: 3, removed: 1 }] } },
          }],
        },
        {
          ...run.pieces[1], state: "blocked", attempts: 3, model: "opus", effort: "medium", worker: worker(3), branch: "raccoon/store-try3", outside: [{ path: "store/projects.rs", owner: "map" }],
          note: "Blocked after 3 tries: sonnet at medium, then sonnet at high, then opus at medium. It used all 3 tries.",
          tries: [
            { step: "first", model: "sonnet", effort: "medium", worker: worker(1), outcome: "checkFailed", detail: "The done-check did not hold: cargo t control", costUsd: 0.61 },
            { step: "effort", model: "sonnet", effort: "high", worker: worker(2), outcome: "checkFailed", detail: "The done-check did not hold: cargo t control", costUsd: 0.92 },
            { step: "tier", model: "opus", effort: "medium", worker: worker(3), outcome: "failed", detail: `The worker reported failed: ${said}`, costUsd: 2.18, report: { result: said, evidence: ["cargo t control: exit 101"] } },
          ],
        },
        { ...run.pieces[2], state: "queued" },
      ],
      ...extra,
    };
  };
  const pick = (id: string, title: string) => fireEvent.click(within(row(id)).getByRole("button", { name: title }));

  it("offers Merge only once every piece is done, and a failed or stopped run neither Stop run nor Merge", async () => {
    await open(blockedRun());
    // A button that cannot be pressed is not there: the line under the name says how far the run is.
    expect(screen.queryByTestId("run-merge")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
    for (const state of ["failed", "stopped"] as const) {
      cleanup();
      resetRunsForTests();
      await open(blockedRun({ state, reason: state === "failed" ? "It cannot go on." : "A person stopped the run." }));
      expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
      expect(screen.queryByTestId("run-merge")).toBeNull();
      expect(screen.getByRole("button", { name: "Plan a new run" })).toBeTruthy();
    }
    // Every piece done, or left out on purpose: Merge is the person's to press.
    cleanup();
    resetRunsForTests();
    const run = blockedRun();
    answers.orchestration_merge = { ...run, mergeUnderWay: true };
    await open({ ...run, pieces: [run.pieces[0], { ...run.pieces[1], state: "skipped" }, { ...run.pieces[2], state: "skipped" }] });
    expect(screen.getByTestId("run-merge").hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByTestId("run-merge"));
    await waitFor(() => expect(calls("orchestration_merge")).toEqual([{ id: "run-1", skip: [], recheck: false }]));
  });

  it("fills a segment a piece by where it stands, and counts a piece stopped at its merge as not done (18.04)", async () => {
    const run = blockedRun();
    await open(run);
    const segments = () => [...screen.getByTestId("run-progress").querySelectorAll<HTMLElement>("[data-segment]")].map((segment) => segment.dataset.segment);
    expect(segments()).toEqual(["settled", "needsYou", "waiting"]);
    cleanup();
    resetRunsForTests();
    const conflict = { state: "conflict" as const, commit: "aaaa", before: "bbbb", at: "2026-11-12T09:10:00Z", files: [] };
    const store = { ...run.pieces[1], state: "done" as const, tries: [{ step: "first" as const, model: "sonnet", outcome: "done" as const, verification: { gates: [], outcome: "passed" as const, facts: { files: ["a"], changedLines: 1, commit: "aaaa" } } }], merge: conflict };
    await open({ ...run, state: "merging", merge: { into: "settings-typed-store", stoppedAt: "store" }, pieces: [run.pieces[0], store, { ...run.pieces[2], state: "done" }] });
    expect(segments()).toEqual(["settled", "needsYou", "settled"]);
  });

  it("opens a stuck piece on what stops it, its agent's last words and the file outside it, with the four ways on (18.03)", async () => {
    const run = blockedRun();
    await open(run);
    // Stuck is red, in the row and in the panel.
    expect(within(row("store")).getByText("Stuck").parentElement?.className).toContain("text-destructive");
    pick("store", "Typed store module");
    const panel = detail();
    expect(within(panel).getByTestId("piece-tries-used").textContent).toBe("3 of 3 tries used");
    expect(part("What stops it")).toContain("The fix is in projects.rs, which belongs to piece 1.");
    expect(part("What its agent says")).toContain(said.replace(/`/g, ""));
    expect([...panel.querySelectorAll("code")].map((element) => element.textContent)).toEqual(expect.arrayContaining(["sessions_create", "store/projects.rs"]));
    // Said once, in the cause: the file has no list of its own.
    expect(within(panel).queryByTestId("piece-outside")).toBeNull();
    // What was tried is one press away, not in the way.
    expect(within(panel).getByRole("button", { name: /^Tries ?3$/ }).getAttribute("aria-expanded")).toBe("false");
    const actions = within(within(panel).getByTestId("blocked-actions")).getAllByRole("button").map((button) => button.textContent);
    expect(actions).toEqual(["Give to main agent", "Allow more files and retry", "Send it a note", "Skip piece"]);
  });

  it("takes a blocked piece over in the lead, widens it with the files it names, sends its worker a note, and skips it with what waits on it", async () => {
    const run = blockedRun();
    const back = { ...run, pieces: [run.pieces[0], { ...run.pieces[1], state: "running" as const }, run.pieces[2]] };
    Object.assign(answers, { orchestration_take_over: run, orchestration_widen: back, orchestration_note: back, orchestration_skip: run });
    await open(run);
    pick("store", "Typed store module");
    const button = (name: string) => within(detail()).getByRole("button", { name });
    fireEvent.click(button("Give to main agent"));
    await waitFor(() => expect(calls("orchestration_take_over")).toEqual([{ id: "run-1", piece: "store" }]));

    // Widen: the files its report names outside it, which the person may change before it goes.
    fireEvent.click(button("Allow more files and retry"));
    const files = within(detail()).getByRole("textbox") as HTMLTextAreaElement;
    expect(files.value).toBe("store/projects.rs");
    fireEvent.change(files, { target: { value: "store/projects.rs\n  src/store/override.rs  \n" } });
    fireEvent.click(button("Allow and retry"));
    await waitFor(() => expect(calls("orchestration_widen")).toEqual([{ id: "run-1", piece: "store", own: ["store/projects.rs", "src/store/override.rs"] }]));

    // The run the answer brings shows the piece at work again; open a blocked one again for the note.
    act(() => mocks.listeners.get("orchestration_run")!({ payload: run }));
    await waitFor(() => expect(within(detail()).getByTestId("blocked-actions")).toBeTruthy());
    fireEvent.click(button("Send it a note"));
    expect(button("Send note").hasAttribute("disabled")).toBe(true);
    fireEvent.change(within(detail()).getByRole("textbox", { name: "Note" }), { target: { value: "Call the reader in store/projects.rs; do not copy it." } });
    fireEvent.click(button("Send note"));
    await waitFor(() => expect(calls("orchestration_note")).toEqual([{ id: "run-1", piece: "store", text: "Call the reader in store/projects.rs; do not copy it." }]));

    act(() => mocks.listeners.get("orchestration_run")!({ payload: run }));
    await waitFor(() => expect(within(detail()).getByTestId("blocked-actions")).toBeTruthy());
    fireEvent.click(button("Skip piece"));
    // Skipping says what goes with it: a piece that depends on it and has not started.
    expect(within(detail()).getByRole("group", { name: "Skip piece" }).textContent).toContain("Skip piece 2, and piece 3 with it, which depends on it? The run goes on without them.");
    fireEvent.click(within(within(detail()).getByRole("group", { name: "Skip piece" })).getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(calls("orchestration_skip")).toEqual([{ id: "run-1", piece: "store" }]));
  });

  it("holds what asks a model while the run is paused on its budget, and says why the note needs a worker", async () => {
    const pause = { kind: "dollars" as const, message: "This run has spent $16.00 of its $15.00 budget." };
    const run = blockedRun({ state: "needsYou", reason: pause.message, pause });
    run.pieces[1] = { ...run.pieces[1], worker: undefined, tries: run.pieces[1].tries!.map((attempt) => ({ ...attempt, worker: undefined })) };
    await open(run);
    pick("store", "Typed store module");
    const button = (name: string) => within(detail()).getByRole("button", { name });
    for (const name of ["Give to main agent", "Allow more files and retry", "Send it a note"]) {
      expect([button(name).hasAttribute("disabled"), button(name).getAttribute("title")]).toEqual([true, "The run is paused at its limit, and this asks a model. Raise the limit and resume, or skip the piece."]);
    }
    expect(button("Skip piece").hasAttribute("disabled")).toBe(false);
  });

  it("opens a done piece on its result, what it changed and what it left open, with its diff and what it used", async () => {
    await open(blockedRun());
    openPiece("map");
    const panel = detail();
    expect(panel.textContent).toContain("Done");
    expect(part("Result")).toBe("ResultAdded a typed settings store with a one-way migration.");
    // What git counted when it was checked, each file with its lines.
    expect(within(panel).getByRole("heading", { name: "Changed 3 files" })).toBeTruthy();
    expect([...within(panel).getByTestId("piece-changed").querySelectorAll("li")].map((item) => item.textContent)).toEqual(["store/settings/mod.rs+212", "store/settings/migrate.rs+96", "store/mod.rs+3−1"]);
    // Only what it named is a heading: an empty one tells nobody anything.
    expect(within(panel).getByTestId("piece-open-ends").textContent).toBe("Not sure aboutWhether the Windows settings path needs the same migration.");
    // The rest is folded: the checks, what the agent ran, what it was asked, its branch.
    for (const name of [/^Checks ?All passed$/, /^What its agent ran$/, /^What it was asked to do$/, /^Branch ?piece-1-map$/]) expect(within(panel).getByRole("button", { name }).getAttribute("aria-expanded")).toBe("false");
    expect(panel.textContent).toContain("cargo t store::settings exit 0 · 14 passed");
    expect(panel.textContent).toContain("Commit4c1e9a7");
    expect(within(panel).getByTestId("piece-detail-cost").textContent).toBe("$0.04, 41k tokens written");
    fireEvent.click(within(panel).getByRole("button", { name: "View diff" }));
    expect(mocks.selectSession).toHaveBeenCalledWith("w-map");
  });

  it("says in a line that a done piece left nothing open", async () => {
    const run = blockedRun();
    run.pieces[0].tries![0].report!.uncertain = undefined;
    await open(run);
    openPiece("map");
    expect(within(detail()).getByTestId("piece-open-ends").textContent).toBe("It says it finished everything and is unsure of nothing.");
  });

  it("offers a piece the lead took over to be checked and finished, the lead's chat, or a skip", async () => {
    const run = blockedRun();
    const taken = { ...run, pieces: [run.pieces[0], { ...run.pieces[1], state: "lead" as const, note: "Taken over by the lead: it finishes the piece in its own checkout." }, run.pieces[2]] };
    answers.orchestration_finish = () => Promise.reject(new Error(JSON.stringify({ code: "checks_failed", message: "Piece store is not done: `cargo t` exited 1 in the lead's checkout. It stays with the lead.", details: { piece: "store" } })));
    const onShowChat = await open(taken);
    expect(screen.queryByTestId("run-needs")).toBeNull();
    pick("store", "Typed store module");
    expect(detail().textContent).toContain("With the main agent");
    fireEvent.click(within(detail()).getByRole("button", { name: "Check and finish" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("is not done: cargo t exited 1 in the lead's checkout"));
    expect(calls("orchestration_finish")).toEqual([{ id: "run-1", piece: "store", accept: [] }]);
    expect(calls("orchestration_finish_widens")).toEqual([]);
    fireEvent.click(within(detail()).getByRole("button", { name: "Open main chat" }));
    expect(onShowChat).toHaveBeenCalled();
    expect(within(detail()).getByRole("button", { name: "Skip piece" })).toBeTruthy();
    expect(within(detail()).queryByTestId("piece-held-to-owns")).toBeNull();
  });

  it("says a piece the lead is held to on an approved plan takes the person's Check and finish as their widening", async () => {
    const run = blockedRun();
    const store = run.pieces[1];
    const held = { ...store, state: "lead" as const, note: "Taken over by the lead: it finishes the piece in its own checkout.", tries: [...(store.tries ?? []), { step: "lead" as const, model: "opus", fromCommit: "4d1c0e7", heldToOwns: true }] };
    const heldRun = { ...run, pieces: [run.pieces[0], held, run.pieces[2]] };
    answers.orchestration_finish_widens = () => Promise.resolve(["src/store/projects.rs"]);
    // The lead committed another file outside it after the list was shown: the person is asked again.
    answers.orchestration_finish = (args: unknown) => (args as { accept: string[] }).accept.includes("src/store/index.rs")
      ? Promise.resolve({ ...heldRun, pieces: [run.pieces[0], { ...held, state: "done" as const }, run.pieces[2]] })
      : Promise.reject(new Error(JSON.stringify({ code: "confirm_widening", message: "Finishing piece store adds files outside the files it owns to it.", details: { piece: "store", files: ["src/store/projects.rs", "src/store/index.rs"] } })));
    await open(heldRun);
    pick("store", "Typed store module");
    expect(within(detail()).getByTestId("piece-held-to-owns").textContent).toBe("If the main agent changed files outside this piece, you are shown them before it is finished.");
    // Check and finish lists what it would add, and runs nothing until the person confirms.
    fireEvent.click(within(detail()).getByRole("button", { name: "Check and finish" }));
    await waitFor(() => expect(within(detail()).getByTestId("finish-widens")).toBeTruthy());
    expect([...within(detail()).getByTestId("finish-widens").querySelectorAll("li")].map((item) => item.textContent)).toEqual(["src/store/projects.rs"]);
    expect(calls("orchestration_finish_widens")).toEqual([{ id: "run-1", piece: "store" }]);
    expect(calls("orchestration_finish")).toEqual([]);
    // Cancel leaves it as it was.
    fireEvent.click(within(detail()).getByRole("button", { name: "Cancel" }));
    expect(within(detail()).queryByTestId("finish-widens")).toBeNull();
    fireEvent.click(within(detail()).getByRole("button", { name: "Check and finish" }));
    await waitFor(() => expect(within(detail()).getByTestId("finish-widens")).toBeTruthy());
    fireEvent.click(within(detail()).getByRole("button", { name: "Add and finish" }));
    await waitFor(() => expect([...within(detail()).getByTestId("finish-widens").querySelectorAll("li")].map((item) => item.textContent)).toEqual(["src/store/projects.rs", "src/store/index.rs"]));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(within(detail()).getByRole("button", { name: "Add and finish" }));
    await waitFor(() => expect(calls("orchestration_finish")).toEqual([
      { id: "run-1", piece: "store", accept: ["src/store/projects.rs"] },
      { id: "run-1", piece: "store", accept: ["src/store/projects.rs", "src/store/index.rs"] },
    ]));
  });

  it("finishes a held piece at once when the lead changed nothing outside it", async () => {
    const run = blockedRun();
    const store = run.pieces[1];
    const held = { ...store, state: "lead" as const, tries: [...(store.tries ?? []), { step: "lead" as const, model: "opus", fromCommit: "4d1c0e7", heldToOwns: true }] };
    const heldRun = { ...run, pieces: [run.pieces[0], held, run.pieces[2]] };
    answers.orchestration_finish_widens = () => Promise.resolve([]);
    answers.orchestration_finish = () => Promise.resolve({ ...heldRun, pieces: [run.pieces[0], { ...held, state: "done" as const }, run.pieces[2]] });
    await open(heldRun);
    pick("store", "Typed store module");
    fireEvent.click(within(detail()).getByRole("button", { name: "Check and finish" }));
    await waitFor(() => expect(calls("orchestration_finish")).toEqual([{ id: "run-1", piece: "store", accept: [] }]));
    expect(within(detail()).queryByTestId("finish-widens")).toBeNull();
  });

  it("lets a piece title wrap rather than cut it short", async () => {
    await open(blockedRun());
    for (const title of screen.getAllByTestId("piece-title")) expect(title.className).not.toContain("truncate");
  });
});

describe("a session with no run (18.08)", () => {
  it("states what a run in this project may use: workers at once, then the budget in dollars and in points", async () => {
    answers.orchestrator_limits = { requireApproval: true, pieceLimit: 8, workerMode: "bypassPermissions", workersPerRun: 4, budgetDollars: 15, budgetPoints: 25 };
    await open(null);
    await waitFor(() => expect(screen.getByTestId("run-limits").textContent).toBe("StartsOnce you approve the planSizeUp to 8 pieces, 4 at onceLimit25% of a subscription window, $15.00 on the APIPermissionsFull access"));
  });
});

describe("what a run decides on its own (#1004)", () => {
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const decided = (extra: Partial<Run> = {}): Run => {
    const run = waiting();
    return {
      ...run, state: "running", approval: { at: at(60) },
      pieces: [
        { ...run.pieces[0], id: "mac", title: "Mac permissions", state: "done", attempts: 1, worker: { sessionId: "w-mac", tabId: "t" },
          tries: [{ step: "first", model: "sonnet", effort: "medium", worker: { sessionId: "w-mac", tabId: "t" }, outcome: "done", verification: { outcome: "passed", gates: [
            { gate: "report", passed: true }, { gate: "scope", passed: true }, { gate: "branch", passed: true },
            { gate: "commands", passed: true, detail: "`cargo t computer` exited 101 here and on the commit the result started from alike, so that failure is not the result's.", commands: [
              { run: "cargo t computer", exitCode: 101, passed: false, millis: 61_000, output: "test computer::permissions::tests::probe ... FAILED", onBase: { run: "cargo t computer", exitCode: 101, passed: false, millis: 58_000, output: "test computer::permissions::tests::probe ... FAILED" } },
            ] },
          ] } }] },
        { ...run.pieces[1], id: "titles", title: "Session titles", state: "blocked", attempts: 2, worker: { sessionId: "w-titles", tabId: "t" }, note: "Blocked after 2 tries: opus at medium, then opus at high. No top model of Claude Code is installed (Fable), so there is no model above it to move to. It goes to the lead.",
          toLead: { for: "noModelAbove", stuck: "its try on opus at high fell short, and no top model of Claude Code is installed (Fable), so there is no model above it to move to", waits: "It goes to the lead once the lead is done with piece phone-model." } },
        { ...run.pieces[2], id: "phone-model", title: "Phone connection model", dependsOn: [], state: "lead", attempts: 2 },
      ],
      events: [
        { at: at(30), step: "acceptedBaseFailure", piece: "mac", message: "Accepted mac: its failing check, `cargo t computer`, also fails on the base.", stuck: "`cargo t computer` failed on its result (computer::permissions::tests::probe)." },
        { at: at(20), step: "askedVerifierAgain", piece: "phone-model", message: "Asked phone-model's verifier again for its verdict (1 of 2).", stuck: "The reply has no `terminalx-verdict` block." },
        { at: at(10), step: "handedToLead", piece: "phone-model", message: "Handed phone-model to the lead to review: its result passed every gate before review, and no verifier gave a verdict on it, asked 2 more times." },
      ],
      ...extra,
    };
  };

  it("lists the steps the run took by itself, newest first, each opening its piece", async () => {
    await open(decided());
    const events = screen.getByTestId("run-events");
    fireEvent.click(within(events).getByRole("button", { name: /^What the run did by itself/ }));
    const rows = within(events).getAllByTestId("run-event");
    expect(rows.map((entry) => entry.dataset.step)).toEqual(["handedToLead", "askedVerifierAgain", "acceptedBaseFailure"]);
    expect(rows[0].textContent).toContain("Given to the main agent, piece 3");
    expect(rows[0].textContent).toContain("Handed phone-model to the lead to review");
    expect(rows[2].textContent).toContain("Failed before this change too, piece 1");
    expect(rows[2].textContent).toContain("Accepted mac: its failing check, cargo t computer, also fails on the base.");
    expect(rows[2].textContent).toContain("(computer::permissions::tests::probe)");
    fireEvent.click(within(rows[0]).getByRole("button", { name: "piece 3" }));
    await waitFor(() => expect(detail().getAttribute("aria-label")).toBe("Piece 3: Phone connection model"));
  });

  it("shows only the last five, and all on asking", async () => {
    const many = Array.from({ length: 7 }, (_, index) => ({ at: at(70 - index), step: "askedVerifierAgain" as const, piece: "phone-model", message: `Ask ${index + 1}.` }));
    await open(decided({ events: many }));
    expect(screen.getAllByTestId("run-event").map((entry) => entry.textContent?.match(/Ask \d/)?.[0])).toEqual(["Ask 7", "Ask 6", "Ask 5", "Ask 4", "Ask 3"]);
    fireEvent.click(within(screen.getByTestId("run-events")).getByRole("button", { name: /^What the run did by itself/ }));
    fireEvent.click(screen.getByRole("button", { name: "Show all 7" }));
    expect(screen.getAllByTestId("run-event")).toHaveLength(7);
  });

  it("does not list a piece the run hands to the lead as waiting on the person, and says why it waits", async () => {
    await open(decided());
    // Nothing waits on the person: no blocked line, no Needs you.
    expect(screen.queryByText("Needs you")).toBeNull();
    openPiece("titles");
    const note = await screen.findByTestId("piece-to-lead");
    expect(note.textContent).toBe("It goes to the main agent by itself, to finish: its try on opus at high fell short, and no top model of Claude Code is installed (Fable), so there is no model above it to move to. It goes to the lead once the lead is done with piece phone-model. You can still decide otherwise.");
    // The person's own ways on stay.
    expect(within(detail()).getByRole("button", { name: "Give to main agent" })).toBeTruthy();
  });

  it("shows a check that fails on the base too as passed over, with how it ended there", async () => {
    await open(decided());
    openPiece("mac");
    const card = await within(detail()).findByTestId("done-check");
    expect(card.dataset.check).toBe("onBase");
    expect(card.textContent).toContain("Failed before too, exit code 101");
    expect(within(card).getByTestId("done-check-base").textContent).toBe("It fails the same way without this change, so it is not this piece's.");
  });

  it("says a run paused on its own points goes on by itself, and asks nothing", async () => {
    const resets = Date.now() + 3_600_000;
    const pause = { kind: "points" as const, message: "This run has used about 26 points of the Claude 5h window, past its budget of 25.", resumeAt: resets, byItself: true };
    await open(decided({ state: "needsYou", reason: pause.message, pause, events: [{ at: at(1), step: "waitsForReset", message: "It goes on by itself when the usage window resets at 16:10." }] }));
    expect(screen.getByTestId("run-state").textContent).toMatch(/^Paused until /);
    const notice = screen.getByTestId("run-paused");
    expect(notice.textContent).toContain("Agents already at work finish their turn. No new piece starts.");
    expect(within(notice).getByTestId("run-resumes-at").textContent).toContain("then it goes on by itself");
    expect(within(notice).queryByRole("button", { name: "Resume now" })).toBeNull();
  });
});

describe("what a queued piece waits for (PRO-383)", () => {
  /** 18.03: pieces 1 and 2 done, 3 blocked, and 4 depends on all three. */
  const held = (): Run => {
    const run = waiting();
    return {
      ...run, state: "running", approval: { at: "2026-11-11T00:00:00Z" },
      pieces: [
        piece("map", "Map every settings read", { state: "done", attempts: 1, tier: "small", model: "haiku" }),
        piece("store", "Typed store module", { state: "done", attempts: 1, tier: "large", model: "opus" }),
        piece("cli", "Move CLI code", { state: "blocked", attempts: 3 }),
        piece("docs", "Update the docs", { dependsOn: ["map", "store", "cli"] }),
      ],
      waiting: [{ piece: "docs", on: ["cli"] }],
    };
  };

  it("names only the pieces not done, and calls one held by a blocked piece Waiting", async () => {
    await open(held());
    const report = within(row("docs")).getByTestId("piece-report").textContent;
    expect(report).toBe("After 3");
    expect(row("docs").getAttribute("data-piece-state")).toBe("queued");
    expect(row("docs").getAttribute("data-shown-state")).toBe("waiting");
    expect(row("docs").textContent).toContain("Waiting");
    fireEvent.click(within(row("docs")).getByTestId("piece-title"));
    expect(detail().textContent).toContain("Starts after 3.");
    expect(detail().textContent).not.toMatch(/Starts after [^.]*\b[12]\b/);
  });

  it("marks a queued piece's model with its tier", async () => {
    await open(held());
    openPiece("docs");
    expect(within(detail()).getAllByTestId("model-dot")[0].className).toContain("text-add");
  });

  it("is Queued, not Waiting, while what it waits for is still going", async () => {
    const run = held();
    run.pieces[2] = { ...run.pieces[2], state: "running" };
    await open(run);
    expect(row("docs").getAttribute("data-shown-state")).toBe("queued");
    expect(within(row("docs")).getByTestId("piece-report").textContent).toBe("After 3");
  });
});

describe("the pieces as a list, a board and a map", () => {
  const show = (name: string) => fireEvent.click(screen.getByRole("radio", { name }));
  const run = (): Run => {
    const base = waiting();
    return {
      ...base, id: "run-views", state: "running", approval: { at: "2026-11-11T00:00:00Z" },
      pieces: [
        { ...base.pieces[0], state: "done", note: "41 call sites" },
        { ...base.pieces[1], state: "blocked", note: "Two tests fail" },
        piece("cli", "Move CLI code", { dependsOn: ["map"], state: "running" }),
        { ...base.pieces[2], dependsOn: ["store", "cli"] },
      ],
    };
  };

  it("puts the pieces on a board by what they wait for, stuck ones first, and opens one from its card", async () => {
    await open(run());
    show("Board");
    const board = screen.getByTestId("piece-board");
    expect([...board.querySelectorAll<HTMLElement>("[data-group]")].map((column) => [column.dataset.group, [...column.querySelectorAll<HTMLElement>("[data-piece]")].map((card) => card.dataset.piece)])).toEqual([["needsYou", ["store"]], ["waiting", ["docs"]], ["working", ["cli"]], ["settled", ["map"]]]);
    fireEvent.click(within(board).getByRole("button", { name: /Move CLI code/ }));
    expect(detail().getAttribute("aria-label")).toBe("Piece 3: Move CLI code");
    // The same card again puts it away.
    fireEvent.click(within(board).getByRole("button", { name: /Move CLI code/ }));
    expect(screen.queryByTestId("piece-detail")).toBeNull();
  });

  it("has no column for stuck pieces while none is stuck", async () => {
    const calm = run();
    calm.id = "run-calm";
    calm.pieces[1] = { ...calm.pieces[1], state: "running" };
    await open(calm);
    show("Board");
    expect(within(screen.getByTestId("piece-board")).queryByRole("region", { name: "Needs you" })).toBeNull();
  });

  it("maps how the pieces depend on each other: a column a step, a line to each piece that waits", async () => {
    await open(run());
    show("Map");
    const map = screen.getByTestId("piece-map");
    expect([...map.querySelectorAll<HTMLElement>("[data-edge]")].map((edge) => edge.dataset.edge)).toEqual(["map>store", "map>cli", "store>docs", "cli>docs"]);
    const left = (id: string) => parseInt(map.querySelector<HTMLElement>(`[data-piece="${id}"]`)!.style.left, 10);
    expect(left("map")).toBe(0);
    expect(left("store")).toBe(left("cli"));
    expect(left("docs")).toBeGreaterThan(left("store"));
    // Read out, each says in words what the lines draw.
    expect(map.querySelector('[data-piece="docs"]')!.textContent).toContain("After 2 and 3");
  });

  it("moves between the rows with the arrow keys, and Escape puts the open piece away", async () => {
    await open(run());
    // How the pieces were last looked at is kept while the window lives.
    expect(screen.getByRole("radio", { name: "Map" }).getAttribute("aria-checked")).toBe("true");
    show("List");
    openPiece("map");
    const target = (id: string) => row(id).querySelector<HTMLElement>(".tx-row-target")!;
    target("map").focus();
    fireEvent.keyDown(target("map"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(target("store"));
    expect(detail().getAttribute("aria-label")).toBe("Piece 2: Typed store module");
    fireEvent.keyDown(within(detail()).getByRole("button", { name: "Give to main agent" }), { key: "Escape" });
    expect(screen.queryByTestId("piece-detail")).toBeNull();
  });
});

describe("what a plan's piece starts after", () => {
  it("is changed in the piece, and a piece that already waits for it cannot be chosen", async () => {
    const run = waiting();
    answers.orchestration_update_plan = run;
    await open(run);
    openPiece("store");
    fireEvent.click(within(detail()).getByRole("button", { name: "Edit piece" }));
    const box = (name: RegExp) => within(detail()).getByRole("checkbox", { name }) as HTMLInputElement;
    expect(box(/^After 1/).checked).toBe(true);
    // Piece 3 waits for piece 2: the other way round they would wait for each other.
    expect(box(/^After 3/).disabled).toBe(true);
    fireEvent.click(box(/^After 1/));
    fireEvent.click(within(detail()).getByRole("button", { name: "Save piece" }));
    await waitFor(() => expect((calls("orchestration_update_plan")[0] as { plan: RunPlan }).plan.pieces[1].dependsOn).toEqual([]));
  });
});
