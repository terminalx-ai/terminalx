import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/api", () => ({ api: {} }));
import type { CloudAutomationCreateInput, CloudSelectedRepository } from "@/lib/api";
import {
  automationCostLines,
  automationEstimateInput,
  automationFormErrors,
  automationFormFromConfiguration,
  automationInput,
  blankAutomationForm,
  heldByTickets,
  modeNote,
  pausedText,
  runEndText,
  scheduleFailureMessage,
  ticketFailureMessage,
  withTrigger,
  type AutomationForm,
} from "./cloudSchedules";
import {
  DEFAULT_AUTOPILOT,
  DEFAULT_TICKET_LIMITS,
  capMicros,
  capText,
  patchAutopilot,
  ticketCostLines,
  ticketReachLines,
  ticketSettingsErrors,
  alwaysAPerson,
  branchProtectionNote,
  knowsChangedTests,
  autopilotShown,
  capBelowHour,
  providerHold,
  providerUnknown,
  ticketCleanupLines,
  verifiedMergeConfirm,
  verifiedRules,
  withLabel,
  withSaved,
} from "./cloudTicketRuns";

const repositories: CloudSelectedRepository[] = [
  { id: "row-1", fullName: "acme/app", cloneUrl: "https://github.com/acme/app.git", defaultBranch: "main", private: true, state: "accessible", reason: null },
  { id: "row-2", fullName: "acme/docs", cloneUrl: "https://github.com/acme/docs.git", defaultBranch: "main", private: true, state: "accessible", reason: null },
];
const label = { field: "label" as const, operator: "is" as const, value: "agent-ready" };

/** A new ticket automation, as somebody would fill it. */
const ticketForm = (fields: Partial<AutomationForm> = {}): AutomationForm => {
  const form = withTrigger({ ...blankAutomationForm(), name: "Tickets", prompt: "Fix the ticket." }, "ticket");
  return { ...form, githubTrigger: { ...form.githubTrigger, repositoryId: "row-1", filters: [label] }, ...fields };
};

/** A saved one, with keys and values this build does not know. */
const saved = (fields: Partial<CloudAutomationCreateInput> = {}): CloudAutomationCreateInput => ({
  workspaceId: "ws-1", name: "Tickets", agent: "claude", mode: "acceptEdits", prompt: "Fix the ticket.",
  githubTrigger: { repositoryId: "row-1", event: "issueReady", filters: [label], allowForkPullRequests: false },
  workspaceMode: "fresh", archiveOnPrMerge: false, missedRunPolicy: "skip", completionPolicy: "suspend", maxRunMinutes: 60,
  autopilot: { merge: "queue", mergeMethod: "fast-forward", maxReviewRounds: 7, localCheckCommand: "pnpm test", acceptLocalChecks: true, protectedPaths: ["billing/"], maxFixes: 4 },
  ticketLimits: { maxParallel: 30, maxRunsPerDay: 12, maxAwakeMinutes: 240, maxDailySpendMicros: 5_123_456, maxWeekly: 9 },
  ...fields,
} as CloudAutomationCreateInput);

describe("a new ticket automation", () => {
  it("starts with a person merging, a machine per ticket and the contract's limits", () => {
    expect(automationInput(ticketForm(), "ws-1", repositories)).toMatchObject({
      githubTrigger: { repositoryId: "row-1", event: "issueReady", filters: [label] },
      workspaceMode: "fresh",
      completionPolicy: "suspend",
      archiveOnPrMerge: true,
      archiveAfterDays: 3,
      autopilot: { merge: "person", mergeMethod: "merge", maxReviewRounds: 3, acceptLocalChecks: false, protectedPaths: [] },
      ticketLimits: { maxParallel: 2, maxRunsPerDay: 12, maxAwakeMinutes: 240, maxDailySpendMicros: null },
    });
  });

  it("is not sent without the label that starts a ticket, whatever other filters it has", () => {
    for (const filters of [[], [{ ...label, value: "  " }], [{ ...label, operator: "is-not" as const }], [{ field: "author" as const, operator: "is" as const, value: "sam" }]]) {
      const form = ticketForm({ githubTrigger: { ...ticketForm().githubTrigger, filters } });
      expect(automationFormErrors(form, repositories).githubTrigger).toBe("Name the label that starts a ticket.");
      expect(automationInput(form, "ws-1", repositories)).toBeNull();
      expect(automationEstimateInput(form, "ws-1", repositories)).toBeNull();
    }
  });

  it("sends nothing of it for any other trigger", () => {
    for (const kind of ["timer", "github", "webhook"] as const) {
      const form = withTrigger(ticketForm(), kind);
      const input = automationInput(form, "ws-1", repositories)!;
      expect(Object.keys(input).filter((key) => key === "autopilot" || key === "ticketLimits")).toEqual([]);
      expect(input.githubTrigger?.event ?? "opened").toBe("opened");
    }
  });

  it("gives back what the ticket trigger replaced when it is left again", () => {
    const before = { ...blankAutomationForm(), workspaceMode: "existing" as const, completionPolicy: "keep" as const, mode: "manual", agent: "codex", model: "some-model", effort: "high" };
    const there = withTrigger(before, "ticket", before, ["claude"]);
    expect([there.workspaceMode, there.completionPolicy, there.mode, there.agent, there.model, there.effort]).toEqual(["fresh", "suspend", "bypassPermissions", "claude", "", ""]);
    const back = withTrigger(there, "timer", before);
    expect([back.workspaceMode, back.completionPolicy, back.mode, back.agent, back.model, back.githubTrigger.event]).toEqual(["existing", "keep", "manual", "codex", "some-model", "opened"]);
    expect([there.archiveOnPrMerge, there.archiveAfterDays, back.archiveOnPrMerge, back.archiveAfterDays]).toEqual([true, "3", false, ""]);
    // Days somebody chose are kept.
    expect(withTrigger({ ...before, archiveAfterDays: "14" }, "ticket").archiveAfterDays).toBe("14");
  });

  it("keeps an agent that can work on tickets, with its model", () => {
    const form = withTrigger({ ...blankAutomationForm(), agent: "claude", model: "opus", effort: "high" }, "ticket", null, ["claude"]);
    expect([form.agent, form.model, form.effort, form.mode]).toEqual(["claude", "opus", "high", "bypassPermissions"]);
  });

  it("is not sent in a mode that cannot bring a ticket to a pull request", () => {
    for (const mode of ["plan", "manual"]) {
      expect(automationFormErrors(ticketForm({ mode }), repositories).mode).toBeTruthy();
      expect(automationInput(ticketForm({ mode }), "ws-1", repositories)).toBeNull();
    }
    for (const mode of ["bypassPermissions", "auto", "acceptEdits"]) expect(automationInput(ticketForm({ mode }), "ws-1", repositories)?.mode).toBe(mode);
  });
});

describe("saving an automation again", () => {
  it("sends back exactly what it had when nothing was touched, unknown keys and values included", () => {
    const configuration = saved();
    expect(automationInput(automationFormFromConfiguration(configuration, false), "ws-1", repositories)).toEqual(configuration);
  });

  it("keeps the three answers on archiving after days apart: a number, never, and nothing said", () => {
    const send = (archiveAfterDays: number | null | undefined, change = {}) => {
      const { archiveAfterDays: _none, ...rest } = saved();
      const configuration = { ...rest, ...(archiveAfterDays === undefined ? {} : { archiveAfterDays }) } as CloudAutomationCreateInput;
      const input = automationInput({ ...automationFormFromConfiguration(configuration, false), ...change }, "ws-1", repositories)!;
      return [input.archiveAfterDays, input.archiveNever];
    };
    expect(send(5)).toEqual([5, undefined]);
    expect(send(null)).toEqual([undefined, true]);
    expect(send(undefined)).toEqual([undefined, undefined]);
    // Emptied by a person it is "never", not the server's default again.
    expect(send(5, { archiveAfterDays: "" })).toEqual([undefined, true]);
    expect(automationInput(ticketForm({ archiveAfterDays: "" }), "ws-1", repositories)).toMatchObject({ archiveNever: true });
    // Another kind of automation is sent as before.
    expect(Object.keys(automationInput({ ...withTrigger(ticketForm(), "webhook"), workspaceMode: "fresh", archiveAfterDays: "" }, "ws-1", repositories)!)).not.toContain("archiveNever");
  });

  it("changes only the setting that was changed", () => {
    const form = automationFormFromConfiguration(saved(), false);
    const input = automationInput({ ...form, autopilot: patchAutopilot(form.autopilot, { mergeMethod: "squash" }), ticketSpendCap: "8" }, "ws-1", repositories)!;
    expect(input.autopilot).toEqual({ ...saved().autopilot, mergeMethod: "squash" });
    expect(input.ticketLimits).toEqual({ ...saved().ticketLimits, maxDailySpendMicros: 8_000_000 });
  });

  it("keeps an event of a newer server, and the settings that came with it", () => {
    const configuration = saved({ githubTrigger: { repositoryId: "row-1", event: "issueAssigned", filters: [], allowForkPullRequests: false } });
    const form = automationFormFromConfiguration(configuration, false);
    expect(form.triggerKind).toBe("github");
    expect(automationInput(form, "ws-1", repositories)).toEqual(configuration);
    // A new automation cannot have it: this build does not know what it would start.
    expect(automationInput(automationFormFromConfiguration(configuration, true), "ws-1", repositories)).toBeNull();
  });

  it("sends neither object where the server gave neither and nobody touched them", () => {
    const { autopilot: _a, ticketLimits: _t, ...configuration } = saved();
    const form = automationFormFromConfiguration(configuration as CloudAutomationCreateInput, false);
    expect(automationInput(form, "ws-1", repositories)).toEqual(configuration);
    // A cap typed on such an automation is not lost.
    expect(automationInput({ ...form, ticketSpendCap: "3" }, "ws-1", repositories)).toMatchObject({ autopilot: DEFAULT_AUTOPILOT, ticketLimits: { ...DEFAULT_TICKET_LIMITS, maxDailySpendMicros: 3_000_000 } });
  });

  it("clears the ticket settings when another trigger takes over", () => {
    const form = withTrigger(automationFormFromConfiguration(saved(), false), "webhook");
    expect(automationInput(form, "ws-1", repositories)).toMatchObject({ webhookTrigger: {}, autopilot: null, ticketLimits: null });
  });

  it("never copies the right to merge without a person", () => {
    const configuration = saved({ autopilot: { ...DEFAULT_AUTOPILOT, merge: "verified", requiredChecks: ["test"] } });
    expect(automationInput(automationFormFromConfiguration(configuration, true), "ws-1", repositories)?.autopilot).toEqual({ ...DEFAULT_AUTOPILOT, merge: "person", requiredChecks: ["test"] });
    expect(automationInput(automationFormFromConfiguration(configuration, false), "ws-1", repositories)?.autopilot?.merge).toBe("verified");
  });

  it("says which field its tickets hold, with their number, and only for those two", () => {
    const configuration = saved();
    const counts = { working: 1, asleep: 3, needsYou: 0, queued: 1 };
    const form = automationFormFromConfiguration(configuration, false);
    expect(heldByTickets(withTrigger(form, "timer"), configuration, counts)).toBe("Stop its 5 tickets first: the trigger cannot change while they are queued or at work.");
    const moved = { ...form, githubTrigger: { ...form.githubTrigger, repositoryId: "row-2" } };
    expect(heldByTickets(moved, configuration, { ...counts, asleep: 0, queued: 0 })).toBe("Stop its ticket first: the repository cannot change while it is queued or at work.");
    expect(heldByTickets(moved, configuration, { working: 0, asleep: 0, needsYou: 0, queued: 0 })).toBeNull();
    expect(heldByTickets({ ...form, name: "Other", ticketSpendCap: "9" }, configuration, counts)).toBeNull();
    // Another kind of automation is not held by tickets.
    expect(heldByTickets(moved, { githubTrigger: { ...configuration.githubTrigger!, event: "opened" } }, counts)).toBeNull();
  });
});

describe("the settings", () => {
  it("lets a check command's result count only while there is a command", () => {
    const on = patchAutopilot(DEFAULT_AUTOPILOT, { localCheckCommand: "pnpm test", acceptLocalChecks: true });
    expect(on.acceptLocalChecks).toBe(true);
    const off = patchAutopilot(on, { localCheckCommand: "  " });
    expect(off.acceptLocalChecks).toBe(false);
    expect("localCheckCommand" in off).toBe(false);
  });

  it("reads and writes a cap to the last millionth", () => {
    expect(["12.50", "5", " 0.01 ", "5.123456", ""].map(capMicros)).toEqual([12_500_000, 5_000_000, 10_000, 5_123_456, null]);
    for (const typed of ["0", "0.00", "-5", "1,000", "ten", "1e3", "5.", "1.2345678"]) expect(capMicros(typed)).toBeUndefined();
    expect([12_500_000, 5_000_000, 10_000, 5_123_456, null, undefined].map(capText)).toEqual(["12.50", "5", "0.01", "5.123456", "", ""]);
    for (const micros of [1, 999_999, 1_000_001, 5_100_000, 299_990_000]) expect(capMicros(capText(micros))).toBe(micros);
  });

  it("refuses a cap under one hour of the machine, which nothing could start on", () => {
    const price = { currency: "EUR", hourlyMicros: 120_000 };
    expect(capBelowHour("0.11", price)).toBe("One hour of this machine costs €0.12; the cap has to be at least that.");
    for (const typed of ["0.12", "5", "", "abc"]) expect(capBelowHour(typed, price)).toBeNull();
    // Not before the price is known.
    expect(capBelowHour("0.01", null)).toBeNull();
  });

  it("says what cannot be saved", () => {
    expect(ticketSettingsErrors(DEFAULT_AUTOPILOT, "")).toEqual({});
    expect(ticketSettingsErrors(null, "abc").spendCap).toContain("above 0");
    expect(ticketSettingsErrors({ ...DEFAULT_AUTOPILOT, localCheckCommand: "x".repeat(501) }, "").localCheckCommand).toContain("500");
    expect(ticketSettingsErrors({ ...DEFAULT_AUTOPILOT, protectedPaths: Array.from({ length: 21 }, (_, n) => `p${n}`) }, "").protectedPaths).toContain("20 paths");
    expect(ticketSettingsErrors({ ...DEFAULT_AUTOPILOT, protectedPaths: ["x".repeat(201)] }, "").protectedPaths).toContain("200");
    expect(ticketSettingsErrors({ ...DEFAULT_AUTOPILOT, requiredChecks: Array.from({ length: 11 }, (_, n) => `c${n}`) }, "").requiredChecks).toContain("10 checks");
  });

  it("puts the label in its own place among the filters", () => {
    const author = { field: "author" as const, operator: "is" as const, value: "sam" };
    expect(withLabel([], "ready")).toEqual([{ ...label, value: "ready" }]);
    expect(withLabel([author], "ready")).toEqual([{ ...label, value: "ready" }, author]);
    expect(withLabel([author, label, { ...label, value: "backend" }], "ready")).toEqual([author, { ...label, value: "ready" }, { ...label, value: "backend" }]);
  });

  it("keeps a saved choice this build does not know on offer", () => {
    expect(withSaved([{ value: "a", label: "A" }], "a")).toEqual([{ value: "a", label: "A" }]);
    expect(withSaved([{ value: "a", label: "A" }], "mergeQueue")).toEqual([{ value: "a", label: "A" }, { value: "mergeQueue", label: "Merge queue" }]);
  });
});

describe("what is said", () => {
  it("tells before a merge without a person who checks what, and what stays with a person", () => {
    const { title, body, action } = verifiedMergeConfirm({ acceptLocalChecks: false });
    expect([title, action]).toEqual(["Merge verified results without you?", "Merge when verified"]);
    for (const words of ["second session has reviewed", "there must be at least one", "without write access to the repository", "migrations", "test setup", "agent instructions", "in the VM that wrote the change"]) expect(body).toContain(words);
    expect(verifiedMergeConfirm({ acceptLocalChecks: true }).body).toContain("nothing outside that VM has tested it");
    // The rule people meet most often; both places that list what waits say it.
    expect(body).toContain("So does every ticket that changes or skips an existing test; one that only adds tests does not.");
    expect(alwaysAPerson(false).join(" ")).toContain("Any change to an existing test");
    // Said to everybody: a new automation cannot know yet whether the branch is protected.
    for (const local of [true, false]) expect(verifiedMergeConfirm({ acceptLocalChecks: local }).body).toMatch(/Protect the default branch on GitHub\. Only that prevents a push past these rules.*Workflows that run on pull requests should have a read-only token/);
  });

  it("names the checks that have to be there", () => {
    expect(verifiedRules({ acceptLocalChecks: false })[1]).toContain("at least one");
    expect(verifiedRules({ acceptLocalChecks: false }).at(-1)).toContain("Only the review is the VM's own report");
    expect(verifiedRules({ acceptLocalChecks: true }).at(-1)).toContain("The review and the result of your check command are the VM's own reports");
    expect(verifiedRules({ acceptLocalChecks: false, requiredChecks: ["test", "lint"] })[1]).toBe("Every GitHub check has passed, among them: test, lint.");
    expect(verifiedRules({ acceptLocalChecks: true })[1]).toBe("Your check command has passed on this commit, in the VM that wrote it. That is enough where GitHub has no check; a GitHub check that is there has to pass too.");
  });

  it("bounds the cost by the VMs awake at once and by the cap, never by the runs of a timer", () => {
    const estimate = { currency: "EUR", hourlyMicros: 120_000 };
    const lines = ticketCostLines(estimate, DEFAULT_TICKET_LIMITS, "5");
    expect(lines).toEqual([
      "Each ticket gets a VM of its own, at €0.12 an hour while it is awake. Asleep, no machine time is counted.",
      "One ticket: at most 240 minutes awake in all, up to €0.48.",
      "All tickets, by itself: at most 2 VMs awake at once, up to €5.76 in any 24 hours, and at most 12 started in that time. “Start now” and opening a VM by hand come on top.",
      "Nothing new starts once €5.00 is spent in 24 hours. A VM at work finishes its turn, and is put to sleep at about €5.50.",
      "Computer time only. Storage and model usage are not included.",
    ]);
    expect(ticketCostLines(estimate, DEFAULT_TICKET_LIMITS, "").join(" ")).not.toContain("Nothing new starts");
    const full = { ...estimate, perRunMaxMicros: 1, monthlyRuns: 720, monthlyMaxMicros: 1, keepsMachineRunning: false, runningSlots: 1, maxRunsPerDay: 24 };
    expect(automationCostLines(full, 60, true, "ticket", { limits: DEFAULT_TICKET_LIMITS, spendCap: "5" })).toEqual(lines);
  });

  it("says that only GitHub can keep a merge out, where the branch is not protected or that is not known", () => {
    expect(branchProtectionNote(true)).toBeNull();
    expect(branchProtectionNote(undefined)).toBeNull();
    expect(branchProtectionNote(false)).toContain("does not protect the default branch");
    expect(branchProtectionNote(null)).toContain("could not read");
    // It is not about who merges: the agent can push either way.
    for (const known of [false, null]) expect(branchProtectionNote(known)).toMatch(/the agent can push.*, whoever merges.*only GitHub can prevent it/);
    // Whoever is told to protect it also hears where that is not to be had.
    const plan = "For a private repository GitHub offers branch protection only on a paid plan.";
    for (const text of [branchProtectionNote(false), branchProtectionNote(null), verifiedMergeConfirm({ acceptLocalChecks: false }).body]) expect(text).toContain(plan);
    // Asked for in general until the server has said how this branch stands, and never said twice.
    expect(ticketReachLines(undefined).join(" ")).toContain("Only branch protection on GitHub prevents that");
    for (const known of [true, false, null]) expect(ticketReachLines(known).join(" ")).not.toContain("default branch");
  });

  it("lets changed tests through only after a clear yes, says what that means, and loosens nothing else", () => {
    for (const unset of [undefined, null, "true", 1]) expect(autopilotShown({ ...DEFAULT_AUTOPILOT, mergeChangedTests: unset as never }).mergeChangedTests).toBe(false);
    const [off, on] = [alwaysAPerson(false), alwaysAPerson(true)];
    expect(on.filter((line) => !off.includes(line))).toEqual([
      "Fewer tests than before, a test that is skipped, a test file that is deleted or renamed, and test setup.",
      "Something taken out of an existing test with nothing in its place.",
      "A change to tests in a language TerminalX cannot count.",
    ]);
    expect(off.filter((line) => !on.includes(line))).toEqual(["Any change to an existing test, a skipped test, and test setup. New tests may be added."]);
    const { body } = verifiedMergeConfirm({ acceptLocalChecks: false, mergeChangedTests: true });
    expect(body).toMatch(/You also let it merge tickets that change existing tests\. An agent could change a test until it passes/);
    expect(body).not.toContain("So does every ticket that changes or skips an existing test");
    // A server that has never heard of it is not asked about it; a new automation is offered it.
    expect([knowsChangedTests({ ...DEFAULT_AUTOPILOT }), knowsChangedTests({ ...DEFAULT_AUTOPILOT, mergeChangedTests: false }), knowsChangedTests(null), knowsChangedTests(undefined)]).toEqual([false, true, true, true]);
    // A new automation says nothing about it until somebody has touched the switch.
    expect(Object.keys(DEFAULT_AUTOPILOT)).not.toContain("mergeChangedTests");
  });

  it("names a provider that charges for a stopped machine, and no other", () => {
    expect(providerHold({ label: "Acme Cloud", offering: { suspendedBilling: "full-rate" } })).toBe("Acme Cloud keeps charging for this machine after it is switched off, so ticket runs are not offered on it.");
    for (const suspendedBilling of ["none", "unknown", "disk"]) expect(providerHold({ label: "Acme Cloud", offering: { suspendedBilling } })).toBeNull();
    expect(providerHold(null)).toBeNull();
    expect(providerUnknown({ label: "Acme Cloud", offering: { suspendedBilling: "unknown" } })).toBe("What Acme Cloud charges for a stopped machine is not known here.");
    for (const suspendedBilling of ["none", "full-rate"]) expect(providerUnknown({ label: "Acme Cloud", offering: { suspendedBilling } })).toBeNull();
  });

  it("says what becomes of each ticket's VM", () => {
    expect(ticketCleanupLines(true, "3")).toEqual([
      "Merged or closed: archived at once, and its disk is deleted after 7 days.",
      "Everything else: kept 3 days, then archived; deleted after the workspace's own time, 30 days unless somebody chose another.",
    ]);
    expect(ticketCleanupLines(false, "1")).toEqual(["Every ticket: kept 1 day, then archived; deleted after the workspace's own time, 30 days unless somebody chose another."]);
    expect(ticketCleanupLines(true, "")[1]).toBe("Everything else stays until somebody archives it.");
    expect(ticketCleanupLines(false, "")[0]).toContain("Nothing is archived by itself");
    expect(ticketCostLines({ currency: "EUR", hourlyMicros: 1 }, DEFAULT_TICKET_LIMITS, "", true).join(" ")).toContain("disk is kept for 7 days");
  });

  it("does not call a ticket that waits for an answer a failed run", () => {
    for (const mode of ["auto", "acceptEdits"]) {
      expect(modeNote(mode, true)).toContain("Needs you");
      expect(modeNote(mode, true)).not.toContain("failed");
    }
    expect(modeNote("auto", true)).toContain("A model without Auto stops at once and says so");
  });

  it("says why a run ended and why an automation was paused after a merge nobody decided", () => {
    expect(runEndText("pull-request-closed")).toBe("Its pull request was closed without a merge.");
    expect(runEndText("moon-phase")).toBe("Moon phase.");
    expect(runEndText("github-cli-missing")).toContain("no GitHub CLI that can open a pull request");
    expect(runEndText(undefined)).toBeNull();
    expect(pausedText({ state: "paused", pausedReason: "merged-outside" })).toContain("that TerminalX did not decide");
    expect(pausedText({ state: "paused", pausedReason: "provider-bills-asleep" })).toContain("keeps charging");
  });

  it("names a refusal it has no words for, and never as a server that was not reached", () => {
    expect(scheduleFailureMessage({ code: "cloud_workspace_unavailable", refusedCode: "cloud_ticket_moon_phase" })).toBe("The server refused this (cloud_ticket_moon_phase).");
    expect(scheduleFailureMessage({ code: "cloud_workspace_unavailable" })).toContain("could not be reached");
    expect(scheduleFailureMessage({ code: "cloud_ticket_spend_cap_reached" })).toContain("spending cap");
    expect(scheduleFailureMessage(new Error("cloud_ticket_run_over"))).toBe("This run is already over.");
    // Named where the server names them, and still a whole sentence where it does not.
    const notConnected = (repositories?: unknown) => ticketFailureMessage({ code: "cloud_ticket_repository_not_connected", repositories });
    expect(notConnected(["acme/tools"])).toBe("Connect acme/tools through the GitHub App first. A ticket's VM gets no personal GitHub sign-in.");
    expect(notConnected(["acme/tools", "acme/docs"])).toContain("Connect acme/tools and acme/docs through");
    for (const none of [undefined, [], "acme/tools"]) expect(notConnected(none)).toContain("Connect every private repository of this workspace through the GitHub App first.");
    expect(scheduleFailureMessage({ code: "cloud_ticket_repository_not_in_workspace", repositories: ["acme/docs"] })).toContain("This workspace does not contain acme/docs, so");
    expect(scheduleFailureMessage({ code: "cloud_workspace_repository_verification_unavailable" })).toContain("GitHub could not be reached to check the repositories");
    // Also from a native part that does not know the code.
    expect(scheduleFailureMessage({ code: "cloud_workspace_unavailable", refusedCode: "cloud_ticket_repository_not_connected" })).toContain("Connect every private repository");
    expect(runEndText("repository-not-connected")).toContain("not connected through the GitHub App");
  });

  it("says what two shared codes mean for tickets, and leaves them as they are for a schedule", () => {
    expect(ticketFailureMessage({ code: "cloud_workspace_quota_exceeded" })).toContain("no room for another workspace");
    expect(scheduleFailureMessage({ code: "cloud_workspace_quota_exceeded" })).toContain("as many scheduled tasks as allowed");
    expect(ticketFailureMessage({ code: "cloud_schedule_run_active" })).toContain("Stop its tickets first");
    expect(ticketFailureMessage({ code: "cloud_ticket_run_over" })).toBe("This run is already over.");
    expect(ticketFailureMessage({ code: "cloud_workspace_unavailable", refusedCode: "cloud_ticket_moon_phase" })).toContain("The server refused this");
  });
});
