import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cloudTicket, type CloudRun, type TicketCard } from "@terminalx/portable/tickets";
import { cloudSessionKey, type CloudProject } from "@/types/target";

const state = vi.hoisted(() => ({ cards: [] as unknown[], open: vi.fn() }));
vi.mock("@/lib/tickets", () => ({ useTicketsAtAGlance: () => ({ cards: state.cards, unread: [], inUse: true }) }));
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl: state.open }));
const { FinishedCloudTickets } = await import("./FinishedCloudTickets");
const { setPrefs } = await import("@/lib/prefs");

const ORG = "org-a";
const REPO = "https://github.com/acme/shop";
const NOW = new Date(2026, 10, 12, 15, 0);
const at = (hour: number, day = 12) => new Date(2026, 10, day, hour, 0).getTime();
const ticket = (number: number, title: string, change: object = {}, org = ORG): TicketCard => cloudTicket({ kind: "cloud", id: org }, {
  id: `run-${org}-${number}`, state: "completed", phase: "merged", scheduledFor: at(9), startedAt: at(9), finishedAt: at(10), workspaceId: `ws-${number}`, sessionId: "s",
  issue: { number, title, url: `${REPO}/issues/${number}` }, pr: { number: number + 100, url: `${REPO}/pull/${number + 100}` }, ...change,
} as unknown as CloudRun, { session: cloudSessionKey(org, `ws-${number}`, "s") })!;
const project = (...ids: string[]) => ({ workspaces: ids.map((id) => ({ item: { workspace: { id } } })) }) as unknown as CloudProject;
const rows = () => screen.queryAllByTestId("cloud-finished-ticket").map((row) => row.dataset.ticket!.split("/").at(-1));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  setPrefs({ sidebarSections: {} });
  state.open.mockReset();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("keeps a ticket that ended today, with its pull request, after its workspace has left the list", () => {
  state.cards = [ticket(42, "Add a search box")];
  expect((state.cards[0] as TicketCard).column).toBe("done");
  const view = render(<FinishedCloudTickets orgId={ORG} projects={[project("ws-42")]} />);
  // Its workspace is still listed: it has its row there.
  expect(rows()).toEqual([]);
  view.rerender(<FinishedCloudTickets orgId={ORG} projects={[project("ws-other")]} />);
  const group = screen.getByRole("group", { name: "Finished today (1)" });
  expect(within(group).getByText("Add a search box")).toBeTruthy();
  expect(within(group).getByText("#142")).toBeTruthy();
  fireEvent.click(within(group).getByRole("button", { name: /#42 Add a search box, .*opens pull request #142/ }));
  expect(state.open).toHaveBeenCalledWith(`${REPO}/pull/142`);
});

it("lists the last one first, and none of yesterday, of another organization, or that goes on", () => {
  state.cards = [
    ticket(1, "Early", { finishedAt: at(8) }), ticket(2, "Late", { finishedAt: at(14) }), ticket(3, "Yesterday", { finishedAt: at(23, 11) }),
    ticket(4, "Elsewhere", {}, "org-b"), ticket(5, "At work", { state: "working", phase: "working", finishedAt: null }),
    { ...ticket(6, "On a computer"), place: { kind: "machine", id: ORG } },
  ];
  render(<FinishedCloudTickets orgId={ORG} projects={[]} />);
  expect(rows()).toEqual(["2", "1"]);
});

it("says why one ended without a merge where the server knows it", () => {
  const ended = (number: number, change: object) => ticket(number, `Ticket ${number}`, { phase: "ended", ...change });
  state.cards = [ended(1, { state: "failed", category: "stopped-by-user" }), ended(2, { state: "failed", category: "pull-request-closed" }), ended(3, { state: "canceled" })];
  render(<FinishedCloudTickets orgId={ORG} projects={[]} />);
  const said = (number: number) => screen.getByRole("button", { name: new RegExp(`^#${number} `) }).getAttribute("aria-label");
  expect(said(1)).toContain("Ticket 1, A person stopped it, ");
  expect(said(2)).toContain("Ticket 2, Its pull request was closed without a merge, ");
  expect(said(3)).toContain("Ticket 3, Ended, ");
});

it("is not there with nothing to show, folds, and stays folded", () => {
  state.cards = [];
  const view = render(<FinishedCloudTickets orgId={ORG} projects={[]} />);
  expect(view.container.childElementCount).toBe(0);
  state.cards = [ticket(7, "Fold me")];
  view.rerender(<FinishedCloudTickets orgId={ORG} projects={[]} />);
  const button = screen.getByRole("button", { name: "Finished today (1)" });
  expect(button.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(button);
  expect(rows()).toEqual([]);
  view.unmount();
  render(<FinishedCloudTickets orgId={ORG} projects={[]} />);
  expect(screen.getByRole("button", { name: "Finished today (1)" }).getAttribute("aria-expanded")).toBe("false");
});
