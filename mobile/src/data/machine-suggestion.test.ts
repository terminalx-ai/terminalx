import { describe, expect, it } from "vitest";
import type { NewSessionOptions } from "./host-api";
import { moveChoices, suggestMachine, type MachineOffer } from "./machine-suggestion";
import { vitalsOf } from "./machine-vitals";
import { initialChoices } from "./new-session";

const NOW = 1_000_000;
const agent = (id: string, available = true, models = ["big", "small"]) => ({ id, name: id, available, installHint: "", effort: true, permissionModes: true, models: models.map((model, index) => ({ id: model, label: model, isDefault: index === 0, efforts: ["low", "high"], defaultEffort: "high" })) });
const options = (projects: string[], over: object = {}) => ({
  projects: projects.map((name, index) => ({ id: `${name}-${over && "at" in over ? (over as { at: string }).at : "a"}`, name, git: true, repository: `repo-${name}`, lastUsed: index === 0 })),
  agents: [agent("claude"), agent("codex")], modes: [{ id: "plan", label: "Plan" }, { id: "manual", label: "Ask" }], defaultMode: "manual", nativeCodex: false, ...over,
}) as unknown as NewSessionOptions;
const vitals = (cpuPercent: number, freeMb: number) => vitalsOf({ host: { totalMemoryMb: 32_000, availableMemoryMb: freeMb, cores: 8, cpuPercent } } as never, NOW);
const offer = (id: string, over: Partial<MachineOffer> = {}): MachineOffer => ({ id, name: id, inUse: false, transport: "direct", options: options(["api"]), vitals: vitals(5, 30_000), working: 0, ...over });
const busy = { vitals: vitals(96, 1_500), working: 4 };

describe("the machine suggested for a new session", () => {
  it("is the one with the most free, when the one in use is busy", () => {
    expect(suggestMachine([offer("here", { inUse: true, ...busy }), offer("there")], NOW)).toBe("there");
  });
  it("stays the one in use when another is only as free", () => {
    expect(suggestMachine([offer("here", { inUse: true }), offer("there")], NOW)).toBe("here");
  });
  it("is never one without the project or the agent", () => {
    const here = offer("here", { inUse: true, ...busy });
    expect(suggestMachine([here, offer("there", { options: options(["other"]) })], NOW)).toBeNull();
    expect(suggestMachine([here, offer("there", { options: options(["api"], { agents: [agent("claude", false), agent("codex")] }) })], NOW)).toBeNull();
  });
  it("is never one whose project only has the same name", () => {
    const here = offer("here", { inUse: true, ...busy });
    const named = (repository?: string) => offer("there", { options: options(["api"], { projects: [{ id: "x", name: "api", git: true, repository, lastUsed: true }] }) });
    expect(suggestMachine([here, named("another-api")], NOW)).toBeNull();
    // An older computer does not say which repository it is.
    expect(suggestMachine([here, named()], NOW)).toBeNull();
    expect(suggestMachine([here, named("repo-api")], NOW)).toBe("there");
  });
  it("does not take work away from a machine that does not say how busy it is", () => {
    expect(suggestMachine([offer("here", { inUse: true, vitals: null }), offer("there")], NOW)).toBeNull();
  });
  it("is the one that can start sessions when the one in use is away", () => {
    expect(suggestMachine([offer("there")], NOW)).toBe("there");
    expect(suggestMachine([], NOW)).toBeNull();
  });
});

it("keeps what was written and what the other machine has too, and starts the rest anew", () => {
  const from = options(["api", "web"]);
  const to = options(["docs", "api"], { at: "b", agents: [agent("claude", true, ["small"]), agent("codex")], modes: [{ id: "manual", label: "Ask" }] });
  const filled = { ...initialChoices(from), title: "Login", text: "Fix it", model: "big", mode: "plan", account: "work" };
  const moved = moveChoices(filled, from, to);
  expect([moved.title, moved.text, moved.where, moved.agent, moved.model, moved.mode, moved.account]).toEqual(["Login", "Fix it", { projectId: "api-b", useWorktree: true }, "claude", "small", "manual", null]);
  const other = (repository?: string) => options([], { projects: [{ id: "first", name: "docs", git: true, lastUsed: true }, { id: "api-b", name: "api", git: true, repository, lastUsed: false }] });
  // The person chose the machine: the name will do where the repository is not known, and not where it is another one.
  expect(moveChoices(filled, from, other()).where).toEqual({ projectId: "api-b", useWorktree: true });
  expect(moveChoices(filled, from, other("another-api")).where).toEqual({ projectId: "first", useWorktree: true });
  const gone = moveChoices({ ...filled, where: { projectId: "web-a", useWorktree: false } }, from, to);
  expect(gone.where).toEqual(initialChoices(to).where);
});
