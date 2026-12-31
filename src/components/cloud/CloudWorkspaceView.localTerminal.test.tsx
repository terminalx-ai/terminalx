import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceConnectionState } from "@terminalx/portable/workspace";
import type { CloudWorkspaceConnection } from "@/lib/api";

const mocks = vi.hoisted(() => ({
  ensureCloudSyncReady: vi.fn(),
  openTerminal: vi.fn(),
  closeTerminal: vi.fn(),
  panes: [] as Array<{ id: string; sessionId: string; title: string; created: string; exited: boolean; exitCode: number | null; hidden?: boolean }>,
  createCloudTerminal: vi.fn(),
}));

vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/terminal/TerminalView", () => ({
  createTerminal: vi.fn(),
  TerminalView: ({ id }: { id: string }) => <div data-testid={`terminal-view-${id}`}>Local PTY</div>,
}));
vi.mock("@/lib/cloudMirror", () => ({
  ensureCloudSyncReady: mocks.ensureCloudSyncReady,
}));
vi.mock("@/lib/terminal", () => ({
  useTerminals: () => ({ panes: mocks.panes, active: {}, selected: {}, agents: {} }),
  openTerminal: mocks.openTerminal,
  closeTerminal: mocks.closeTerminal,
}));
vi.mock("@/lib/cloudTerminals", () => ({
  useCloudTerminals: () => ({ terminals: [], selected: null, listed: true }),
  syncCloudTerminals: vi.fn(async () => []),
  followCloudTerminals: vi.fn(() => () => undefined),
  createCloudTerminal: mocks.createCloudTerminal,
  closeCloudTerminal: vi.fn(async () => undefined),
  selectCloudTerminal: vi.fn(),
  setCloudTerminalShown: vi.fn(),
  terminalErrorText: (_act: string, e: unknown) => ({ text: e instanceof Error ? e.message : String(e), details: null }),
}));
vi.mock("@/lib/cloudCollab", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloudCollab")>()),
  useCollab: () => ({ available: false, you: null, participants: [], leases: [] }),
  startCollab: vi.fn(() => () => undefined),
  effectiveYou: () => null,
  sharingKnown: () => false,
  canTypeInTerminals: () => true,
  mayUsePreviews: () => true,
  notShared: () => false,
  presenceTab: vi.fn(),
  rememberYou: vi.fn(),
}));
vi.mock("@/lib/cloudPeople", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloudPeople")>()),
  rememberPeople: vi.fn(),
}));
vi.mock("@/lib/cloudAgents", () => ({ getCloudAgents: () => ({ tabs: [] }) }));
vi.mock("@/lib/theme", () => ({ useTheme: () => ({ resolvedMode: "dark" }) }));
vi.mock("@/lib/api", () => ({
  api: { cloudWorkspaceShares: vi.fn(async () => ({ shares: [], you: null })) },
  workspaceTargetKey: (target: { kind: string; organizationId?: string; workspaceId?: string }) =>
    target.kind === "local" ? "local" : `cloud:${target.organizationId}:${target.workspaceId}`,
}));

const { WorkspaceView } = await import("./CloudWorkspaceView");

const SYNCED_ROOT = "/Users/someone/.raccoon/cloud-mirrors/org-1/ws-1/files";

const client = {
  hasCapability: vi.fn(() => false),
  onNotification: vi.fn(() => () => undefined),
  onState: vi.fn(() => () => undefined),
};

const opened = {
  connection: {
    target: { kind: "cloud", organizationId: "org-1", workspaceId: "ws-1" },
    client,
    activate: vi.fn(),
    close: vi.fn(),
  } as unknown as CloudWorkspaceConnection,
  name: "Fix login",
  provider: "hetzner",
  workspaceState: "ready",
};

const connected: WorkspaceConnectionState = {
  state: "connected",
  runtimeGeneration: 1,
  runtimeEpoch: "e1",
  runtimeVersion: "0.2.43",
  capabilities: ["pty/1", "mirror/1"],
  authority: "manage",
};

beforeEach(() => {
  mocks.panes = [];
  mocks.ensureCloudSyncReady.mockReset();
  mocks.openTerminal.mockReset();
  mocks.closeTerminal.mockReset();
  mocks.createCloudTerminal.mockReset();
  mocks.ensureCloudSyncReady.mockResolvedValue(SYNCED_ROOT);
  mocks.openTerminal.mockImplementation(async (sessionId: string, _cwd: string, _cols: number, _rows: number, opts: { title?: string }) => {
    const pane = { id: "local-pty-1", sessionId, title: opts.title ?? "Local terminal", created: "2026-11-29T00:00:00Z", exited: false, exitCode: null };
    mocks.panes = [...mocks.panes, pane];
    return pane;
  });
});

afterEach(cleanup);

describe("Cloud workspace new-terminal menu (PRO-143)", () => {
  it("offers Cloud terminal and Local terminal, waits for synced folder, and opens a local PTY labelled Local terminal", async () => {
    const { rerender } = render(<WorkspaceView opened={opened} state={connected} onOpenSession={() => {}} />);

    const trigger = screen.getByRole("button", { name: "New cloud terminal" });
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.click(trigger);

    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Cloud terminal/i })).toBeTruthy();
    const localItem = within(menu).getByRole("menuitem", { name: /Local terminal/i });
    expect(localItem).toBeTruthy();

    fireEvent.click(localItem);

    await waitFor(() => expect(mocks.ensureCloudSyncReady).toHaveBeenCalledWith({ orgId: "org-1", workspaceId: "ws-1" }));
    await waitFor(() =>
      expect(mocks.openTerminal).toHaveBeenCalledWith("cloud:org-1:ws-1", SYNCED_ROOT, 100, 30, { title: "Local terminal" }),
    );

    rerender(<WorkspaceView opened={opened} state={connected} onOpenSession={() => {}} />);
    expect(screen.getByTestId("local-synced-terminal-tab").textContent).toContain("Local terminal");
    expect(screen.getByTestId("terminal-view-local-pty-1")).toBeTruthy();
  });
});
