import { describe, expect, it } from "vitest";
import { labelProblem, PREPARE_PROMPT, searchedLabel, starterMode, ticketLabelOf, ticketLabels, ticketStarter, ticketTrigger, upkeepStarter, type StarterAgent } from "@/lib/automationStarters";

const agent: StarterAgent = { projectPath: "/repo", harness: "claude", model: "opus", effort: null, mode: "auto" };

describe("ready-made automations", () => {
  it("searches for exactly the label a person puts on, and never for one that ends the search early", () => {
    expect(ticketTrigger("acme/widgets", " terminalx ", false).query).toBe("label:terminalx state:open");
    const spaced = ticketTrigger("acme/widgets", "needs work", true);
    expect(spaced.query).toBe('label:"needs work" state:open');
    expect(ticketLabels(spaced)).toEqual(["needs work", "needs work-done", "needs work-failed"]);
    expect(spaced.report.removeLabels).toEqual(["needs work"]);
    for (const label of ["", "  ", 'a" is:closed', "a,b", "x".repeat(51)]) expect(labelProblem(label)).not.toBeNull();
    expect(labelProblem("needs work")).toBeNull();
  });

  it("reads the label back from any search, also one a person wrote", () => {
    expect(searchedLabel("state:open label:raccoon")).toBe("raccoon");
    expect(searchedLabel('is:issue label:"needs work" state:open')).toBe("needs work");
    expect(searchedLabel("state:open no:label")).toBeNull();
    const issueTrigger = ticketTrigger("Acme/Widgets", "terminalx", false);
    expect(ticketLabelOf({ issueTrigger }, "acme/widgets")).toBe("terminalx");
    expect(ticketLabelOf({ issueTrigger }, "acme/other")).toBeNull();
    expect(ticketLabelOf({}, "acme/widgets")).toBeNull();
  });

  it("gives every ticket a worktree of its own and the switches that were chosen", () => {
    const input = ticketStarter(agent, "Widgets", ticketTrigger("acme/widgets", "terminalx", false), { autoMerge: true, resolveConflicts: true });
    expect(input).toMatchObject({ name: "Tickets of Widgets", workspace: "newWorktree", mode: "auto", pipeline: { autoMerge: true, resolveConflicts: true }, issueTrigger: { runOnExisting: false } });
    expect(input.prompt).toContain("{{title}}");
    expect(input.tickets).toBeUndefined();
  });

  it("looks for upkeep once a week, changes no code, and hands tickets on only when told to", () => {
    const input = upkeepStarter(agent, "Widgets", { repo: "acme/widgets", day: "TH", maxOpen: 3, startLabel: null });
    expect(input.schedule).toMatchObject({ preset: "weekly", weekdays: ["TH"] });
    expect(input.tickets).toEqual({ repo: "acme/widgets", labels: ["upkeep"], maxOpen: 3 });
    expect(input.pipeline).toEqual({ autoMerge: false, resolveConflicts: false });
    expect(input.issueTrigger).toBeNull();
    expect(upkeepStarter(agent, "Widgets", { repo: "acme/widgets", day: "TH", maxOpen: 1, startLabel: "terminalx" }).tickets?.labels).toEqual(["upkeep", "terminalx"]);
  });

  it("lets Claude Code judge for itself, and asks for the proof to be run by TerminalX", () => {
    expect(starterMode("claude")).toBe("auto");
    expect(starterMode("codex")).toBe("bypassPermissions");
    expect(PREPARE_PROMPT).toContain("terminalx prove --check");
  });
});
