import "@testing-library/dom";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Automation, AutomationInput } from "@/types/automations";
import type { IssuePipelineSettings } from "@/types/issuePipeline";

const mocks = vi.hoisted(() => ({
  createAutomation: vi.fn(),
  openNewSessionWithPrompt: vi.fn(),
  projects: [] as { path: string; name: string; kind?: string; issuePipeline?: unknown }[],
  harnesses: [] as { id: string; name: string; available: boolean }[],
  prefs: { lastProject: "/repo", lastAgent: "claude", lastModel: {}, lastMode: "manual", lastEffort: {}, favourites: [] },
  models: [{ id: "sonnet", label: "Sonnet", harness: "claude", isDefault: true, efforts: ["low", "high"], defaultEffort: "high", alias: true }],
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/lib/automations", () => ({ createAutomation: mocks.createAutomation, updateAutomation: vi.fn(), useAutomationStore: () => ({ automations: [] }) }));
vi.mock("@/lib/models", async (original) => ({ ...(await original<typeof import("@/lib/models")>()), refreshModels: vi.fn(async () => {}), useModels: () => mocks.models }));
vi.mock("@/lib/prefs", async (original) => ({ ...(await original<typeof import("@/lib/prefs")>()), usePrefs: () => mocks.prefs, getPrefs: () => mocks.prefs, setPrefs: vi.fn(), subscribePrefs: () => () => {} }));
vi.mock("@/lib/sessions", () => ({
  openNewSessionWithPrompt: mocks.openNewSessionWithPrompt,
  useSessionStore: () => ({ projects: mocks.projects, sessions: [], harnesses: mocks.harnesses }),
}));

const { AutomationStarterDialog, AutomationStarters } = await import("./AutomationStarters");
const { automationsApi, issues } = await import("@/lib/api");
const { ticketTrigger } = await import("@/lib/automationStarters");

const settings: IssuePipelineSettings = {
  enabled: true, maxResolutions: 3, requirePerson: false, maxRounds: 3, mergeMethod: "merge",
  protected: { migrations: true, deploy: true, security: true, paths: [] }, ignoredChecks: [], fixChecks: { enabled: false, maxRounds: 3, rerunFirst: true },
};
const widgets = (patch: Partial<IssuePipelineSettings> = {}) => [{ path: "/repo", name: "Widgets", issuePipeline: { ...settings, ...patch } }, { path: "/notes", name: "Notes", kind: "folder" }];
const taker = (label = "terminalx"): Automation => ({ id: "a1", name: "Tickets of Widgets", enabled: true, issueTrigger: ticketTrigger("acme/widgets", label, false) } as unknown as Automation);

let ensureLabels: ReturnType<typeof vi.spyOn>;
let preview: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  mocks.projects = widgets();
  mocks.harnesses = [{ id: "claude", name: "Claude Code", available: true }];
  mocks.prefs.lastAgent = "claude";
  mocks.createAutomation.mockReset().mockImplementation(async (input: AutomationInput) => ({ id: "new", ...input }));
  mocks.openNewSessionWithPrompt.mockReset();
  vi.spyOn(issues, "githubRepo").mockResolvedValue("acme/widgets");
  ensureLabels = vi.spyOn(issues, "ensureLabels").mockResolvedValue(undefined);
  preview = vi.spyOn(automationsApi, "issuePreview").mockResolvedValue([]);
  vi.spyOn(automationsApi, "readiness").mockResolvedValue({ ready: true, items: [] });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function open(kind: "tickets" | "upkeep", automations: Automation[] = []) {
  const calls = { onOpenChange: vi.fn(), onSaved: vi.fn(), onAllSettings: vi.fn() };
  render(<AutomationStarterDialog kind={kind} automations={automations} {...calls} />);
  return calls;
}
const turnOn = () => screen.getByRole("button", { name: "Turn on" }) as HTMLButtonElement;
const pick = (label: string, option: string | RegExp) => {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(screen.getByRole("option", { name: option }));
};
const saved = () => mocks.createAutomation.mock.calls[0]![0] as AutomationInput;

it("offers tickets, upkeep and preparing a project, and starts that one as an ordinary session", () => {
  const onChoose = vi.fn();
  render(<AutomationStarters onChoose={onChoose} />);
  fireEvent.click(screen.getByRole("button", { name: "Set up: Work on tickets" }));
  fireEvent.click(screen.getByRole("button", { name: "Set up: Look for upkeep" }));
  expect(onChoose.mock.calls).toEqual([["tickets"], ["upkeep"]]);
  fireEvent.click(screen.getByRole("button", { name: "Start: Prepare a project" }));
  expect(mocks.openNewSessionWithPrompt).toHaveBeenCalledWith(expect.stringContaining("terminalx prove"));
});

it("turns on a ticket automation from the sentence as it stands, and makes its labels first", async () => {
  const calls = open("tickets");
  await waitFor(() => expect(turnOn().disabled).toBe(false));
  fireEvent.click(turnOn());
  await waitFor(() => expect(calls.onSaved).toHaveBeenCalled());
  expect(ensureLabels).toHaveBeenCalledWith("/repo", "acme/widgets", ["terminalx", "terminalx-done", "terminalx-failed"]);
  expect(ensureLabels.mock.invocationCallOrder[0]).toBeLessThan(mocks.createAutomation.mock.invocationCallOrder[0]!);
  expect(saved()).toMatchObject({ name: "Tickets of Widgets", enabled: true, projectPath: "/repo", harness: "claude", model: "sonnet", mode: "auto", pipeline: { autoMerge: true, resolveConflicts: true } });
  expect(saved().issueTrigger).toMatchObject({ repo: "acme/widgets", query: "label:terminalx state:open", runOnExisting: false });
});

it("changes the label and who merges, and starts on what is there only when asked", async () => {
  preview.mockResolvedValue([{ id: "1" }, { id: "2" }]);
  const calls = open("tickets");
  fireEvent.change(screen.getByRole("textbox", { name: "Label" }), { target: { value: "needs work" } });
  pick("Who merges", "I merge it");
  fireEvent.click(await screen.findByText("Also start on the 2 issues that have the label now"));
  fireEvent.click(turnOn());
  await waitFor(() => expect(calls.onSaved).toHaveBeenCalled());
  expect(saved().issueTrigger).toMatchObject({ query: 'label:"needs work" state:open', runOnExisting: true });
  expect(saved().pipeline).toMatchObject({ autoMerge: false });
});

it("never merges by itself in a project that is in Trial or keeps the merge for a person", async () => {
  mocks.projects = widgets({ trial: true, autoMerge: false });
  const first = open("tickets");
  await waitFor(() => expect(turnOn().disabled).toBe(false));
  expect(screen.getByText(/This project is in Trial, so nothing is merged by itself yet/)).toBeTruthy();
  fireEvent.click(screen.getByRole("combobox", { name: "Who merges" }));
  expect(screen.getByRole("option", { name: "it is merged by itself" }).getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(screen.getByRole("option", { name: /see what Autopilot would do/ }));
  fireEvent.click(turnOn());
  await waitFor(() => expect(first.onSaved).toHaveBeenCalled());
  expect(saved().pipeline).toEqual({ autoMerge: false, resolveConflicts: true, trial: true });
  cleanup();

  mocks.projects = widgets({ requirePerson: true });
  open("tickets");
  await waitFor(() => expect(turnOn().disabled).toBe(false));
  expect(screen.getByText(/In this project a person does the merge/)).toBeTruthy();
});

it("does not start a second one on the same label, nor one that could not go on", async () => {
  open("tickets", [taker()]);
  await screen.findByText("“Tickets of Widgets” starts on this label already.");
  expect(turnOn().disabled).toBe(true);
  fireEvent.change(screen.getByRole("textbox", { name: "Label" }), { target: { value: "" } });
  expect(screen.getByText("Name the label.")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Label" }), { target: { value: "other" } });
  await waitFor(() => expect(turnOn().disabled).toBe(false));
  cleanup();

  mocks.projects = widgets({ enabled: false });
  open("tickets");
  await screen.findByText("Autopilot is off for this project, so nothing would follow the agent's work.");
  expect(turnOn().disabled).toBe(true);
  cleanup();

  mocks.projects = widgets();
  vi.mocked(issues.githubRepo).mockResolvedValue(null);
  open("tickets");
  await screen.findByText(/This project has no GitHub repository/);
  expect(turnOn().disabled).toBe(true);
});

it("saves it switched off where something is missing, and says when GitHub refuses the labels", async () => {
  vi.mocked(automationsApi.readiness).mockResolvedValue({ ready: false, items: [{ id: "github", standing: "missing", text: "gh is not signed in." }] });
  const calls = open("tickets");
  const off = await screen.findByRole("button", { name: "Save switched off" });
  ensureLabels.mockRejectedValueOnce(new Error("HTTP 403"));
  await waitFor(() => expect((off as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(off);
  await screen.findByText(/403/);
  expect(mocks.createAutomation).not.toHaveBeenCalled();
  fireEvent.click(off);
  await waitFor(() => expect(calls.onSaved).toHaveBeenCalled());
  expect(saved().enabled).toBe(false);
});

it("waits for the check when Turn on is pressed at once, and then offers to save it switched off", async () => {
  let answer!: (value: { ready: boolean; items: { id: string; standing: "missing"; text: string }[] }) => void;
  vi.mocked(automationsApi.readiness).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  open("tickets");
  await waitFor(() => expect(turnOn().disabled).toBe(false));
  fireEvent.click(turnOn());
  await waitFor(() => expect(automationsApi.readiness).toHaveBeenCalled());
  answer({ ready: false, items: [{ id: "agent", standing: "missing", text: "Claude Code is not signed in." }] });
  await screen.findByRole("button", { name: "Save switched off" });
  expect(await screen.findByText("Claude Code is not signed in.")).toBeTruthy();
  expect(ensureLabels).not.toHaveBeenCalled();
  expect(mocks.createAutomation).not.toHaveBeenCalled();
});

it("hands upkeep tickets on only when a person says so, and only to an automation that is there", async () => {
  open("upkeep");
  await screen.findByText(/^You read the tickets and decide/);
  cleanup();

  const calls = open("upkeep", [taker()]);
  pick("Day", "Thursday");
  pick("Tickets open at once", "1 ticket");
  await waitFor(() => expect(turnOn().disabled).toBe(false));
  fireEvent.click(await screen.findByText(/Have them worked on at once/));
  fireEvent.click(turnOn());
  await waitFor(() => expect(calls.onSaved).toHaveBeenCalled());
  expect(saved()).toMatchObject({ schedule: { preset: "weekly", weekdays: ["TH"] }, tickets: { repo: "acme/widgets", labels: ["upkeep", "terminalx"], maxOpen: 1 }, issueTrigger: null });
  expect(ensureLabels).toHaveBeenCalledWith("/repo", "acme/widgets", ["upkeep", "terminalx"]);
});

it("says who takes upkeep tickets anyway, and asks for no yes then", async () => {
  const asks = (query: string, more = {}) => ({ ...taker(), ...more, issueTrigger: { ...taker().issueTrigger!, query } }) as Automation;
  // Every open issue, the upkeep label itself, and one of several.
  for (const query of ["state:open", "label:upkeep state:open", 'is:open label:"needs work",Upkeep']) {
    open("upkeep", [asks(query, { pipeline: { autoMerge: true, resolveConflicts: true } })]);
    const note = await screen.findByText(/“Tickets of Widgets” starts on these tickets by itself/);
    expect(note.textContent).toContain("merged without anybody having asked for it");
    expect(screen.queryByText(/^You read the tickets/)).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /worked on at once/ })).toBeNull();
    fireEvent.click(turnOn());
    await waitFor(() => expect(mocks.createAutomation).toHaveBeenCalled());
    expect(saved().tickets?.labels).toEqual(["upkeep"]);
    mocks.createAutomation.mockClear();
    cleanup();
  }
  // Not one that is off, leaves them out, or asks for a label they do not get as well.
  for (const other of [asks("state:open", { enabled: false }), asks("state:open -label:upkeep"), asks("label:upkeep label:small")]) {
    open("upkeep", [other]);
    await screen.findByText(/^You read the tickets and decide/);
    cleanup();
  }
});

it("starts only an agent that can be held to its own tools, since both work on what others wrote", async () => {
  const openCode = { id: "opencode", name: "OpenCode", available: true };
  mocks.prefs.lastAgent = "opencode";
  mocks.harnesses = [openCode, ...mocks.harnesses];
  for (const kind of ["tickets", "upkeep"] as const) {
    mocks.createAutomation.mockClear();
    open(kind);
    await waitFor(() => expect(turnOn().disabled).toBe(false));
    fireEvent.click(turnOn());
    await waitFor(() => expect(mocks.createAutomation).toHaveBeenCalled());
    expect(saved().harness).toBe("claude");
    cleanup();
  }
  mocks.harnesses = [openCode];
  open("upkeep");
  expect(await screen.findByText("This needs Claude Code, Codex, Gemini or Antigravity, and none of them is installed there.")).toBeTruthy();
  expect(turnOn().disabled).toBe(true);
});

it("takes what was chosen along to all settings", async () => {
  const calls = open("tickets");
  await waitFor(() => expect(turnOn().disabled).toBe(false));
  fireEvent.change(screen.getByRole("textbox", { name: "Label" }), { target: { value: "bot" } });
  fireEvent.click(screen.getByRole("button", { name: "All settings" }));
  expect(calls.onAllSettings).toHaveBeenCalledWith(expect.objectContaining({ issueTrigger: expect.objectContaining({ repo: "acme/widgets", query: "label:bot state:open" }) }));
  expect(mocks.createAutomation).not.toHaveBeenCalled();
});

it("does not carry a yes for present issues over to another label", async () => {
  preview.mockResolvedValue([{ id: "1" }]);
  const calls = open("tickets");
  fireEvent.click(await screen.findByText("Also start on the issue that has the label now"));
  fireEvent.change(screen.getByRole("textbox", { name: "Label" }), { target: { value: "other" } });
  await screen.findByText("Also start on the issue that has the label now");
  fireEvent.click(turnOn());
  await waitFor(() => expect(calls.onSaved).toHaveBeenCalled());
  expect(saved().issueTrigger).toMatchObject({ query: "label:other state:open", runOnExisting: false });
});

it("leaves room in a label for what is put after it, and names one that is switched off", async () => {
  open("tickets", [{ ...taker(), enabled: false }]);
  await screen.findByText("“Tickets of Widgets” has this label already. It is switched off.");
  fireEvent.change(screen.getByRole("textbox", { name: "Label" }), { target: { value: "x".repeat(44) } });
  expect(screen.getByText("A label here can have 43 characters.")).toBeTruthy();
});

it("hands upkeep on only to one that is sure to take it, and opens all settings switched on", async () => {
  const narrow = { ...taker(), issueTrigger: { ...taker().issueTrigger!, query: "label:terminalx label:small state:open" } } as Automation;
  vi.mocked(automationsApi.readiness).mockResolvedValue({ ready: false, items: [] });
  const calls = open("upkeep", [narrow]);
  await screen.findByText(/^You read the tickets and decide/);
  await screen.findByRole("button", { name: "Save switched off" });
  fireEvent.click(screen.getByRole("button", { name: "All settings" }));
  expect(calls.onAllSettings).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
});
