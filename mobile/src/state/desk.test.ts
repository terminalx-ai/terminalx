import { expect, it, vi } from "vitest";
import type { CatalogSnapshot } from "../cloud/catalog";
import { cloudWaits } from "./desk";

vi.mock("./bots", () => ({ useNow: () => 0 }));

const vm = (id: string, state: string, runtimeActivity: object | null) => ({ workspace: { id, orgId: "o", name: id, state, provider: "p", repositories: [], runtimeActivity } });
const untold = (...workspaces: object[]) => cloudWaits({ organizations: [{ organization: { orgId: "o", name: "Acme", role: "owner" }, workspaces, error: null, loaded: true }], titles: {} } as unknown as CatalogSnapshot).untold;

it("takes an idle VM at its last word: silence is how it says that nothing changed", () => {
  expect(untold(vm("idle", "running", { online: true, stale: true, activeTurns: 0, pendingApprovals: 0 }), vm("fresh", "running", { stale: false, activeTurns: 1 }), vm("off", "stopped", null))).toEqual([]);
});

it("names a VM that fell silent at work, and one that never told", () => {
  expect(untold(vm("lost", "running", { stale: true, activeTurns: 1 }), vm("asked", "running", { stale: true, pendingApprovals: 1 }), vm("mute", "running", null), vm("old", "running", { reporting: false, activeTurns: 0 }))).toEqual(["asked", "lost", "mute", "old"]);
});
