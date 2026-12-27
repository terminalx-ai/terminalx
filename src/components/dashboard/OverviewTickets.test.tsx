import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DASHBOARD_PREFERENCES } from "@terminalx/portable/dashboard";
import { cloudTicket, computerTickets, oneCardEach, type CloudRun, type ComputerPipeline, type ComputerRun, type TicketPlace } from "@terminalx/portable/tickets";
import type { TicketsState } from "@/lib/tickets";
import type { SessionEntry } from "@/types/session";
import { TooltipProvider } from "@/components/ui/tooltip";
import { setPrefs } from "@/lib/prefs";
import { AgentDashboard } from "./AgentDashboard";

// Tickets on the Overview: the store that reads them is replaced, the rule that files them and the cards are the real ones.
const state = vi.hoisted(() => ({ sessions: [] as unknown[], tickets: { cards: [], unread: [], inUse: false } as unknown, dismiss: vi.fn(), select: vi.fn(), openUrl: vi.fn(), visible: new Set<string>() }));
vi.mock("@/lib/tickets", () => ({ useTickets: () => state.tickets, dismissTicket: state.dismiss }));
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl: state.openUrl }));
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => ({ sessions: state.sessions, loaded: true, projects: [], harnesses: [] }), selectSession: state.select, openNewSession: vi.fn(), archiveSession: vi.fn() }));
vi.mock("@/lib/summaries", () => ({ useSessionSummaries: () => ({ get: () => undefined, loading: false }) }));
vi.mock("@/lib/sessionRowStatus", async (original) => ({ ...(await original<object>()), useSessionRowFacts: () => ({}) }));
vi.mock("@/lib/issuePipeline", () => ({ useSessionPipelines: () => new Map(), withPipelines: (sessions: unknown[]) => sessions }));
vi.mock("@/lib/machineDashboard", async (original) => ({ ...(await original<object>()), useMachineDashboard: () => [] }));
vi.mock("@/lib/cloudDashboard", () => ({ useCloudDashboard: () => [], isCloudDashboardSession: () => false }));
vi.mock("@/lib/organizationVisibility", () => ({ useOrganizationVisibility: () => ({ visibleIds: state.visible }) }));
vi.mock("@/lib/dashboardPrs", () => ({ useDashboardPrs: () => new Map() }));
vi.mock("@/lib/cloudPeople", () => ({ usePeople: () => (id: string) => id, loadRosterIn: vi.fn(async () => []), userIdForEmail: () => null, initials: (name: string) => name.slice(0, 2).toUpperCase() }));

const NOW = new Date(2026, 10, 12, 15, 40);
const REPO = "https://github.com/acme/shop";
const HERE: TicketPlace = { kind: "here", id: "" };
const time = (hour: number, minute: number) => new Date(2026, 10, 12, hour, minute);
const issue = (number: number, title: string) => ({ identifier: `#${number}`, title, url: `${REPO}/issues/${number}` });
const TOTAL = issue(46, "Show the total in the cart");
const RECEIPT = issue(48, "Send a receipt by email");
const run = (of: typeof TOTAL, change: Partial<ComputerRun> = {}): ComputerRun => ({ runId: of.identifier, status: "completed", issue: of, startedAt: time(15, 21).toISOString(), sessionId: `s${of.identifier}`, ...change });
const pipeline = (of: typeof TOTAL, change: Partial<ComputerPipeline>): ComputerPipeline => ({ id: `p${of.identifier}`, state: "working", issue: of, author: { sessionId: `s${of.identifier}` }, created: time(15, 21).toISOString(), ...change });
const MERGED_CLOUD = cloudTicket({ kind: "cloud", id: "org" }, {
  id: "run-4", state: "completed", phase: "merged", scheduledFor: time(14, 39).getTime(), startedAt: time(14, 40).getTime(), finishedAt: time(14, 42).getTime(), awakeSeconds: 310, costMicros: 1420,
  issue: { number: 44, title: "Sort the orders by date", url: `${REPO}/issues/44` }, pr: { number: 45, url: `${REPO}/pull/45` },
} as CloudRun, { spend: { currency: "USD", mixed: false } })!;
const session = (id: string, title: string, status = "idle", change: Partial<SessionEntry> = {}) => ({
  id, title, projectPath: "/api", cwd: "/api", worktreeRemoved: false, created: time(15, 0).toISOString(), modified: time(15, 0).toISOString(), lastMessageAt: time(15, 0).toISOString(), hasMessages: true, archived: false, pinned: false,
  tabs: [{ id: `${id}-t`, harness: "claude", status, created: "", modified: "", model: "", permissionMode: "auto" }], ...change,
});
const tickets = (cards: TicketsState["cards"], unread: TicketsState["unread"] = []) => { state.tickets = { cards: oneCardEach(cards), unread, inUse: true }; };
const show = () => render(<TooltipProvider><AgentDashboard /></TooltipProvider>);
const column = (name: string) => within(screen.getByRole("region", { name }));
const titles = (name: string) => column(name).queryAllByRole("article").map((card) => card.querySelector("button")!.textContent);
/** The Filter button, on one of its lines, then a choice of it. */
const filter = async (line: string, choice?: string) => {
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Filter/ }), { button: 0, ctrlKey: false, pointerType: "mouse" });
  if (!choice) {
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: line }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    return;
  }
  fireEvent.click(await screen.findByRole("menuitem", { name: new RegExp(`^${line}`) }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: choice }));
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  localStorage.clear();
  setPrefs({ dashboard: { ...DEFAULT_DASHBOARD_PREFERENCES, view: "board" } });
  state.sessions = [];
  state.tickets = { cards: [], unread: [], inUse: false };
  state.visible = new Set();
  state.select.mockClear();
  state.openUrl.mockClear();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("says nothing of tickets where no place works on them", () => {
  state.sessions = [session("a", "A chat")];
  show();
  expect(screen.queryByRole("group", { name: "Tickets today" })).toBeNull();
  fireEvent.pointerDown(screen.getByRole("button", { name: "Filter" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
  expect(screen.queryByRole("menuitemcheckbox", { name: "Only tickets" })).toBeNull();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(titles("Done")).toEqual(["A chat"]);
});

describe("on the board", () => {
  it("has one card for each ticket in its column, in place of its author's and reviewer's sessions", () => {
    tickets([...computerTickets(HERE, [run(TOTAL), run(RECEIPT)], [
      pipeline(TOTAL, { state: "readyToMerge", stage: "merge", note: "Automatic merge is off for this issue.", pr: { number: 49, url: `${REPO}/pull/49` } }),
      pipeline(RECEIPT, { stage: "review", reviewer: { sessionId: "reviewer" } }),
    ]), MERGED_CLOUD]);
    state.sessions = [session("s#46", "#46 Show the"), session("s#48", "#48 Send"), session("reviewer", "Review #48", "in_progress"), session("mine", "Another chat")];
    show();
    expect([titles("Needs you"), titles("Working"), titles("Done"), titles("Not started")]).toEqual([[TOTAL.title], [RECEIPT.title], ["Another chat", "Sort the orders by date"], []]);
    const ready = column("Needs you").getByRole("article");
    expect(ready.textContent).toContain("Ready to merge");
    expect(ready.textContent).toContain("Automatic merge is off for this issue.");
    const merged = column("Done").getAllByRole("article")[1]!;
    for (const words of ["#44", "Cloud", "Merged", "#45", "Awake 5 min · $0.0014", "shop"]) expect(merged.textContent).toContain(words);
    expect(screen.getByRole("group", { name: "Tickets today" }).textContent).toContain("3 tickets today1 waiting for you · 1 working · 1 merged");
  });

  it("opens the session where there is one, and the pull request after the workspace is archived", () => {
    tickets([...computerTickets(HERE, [run(RECEIPT, { status: "running" })], []), MERGED_CLOUD]);
    state.sessions = [session("s#48", "#48 Send", "in_progress")];
    show();
    fireEvent.click(column("Working").getByRole("button", { name: /^Ticket #48 .*, Working, opens its session$/ }));
    expect(state.select).toHaveBeenCalledWith("s#48");
    fireEvent.click(column("Done").getByRole("button", { name: /^Ticket #44 .*, Merged, opens its pull request$/ }));
    expect(state.openUrl).toHaveBeenCalledWith(`${REPO}/pull/45`);
  });

  it("goes from card to card with the arrows, tickets and sessions alike, and opens with Enter", () => {
    tickets(computerTickets(HERE, [run(RECEIPT, { status: "running" })], []));
    state.sessions = [session("s#48", "#48 Send", "in_progress"), session("mine", "Another chat")];
    show();
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe(RECEIPT.title);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(document.activeElement?.textContent).toBe("Another chat");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(state.select).toHaveBeenCalledWith("s#48");
  });

  it("finds a ticket by its number, and by the branch of a session it stands for", () => {
    tickets([...computerTickets(HERE, [run(RECEIPT, { status: "running" })], []), MERGED_CLOUD]);
    state.sessions = [session("s#48", "#48 Send", "in_progress", { branch: "8-send-receipt" })];
    show();
    const search = (value: string) => fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value } });
    search("#44");
    expect([titles("Working"), titles("Done")]).toEqual([[], ["Sort the orders by date"]]);
    search("8-send-receipt");
    expect([titles("Working"), titles("Done")]).toEqual([[RECEIPT.title], []]);
  });

  it("keeps a ticket that failed under Needs you with why, and lets a person dismiss it", () => {
    tickets(computerTickets(HERE, [run(RECEIPT, { status: "failed", error: "The agent could not start.", endedAt: new Date(2026, 10, 10, 9, 0).toISOString() })], []));
    show();
    const card = column("Needs you").getByRole("article");
    for (const words of ["Failed", "The agent could not start."]) expect(card.textContent).toContain(words);
    fireEvent.click(within(card).getByRole("button", { name: `Dismiss #48 ${RECEIPT.title}` }));
    expect(state.dismiss).toHaveBeenCalledWith("here::#48");
    expect(state.openUrl).not.toHaveBeenCalled();
  });

  it("is found by any run on it, and names where the others are", () => {
    const ready = computerTickets(HERE, [run(TOTAL)], [pipeline(TOTAL, { state: "readyToMerge" })]);
    const second = computerTickets({ kind: "machine", id: "srv" }, [run(TOTAL, { runId: "two", status: "running", sessionId: "two", startedAt: time(15, 30).toISOString() })], []);
    tickets([...ready, ...second]);
    show();
    expect([titles("Needs you"), titles("Working")]).toEqual([[TOTAL.title], []]);
    expect(column("Needs you").getByRole("article").textContent).toContain("1 other run: A paired machine");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "paired" } });
    expect(titles("Needs you")).toEqual([TOTAL.title]);
  });

  it("keeps an archived session in the archive's list, where no ticket stands for it", async () => {
    tickets(computerTickets(HERE, [run(TOTAL)], [pipeline(TOTAL, { state: "merged", merged: { at: time(15, 28).toISOString(), by: "person" } })]));
    state.sessions = [session("s#46", "#46 Show the", "idle", { archived: true })];
    show();
    expect(column("Done").getByRole("article").textContent).toContain("Merged by a person");
    await filter("Archived", "Only these");
    expect(titles("Archived")).toEqual(["#46 Show the"]);
  });
});

describe("what it cannot know", () => {
  it("says that a ticket which goes on may have moved since its machine was last read", () => {
    tickets([{ ...computerTickets(HERE, [run(TOTAL)], [pipeline(TOTAL, { state: "readyToMerge" })])[0]!, asOf: time(15, 30).getTime() }]);
    show();
    expect(column("Needs you").getByRole("article").textContent).toContain("It may have moved on since.");
  });

  it("says since when a ticket is as it stands, which place is away, and that a hidden organization is in", () => {
    tickets([{ ...MERGED_CLOUD, asOf: time(15, 30).getTime() }], [
      { place: { kind: "machine", id: "gone" }, why: "away", asOf: time(15, 10).getTime(), blank: false }, { place: { kind: "cloud", id: "org" }, why: "asking", asOf: null, blank: true }, { place: { kind: "machine", id: "new" }, why: "away", asOf: null, blank: true },
    ]);
    show();
    const clock = (hour: number, minute: number) => time(hour, minute).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    expect(column("Done").getByRole("article").textContent).toMatch(`Last read ${clock(15, 30)}.`);
    expect(column("Done").getByRole("article").textContent).not.toContain("moved on");
    const day = screen.getByRole("group", { name: "Tickets today" }).textContent;
    expect(day).toContain(`A paired machine is not connected, last read ${clock(15, 10)}`);
    expect(day).toContain("A paired machine is not connected: its tickets appear again when it is");
    expect(day).toContain("hidden in the sidebar");
    expect(day).not.toContain("could not be read");
  });

  it("marks as new what ended since the Overview was last left", () => {
    tickets([MERGED_CLOUD]);
    vi.setSystemTime(time(14, 0));
    show().unmount();
    vi.setSystemTime(NOW);
    const second = show();
    expect(column("Done").getByText("New")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Tickets today" }).textContent).toContain("1 new since you looked");
    second.unmount();
    show();
    expect(column("Done").queryByText("New")).toBeNull();
  });
});

describe("tickets alone", () => {
  it("leaves the sessions out, and has the earlier days when asked for", async () => {
    const old = { ...MERGED_CLOUD, id: "old", key: "old", issue: issue(42, "An old one"), endedAt: new Date(2026, 10, 11, 12, 0).getTime() };
    tickets([MERGED_CLOUD, old]);
    state.sessions = [session("mine", "Another chat")];
    show();
    expect(titles("Done")).toEqual(["Another chat", "Sort the orders by date"]);
    await filter("Only tickets");
    expect(titles("Done")).toEqual(["Sort the orders by date"]);
    fireEvent.click(screen.getByRole("button", { name: "1 from earlier days" }));
    expect(titles("Done")).toEqual(["Sort the orders by date", "An old one"]);
    expect(screen.getByRole("group", { name: "Tickets today" }).textContent).toContain("1 ticket today");
  });

  it("is a table with where, how it ended, how long it took and what the machine cost", async () => {
    setPrefs({ dashboard: { ...DEFAULT_DASHBOARD_PREFERENCES, view: "table" } });
    tickets([MERGED_CLOUD, ...computerTickets(HERE, [run(RECEIPT)], [pipeline(RECEIPT, { state: "merged", merged: { at: time(15, 32).toISOString(), by: "pipeline" }, pr: { number: 50, url: `${REPO}/pull/50` } }), pipeline(TOTAL, { state: "readyToMerge" })])]);
    show();
    // Among the sessions they are rows as well.
    expect(within(screen.getByRole("table", { name: "Sessions" })).getAllByRole("row")).toHaveLength(4);
    await filter("Only tickets");
    expect(screen.getByRole("button", { name: "Remove filter: Only tickets" })).toBeTruthy();
    const rows = within(screen.getByRole("table", { name: "Tickets" })).getAllByRole("row").slice(1);
    const clock = (hour: number, minute: number) => time(hour, minute).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const cells = rows.map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));
    expect(cells[0]!.slice(0, 1).concat(cells[0]![2]!)).toEqual(["#46 Show the total in the cart", "Ready to merge"]);
    expect(cells[1]!.slice(2)).toEqual(["Merged by TerminalX", "#50", "11 min", clock(15, 32), ""]);
    expect(cells[2]!.slice(2)).toEqual(["Merged", "#45", "2 min", clock(14, 42), "Awake 5 min · $0.0014"]);
    fireEvent.keyDown(rows[2]!, { key: "Enter" });
    expect(state.openUrl).toHaveBeenCalledWith(`${REPO}/pull/45`);
  });
});
