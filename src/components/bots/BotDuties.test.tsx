import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Automation, AutomationRun } from "@/types/automations";
import type { Bot } from "@/types/bots";

const mocks = vi.hoisted(() => ({
  automations: { loaded: true, error: null as string | null, automations: [] as Automation[], runs: {} as Record<string, AutomationRun[]>, loadingRuns: {}, issueStates: {} },
  bots: { loaded: true, bots: [] as Bot[], revision: 1, unreadable: 0, error: null, templates: null },
  sessions: { sessions: [] as unknown[] },
  invoke: vi.fn(),
  loadRuns: vi.fn(async () => []),
  refresh: vi.fn(async () => undefined as void),
  confirm: vi.fn(async () => true),
  restart: vi.fn(async () => undefined),
}));

vi.mock("@/lib/api", () => ({
  invoke: mocks.invoke,
  errorMessage: (error: unknown) => String(error),
  automationsApi: { tryPrecheck: vi.fn(), sourcePreview: vi.fn(async () => []) },
  issues: { linearTeams: vi.fn(async () => [{ id: "t1", name: "Eng" }]), githubRepo: vi.fn(async () => null) },
}));
vi.mock("@/lib/issueOps", () => ({ issueOps: { options: vi.fn(async () => ({ states: [], members: [] })) } }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/lib/automations", () => ({ useAutomationStore: () => mocks.automations, loadAutomationRuns: mocks.loadRuns, refreshAutomations: mocks.refresh }));
vi.mock("@/lib/bots", () => ({ useBotStore: () => mocks.bots }));
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => mocks.sessions }));
vi.mock("@/lib/runFamily", () => ({ sessionSpend: () => 0.21 }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: mocks.confirm }));
vi.mock("@/lib/machines", () => ({
  machinesApi: { restartRuntimeForWindow: mocks.restart },
  restartRequired: (error: string | null) => {
    const match = /^runtime_restart_required:([^:\s]+): ([\s\S]*)$/.exec(error ?? "");
    return match ? { epoch: match[1], message: match[2] } : null;
  },
}));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: ReactNode }) => children }));

const { BotDuties } = await import("./BotDuties");
const { BotsDuties } = await import("./BotsDuties");

const argus: Bot = {
  id: "b1", slug: "argus", name: "Argus", roleTitle: "Watcher", roleTemplateId: "watcher", harness: "claude", model: "", access: "full", runsOn: "thisMac",
  reportsTo: "b2", worksIn: ["personal"], created: "2026-11-20T10:00:00Z", modified: "2026-11-20T10:00:00Z",
};
const atlas = { ...argus, id: "b2", slug: "atlas", name: "Atlas", roleTitle: "CTO", roleTemplateId: "cto", reportsTo: "owner" } as Bot;
const today = (hours: number, minutes = 0) => { const at = new Date(); at.setHours(hours, minutes, 0, 0); return at.toISOString(); };
const duty = (id: string, name: string, extra: Partial<Automation> = {}): Automation => ({
  id, name, enabled: true, projectPath: "/bots/argus", harness: "claude", model: "", mode: "bypassPermissions", prompt: "Say which jobs failed.", workspace: "newWorktree",
  reuseSession: false, archiveOnComplete: false, keepLatestRunVisible: false,
  schedule: { kind: "cron", cron: "*/15 * * * *", weekdays: [], timezone: "UTC", dtstart: "2026-01-01T00:00:00Z" },
  precheck: { command: "gh run list --status failure", timeoutSeconds: 30 }, missedRunGraceMinutes: 30,
  nextRunAt: new Date(Date.now() + 10 * 60_000).toISOString(), created: "2026-11-20T10:00:00Z", modified: "2026-11-20T10:00:00Z",
  bot: { id: "b1", reportsTo: "terminalx" }, ...extra,
});
const run = (automationId: string, extra: Partial<AutomationRun>): AutomationRun => ({
  runId: `${automationId}-${Math.random()}`, runNumber: 1, automationId, trigger: "scheduled", status: "completed", repeatCount: 1, startedAt: today(13), endedAt: today(13, 1), ...extra,
});

const stalled = duty("d1", "Stalled sessions");
const queue = duty("d2", "Queue time on main", { bot: { id: "b1", reportsTo: "lead" }, created: "2026-11-20T11:00:00Z", precheck: null });
const off = duty("d3", "Release readiness", { enabled: false, created: "2026-11-20T12:00:00Z", bot: { id: "b1", reportsTo: "terminalx", template: "release-readiness" } });
const theirs = duty("d9", "Another bot's duty", { bot: { id: "b2", reportsTo: "terminalx" } });
const plain = { ...duty("a1", "An ordinary automation"), bot: undefined };

beforeEach(() => {
  mocks.automations = {
    loaded: true, error: null, automations: [stalled, queue, off, theirs, plain], loadingRuns: {}, issueStates: {},
    runs: {
      d1: [
        run("d1", { status: "skippedPrecheck", repeatCount: 3, endedAt: today(13, 20), lastRepeatAt: today(13, 20), precheck: { exitCode: 0, stdoutTail: "", stderrTail: "", truncated: false, timedOut: false, durationMs: 400 } }),
      ],
      d2: [run("d2", { sessionId: "s1", tabId: "t1", endedAt: today(13), duty: { reportedTo: "b2" }, precheck: { exitCode: 0, stdoutTail: "p95 queue 14m\n", stderrTail: "", truncated: false, timedOut: false, durationMs: 900 } })],
    },
  };
  mocks.bots = { loaded: true, bots: [argus, atlas], revision: 1, unreadable: 0, error: null, templates: null };
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "bot_duties") return { quietHours: { from: "22:00", to: "07:00" }, notes: { d1: { text: "Last told: s-41 stalled", cut: false } }, home: "/bots/argus" };
    if (command === "bot_duty_save") return { ...stalled, id: "d4", name: (args.input as { name: string }).name };
    if (command === "bot_duty_duplicate") return { ...stalled, id: "d5" };
    if (command === "bot_duty_try_check") return { outcome: "nothingNew", result: { exitCode: 0, stdoutTail: "", stderrTail: "", truncated: false, timedOut: false, durationMs: 300 } };
    return {};
  });
  mocks.confirm.mockClear();
  mocks.restart.mockClear();
});
afterEach(cleanup);

const tab = () => render(<BotDuties bot={argus} onOpenSession={() => {}} />);

describe("a bot's Duties tab (PRO-471, design 23.05)", () => {
  it("lists only this bot's duties, with what wakes them, where they report and their last result", async () => {
    tab();
    const table = screen.getByRole("table", { name: "Argus's duties" });
    const rows = within(table).getAllByTestId("duty-row");
    expect(rows.map((row) => row.dataset.duty)).toEqual(["d1", "d2", "d3"]);
    expect(rows[0].textContent).toContain("First checks: gh run list --status failure");
    expect(rows[0].textContent).toContain("Every 15 minutes");
    expect(rows[0].textContent).toContain("Nothing new");
    expect(rows[1].textContent).toContain("No first check");
    expect(rows[1].textContent).toContain("Atlas");
    expect(rows[1].textContent).toContain("Told Atlas");
    expect(rows[2].textContent).toContain("Never ran");
    expect(rows[2].textContent).toContain("Off");
    expect(mocks.loadRuns).toHaveBeenCalledWith("d1");
    expect(await screen.findByText(/22:00–07:00: only urgent reports reach your notifications/)).toBeTruthy();
  });

  it("counts today's checks, keeps nothing-new runs in the log, and offers live wake tiles including Telegram without dead WhatsApp/Webhook tiles", () => {
    tab();
    expect(screen.getByTestId("duties-today").textContent).toBe("4 checks, 3 with nothing new (free), 1 report.");
    const log = within(screen.getByTestId("duties-log")).getAllByRole("listitem").map((item) => item.textContent);
    expect(log.some((line) => line?.includes("Stalled sessions · nothing new ×3"))).toBe(true);
    expect(log.some((line) => line?.includes("Queue time on main · told atlas") && line.includes("$0.21"))).toBe(true);
    const tiles = screen.getAllByTestId("duty-wake") as HTMLButtonElement[];
    expect(tiles.map((tile) => [tile.textContent?.trim(), tile.disabled])).toEqual([
      ["A schedule", false], ["GitHub", false], ["Linear", false], ["Slack", false], ["Telegram", false], ["Another bot", false], ["Wait until", false],
    ]);
  });

  it("changes quiet hours", async () => {
    tab();
    fireEvent.click(await screen.findByTestId("quiet-hours-edit"));
    fireEvent.click(screen.getByRole("button", { name: "No quiet hours" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_quiet_hours", { id: "b1", quietHours: null }));
  });

  it("adds a duty on a schedule, with Slack, Telegram and a pull request ready to select", async () => {
    tab();
    fireEvent.click(screen.getByTestId("duty-add"));
    const editor = screen.getByTestId("duty-editor");
    const save = within(editor).getByTestId("duty-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(within(editor).getByPlaceholderText("Queue time on main"), { target: { value: "  Watch CI  " } });
    fireEvent.change(within(editor).getByPlaceholderText(/Say which jobs are slow/), { target: { value: "Say what broke." } });
    const targets = within(within(editor).getByTestId("duty-reports-to")).getAllByRole("radio") as HTMLButtonElement[];
    expect(targets.map((target) => [target.textContent, target.disabled])).toEqual([["TerminalX", false], ["Atlas", false], ["Slack", false], ["Telegram", false], ["The pull request", false]]);
    fireEvent.click(targets[1]);
    fireEvent.click(save);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.objectContaining({ id: "b1", dutyId: null })));
    const input = mocks.invoke.mock.calls.find(([command]) => command === "bot_duty_save")![1].input;
    expect(input).toMatchObject({ name: "Watch CI", prompt: "Say what broke.", reportsTo: "lead", precheck: null, enabled: true, schedule: { kind: "preset", preset: "weekdays" } });
  });
});

describe("a duty's page (PRO-471, design 23.10)", () => {
  it("shows the four steps, its runs and how it runs, and runs, pauses and copies it", async () => {
    const onOpenSession = vi.fn();
    render(<BotDuties bot={argus} onOpenSession={onOpenSession} />);
    fireEvent.click(screen.getByRole("button", { name: "Stalled sessions" }));
    const page = screen.getByTestId("bot-duty");
    expect(within(page).getByRole("heading", { level: 2 }).textContent).toBe("Stalled sessionsOn");
    const steps = within(page).getAllByTestId("duty-step").map((step) => step.textContent);
    expect(steps[0]).toContain("Wakes on a schedule");
    expect(steps[1]).toContain("a script · no model · free");
    expect(steps[1]).toContain("If the script prints nothing, the duty ends here. Nobody is told and nothing is spent.");
    expect(steps[2]).toContain("Then Argus looks");
    expect(steps[3]).toContain("TerminalX");
    const rows = within(within(page).getByTestId("duty-runs")).getAllByTestId("duty-run-row");
    expect(rows[0].textContent).toContain("Nothing new");
    expect(rows[0].textContent).toContain("free");
    expect(await within(page).findByTestId("duty-note")).toBeTruthy();
    expect(within(page).getByTestId("duty-note").textContent).toBe("Last told: s-41 stalled");
    expect(within(page).getByText(/Follows Argus: 22:00–07:00/)).toBeTruthy();

    fireEvent.click(within(page).getByTestId("duty-run"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_run", { id: "b1", dutyId: "d1" }));
    fireEvent.click(within(page).getByTestId("duty-switch"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_switch", { id: "b1", dutyId: "d1", on: false }));
    fireEvent.click(within(page).getByRole("button", { name: "Duplicate" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_duplicate", { id: "b1", dutyId: "d1" }));
  });

  it("opens a run's session, and a paused bot's duty cannot be run", async () => {
    const onOpenSession = vi.fn();
    const { rerender } = render(<BotDuties bot={argus} onOpenSession={onOpenSession} />);
    fireEvent.click(screen.getByRole("button", { name: "Queue time on main" }));
    fireEvent.click(within(screen.getByTestId("duty-runs")).getByRole("button", { name: "Told Atlas" }));
    expect(onOpenSession).toHaveBeenCalledWith("s1");
    rerender(<BotDuties bot={{ ...argus, paused: { at: "2026-11-21T10:00:00Z", by: "owner" } } as Bot} onOpenSession={onOpenSession} />);
    expect((screen.getByTestId("duty-run") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("duty-status").textContent).toContain("Paused with its bot");
  });

  describe("on a computer that is not on UTC", () => {
    const daily = { kind: "preset", preset: "daily", hour: 2, minute: 0, weekdays: [], timezone: "UTC", dtstart: "2026-01-01T00:00:00Z" } as Automation["schedule"];
    const open = (extra: Partial<Automation>, bot: Bot = argus) => {
      cleanup();
      mocks.automations = { ...mocks.automations, automations: [{ ...stalled, schedule: daily, ...extra }] };
      render(<BotDuties bot={bot} onOpenSession={() => {}} />);
      fireEvent.click(screen.getByRole("button", { name: "Stalled sessions" }));
    };
    beforeEach(() => {
      const real = Intl.DateTimeFormat.prototype.resolvedOptions;
      vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
        return { ...real.call(this), timeZone: "Asia/Tokyo" };
      });
      vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(-540);
    });
    afterEach(() => vi.restoreAllMocks());

    it("says that a duty runs on UTC, and moves it to the computer's time at the same hour", async () => {
      open({});
      expect(screen.getByTestId("duty-on-utc").textContent).toContain("Runs on UTC");
      fireEvent.click(screen.getByRole("button", { name: "Use this computer's time" }));
      await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", {
        id: "b1", dutyId: "d1",
        input: expect.objectContaining({ name: "Stalled sessions", enabled: true, precheck: stalled.precheck, schedule: { ...daily, timezone: "Asia/Tokyo" } }),
      }));
    });

    it("says nothing of it where the zone is chosen, makes no difference or is another computer's", () => {
      open({ schedule: { ...daily, timezone: "Europe/London" } });
      expect(screen.queryByTestId("duty-on-utc")).toBeNull();
      open({ schedule: stalled.schedule });
      expect(screen.queryByTestId("duty-on-utc")).toBeNull();
      open({}, { ...argus, runsOn: "cloud:org-1:ws-1" } as Bot);
      expect(screen.queryByTestId("duty-on-utc")).toBeNull();
    });

    it("says it of an hourly duty where the clock is half an hour apart", () => {
      vi.mocked(Date.prototype.getTimezoneOffset).mockReturnValue(-330);
      open({ schedule: { kind: "cron", cron: "0 * * * *", weekdays: [], timezone: "UTC", dtstart: "2026-01-01T00:00:00Z" } as Automation["schedule"] });
      expect(screen.getByTestId("duty-on-utc")).toBeTruthy();
    });

    it("offers no save for a duty whose command was not read yet", () => {
      open({ quarantinedShellApproval: true } as Partial<Automation>);
      expect(screen.getByTestId("duty-on-utc")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Use this computer's time" })).toBeNull();
    });
  });

  it("shows and keeps every day of a weekly duty, and never leaves it without one", async () => {
    mocks.automations = { ...mocks.automations, automations: [{ ...stalled, schedule: { kind: "preset", preset: "weekly", hour: 9, minute: 0, weekdays: ["MO", "TH"], timezone: "UTC", dtstart: "2026-01-01T00:00:00Z" } }] };
    render(<BotDuties bot={argus} onOpenSession={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Stalled sessions" }));
    fireEvent.click(screen.getByTestId("duty-edit"));
    const day = (name: string) => within(screen.getByRole("group", { name: "Days" })).getByRole("button", { name });
    const pressed = () => within(screen.getByRole("group", { name: "Days" })).getAllByRole("button", { pressed: true }).map((button) => button.getAttribute("aria-label"));
    expect(pressed()).toEqual(["Monday", "Thursday"]);
    fireEvent.click(day("Monday"));
    fireEvent.click(day("Thursday"));
    expect(pressed()).toEqual(["Thursday"]);
    fireEvent.click(day("Tuesday"));
    fireEvent.click(screen.getByTestId("duty-save"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.objectContaining({ input: expect.objectContaining({ schedule: expect.objectContaining({ weekdays: ["TU", "TH"] }) }) })));
  });

  it("removes a duty only once confirmed", async () => {
    render(<BotDuties bot={argus} onOpenSession={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Release readiness" }));
    expect(screen.getByText("Release readiness")).toBeTruthy();
    expect(screen.getByText("Watcher's role, at hire")).toBeTruthy();
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Remove Release readiness" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
    expect(mocks.invoke).not.toHaveBeenCalledWith("bot_duty_delete", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Remove Release readiness" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_delete", { id: "b1", dutyId: "d3" }));
  });
});

const RESTART = "runtime_restart_required:e1: The TerminalX runtime that is running was not started by this window, so it cannot confirm that you asked. Restarting stops what it runs: Argus's chat.";

describe("a duty's changes when the runtime cannot confirm them (PRO-471 review 1)", () => {
  it("offers Restart runtime, and saves the same draft once it has restarted", async () => {
    render(<BotDuties bot={argus} onOpenSession={() => {}} />);
    fireEvent.click(screen.getByTestId("duty-add"));
    const editor = screen.getByTestId("duty-editor");
    fireEvent.change(within(editor).getByPlaceholderText("Queue time on main"), { target: { value: "Watch CI" } });
    fireEvent.change(within(editor).getByPlaceholderText(/Say which jobs are slow/), { target: { value: "Say what broke." } });
    let first = true;
    const answer = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "bot_duty_save" && first) { first = false; throw RESTART; }
      return answer(command, args);
    });
    fireEvent.click(within(editor).getByTestId("duty-save"));
    const alert = await within(editor).findByRole("alert");
    expect(alert.textContent).toMatch(/cannot confirm that you asked/);
    expect(alert.textContent).not.toMatch(/runtime_restart_required/);
    expect((within(editor).getByPlaceholderText("Queue time on main") as HTMLInputElement).value).toBe("Watch CI");
    fireEvent.click(within(alert).getByRole("button", { name: /Restart runtime/ }));
    await waitFor(() => expect(mocks.restart).toHaveBeenCalledWith("e1", RESTART));
    await waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === "bot_duty_save")).toHaveLength(2));
    const [, second] = mocks.invoke.mock.calls.filter(([command]) => command === "bot_duty_save");
    expect(second[1]).toMatchObject({ id: "b1", dutyId: null, input: { name: "Watch CI", prompt: "Say what broke." } });
  });

  it("offers Restart runtime on Try it, and tries the check again once it has restarted", async () => {
    render(<BotDuties bot={argus} onOpenSession={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Stalled sessions" }));
    fireEvent.click(screen.getByTestId("duty-edit"));
    const editor = screen.getByTestId("duty-editor");
    const answer = mocks.invoke.getMockImplementation()!;
    let first = true;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "bot_duty_try_check" && first) { first = false; throw RESTART; }
      return answer(command, args);
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Try it" }));
    const alert = await within(editor).findByRole("alert");
    expect(alert.textContent).toMatch(/cannot confirm that you asked/);
    expect(alert.textContent).not.toMatch(/runtime_restart_required/);
    fireEvent.click(within(alert).getByRole("button", { name: /Restart runtime/ }));
    await waitFor(() => expect(mocks.restart).toHaveBeenCalledWith("e1", RESTART));
    await waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === "bot_duty_try_check")).toHaveLength(2));
    expect(await within(editor).findByText(/Nothing new: the run would end here/)).toBeTruthy();
    expect(within(editor).queryByRole("alert")).toBeNull();
  });

  it("sends a failed Run now again after the restart", async () => {
    render(<BotDuties bot={argus} onOpenSession={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Stalled sessions" }));
    const answer = mocks.invoke.getMockImplementation()!;
    let first = true;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "bot_duty_run" && first) { first = false; throw RESTART; }
      return answer(command, args);
    });
    fireEvent.click(screen.getByTestId("duty-run"));
    fireEvent.click(await screen.findByRole("button", { name: /Restart runtime/ }));
    await waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === "bot_duty_run")).toHaveLength(2));
  });
});

describe("a duty's first check (PRO-471 review 1)", () => {
  it("is tried in the duty's own folder, as you, and says so", async () => {
    render(<BotDuties bot={argus} onOpenSession={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Stalled sessions" }));
    fireEvent.click(screen.getByTestId("duty-edit"));
    const editor = screen.getByTestId("duty-editor");
    expect(within(editor).getByText(/Runs as you, not as Argus: in an empty folder of the duty's own, never in Argus's home, which is in \$TERMINALX_BOT_HOME/)).toBeTruthy();
    fireEvent.click(within(editor).getByRole("button", { name: "Try it" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_try_check", { id: "b1", dutyId: "d1", precheck: { command: "gh run list --status failure", timeoutSeconds: 30 } }));
    expect(screen.queryByTestId("duty-home-file")).toBeNull();
    fireEvent.change(within(editor).getByPlaceholderText(/gh pr list/), { target: { value: "sh \"$TERMINALX_BOT_HOME/check.sh\"" } });
    expect(screen.getByTestId("duty-home-file").textContent).toMatch(/runs a file in Argus's home, which Argus can change/);
  });

  it("says on removal that its runs go with it and its note stays", async () => {
    render(<BotDuties bot={argus} onOpenSession={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Release readiness" }));
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Remove Release readiness" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ body: "Argus stops doing it, and its runs are removed with it. Its note stays in Argus's home." })));
  });
});

describe("duties that wake on an event (PRO-472)", () => {
  const savedInput = () => mocks.invoke.mock.calls.find(([command]) => command === "bot_duty_save")![1].input;
  const fill = (editor: HTMLElement) => {
    fireEvent.change(within(editor).getByPlaceholderText("Queue time on main"), { target: { value: "Review each pull request" } });
    fireEvent.change(within(editor).getByPlaceholderText(/Say which jobs are slow/), { target: { value: "Review it." } });
  };
  const tile = (label: string) => screen.getAllByTestId("duty-wake").find((value) => value.textContent?.trim().startsWith(label))!;

  it("lists what wakes an event duty and that it runs on an event", () => {
    const reviews = duty("d6", "Review each pull request", { eventTrigger: { source: { kind: "githubPullRequest", repo: "acme/widgets", events: ["opened"], labels: [] }, pollIntervalMinutes: 5, maxRunsPerTick: 1 }, created: "2026-11-20T13:00:00Z" });
    const handoffs = duty("d7", "Take hand-offs", { eventTrigger: { source: { kind: "botMessage", from: ["b2"], kinds: ["handoff"] }, pollIntervalMinutes: 1, maxRunsPerTick: 1 } as unknown as Automation["eventTrigger"], created: "2026-11-20T14:00:00Z" });
    mocks.automations = { ...mocks.automations, automations: [reviews, handoffs] };
    render(<BotDuties bot={argus} onOpenSession={() => {}} />);
    const rows = screen.getAllByTestId("duty-row").map((row) => row.textContent);
    expect(rows[0]).toContain("GitHub · PR opened");
    expect(rows[0]).toContain("Next: on event");
    expect(rows[1]).toContain("Atlas · handoff");
    fireEvent.click(screen.getByRole("button", { name: "Review each pull request" }));
    const page = screen.getByTestId("bot-duty");
    expect(within(page).getAllByTestId("duty-step")[0].textContent).toContain("Wakes on an event");
    expect(page.textContent).toContain("On event");
    expect(page.textContent).not.toContain("9999");
  });

  it("adds a duty that wakes on a pull request, then on a mention of the bot, from the GitHub tile", async () => {
    tab();
    fireEvent.click(tile("GitHub"));
    const editor = screen.getByTestId("duty-editor");
    fill(editor);
    expect(within(editor).queryByText("New runs per tick")).toBeNull();
    const save = within(editor).getByTestId("duty-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(within(editor).getByPlaceholderText("owner/repo"), { target: { value: "acme/widgets" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(within(editor).getByTestId("duty-wake-kind"));
    fireEvent.click(screen.getByRole("option", { name: "A comment mentions the bot" }));
    expect((within(editor).getByPlaceholderText("owner/repo") as HTMLInputElement).value).toBe("acme/widgets");
    expect(within(editor).getByTestId("duty-wake-note").textContent).toContain("never as instructions");
    fireEvent.click(save);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.anything()));
    expect(savedInput().wake).toMatchObject({ source: { kind: "githubMention", repo: "acme/widgets", handle: "argus" }, maxRunsPerTick: 1 });
  });

  it("wakes on a mention only from the repository's members unless anyone is chosen, with a warning", async () => {
    tab();
    fireEvent.click(tile("GitHub"));
    const editor = screen.getByTestId("duty-editor");
    fill(editor);
    fireEvent.change(within(editor).getByPlaceholderText("owner/repo"), { target: { value: "acme/widgets" } });
    fireEvent.click(within(editor).getByTestId("duty-wake-kind"));
    fireEvent.click(screen.getByRole("option", { name: "A comment mentions the bot" }));
    const only = within(editor).getByTestId("duty-wake-only-from");
    expect(only.getAttribute("data-value")).toBe("members");
    expect(within(editor).getByTestId("duty-wake-untrusted").textContent).toContain("can be untrusted");
    expect(within(editor).queryByTestId("duty-wake-anyone-warning")).toBeNull();
    fireEvent.click(only);
    fireEvent.click(screen.getByRole("option", { name: "Anyone who can comment" }));
    expect(within(editor).getByTestId("duty-wake-anyone-warning").textContent).toContain("anyone can wake this bot");
    fireEvent.click(within(editor).getByTestId("duty-save"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.anything()));
    expect(savedInput().wake.source).toMatchObject({ kind: "githubMention", onlyFrom: "anyone" });
  });

  it("shows a wake kind it does not know read-only, whatever its name, and keeps it", async () => {
    const newer = duty("d8", "Watch discussions", { eventTrigger: { source: { kind: "githubDiscussion", repo: "acme/widgets" }, pollIntervalMinutes: 5, maxRunsPerTick: 1 } as unknown as Automation["eventTrigger"] });
    mocks.automations = { ...mocks.automations, automations: [newer] };
    render(<BotDuties bot={argus} onOpenSession={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Watch discussions" }));
    fireEvent.click(screen.getByTestId("duty-edit"));
    const editor = screen.getByTestId("duty-editor");
    expect(within(editor).queryByRole("radiogroup", { name: "Wakes on" })).toBeNull();
    expect(within(editor).queryByTestId("duty-wake-kind")).toBeNull();
    expect(editor.textContent).toContain("An event this version does not know");
    fireEvent.click(within(editor).getByTestId("duty-save"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.anything()));
    expect(savedInput().wake.source).toEqual({ kind: "githubDiscussion", repo: "acme/widgets" });
  });

  it("adds a Linear issue duty that never comments on the issue", async () => {
    tab();
    fireEvent.click(tile("Linear"));
    const editor = screen.getByTestId("duty-editor");
    fill(editor);
    expect(within(editor).queryByText("Report back")).toBeNull();
    await waitFor(() => expect((within(editor).getByTestId("duty-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(editor).getByTestId("duty-save"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.anything()));
    expect(savedInput().wake.source).toMatchObject({ kind: "linearIssue", teamId: "t1", report: { comment: false, commentOnFailure: false } });
  });

  it("adds one that wakes on another bot's hand-off, and one that waits until a file changes", async () => {
    tab();
    fireEvent.click(tile("Another bot"));
    let editor = screen.getByTestId("duty-editor");
    fill(editor);
    fireEvent.click(within(editor).getByLabelText("Atlas"));
    fireEvent.click(within(editor).getByLabelText("Hand-off"));
    expect(editor.textContent).toContain("terminalx bots message argus");
    fireEvent.click(within(editor).getByTestId("duty-save"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.anything()));
    expect(savedInput().wake.source).toEqual({ kind: "botMessage", from: ["b2"], kinds: ["handoff"] });

    cleanup();
    mocks.invoke.mockClear();
    tab();
    fireEvent.click(tile("Wait until"));
    editor = screen.getByTestId("duty-editor");
    fill(editor);
    fireEvent.click(within(editor).getByRole("radio", { name: "A file" }));
    const save = within(editor).getByTestId("duty-save") as HTMLButtonElement;
    const path = within(editor).getByPlaceholderText("/Users/you/notes/release.md");
    fireEvent.change(path, { target: { value: "notes.md" } });
    expect(save.disabled).toBe(true);
    fireEvent.change(path, { target: { value: "/Users/me/notes.md" } });
    expect(within(editor).getByTestId("duty-watch-file-trust").textContent).toContain("Starts automatically when this file changes");
    fireEvent.click(save);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.anything()));
    expect(savedInput().wake.source).toEqual({ kind: "watch", target: "file", value: "/Users/me/notes.md" });

    // Opting in to approval persists requireApproval: true on the watched file source.
    cleanup();
    mocks.invoke.mockClear();
    tab();
    fireEvent.click(tile("Wait until"));
    editor = screen.getByTestId("duty-editor");
    fill(editor);
    fireEvent.click(within(editor).getByRole("radio", { name: "A file" }));
    fireEvent.change(within(editor).getByPlaceholderText("/Users/you/notes/release.md"), { target: { value: "/Users/me/shared.md" } });
    fireEvent.click(within(editor).getByTestId("duty-watch-file-approval-switch"));
    expect(within(editor).getByTestId("duty-watch-file-trust").textContent).toContain("Asks for your approval before running");
    fireEvent.click(within(editor).getByTestId("duty-save"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.anything()));
    expect(savedInput().wake.source).toEqual({ kind: "watch", target: "file", value: "/Users/me/shared.md", requireApproval: true });
  });

  it("adds one that wakes on a Slack direct message, then on a mention in Slack, and lists them", async () => {
    tab();
    fireEvent.click(tile("Slack"));
    const editor = screen.getByTestId("duty-editor");
    fill(editor);
    const kinds = within(editor).getByTestId("duty-wake-kind");
    expect(kinds.getAttribute("data-value")).toBe("slackMessage");
    fireEvent.click(kinds);
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "A Slack direct message to the bot",
      "The bot is mentioned in Slack",
    ]);
    expect(within(editor).getByTestId("duty-wake-untrusted").textContent).toContain("wakes only for people Argus accepts in Slack, as its chat does");
    expect(within(editor).getByTestId("duty-wake-untrusted").textContent).toContain("can still be untrusted");
    fireEvent.click(screen.getByRole("option", { name: "The bot is mentioned in Slack" }));
    expect(kinds.getAttribute("data-value")).toBe("slackMention");
    fireEvent.click(within(editor).getByTestId("duty-save"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.anything()));
    expect(savedInput().wake).toMatchObject({ source: { kind: "slackMention" }, pollIntervalMinutes: 1, maxRunsPerTick: 1 });

    cleanup();
    const direct = duty("d10", "Answer Slack", { eventTrigger: { source: { kind: "slackMessage" }, pollIntervalMinutes: 1, maxRunsPerTick: 1 } as unknown as Automation["eventTrigger"] });
    const mentioned = duty("d11", "Answer mentions", { eventTrigger: { source: { kind: "slackMention" }, pollIntervalMinutes: 1, maxRunsPerTick: 1 } as unknown as Automation["eventTrigger"], created: "2026-11-20T14:00:00Z" });
    mocks.automations = { ...mocks.automations, automations: [direct, mentioned] };
    render(<BotDuties bot={argus} onOpenSession={() => {}} />);
    const rows = screen.getAllByTestId("duty-row").map((row) => row.textContent);
    expect(rows[0]).toContain("Slack · direct message");
    expect(rows[1]).toContain("Slack · mentioned");
  });

  it("switches an event duty back to a schedule", async () => {
    tab();
    fireEvent.click(tile("Another bot"));
    const editor = screen.getByTestId("duty-editor");
    fill(editor);
    fireEvent.click(within(editor).getByRole("radio", { name: "A schedule" }));
    fireEvent.click(within(editor).getByTestId("duty-save"));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_save", expect.anything()));
    expect(savedInput().wake).toBeNull();
  });
});

describe("a duty's page after review (PRO-492)", () => {
  it("opens a duty just saved or copied, before the store lists it, rather than going back to the list", async () => {
    tab();
    fireEvent.click(screen.getByTestId("duty-add"));
    const editor = screen.getByTestId("duty-editor");
    fireEvent.change(within(editor).getByPlaceholderText("Queue time on main"), { target: { value: "Watch CI" } });
    fireEvent.change(within(editor).getByPlaceholderText(/Say which jobs are slow/), { target: { value: "Say what broke." } });
    fireEvent.click(within(editor).getByTestId("duty-save"));
    // The store does not list d4 yet: its page opens on what the save answered.
    const page = await screen.findByTestId("bot-duty");
    expect(within(page).getByRole("heading", { level: 2 }).textContent).toContain("Watch CI");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId("bot-duty")).toBeTruthy();

    cleanup();
    tab();
    fireEvent.click(screen.getByRole("button", { name: "Stalled sessions" }));
    fireEvent.click(within(screen.getByTestId("bot-duty")).getByRole("button", { name: "Duplicate" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("bot_duty_duplicate", { id: "b1", dutyId: "d1" }));
    await waitFor(() => expect(screen.getByTestId("bot-duty")).toBeTruthy());
    expect(screen.queryByTestId("duty-add")).toBeNull();
  });

  it("shows the model its runs use, the bot's own, and its last run as the one still going", () => {
    mocks.bots = { ...mocks.bots, bots: [{ ...argus, model: "claude-opus-5-5" }, atlas] };
    mocks.automations = {
      ...mocks.automations,
      automations: [{ ...stalled, model: "an-old-model" }],
      runs: { d1: [run("d1", { status: "cancelled", error: "Skipped: its last run is still going.", endedAt: today(13, 30) }), run("d1", { status: "running", endedAt: undefined })] },
    };
    render(<BotDuties bot={{ ...argus, model: "claude-opus-5-5" }} onOpenSession={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Stalled sessions" }));
    const page = screen.getByTestId("bot-duty");
    expect(page.textContent).toContain("claude-opus-5-5");
    expect(page.textContent).not.toContain("an-old-model");
    const lastRunCard = within(page).getAllByTestId("duty-stat").find((card) => card.textContent?.startsWith("Last run"))!;
    expect(lastRunCard.textContent).toContain("Looking…");
  });

  it("opens Telegram link dialog from the Telegram wake tile and shows S-17 shell quarantine + dynamic runsOn place", async () => {
    const quarantined = { ...stalled, quarantinedShellApproval: true } as Automation;
    const cloudBot: Bot = { ...argus, runsOn: "cloud:org-1:ws-1" };
    mocks.bots = { ...mocks.bots, bots: [cloudBot, atlas] };
    mocks.automations = { ...mocks.automations, automations: [quarantined] };
    render(<BotDuties bot={cloudBot} onOpenSession={() => {}} />);
    expect(screen.getByTestId("duty-row-quarantined").textContent).toBe("Check its command first");

    const telegramTile = screen.getAllByTestId("duty-wake").find((el) => el.textContent?.trim().startsWith("Telegram"))!;
    fireEvent.click(telegramTile);
    expect(await screen.findByTestId("bot-chat-app-dialog-telegram")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getByRole("button", { name: "Stalled sessions" }));
    const page = screen.getByTestId("bot-duty");
    expect(within(page).getByTestId("duty-quarantined-banner")).toBeTruthy();
    expect((within(page).getByTestId("duty-run") as HTMLButtonElement).disabled).toBe(true);
    expect(within(page).getByTestId("duty-aside").textContent).toContain("A cloud VM, in Argus's home");
  });

  it("renders keyboard-focusable buttons and event-driven states in BotsDuties list (U-45)", () => {
    const eventDuty = duty("d-ev", "PR check watcher", {
      eventTrigger: {
        source: { kind: "githubPullRequest", repo: "acme/app", events: ["opened"], base: null, author: null, labels: [], draft: null, fromForks: false },
        pollIntervalMinutes: 5,
        maxRunsPerTick: 1,
      },
    });
    mocks.bots = { ...mocks.bots, bots: [argus, atlas] };
    mocks.automations = { ...mocks.automations, automations: [eventDuty], runs: {} };
    render(<BotsDuties />);
    fireEvent.click(screen.getByRole("radio", { name: "List" }));
    const row = screen.getByTestId("bots-duties-row");
    const button = within(row).getByRole("button", { name: "PR check watcher" });
    expect(button.tagName).toBe("BUTTON");
    expect(row.textContent).toContain("Next: on event");
    expect(row.textContent).not.toContain("Next: soon");
    fireEvent.click(button);
    expect(screen.getByTestId("bot-duty")).toBeTruthy();
    fireEvent.click(screen.getByTestId("duty-edit"));
    expect(screen.getByTestId("duty-editor")).toBeTruthy();
  });
});

describe("duties that cannot be read", () => {
  afterEach(() => { mocks.automations = { ...mocks.automations, error: null }; });

  it("are not said to be none in the list of every bot, and can be read again", async () => {
    mocks.bots = { ...mocks.bots, bots: [argus, atlas] };
    mocks.automations = { ...mocks.automations, automations: [], runs: {}, error: "the runtime does not answer" };
    const { rerender } = render(<BotsDuties />);
    fireEvent.click(screen.getByRole("radio", { name: "List" }));
    expect(screen.getByRole("alert").textContent).toContain("the runtime does not answer");
    expect(screen.queryByText("No bot has a duty yet")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    // What was read before stays, under the reason it may be old.
    mocks.automations = { ...mocks.automations, automations: [duty("d1", "Failed jobs")] };
    rerender(<BotsDuties />);
    expect(screen.getByTestId("bots-duties-row").textContent).toContain("Failed jobs");
    expect(screen.getByTestId("duties-unreadable")).toBeTruthy();

    mocks.automations = { ...mocks.automations, automations: [], error: null };
    rerender(<BotsDuties />);
    expect(screen.getByText("No bot has a duty yet")).toBeTruthy();
    expect(screen.queryByTestId("duties-unreadable")).toBeNull();
  });

  it("are not said to be none on the bot's own tab", async () => {
    mocks.automations = { ...mocks.automations, automations: [], runs: {}, error: "the runtime does not answer" };
    render(<BotDuties bot={argus} onOpenSession={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: "List" }));
    expect((await screen.findByTestId("duties-unreadable")).textContent).toContain("the runtime does not answer");
    expect(screen.queryByText(/has no duties yet/)).toBeNull();
    expect(screen.queryByText(/Nothing has run/)).toBeNull();
  });
});
