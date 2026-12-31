import { expect, it, vi } from "vitest";
import { CloudApiError, type CloudOrgSchedule, type CloudOrgScheduleRun } from "../cloud/api";
import { readOrgTickets } from "./cloud-tickets";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60_000;
const schedule = (id: string, tickets?: object) => ({ id, updatedAt: 1, tickets }) as unknown as CloudOrgSchedule;
const run = (id: string, over: object) => ({ id, state: "running", scheduledFor: NOW, workspaceId: `vm-${id}`, issue: { number: 1, title: `Ticket ${id}`, url: `https://example.com/${id}` }, ...over }) as unknown as CloudOrgScheduleRun;
const api = (schedules: CloudOrgSchedule[], runs: CloudOrgScheduleRun[]) => ({ managesOrgSchedules: () => true, listOrgSchedules: vi.fn(async () => schedules), listOrgScheduleRuns: vi.fn(async () => runs) });

it("finds the tickets that wait for a person, with their VM, and leaves out those at work and those that failed long ago", async () => {
  const cloud = api([schedule("clock"), schedule("tickets", { needsYou: 1, working: 1 })], [
    run("asks", { phase: "needs-you", note: "Which index?" }), run("busy", { phase: "working" }), run("ready", { phase: "ready" }),
    run("broke", { state: "failed", phase: "ended", finishedAt: NOW - DAY }), run("old", { state: "failed", phase: "ended", finishedAt: NOW - 30 * DAY }),
  ]);
  const found = await readOrgTickets(cloud, "o", NOW, new Map());
  expect(found.map(({ workspaceId, card }) => [workspaceId, card.note])).toEqual([["vm-asks", "Which index?"], ["vm-ready", "Reviewed. The merge is yours."], ["vm-broke", expect.any(String)]]);
  // An automation that no ticket starts has none to ask for.
  expect(cloud.listOrgScheduleRuns).toHaveBeenCalledTimes(1);
});

it("does not read the runs again while nothing is at work and the list says what it said", async () => {
  const cloud = api([schedule("tickets", { needsYou: 0 })], []);
  const kept = new Map();
  await readOrgTickets(cloud, "o", NOW, kept);
  await readOrgTickets(cloud, "o", NOW, kept);
  expect(cloud.listOrgSchedules).toHaveBeenCalledTimes(2);
  expect(cloud.listOrgScheduleRuns).toHaveBeenCalledTimes(1);
});

it("takes what the person may not see as none of theirs, and any other failure as not read", async () => {
  const refused = (status: number) => ({ ...api([], []), listOrgSchedules: async () => { throw new CloudApiError("x", status); } });
  await expect(readOrgTickets(refused(403), "o", NOW, new Map())).resolves.toEqual([]);
  await expect(readOrgTickets(refused(503), "o", NOW, new Map())).rejects.toThrow();
});
