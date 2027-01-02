// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostApi } from "./host-api";
import { useAgentLimits } from "./use-agent-limits";

vi.mock("react-native", () => ({ AppState: { currentState: "active" } }));

let root: Root;
let shown: number[] = [];
function Probe({ api, hostId }: { api: HostApi | null; hostId: string | null }) {
  const limits = useAgentLimits(api, hostId, true);
  return <>{(shown = limits.flatMap(({ rows }) => rows.map(({ left }) => left ?? -1))).join()}</>;
}
const show = (api: HostApi | null, hostId: string | null) => act(async () => root.render(<Probe api={api} hostId={hostId} />));
beforeEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; root = createRoot(document.createElement("div")); });
afterEach(async () => { await act(async () => root.unmount()); });

const used = (usedPercent: number) => ({ revision: 1, accounts: [], windows: [{ agent: "claude", key: "five_hour", label: "5h", usedPercent, resetsAt: null, windowMinutes: 300, updatedAt: Date.now(), stale: false, source: "x" }] });

it("never shows one machine's limits as another's, though the app talks to both through one connection", async () => {
  const hasStatsResources = vi.fn(async () => true);
  const statusQuotas = vi.fn(async (): Promise<unknown> => used(93));
  const api = { hasStatsResources, statusQuotas } as unknown as HostApi;
  await show(api, "a");
  expect(shown).toEqual([7]);

  // The next one is older and does not say.
  hasStatsResources.mockResolvedValue(false);
  await show(null, "b");
  await show(api, "b");
  expect(shown).toEqual([]);

  // Another could say, and fails to.
  hasStatsResources.mockResolvedValue(true);
  statusQuotas.mockRejectedValue(new Error("no answer"));
  await show(api, "c");
  expect(shown).toEqual([]);

  // Back on the first one, what it said is its own.
  await show(api, "a");
  expect(shown).toEqual([7]);
});
