import { describe, expect, it, vi } from "vitest";
import type { MachineConnectionsState } from "@/lib/machineConnections";
import { pairedMachine } from "@/components/machines/machineFixtures.test-utils";
import { wirePipeline } from "@/test/fakeAutomationMachine";
import { adjacentSession, nextAttentionSession } from "./sessionNavigation";

// Stepping reads the real stores; only the native side and the paired machines are stood in for.
const machines = vi.hoisted(() => ({ state: { ready: false, error: null, machines: [], states: {}, attachErrors: {}, connections: {} } as MachineConnectionsState }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/machineConnections", () => ({ getMachineConnections: () => machines.state, subscribeMachineConnections: () => () => {} }));

const autopilot = vi.hoisted(() => ({ pipelines: [] as unknown[] }));
vi.mock("@/lib/machineAutomations", () => ({ getMachinePipelines: () => autopilot.pipelines, subscribeMachinePipelines: () => () => {} }));

describe("next and previous session", () => {
  const sessions = [
    { id: "old", created: "2026-11-01", modified: "2026-11-01", pinned: false },
    { id: "cloud:org:workspace:session", created: "2026-11-05", modified: "2026-11-05", pinned: false },
    { id: "pinned", created: "2026-10-01", modified: "2026-10-01", pinned: true },
    { id: "archived", created: "2026-11-06", modified: "2026-11-06", pinned: false, archived: true },
  ];
  it("includes local and cloud sessions, skips archives, and wraps in sidebar order", () => {
    expect(adjacentSession(sessions, "pinned", 1)).toBe("cloud:org:workspace:session");
    expect(adjacentSession(sessions, "old", 1)).toBe("pinned");
    expect(adjacentSession(sessions, "pinned", -1)).toBe("old");
  });
  it("keeps sidebar message order when renaming changes modified, using created only without a message", () => {
    const conversations = [
      { id: "A", created: "2026-10-01", lastMessageAt: "2026-11-03", modified: "2026-11-03", pinned: false },
      { id: "B", created: "2026-10-02", lastMessageAt: "2026-11-02", modified: "2026-11-06", pinned: false },
      { id: "C", created: "2026-11-01", lastMessageAt: null, modified: "2026-11-01", pinned: false },
    ];
    expect(adjacentSession(conversations, "A", 1)).toBe("B");
    expect(adjacentSession(conversations, "C", -1)).toBe("B");
    expect(adjacentSession(conversations, "B", 1)).toBe("C");
  });
  it("enters at either end when no session is selected and handles empty lists", () => {
    expect(adjacentSession(sessions, null, 1)).toBe("pinned");
    expect(adjacentSession(sessions, null, -1)).toBe("old");
    expect(adjacentSession([], null, 1)).toBeNull();
    expect(adjacentSession([sessions[3]], "archived", -1)).toBeNull();
  });
});

it("cycles waiting sessions in dashboard order, without including unread or archived sessions", () => {
  const make = (id: string, status: "waiting" | "completed" | "idle", modified: string, archived = false) => ({
    id, title: id, projectPath: "/repo", cwd: "/repo", modified, archived,
    tabs: [{ harness: "claude", status, markedUnread: true }],
  });
  const sessions = [make("old", "waiting", "2026-01-01"), make("new", "waiting", "2026-01-03"), make("archived", "waiting", "2026-01-04", true), make("unread", "completed", "2026-01-05")];
  expect(nextAttentionSession(sessions, null)?.id).toBe("new");
  expect(nextAttentionSession(sessions, "new")?.id).toBe("old");
  expect(nextAttentionSession(sessions, "old")?.id).toBe("new");
  expect(nextAttentionSession([sessions[0]], "old")?.id).toBe("old");
  expect(nextAttentionSession(sessions.slice(2), null)).toBeNull();
  expect(nextAttentionSession([], null)).toBeNull();
});

it("follows custom local order in both directions while retaining recency when off", () => {
  const sessions = ["a", "b", "c", "new"].map((id) => ({ id, created: "2026-01-01", pinned: id === "a" }));
  const order = { custom: true, sessions: ["c", "b", "a"], projects: [], revision: 1 };
  expect(adjacentSession(sessions, "c", 1, order)).toBe("b");
  expect(adjacentSession(sessions, "b", -1, order)).toBe("c");
  expect(adjacentSession(sessions, "a", 1, order)).toBe("new");
  expect(adjacentSession(sessions, "a", 1, { ...order, custom: false })).toBe("b");
});

describe("sessions on paired machines (PRO-346)", () => {
  const MINI = pairedMachine({ name: "Mac mini" });
  const key = (id: string) => `machine:${MINI.machineId}:P1:${id}`;
  const runtimeSession = (id: string, status: "waiting" | "idle", lastMessageAt: string) => ({
    id, projectId: "P1", projectPath: "/x", cwd: "/x", title: id, created: "2026-11-01T00:00:00Z", modified: "2026-11-01T00:00:00Z", lastMessageAt, archived: false, pinned: false,
    tabs: [{ id: `${id}-tab`, harness: "claude", model: "", permissionMode: "default", status, created: "x", modified: "x" }],
  });

  async function boot(paired: boolean) {
    vi.resetModules();
    localStorage.clear();
    localStorage.setItem("terminalx.machineCatalog.v1", JSON.stringify({ [MINI.machineId]: {
      projects: [{ projectId: "P1", name: "terminalx", path: "/x", kind: "git", defaultBranch: "main", archived: false }],
      sessions: [runtimeSession("waits", "waiting", "2026-11-03T00:00:00Z"), runtimeSession("idle", "idle", "2026-11-02T00:00:00Z")],
      unread: [], syncedAt: 1,
    } }));
    machines.state = { ready: true, error: null, machines: paired ? [MINI] : [], states: {}, attachErrors: {}, connections: {} };
    return { navigation: await import("./sessionNavigation"), sessions: await import("./sessions") };
  }

  it("steps to a machine session that needs the reader, and opens it in its machine's view", async () => {
    const { navigation, sessions } = await boot(true);
    navigation.stepAttentionSession();
    expect(sessions.getSessionStore().selectedSessionId).toBe(key("waits"));
    navigation.stepVisibleSession(1);
    expect(sessions.getSessionStore().selectedSessionId).toBe(key("idle"));
  });

  it("steps on to one whose Autopilot run is ready to merge, though its agents rest", async () => {
    const { navigation, sessions } = await boot(true);
    autopilot.pipelines = [wirePipeline("p1", "readyToMerge", "2026-12-24T01:00:00Z", { author: { sessionId: key("idle"), tabId: "t" } })];
    try {
      navigation.stepAttentionSession();
      const first = sessions.getSessionStore().selectedSessionId;
      navigation.stepAttentionSession();
      expect([first, sessions.getSessionStore().selectedSessionId].sort()).toEqual([key("idle"), key("waits")]);
    } finally {
      autopilot.pipelines = [];
    }
  });

  it("steps to none while no machine is paired", async () => {
    const { navigation, sessions } = await boot(false);
    navigation.stepAttentionSession();
    navigation.stepVisibleSession(1);
    expect(sessions.getSessionStore().selectedSessionId).toBeNull();
  });

  it("steps down the sidebar's own list, then the machine sessions, from the row a folded session or a worker belongs to", async () => {
    const { navigation, sessions } = await boot(true);
    const local = (id: string, day: number, parent?: string) => sessions.upsertSession({ id, projectPath: "/x", cwd: "/x", title: id, created: `2026-10-0${day}`, modified: `2026-10-0${day}`, archived: false, pinned: false, worktreeRemoved: false, tabs: [], ...(parent ? { parent: { sessionId: parent } } : {}) } as never);
    local("first", 1); local("second", 9); local("third", 5); local("reviewer", 8); local("worker", 7, "second");
    const owner = Symbol("test-sidebar");
    navigation.setActiveSidebarList(owner, ["first", "second", "third"], new Map([["reviewer", "first"]]));
    const from = (id: string, direction: 1 | -1 = 1) => {
      sessions.selectSession(id);
      navigation.stepVisibleSession(direction);
      return sessions.getSessionStore().selectedSessionId;
    };
    try {
      expect(from("first")).toBe("second");
      expect(from("second")).toBe("third");
      expect(from("third")).toBe(key("waits"));
      expect(from("first", -1)).toBe(key("idle"));
      expect(from("reviewer")).toBe("second");
      expect(from("worker")).toBe("third");
    } finally {
      navigation.setActiveSidebarList(owner, null);
    }
  });

  it("uses active sidebar quick-jump slots strictly and returns null for out-of-range slots", async () => {
    const { navigation, sessions } = await boot(true);
    const owner = Symbol("test-sidebar");
    navigation.setActiveSidebarQuickJumpSlots(owner, new Map([[key("idle"), 1]]));
    try {
      expect(navigation.selectVisibleSessionAt(0)).toBe(key("idle"));
      expect(sessions.getSessionStore().selectedSessionId).toBe(key("idle"));
      // Slot 2 does not exist in active sidebar slots — must not fall through to hidden/other sessions.
      expect(navigation.selectVisibleSessionAt(1)).toBeNull();
      expect(sessions.getSessionStore().selectedSessionId).toBe(key("idle"));
    } finally {
      navigation.setActiveSidebarQuickJumpSlots(owner, null);
    }
  });
});
