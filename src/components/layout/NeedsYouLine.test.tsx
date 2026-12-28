import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bucketSessions, type DashboardSession } from "@/lib/dashboard";

const mocks = vi.hoisted(() => ({
  sessions: [] as unknown[], cloud: [] as unknown[], machines: [] as unknown[], pipelines: new Map<string, unknown>(),
  selected: null as string | null, open: vi.fn(),
}));
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => ({ sessions: mocks.sessions, selectedSessionId: mocks.selected }) }));
vi.mock("@/lib/cloudDashboard", () => ({ useCloudDashboard: () => mocks.cloud }));
vi.mock("@/lib/machineDashboard", () => ({ useMachineDashboard: () => mocks.machines }));
vi.mock("@/lib/organizationVisibility", () => ({ useOrganizationVisibility: () => ({ visibleIds: new Set(["org-1"]) }) }));
vi.mock("@/lib/sessionRowStatus", () => ({ useSessionRowFacts: () => ({}) }));
vi.mock("@/lib/sessionNavigation", () => ({ openAttentionSession: mocks.open }));
vi.mock("@/lib/issuePipeline", async (original) => ({ ...await original<typeof import("@/lib/issuePipeline")>(), useSessionPipelines: () => mocks.pipelines }));

const { NeedsYouLine } = await import("./NeedsYouLine");

const session = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id, title: id, projectPath: "/repos/web", cwd: "/repos/web", archived: false, modified: `2026-11-2${id.length}T10:00:00Z`, hasMessages: true,
  tabs: [{ id: `${id}-t`, harness: "claude", status }], ...extra,
}) as unknown as DashboardSession;

beforeEach(() => {
  mocks.sessions = []; mocks.cloud = []; mocks.machines = []; mocks.pipelines = new Map(); mocks.selected = null; mocks.open.mockReset();
});
afterEach(cleanup);

it("counts what Overview lists under Needs you, wherever it runs", () => {
  mocks.sessions = [session("a", "waiting"), session("bb", "idle"), session("ccc", "waiting", { archived: true }), session("dddd", "in_progress")];
  mocks.pipelines = new Map([["bb", { group: "needs" }]]);
  mocks.cloud = [session("cloud", "waiting", { orgId: "org-1" }), session("hidden", "waiting", { orgId: "org-2" })];
  mocks.machines = [session("machine", "waiting")];
  render(<NeedsYouLine />);
  expect(screen.getByTestId("needs-you-line").textContent).toContain("4 sessions need you");
  const overview = bucketSessions([mocks.sessions[0], { ...(mocks.sessions[1] as object), pipeline: { group: "needs" } }, mocks.cloud[0], mocks.machines[0]] as DashboardSession[]).needs;
  fireEvent.click(screen.getByTestId("needs-you-line"));
  expect(mocks.open.mock.calls[0][0].id).toBe(overview[0].id);
});

it("says nothing while nothing waits, or only the open one does", () => {
  mocks.sessions = [session("a", "waiting")];
  mocks.selected = "a";
  render(<NeedsYouLine />);
  expect(screen.queryByTestId("needs-you-line")).toBeNull();
});
