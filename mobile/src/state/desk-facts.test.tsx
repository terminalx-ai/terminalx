// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostApi, SessionSummary } from "../data/host-api";
import { stage } from "../ui/testing/kit";
import { useDeskFacts } from "./desk-facts";

const page = stage();
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function computer() {
  let changed = () => {};
  const api = {
    features: vi.fn(async () => ({ bots: 1, swarmOrchestration: 1 })), canDrive: vi.fn(async () => true),
    botsOverview: vi.fn(async () => ({ bots: { revision: 1, bots: [], unreadable: 0 }, needsYou: { entries: [], counts: [] }, team: [] })),
    runsList: vi.fn(async () => ({ runs: [{ id: "r" }] })),
    onBotsChanged: () => () => {}, onFeaturesChanged: () => () => {}, onRunsChanged: (listener: () => void) => { changed = listener; return () => { changed = () => {}; }; },
  };
  return { api: api as typeof api & HostApi, runsChanged: () => changed() };
}

it("reads the runs when they changed and not with every change of a session, and nothing while the page is away", async () => {
  const { api, runsChanged } = computer();
  const given = new Set<unknown>();
  function Page({ sessions, on }: { sessions: readonly SessionSummary[]; on: boolean }) {
    given.add(useDeskFacts([{ id: "h", api, connected: true, epoch: 1, sessions }], on).facts.h);
    return null;
  }
  await page.show(<Page sessions={[]} on />);
  await pass(1_000);
  expect([api.runsList.mock.calls.length, api.botsOverview.mock.calls.length]).toEqual([1, 1]);
  const known = given.size;
  for (let turn = 0; turn < 5; turn++) {
    await page.show(<Page sessions={[]} on />);
    await pass(1_000);
  }
  expect(api.runsList).toHaveBeenCalledTimes(1);
  expect(api.botsOverview.mock.calls.length).toBeGreaterThan(1);
  expect(given.size, "the same said again is no news").toBe(known);
  runsChanged();
  await pass(1_000);
  expect(api.runsList).toHaveBeenCalledTimes(2);

  await page.show(<Page sessions={[]} on={false} />);
  await pass(1_000);
  const asked = api.botsOverview.mock.calls.length;
  await page.show(<Page sessions={[]} on={false} />);
  runsChanged();
  await pass(5_000);
  expect([api.runsList.mock.calls.length, api.botsOverview.mock.calls.length]).toEqual([2, asked]);
});
