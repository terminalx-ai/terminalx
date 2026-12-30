import "@testing-library/dom";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openPickerSection } from "@/test/agentPicker";
import type { IssuePipelineSettings } from "@/types/issuePipeline";
import type { Project, ProjectPatch } from "@/types/session";
import type { CloudProject } from "@/types/target";

const { updateProject, leaveProjectTrial } = vi.hoisted(() => ({ updateProject: vi.fn(), leaveProjectTrial: vi.fn() }));
const MODE = "When a run is ready to merge";
const SESSIONS = "Which new sessions start with it";

// What the agents' CLIs list: the reviewer may be put on any of them.
const MODELS = [
  { id: "opus", label: "Opus 5.5", harness: "claude", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
  { id: "sonnet", label: "Sonnet 5.5", harness: "claude", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { id: "haiku", label: "Haiku 5.5", harness: "claude", efforts: [], defaultEffort: null },
  { id: "gpt-6.1-terra", label: "GPT-6.1-Terra", harness: "codex", efforts: ["low", "medium", "high"], defaultEffort: "low" },
];
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string) => (command === "list_models" ? MODELS : undefined)) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/notify", () => ({ notePipelineState: vi.fn() }));
vi.mock("@/lib/sessions", () => ({ updateProject, leaveProjectTrial }));
const automations = vi.hoisted(() => ({ list: [] as unknown[], update: vi.fn() }));
vi.mock("@/lib/automations", () => ({ useAutomationStore: () => ({ automations: automations.list }), updateAutomation: automations.update }));

const { CloudIssuePipelineSettingsDialog, IssuePipelineSettingsDialog } = await import("./IssuePipelineSettingsDialog");
const { getPrefs, setPrefs } = await import("@/lib/prefs");
const { noteExperimentalSettings } = await import("@/lib/experimentalSettings");

// As the app fills in a project that set nothing: no choice made for the launch switches.
const defaults: IssuePipelineSettings = {
  enabled: true, maxResolutions: 3, requirePerson: false, maxRounds: 3, mergeMethod: "merge",
  protected: { migrations: true, deploy: true, security: true, paths: [] }, ignoredChecks: [],
};
/** Which choice a launch switch's default shows. */
const shown = (name: string) => within(screen.getByRole("radiogroup", { name })).getAllByRole("radio").find((radio) => radio.getAttribute("aria-checked") === "true")?.textContent;
const project = (issuePipeline?: IssuePipelineSettings): Project => ({ path: "/repo", name: "Widgets", issuePipeline });
/** What was last sent to be saved. */
const saved = () => (updateProject.mock.calls.at(-1) as [string, ProjectPatch])[1].issuePipeline;

beforeEach(() => {
  updateProject.mockReset();
  updateProject.mockImplementation(async (path: string, patch: ProjectPatch) => ({ ...project(), path, ...patch }));
});

afterEach(cleanup);

describe("a project's issue pipeline settings", () => {
  it("describes deletion-only approval without a routine-write switch", () => {
    render(<IssuePipelineSettingsDialog project={project()} open onOpenChange={() => {}} />);
    expect(screen.queryByRole("switch", { name: "Agents comment and change status without asking" })).toBeNull();
    expect(screen.getByText(/Only deleting an issue requires explicit human approval/)).toBeTruthy();
    expect(updateProject).not.toHaveBeenCalled();
  });

  it("shows the defaults for a project that set nothing, and saves a change at once", async () => {
    render(<IssuePipelineSettingsDialog project={project()} open onOpenChange={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Autopilot · Widgets" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Open a pull request and review it" }).getAttribute("aria-checked")).toBe("true");
    expect(shown(MODE)).toBe("Auto");
    expect(shown(SESSIONS)).toBe("My sessions");
    expect(shown("Resolve conflicts automatically")).toBe("My sessions");
    expect(within(screen.getByRole("radiogroup", { name: "Review rounds" })).getByRole("radio", { name: "3" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: "Merge commit" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByRole("radio", { name: "Squash" }));
    await waitFor(() => expect(updateProject).toHaveBeenCalledWith("/repo", { issuePipeline: { ...defaults, mergeMethod: "squash" } }));
  });

  it("builds a second change on the first while the first is still being saved", async () => {
    let finish: (value: Project) => void = () => {};
    updateProject.mockImplementationOnce(() => new Promise<Project>((resolve) => (finish = resolve)));
    render(<IssuePipelineSettingsDialog project={project()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("switch", { name: "A person does the merge" }));
    // Shown as chosen before the app has answered.
    expect(screen.getByRole("switch", { name: "A person does the merge" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Review rounds" })).getByRole("radio", { name: "5" }));
    expect(updateProject).toHaveBeenCalledTimes(2);
    // The second save carries the first change too: it does not put the switch back.
    expect(saved()).toEqual({ ...defaults, requirePerson: true, maxRounds: 5 });
    finish({ ...project({ ...defaults, requirePerson: true }) });
    await waitFor(() => expect(within(screen.getByRole("radiogroup", { name: "Review rounds" })).getByRole("radio", { name: "5" }).getAttribute("aria-checked")).toBe("true"));
  });

  it("puts the reviewer on the project's own model and effort, and back on the author's", async () => {
    const view = render(<IssuePipelineSettingsDialog project={project()} open onOpenChange={() => {}} />);
    // Part of the orchestrator work: not shown until its switch in Settings → Experimental is on.
    expect(screen.queryByTestId("reviewer-model")).toBeNull();
    act(() => noteExperimentalSettings({ nativeCodex: false, orchestratorRuns: true }));
    // One field opens the shared picker (P8, automation): it reads as the agent, the model and the effort.
    const field = () => screen.getByTestId("reviewer-model") as HTMLButtonElement;
    const shown = () => field().getAttribute("aria-label");
    // Left alone: the reviewer copies the author, and nothing is stored.
    expect(shown()).toBe("Reviewer model: Claude Code, The author's model, The author's effort");
    const models = await openPickerSection("Model", "reviewer-model");
    await waitFor(() => expect(within(models).getAllByRole("menuitemradio").map((option) => option.textContent)).toEqual(["The author's model", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]));
    fireEvent.click(within(models).getByRole("menuitemradio", { name: "Sonnet 5.5" }));
    expect(saved()).toEqual({ ...defaults, reviewerModel: "sonnet", reviewerEffort: null });
    view.rerender(<IssuePipelineSettingsDialog project={project({ ...defaults, reviewerModel: "sonnet" })} open onOpenChange={() => {}} />);
    await waitFor(() => expect(shown()).toBe("Reviewer model: Claude Code, Sonnet 5.5, Default effort"));
    // The efforts are the chosen model's own; none named is its default.
    const efforts = await openPickerSection("Effort", "reviewer-model");
    expect(within(efforts).getAllByRole("menuitemradio").map((option) => option.textContent)).toEqual(["Default effort", "Low", "Medium", "High"]);
    fireEvent.click(within(efforts).getByRole("menuitemradio", { name: "High" }));
    expect(saved()).toEqual({ ...defaults, reviewerModel: "sonnet", reviewerEffort: "high" });
    view.rerender(<IssuePipelineSettingsDialog project={project({ ...defaults, reviewerModel: "sonnet", reviewerEffort: "high" })} open onOpenChange={() => {}} />);
    await waitFor(() => expect(shown()).toBe("Reviewer model: Claude Code, Sonnet 5.5, High"));
    // A model without that effort drops it rather than sending it an effort it does not have.
    fireEvent.click(within(await openPickerSection("Model", "reviewer-model")).getByRole("menuitemradio", { name: "Haiku 5.5" }));
    expect(saved()).toEqual({ ...defaults, reviewerModel: "haiku", reviewerEffort: null });
    // Back to the author's.
    fireEvent.click(within(await openPickerSection("Model", "reviewer-model")).getByRole("menuitemradio", { name: "The author's model" }));
    expect(saved()).toMatchObject({ reviewerModel: null });
    // With the pipeline off there is no reviewer to choose for.
    view.unmount();
    render(<IssuePipelineSettingsDialog project={project({ ...defaults, enabled: false })} open onOpenChange={() => {}} />);
    expect(field().disabled).toBe(true);
  });

  it("puts the reviewer on another agent's model from the shared picker, and offers no Fast (P8)", async () => {
    const view = render(<IssuePipelineSettingsDialog project={project({ ...defaults, reviewerModel: "opus", reviewerEffort: "max" })} open onOpenChange={() => {}} />);
    act(() => noteExperimentalSettings({ nativeCodex: false, orchestratorRuns: true }));
    await waitFor(() => expect(screen.getByTestId("reviewer-model").getAttribute("aria-label")).toBe("Reviewer model: Claude Code, Opus 5.5, Max"));
    fireEvent.click(within(await openPickerSection("Agent", "reviewer-model")).getByTestId("reviewer-model-agent-codex"));
    // Another agent starts on the author's model and effort until one of its own is picked.
    expect(saved()).toEqual({ ...defaults, reviewerModel: null, reviewerEffort: null });
    view.rerender(<IssuePipelineSettingsDialog project={project({ ...defaults })} open onOpenChange={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("reviewer-model").getAttribute("aria-label")).toBe("Reviewer model: Codex, The author's model, The author's effort"));
    const models = await openPickerSection("Model", "reviewer-model");
    expect(within(models).getAllByRole("menuitemradio").map((option) => option.textContent)).toEqual(["The author's model", "GPT-6.1-Terra"]);
    // The pipeline stores no Fast for its reviewer, so the picker offers none.
    expect(screen.queryByText("Fast")).toBeNull();
    fireEvent.click(within(models).getByRole("menuitemradio", { name: "GPT-6.1-Terra" }));
    expect(saved()).toEqual({ ...defaults, reviewerModel: "gpt-6.1-terra", reviewerEffort: null });
  });

  it.each([["left to its default", undefined], ["turned on", true]])("holds the default off, and says nothing can merge, where a person does the merge, with the switch %s", (_, autoMerge) => {
    render(<IssuePipelineSettingsDialog project={project({ ...defaults, autoMerge, requirePerson: true })} open onOpenChange={() => {}} />);
    expect(screen.getByRole("radiogroup", { name: MODE }).getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText(/so every run stops at Ready to merge/)).toBeTruthy();
    expect(screen.getByRole("switch", { name: "A person does the merge" }).getAttribute("aria-checked")).toBe("true");
  });

  // #700: left alone, issue sessions start with both on; a project can keep them off, or on for every session.
  it.each([
    ["Off", false],
    ["All sessions", true],
  ] as const)("stores %s as the project's own choice, and My sessions as none", async (label, choice) => {
    // As in the app: a save comes back as the project the dialog is then shown for.
    let show: (next: Project) => void = () => {};
    function Shown() {
      const [current, setCurrent] = useState(project());
      show = setCurrent;
      return <IssuePipelineSettingsDialog project={current} open onOpenChange={() => {}} />;
    }
    updateProject.mockImplementation(async (path: string, patch: ProjectPatch) => {
      const next = { ...project(), path, ...patch };
      act(() => show(next));
      return next;
    });
    render(<Shown />);
    const choose = async (name: string, option: string) => {
      fireEvent.click(within(screen.getByRole("radiogroup", { name })).getByRole("radio", { name: option }));
      await waitFor(() => expect(shown(name)).toBe(option));
    };
    await choose(SESSIONS, label);
    await choose("Resolve conflicts automatically", label);
    expect(saved()).toEqual({ ...defaults, autoMerge: choice, resolveConflicts: choice });
    // No session starting with it is the same as Off: the way back is the mode.
    if (label === "Off") {
      expect(shown(MODE)).toBe("Off");
      expect(screen.getByRole("radiogroup", { name: SESSIONS }).getAttribute("aria-disabled")).toBe("true");
      await choose(MODE, "Auto");
    } else await choose(SESSIONS, "My sessions");
    expect(saved()?.autoMerge).toBeUndefined();
    expect(saved()?.resolveConflicts).toBe(choice);
  });

  it("greys out the pipeline's settings but its own switch when the pipeline is off", () => {
    render(<IssuePipelineSettingsDialog project={project({ ...defaults, enabled: false })} open onOpenChange={() => {}} />);
    const switches = screen.getAllByRole("switch");
    expect(switches[0].hasAttribute("disabled")).toBe(false);
    expect(switches.slice(1).every((toggle) => toggle.hasAttribute("disabled"))).toBe(true);
    expect(screen.getByRole("textbox", { name: "Protected paths" }).hasAttribute("disabled")).toBe(true);
  });

  it("saves the two lists when a box is left, one entry per line", async () => {
    // As in the app: a save comes back as the project the dialog is then shown for.
    let show: (next: Project) => void = () => {};
    function Shown() {
      const [current, setCurrent] = useState(project());
      show = setCurrent;
      return <IssuePipelineSettingsDialog project={current} open onOpenChange={() => {}} />;
    }
    updateProject.mockImplementation(async (path: string, patch: ProjectPatch) => {
      const next = { ...project(), path, ...patch };
      act(() => show(next));
      return next;
    });
    render(<Shown />);
    const paths = screen.getByRole("textbox", { name: "Protected paths" });
    fireEvent.change(paths, { target: { value: "saas/src/billing/\n\n  *.plist  \n" } });
    fireEvent.blur(paths);
    await waitFor(() => expect(saved()?.protected.paths).toEqual(["saas/src/billing/", "*.plist"]));
    const ignored = screen.getByRole("textbox", { name: "Checks that never hold a merge" });
    fireEvent.change(ignored, { target: { value: "windows-latest, flaky-e2e\nnightly" } });
    fireEvent.blur(ignored);
    await waitFor(() => expect(saved()?.ignoredChecks).toEqual(["windows-latest", "flaky-e2e", "nightly"]));
    expect(saved()?.protected.paths).toEqual(["saas/src/billing/", "*.plist"]);
    // Leaving a box without changing it saves nothing.
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Checks that never hold a merge" })).toBeTruthy());
    const calls = updateProject.mock.calls.length;
    fireEvent.blur(ignored);
    fireEvent.blur(paths);
    expect(updateProject).toHaveBeenCalledTimes(calls);
  });

  it("does not drop what was typed when the dialog is closed from inside a box", async () => {
    const onOpenChange = vi.fn();
    render(<IssuePipelineSettingsDialog project={project()} open onOpenChange={onOpenChange} />);
    const paths = screen.getByRole("textbox", { name: "Protected paths" });
    fireEvent.change(paths, { target: { value: "db/" } });
    // Escape, with the cursor still in the box: no blur comes first.
    fireEvent.keyDown(paths, { key: "Escape" });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(updateProject).toHaveBeenCalledWith("/repo", { issuePipeline: { ...defaults, protected: { ...defaults.protected, paths: ["db/"] } } });
  });

  it("says when a change could not be saved, and shows what the project still holds", async () => {
    updateProject.mockRejectedValueOnce("projects.json is read-only");
    render(<IssuePipelineSettingsDialog project={project()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("switch", { name: "A person does the merge" }));
    expect(await screen.findByText("projects.json is read-only")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "A person does the merge" }).getAttribute("aria-checked")).toBe("false");
  });

  it("keeps the dialog open and shows the error when saving lists fails on close (U-53)", async () => {
    updateProject.mockRejectedValueOnce("disk full");
    const onOpenChange = vi.fn();
    render(<IssuePipelineSettingsDialog project={project()} open onOpenChange={onOpenChange} />);
    const paths = screen.getByRole("textbox", { name: "Protected paths" });
    fireEvent.change(paths, { target: { value: "db/" } });
    fireEvent.keyDown(paths, { key: "Escape" });
    expect(await screen.findByText("disk full")).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("disables conflict limit and local checks when pipeline is off, and enables local checks live while typing (U-53)", () => {
    const { rerender } = render(<IssuePipelineSettingsDialog project={project({ ...defaults, enabled: false })} open onOpenChange={() => {}} />);
    const limitGroup = screen.getByRole("radiogroup", { name: "Conflict resolution limit" });
    expect(within(limitGroup).getAllByRole("radio").every((radio) => (radio as HTMLButtonElement).disabled)).toBe(true);
    expect((screen.getByRole("textbox", { name: "Local check command" }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("switch", { name: "Use local checks instead of optional hosted checks" }) as HTMLButtonElement).disabled).toBe(true);

    rerender(<IssuePipelineSettingsDialog project={project({ ...defaults, enabled: true, localCheckCommand: null })} open onOpenChange={() => {}} />);
    const localToggle = screen.getByRole("switch", { name: "Use local checks instead of optional hosted checks" }) as HTMLButtonElement;
    expect(localToggle.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Local check command" }), { target: { value: "pnpm test" } });
    expect(localToggle.disabled).toBe(false);
  });
});

it("offers what becomes of small findings where the engine can do it, and says what each choice does", async () => {
  const { rerender } = render(<IssuePipelineSettingsDialog project={project({ ...defaults })} open onOpenChange={() => {}} />);
  expect(screen.queryByRole("radiogroup", { name: "Small findings" }) ?? screen.queryByLabelText("Small findings")).toBeNull();
  rerender(<IssuePipelineSettingsDialog project={project({ ...defaults, smallFindings: "mend" })} open onOpenChange={() => {}} />);
  expect(screen.getByText(/The author fixes them once before the merge/)).toBeTruthy();
  fireEvent.click(within(screen.getByLabelText("Small findings")).getByText("Open a ticket"));
  await waitFor(() => expect(saved()?.smallFindings).toBe("ticket"));
  rerender(<IssuePipelineSettingsDialog project={project({ ...defaults, smallFindings: "leave" })} open onOpenChange={() => {}} />);
  expect(screen.getByText(/They stay in the review on the pull request/)).toBeTruthy();
  rerender(<IssuePipelineSettingsDialog project={project({ ...defaults, smallFindings: "mend", maxRounds: 2 })} open onOpenChange={() => {}} />);
  expect(screen.getByText(/It needs 3 review rounds/)).toBeTruthy();
});

it("fixes failed checks only once the project says so, and keeps the rest of that choice with each change", async () => {
  const { rerender } = render(<IssuePipelineSettingsDialog project={project({ ...defaults, fixChecks: { enabled: false, maxRounds: 3, rerunFirst: true } })} open onOpenChange={() => {}} />);
  const fix = () => screen.getByRole("switch", { name: "Fix failed checks" });
  const again = () => screen.getByRole("switch", { name: "Run a failed check again first" }) as HTMLButtonElement;
  expect([fix().getAttribute("aria-checked"), shown("CI fix rounds"), again().getAttribute("aria-checked"), again().disabled]).toEqual(["false", "3", "true", true]);
  // Turning it off here is no brake for a run that is already fixing: the run's own switch is.
  expect(screen.getByText(/For new sessions: one already running keeps its own switch\.$/)).toBeTruthy();
  fireEvent.click(fix());
  await waitFor(() => expect(saved()?.fixChecks).toEqual({ enabled: true, maxRounds: 3, rerunFirst: true }));
  rerender(<IssuePipelineSettingsDialog project={project({ ...defaults, fixChecks: { enabled: true, maxRounds: 5, rerunFirst: false } })} open onOpenChange={() => {}} />);
  expect([shown("CI fix rounds"), again().getAttribute("aria-checked")]).toEqual(["5", "false"]);
  fireEvent.click(within(screen.getByRole("radiogroup", { name: "CI fix rounds" })).getByRole("radio", { name: "2" }));
  await waitFor(() => expect(saved()?.fixChecks).toEqual({ enabled: true, maxRounds: 2, rerunFirst: false }));
});

it.each([["chose nothing", undefined], ["was sent without that setting", defaults]])("offers no fixing of failed checks for a project that %s: this app cannot do it", async (_, stored) => {
  render(<IssuePipelineSettingsDialog project={project(stored)} open onOpenChange={() => {}} />);
  for (const role of ["switch", "radiogroup"]) expect(screen.queryAllByRole(role, { name: /Fix failed checks|CI fix rounds|Run a failed check/ })).toEqual([]);
  fireEvent.click(screen.getByRole("radio", { name: "Squash" }));
  await waitFor(() => expect(saved()).toEqual({ ...defaults, mergeMethod: "squash" }));
});

it("folds the rest under More options, and says there what is not as a new project has it", () => {
  const summary = () => screen.getByTestId("autopilot-more-options").querySelector("summary")!.textContent;
  const view = render(<IssuePipelineSettingsDialog project={project(defaults)} open onOpenChange={() => {}} />);
  expect(screen.getByTestId("autopilot-more-options").hasAttribute("open")).toBe(false);
  expect(summary()).toContain("Merge method, rounds, limits");
  view.rerender(<IssuePipelineSettingsDialog open onOpenChange={() => {}} project={project({ ...defaults, mergeMethod: "squash", maxRounds: 1, maxResolutions: 5, fixChecks: { enabled: true, maxRounds: 2, rerunFirst: false }, ignoredChecks: ["windows"], protected: { ...defaults.protected, paths: ["billing/", "*.plist"] } })} />);
  expect(summary()).toContain("Squash · 1 review round · 2 CI fixes · no re-run first · 5 conflict attempts · 1 ignored check · 2 protected paths");
});

describe("Trial", () => {
  const trial: IssuePipelineSettings = { ...defaults, autoMerge: false, trial: true };
  const option = (group: string, name: string) => within(screen.getByRole("radiogroup", { name: group })).getByRole("radio", { name }) as HTMLButtonElement;
  beforeEach(() => leaveProjectTrial.mockReset());

  it.each([[undefined, "issues"], [true, "all"], [false, "issues"]] as const)("stores automatic merge off with Trial, and keeps which sessions Auto (%s) started on", async (autoMerge, trialSessions) => {
    render(<IssuePipelineSettingsDialog project={project({ ...defaults, autoMerge })} open onOpenChange={() => {}} />);
    fireEvent.click(option(MODE, "Trial"));
    await waitFor(() => expect(saved()).toEqual({ ...defaults, autoMerge: false, trial: true, trialSessions }));
  });

  it("cannot go to Auto, says why, and changes which sessions start without touching automatic merge", async () => {
    render(<IssuePipelineSettingsDialog project={project(trial)} open onOpenChange={() => {}} />);
    expect(shown(MODE)).toBe("Trial");
    expect(option(MODE, "Auto").disabled).toBe(true);
    expect(option(MODE, "Auto").title).toBe("This project is in Trial. Leave Trial first.");
    fireEvent.click(option(MODE, "Auto"));
    expect(updateProject).not.toHaveBeenCalled();
    expect(shown(SESSIONS)).toBe("My sessions");
    fireEvent.click(option(SESSIONS, "All sessions"));
    await waitFor(() => expect(saved()).toEqual({ ...trial, trialSessions: "all" }));
  });

  it.each(["button", "Off"])("is left by its own command, never by a save (%s)", async (way) => {
    leaveProjectTrial.mockResolvedValue(project({ ...defaults, autoMerge: false }));
    render(<IssuePipelineSettingsDialog project={project(trial)} open onOpenChange={() => {}} />);
    fireEvent.click(way === "Off" ? option(MODE, "Off") : screen.getByRole("button", { name: "Leave Trial" }));
    await waitFor(() => expect(leaveProjectTrial).toHaveBeenCalledExactlyOnceWith("/repo"));
    expect(updateProject).not.toHaveBeenCalled();
  });

  it.each(["button", "Off"])("is left by one click that also leaves a text box: saved first, then left (%s)", async (way) => {
    let finish: () => void = () => {};
    updateProject.mockImplementationOnce(() => new Promise<Project>((resolve) => (finish = () => resolve(project(trial)))));
    leaveProjectTrial.mockResolvedValue(project({ ...defaults, autoMerge: false }));
    render(<IssuePipelineSettingsDialog project={project(trial)} open onOpenChange={() => {}} />);
    const paths = screen.getByRole("textbox", { name: "Protected paths" });
    fireEvent.change(paths, { target: { value: "billing/" } });
    fireEvent.blur(paths);
    expect(saved()?.protected.paths).toEqual(["billing/"]);
    const target = way === "Off" ? option(MODE, "Off") : (screen.getByRole("button", { name: "Leave Trial" }) as HTMLButtonElement);
    expect(target.disabled).toBe(false);
    fireEvent.click(target);
    expect(target.disabled).toBe(true);
    await act(async () => {});
    expect(leaveProjectTrial).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(leaveProjectTrial).toHaveBeenCalledExactlyOnceWith("/repo");
    expect(updateProject).toHaveBeenCalledTimes(1);
  });

  it.each([[undefined, undefined], ["all", true]] as const)("goes to Auto in one step: left by its own command first, then saved, with the sessions Trial kept (%s)", async (trialSessions, autoMerge) => {
    const left = { ...defaults, autoMerge: false, trialSessions };
    leaveProjectTrial.mockResolvedValue(project(left));
    render(<IssuePipelineSettingsDialog project={project({ ...trial, trialSessions })} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to Auto" }));
    await waitFor(() => expect(saved()).toEqual({ ...left, autoMerge }));
    expect(saved()?.trial).toBeUndefined();
    expect(leaveProjectTrial).toHaveBeenCalledExactlyOnceWith("/repo");
    expect(updateProject).toHaveBeenCalledTimes(1);
    expect(leaveProjectTrial.mock.invocationCallOrder[0]).toBeLessThan(updateProject.mock.invocationCallOrder[0]);
  });

  it("does not turn Auto on when Trial could not be left, nor where a person does the merge", async () => {
    leaveProjectTrial.mockRejectedValueOnce("projects.json is read-only");
    const view = render(<IssuePipelineSettingsDialog project={project(trial)} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to Auto" }));
    expect(await screen.findByText("projects.json is read-only")).toBeTruthy();
    expect(updateProject).not.toHaveBeenCalled();
    view.rerender(<IssuePipelineSettingsDialog project={project({ ...trial, requirePerson: true })} open onOpenChange={() => {}} />);
    expect((screen.getByRole("button", { name: "Switch to Auto" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("is not left when the change before it could not be saved, and says when leaving failed", async () => {
    updateProject.mockRejectedValueOnce("projects.json is locked");
    render(<IssuePipelineSettingsDialog project={project(trial)} open onOpenChange={() => {}} />);
    const leave = screen.getByRole("button", { name: "Leave Trial" }) as HTMLButtonElement;
    fireEvent.click(screen.getByRole("radio", { name: "Squash" }));
    fireEvent.click(leave);
    expect(await screen.findByText("projects.json is locked")).toBeTruthy();
    await waitFor(() => expect(leave.disabled).toBe(false));
    expect(leaveProjectTrial).not.toHaveBeenCalled();
    leaveProjectTrial.mockRejectedValueOnce("projects.json is read-only");
    fireEvent.click(leave);
    expect(await screen.findByText("projects.json is read-only")).toBeTruthy();
    expect(screen.queryByText("projects.json is locked")).toBeNull();
    expect(shown(MODE)).toBe("Trial");
    expect(leaveProjectTrial).toHaveBeenCalledTimes(1);
  });
});

describe("a cloud project's issue pipeline settings", () => {
  const cloud: CloudProject = { key: "cloud:org-1:github.com/acme/api", orgId: "org-1", identity: "github.com/acme/api", fullName: "acme/api", selected: true, pinned: false, blank: false, workspaces: [] };
  beforeEach(() => setPrefs({ cloudIssuePipelines: {} }));

  it("starts issue sessions resolving conflicts until the project turns it off, and keeps that choice", async () => {
    render(<CloudIssuePipelineSettingsDialog project={cloud} open onOpenChange={() => {}} />);
    expect(shown("Resolve conflicts automatically")).toBe("My sessions");
    // A cloud workspace never merges by itself: there is nothing to choose for that.
    expect(screen.queryByRole("radiogroup", { name: MODE })).toBeNull();
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Resolve conflicts automatically" })).getByRole("radio", { name: "Off" }));
    await waitFor(() => expect(shown("Resolve conflicts automatically")).toBe("Off"));
    expect(getPrefs().cloudIssuePipelines[cloud.key].resolveConflicts).toBe(false);
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Resolve conflicts automatically" })).getByRole("radio", { name: "My sessions" }));
    await waitFor(() => expect(shown("Resolve conflicts automatically")).toBe("My sessions"));
    expect(getPrefs().cloudIssuePipelines[cloud.key].resolveConflicts).toBeUndefined();
  });
});

it("says that a change brings its own local checks", () => {
  render(<IssuePipelineSettingsDialog project={project()} open onOpenChange={() => {}} />);
  expect(screen.getByText(/They run as they are in the change itself\./)).toBeTruthy();
});

describe("automations saved while the project was in Trial", () => {
  const saved = (name: string, change: Record<string, unknown> = {}) => ({ id: name, name, projectPath: "/repo", prompt: "Work.", pipeline: { autoMerge: false, resolveConflicts: false, trial: true }, ...change });
  afterEach(() => { automations.list = []; });

  it("are named once it has left, and switched over by a click alone", async () => {
    automations.list = [saved("Tickets"), saved("Nightly"), saved("Elsewhere", { projectPath: "/other" }), saved("A duty", { bot: { botId: "b" } }), saved("Merges", { pipeline: { autoMerge: true, resolveConflicts: true } })];
    automations.update.mockReset().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("It was changed meanwhile."));
    const { rerender } = render(<IssuePipelineSettingsDialog project={project({ ...defaults, trial: true, autoMerge: false })} open onOpenChange={() => {}} />);
    expect(screen.queryByTestId("automations-in-trial")).toBeNull();
    rerender(<IssuePipelineSettingsDialog project={project({ ...defaults, requirePerson: true })} open onOpenChange={() => {}} />);
    expect(screen.queryByTestId("automations-in-trial")).toBeNull();
    rerender(<IssuePipelineSettingsDialog project={project(defaults)} open onOpenChange={() => {}} />);
    const note = screen.getByTestId("automations-in-trial");
    expect(note.textContent).toContain("2 automations still start their runs in Trial");
    expect(note.textContent).toContain("Tickets, Nightly.");
    expect(automations.update).not.toHaveBeenCalled();
    fireEvent.click(within(note).getByRole("button", { name: "Switch them to Auto" }));
    await waitFor(() => expect(within(note).getByRole("alert").textContent).toContain("changed meanwhile"));
    expect(automations.update.mock.calls.map(([id, input]) => [id, input.pipeline])).toEqual([["Tickets", { autoMerge: true, resolveConflicts: false, trial: false }], ["Nightly", { autoMerge: true, resolveConflicts: false, trial: false }]]);
  });
});

describe("intake triage settings", () => {
  it("toggles reproduceBugsFirst, approveFeaturePlans, and answerQuestionsWithoutBranch", async () => {
    updateProject.mockClear();
    render(<IssuePipelineSettingsDialog project={project(defaults)} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("switch", { name: "Reproduce bugs first" }));
    await waitFor(() => expect(updateProject).toHaveBeenLastCalledWith("/repo", { issuePipeline: expect.objectContaining({ reproduceBugsFirst: true }) }));
    fireEvent.click(screen.getByRole("switch", { name: "Approve feature plans" }));
    await waitFor(() => expect(updateProject).toHaveBeenLastCalledWith("/repo", { issuePipeline: expect.objectContaining({ approveFeaturePlans: true }) }));
    fireEvent.click(screen.getByRole("switch", { name: "Answer questions without a branch" }));
    await waitFor(() => expect(updateProject).toHaveBeenLastCalledWith("/repo", { issuePipeline: expect.objectContaining({ answerQuestionsWithoutBranch: true }) }));
  });
});
