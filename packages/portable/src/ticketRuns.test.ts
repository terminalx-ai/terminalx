import { describe, expect, it } from "vitest";
import {
  awakeText,
  canStartTicketNow,
  changedTestsText,
  canStopTicket,
  deleteTicketsWarning,
  mergesWhenVerified,
  moneyText,
  outsideMerge,
  outsideMergeText,
  pausedTicketsNotice,
  plainWords,
  repositoryRefusal,
  stopTicketQuestion,
  ticketActive,
  ticketCapReached,
  ticketCounts,
  ticketCountsText,
  ticketEndText,
  ticketPhase,
  ticketRun,
  ticketSpend,
  ticketSpendText,
  ticketUse,
  ticketWhy,
  ticketsMayChange,
  waitingFirst,
  withheldText,
} from "./ticketRuns";

const run = (fields: Record<string, unknown> = {}) =>
  ticketRun({ state: "working", issue: { number: 12, title: "Fix the build", url: "https://github.com/acme/app/issues/12" }, phase: "working", ...fields })!;

describe("a run that a ticket started", () => {
  it("is told apart from every other run, also those of an older server", () => {
    expect(ticketRun({ state: "completed" })).toBeNull();
    expect(ticketRun({ state: "working", issue: null, phase: null } as never)).toBeNull();
    expect(run().ticket).toEqual({ number: 12, title: "Fix the build", url: "https://github.com/acme/app/issues/12" });
    // A phase alone is a ticket run whose ticket was not named.
    expect(ticketRun({ state: "working", phase: "queued" } as never)).toMatchObject({ ticket: null, phase: "queued" });
  });

  it("names every phase of the contract, and only two of them ask for a person", () => {
    const labels = ["queued", "starting", "working", "waiting-checks", "asleep", "needs-you", "ready", "merging", "merged", "ended"].map((phase) => [ticketPhase(phase).label, ticketPhase(phase).tone]);
    expect(labels).toEqual([
      ["Queued", "neutral"], ["Starting", "working"], ["Working", "working"], ["Waiting for checks", "neutral"], ["Asleep", "neutral"],
      ["Needs you", "waiting"], ["Ready to merge", "waiting"], ["Merging", "working"], ["Merged", "success"], ["Ended", "neutral"],
    ]);
  });

  it("shows a value of a newer server as its own words, in a neutral tone", () => {
    expect(ticketPhase("rehearsing-merge")).toEqual({ label: "Rehearsing merge", tone: "neutral" });
    // Not a value: a name every object carries.
    expect(ticketPhase("constructor")).toEqual({ label: "Constructor", tone: "neutral" });
    expect(ticketWhy(run({ phase: "queued", waitReason: "moonPhase" }))).toBe("Waiting: moon phase.");
    expect(ticketWhy(run({ phase: "queued", waitReason: "toString" }))).toBe("Waiting: to string.");
    expect(ticketWhy(run({ needs: "astrologer" }))).toBeNull();
    expect(plainWords("cancel_requested")).toBe("Cancel requested");
  });

  it("does not break on fields of another shape", () => {
    const odd = run({ issue: { number: "12", title: 4, url: "javascript:alert(1)" }, pr: { number: -1 }, awakeSeconds: "long", costMicros: Number.NaN, note: { text: "x" }, waitReason: 3 });
    expect(odd).toMatchObject({ ticket: null, pr: null, awakeSeconds: null, costMicros: null, note: null, waitReason: null });
    expect(run({ issue: { number: 1, title: "x", url: "javascript:alert(1)" } }).ticket?.url).toBeNull();
    expect(run({ pr: { number: 2, url: "http://github.com/acme/app/pull/2" } }).pr).toEqual({ number: 2, url: null });
  });
});

describe("why a run waits", () => {
  it("says it as well when the server has given no reason yet, and keeps to the server's own words when it has some", () => {
    expect(ticketWhy(run({ phase: "queued" }))).toBe("Not looked at yet, or GitHub has not answered. The server looks once a minute.");
    expect(ticketWhy(run({ phase: "queued", note: "Its workspace is being made." }))).toBe("Its workspace is being made.");
    expect(ticketWhy(run({ phase: "starting" }))).toBeNull();
  });

  it("says it for every reason of the contract", () => {
    const why = (waitReason: string) => ticketWhy(run({ phase: "queued", waitReason }));
    expect(why("parallel")).toContain("free place");
    expect(why("running-limit")).toContain("organization has as many workspaces running");
    expect(why("daily-cap")).toContain("number of tickets for 24 hours");
    expect(why("provisioning-paused")).toContain("paused for the organization");
    expect(why("paused")).toBe("The automation is paused.");
    expect(why("ticket-held")).toBe("Somebody else is working on this ticket.");
    expect(ticketWhy(run({ phase: "queued", waitReason: "ticket-held", note: "The last run's VM is being switched off." }))).toBe("The last run's VM is being switched off.");
    expect(why("workspace-limit")).toContain("no room for another workspace");
  });

  it("names the cap that is reached, which the server says in the note", () => {
    expect(ticketWhy(run({ phase: "queued", waitReason: "spend-cap", note: "The organization's monthly cap." }))).toBe("Waiting. The organization's monthly cap.");
    expect(ticketWhy(run({ phase: "queued", waitReason: "spend-cap" }))).toBe("Waiting: a spending cap leaves no room for another VM.");
  });

  it("reads a sleeping run as normal and without computer time", () => {
    expect(ticketWhy(run({ phase: "asleep" }))).toBe("Its VM is asleep, no machine time is counted.");
    expect(ticketWhy(run({ phase: "asleep", needs: "checks" }))).toBe("Waiting for GitHub's checks. It goes on by itself when they finish. Its VM is asleep, no machine time is counted.");
    expect(ticketWhy(run({ phase: "asleep", needs: "person", note: "Which port?" }))).toBe("Which port? Its VM is asleep, no machine time is counted.");
    expect(ticketPhase("asleep").tone).toBe("neutral");
  });

  it("says that the VM of a run that needs a person sleeps, and says it of no other", () => {
    const asks = run({ phase: "needs-you", needs: "person", note: "Which port?", awake: false });
    expect(asks.vmAsleep).toBe(true);
    expect(ticketPhase(asks.phase).label).toBe("Needs you");
    expect(ticketWhy(asks)).toBe("Which port?");
    for (const fields of [{ awake: true }, {}, { awake: "no" }]) expect(run({ phase: "needs-you", ...fields }).vmAsleep).toBe(false);
    // Said by the phase already, or never started, or over.
    for (const fields of [{ phase: "asleep" }, { phase: "queued" }, { phase: "ended" }, { phase: "ready", state: "completed" }]) expect(run({ awake: false, ...fields }).vmAsleep).toBe(false);
  });

  it("passes on what it asks for, and says nothing about a run at work", () => {
    expect(ticketWhy(run({ phase: "needs-you", needs: "person", note: "Which port?" }))).toBe("Which port?");
    expect(ticketWhy(run({ phase: "needs-you", needs: "person" }))).toBe("It waits for your answer.");
    expect(ticketWhy(run({ phase: "ready" }))).toBe("Reviewed. The merge is yours.");
    expect(ticketWhy(run())).toBeNull();
  });
});

it("puts what waits for a person first and what is over last, and keeps the order otherwise", () => {
  const runs = [
    { state: "completed", phase: "merged" }, { state: "working", phase: "working" }, { state: "working", phase: "asleep", needs: "person" },
    { state: "queued", phase: "queued" }, { state: "working", phase: "needs-you" }, { state: "completed" },
  ];
  expect(waitingFirst(runs, ticketRun).map((each) => runs.indexOf(each))).toEqual([2, 4, 1, 3, 0, 5]);
});

describe("what can be done with a run", () => {
  it("stops one that is not over, also in a phase this build does not know", () => {
    for (const phase of ["queued", "asleep", "needs-you", "ready", "rehearsing"]) expect(canStopTicket(run({ phase }))).toBe(true);
    for (const phase of ["merged", "ended"]) expect(canStopTicket(run({ phase }))).toBe(false);
    for (const state of ["completed", "failed", "canceled", "expired"]) expect(canStopTicket(run({ state, phase: "rehearsing" }))).toBe(false);
  });

  it("shows a VM that is on after its run ended, and can stop it", () => {
    for (const fields of [{ state: "failed", phase: "ended" }, { state: "canceled", phase: "ended" }, { state: "completed", phase: "merged" }]) {
      const on = run({ ...fields, awake: true });
      expect([on.over, on.vmStillOn, ticketActive(on), canStopTicket(on)]).toEqual([true, true, true, true]);
      expect(ticketWhy(on)).toBeNull();
      expect(stopTicketQuestion(on)).toMatchObject({ title: "Switch off the VM of #12?", body: expect.stringContaining("Nothing else changes") });
      expect(canStopTicket(run({ ...fields, awake: false }))).toBe(false);
      // An older server says nothing about it.
      expect(canStopTicket(run(fields))).toBe(false);
    }
    expect(ticketWhy(run({ state: "canceled", phase: "ended", awake: true, note: "Stopping. The machine is switched off within 3 minutes." }))).toBe("Stopping. The machine is switched off within 3 minutes.");
    expect(run({ awake: true }).vmStillOn).toBe(false);
    expect(stopTicketQuestion(run()).title).toBe("Stop #12?");
    const rows = [{ state: "completed", phase: "merged" }, { state: "failed", phase: "ended", awake: true }];
    expect(waitingFirst(rows, ticketRun)[0]).toBe(rows[1]);
  });

  it("starts one now only when it waits for a free place: nothing else can be skipped", () => {
    expect(canStartTicketNow(run({ phase: "queued", waitReason: "parallel" }))).toBe(true);
    for (const waitReason of ["ticket-held", "workspace-limit", "running-limit", "daily-cap", "spend-cap", "provisioning-paused", "paused", "moon-phase", undefined]) {
      expect(canStartTicketNow(run({ phase: "queued", waitReason }))).toBe(false);
    }
    expect(canStartTicketNow(run({ phase: "ended", waitReason: "parallel" }))).toBe(false);
  });
});

it("says why a run ended, in plain words where this build has no sentence", () => {
  expect(ticketEndText("github-cli-missing")).toBe("Its workspace has no GitHub CLI that can open a pull request, so the agent was not started.");
  expect(ticketEndText("stopped-by-user")).toBe("A person stopped it.");
  expect(ticketEndText("moon-phase")).toBe("Moon phase.");
});

describe("something nobody decided", () => {
  it("names the branch or tag, the commit and who, as far as the server says it", () => {
    const detail = { ref: "main", kind: "branch", commit: "9c04be1aa77d0e55c1f0", at: 1, by: "robin-vale", url: "https://github.com/acme/app/commit/9c04be1aa77d0e55c1f0" };
    expect(outsideMergeText(detail)).toBe("Something reached main (9c04be1aa7), pushed by robin-vale, that TerminalX did not decide. The automation is paused. Look at that commit before you resume.");
    expect(outsideMergeText({ ref: "v1.2", kind: "tag", commit: "9c04be1aa77d" })).toContain("Something reached the tag v1.2 (9c04be1aa7) that TerminalX did not decide.");
    // Deleted: no commit to look at.
    expect(outsideMergeText({ ref: "main", kind: "branch", at: 1, by: "robin-vale" })).toBe("robin-vale deleted or moved main, which TerminalX did not decide. The automation is paused. Look at the repository before you resume.");
    expect(outsideMergeText({ ref: "v1.2", kind: "tag", at: 1 })).toContain("Somebody deleted or moved the tag v1.2, which");
    // It never points at a pull request: there may be none.
    for (const none of [undefined, null, {}, { ref: 3 }]) expect(outsideMergeText(none)).toBe("Something reached the default branch or a tag that TerminalX did not decide. The automation is paused. Look at it before you resume.");
    expect(outsideMerge({ ...detail, url: "javascript:alert(1)" })?.url).toBeNull();
  });
});

it("knows whose tickets can change by themselves: an active one's, and a paused one's that are at work", () => {
  const github = (event: string) => ({ githubTrigger: { event } });
  expect(ticketsMayChange({ ...github("issueReady"), state: "active" })).toBe(true);
  expect(ticketsMayChange({ ...github("issueReady"), state: "paused", tickets: { working: 0, asleep: 1, needsYou: 0, queued: 0 } })).toBe(true);
  expect(ticketsMayChange({ ...github("issueReady"), state: "paused", tickets: { working: 0, asleep: 0, needsYou: 0, queued: 0 } })).toBe(false);
  for (const other of [{ ...github("push"), state: "active" }, { githubTrigger: null, state: "active" }, { state: "active" }]) expect(ticketsMayChange(other)).toBe(false);
});

it("knows an automation that merges without a person, and takes nothing else for one", () => {
  expect(mergesWhenVerified({ merge: "verified" })).toBe(true);
  for (const other of [{ merge: "person" }, { merge: "queue" }, {}, null, undefined, "verified"]) expect(mergesWhenVerified(other)).toBe(false);
  expect(changedTestsText({ mergeChangedTests: true })).toBe("A ticket that changes an existing test is merged too.");
  for (const other of [{ mergeChangedTests: false }, { mergeChangedTests: "true" }, {}, null, undefined]) expect(changedTestsText(other)).toContain("waits for you");
});

describe("what a ticket's VM does not get", () => {
  it("names what was held back and why, and never more than a name", () => {
    expect(withheldText([{ kind: "secret", name: "DEPLOY_PAT", value: "ghp_canary" }])).toBe("Held back from its VMs: DEPLOY_PAT (secret that holds a GitHub token or private key).");
    expect(withheldText([{ kind: "secret", name: "A" }, { kind: "mcp-server", name: "tracker" }, { kind: "secret", name: "B" }, { kind: "moon", name: "C" }]))
      .toBe("Held back from its VMs: A, B (secrets that hold a GitHub token or private key); tracker (MCP server signed in as a person); C (other).");
    // A server that keeps the names from this reader.
    expect(withheldText([{ kind: "secret" }, { kind: "secret" }, { kind: "mcp-server" }])).toBe("Held back from its VMs: 2 secrets that hold a GitHub token or private key; 1 MCP server signed in as a person.");
    for (const none of [undefined, null, [], "DEPLOY_PAT"]) expect(withheldText(none)).toBeNull();
  });

  it("says what to do about a repository it could not work with, by name where there is one", () => {
    expect(repositoryRefusal("cloud_ticket_repository_not_connected", "acme/tools")).toBe("Connect acme/tools through the GitHub App first. A ticket's VM gets no personal GitHub sign-in.");
    expect(repositoryRefusal("cloud_ticket_repository_not_connected")).toContain("Connect every private repository of this workspace through");
    expect(repositoryRefusal("cloud_ticket_repository_not_in_workspace", "acme/docs")).toBe("This workspace does not contain acme/docs, so its VMs could not work on those tickets. Choose another repository, or a workspace that has it.");
    expect(repositoryRefusal("cloud_ticket_repository_not_in_workspace")).toContain("does not contain that repository,");
    expect(repositoryRefusal("cloud_workspace_repository_verification_unavailable")).toContain("Try again in a moment");
    expect(repositoryRefusal("cloud_ticket_held")).toBeNull();
  });
});

describe("time, money and counts", () => {
  it("writes awake time", () => {
    expect([0, 20, 60, 2700, 3600, 12_000].map(awakeText)).toEqual(["0 min", "under 1 min", "1 min", "45 min", "1 h", "3 h 20 min"]);
  });

  it("writes money in the currency the server sends", () => {
    expect(moneyText(1_250_000, "USD")).toBe("$1.25");
    expect(moneyText(1_250_000, "EUR")).toBe("€1.25");
    expect(moneyText(1_500, "USD")).toBe("$0.0015");
    expect(moneyText(0, "USD")).toBe("$0.00");
    expect(moneyText(1_250_000, "not a currency")).toBe("1.25 not a currency");
  });

  it("says what a run has used, and nothing for one that has not started", () => {
    const euro = { currency: "EUR", mixed: false };
    expect(ticketUse(run({ awakeSeconds: 2700, costMicros: 90_000 }), euro)).toBe("Awake 45 min · €0.09");
    expect(ticketUse(run({ awakeSeconds: 2700, costMicros: 90_000 }), { currency: "EUR", mixed: true })).toBe("Awake 45 min · 0.09 USD or EUR");
    expect(ticketUse(run({ awakeSeconds: 2700, costMicros: 90_000 }), null)).toBe("Awake 45 min");
    expect(ticketUse(run({ phase: "queued", awakeSeconds: 0, costMicros: 0 }), euro)).toBeNull();
    expect(ticketUse(run(), euro)).toBeNull();
  });

  it("counts tickets with those that need a person first", () => {
    expect(ticketCounts(undefined)).toBeNull();
    expect(ticketCountsText(ticketCounts({ working: 2, asleep: 3, needsYou: 1, queued: 4 })!)).toBe("1 needs you · 2 working · 3 asleep · 4 queued");
    expect(ticketCountsText(ticketCounts({ needsYou: 2, working: "many" })!)).toBe("2 need you");
    expect(ticketCountsText(ticketCounts({})!)).toBe("No tickets at work");
  });

  it("warns before a delete that tickets stop, with their number", () => {
    expect(deleteTicketsWarning(ticketCounts({ working: 1, asleep: 2, needsYou: 1, queued: 1 }))).toBe("Its 5 tickets stop. VMs are switched off and archived.");
    expect(deleteTicketsWarning(ticketCounts({ queued: 1 }))).toBe("Its ticket stops. VMs are switched off and archived.");
    expect(deleteTicketsWarning(ticketCounts({}))).toBeNull();
    expect(deleteTicketsWarning(null)).toBeNull();
    expect(pausedTicketsNotice(ticketCounts({ working: 1 }))).toBe("Paused. Running turns finish, for 30 minutes at most. Then the VMs sleep.");
    expect(pausedTicketsNotice(ticketCounts({}))).toBeNull();
  });

  it("shows the spend against the automation's own cap", () => {
    expect(ticketSpend(undefined)).toBeNull();
    expect(ticketSpend({ last24hMicros: 1 })).toBeNull();
    const spend = ticketSpend({ currency: "EUR", last24hMicros: 1_250_000, monthMicros: 9_000_000, dailyCapMicros: 5_000_000 })!;
    expect(ticketSpendText(spend)).toBe("€1.25 of €5.00 in the last 24 hours");
    expect(ticketCapReached(spend)).toBe(false);
    expect(ticketCapReached({ ...spend, last24hMicros: 5_000_000 })).toBe(true);
    const open = ticketSpend({ currency: "EUR", last24hMicros: 1_250_000, dailyCapMicros: null })!;
    expect(ticketSpendText(open)).toBe("€1.25 in the last 24 hours");
    expect(ticketCapReached(open)).toBe(false);
    // Two currencies added up are neither dollars nor euros.
    const mixed = ticketSpend({ currency: "EUR", mixedCurrency: true, last24hMicros: 1_250_000, dailyCapMicros: 5_000_000 })!;
    expect(ticketSpendText(mixed)).toBe("1.25 of 5.00 in the last 24 hours, in USD and EUR, added up");
  });
});
