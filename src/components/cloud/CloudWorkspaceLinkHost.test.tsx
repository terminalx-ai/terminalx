import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus } from "@/lib/api";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(async () => () => {}),
  select: vi.fn(),
  selectSession: vi.fn(),
  activatePeer: vi.fn(),
  refresh: vi.fn(),
  copyText: vi.fn(async () => undefined),
  shortcutHandler: null as (() => void | boolean) | null,
  findWorkspace: vi.fn(),
  sessionStore: { selectedCloudWorkspace: null as string | null, selectedSessionId: null as string | null },
  account: {
    state: "signed-in",
    identity: null,
    expiresAt: null,
    lastError: null,
    organizations: [{ id: "org", name: "Acme", role: "owner", slug: "acme" }],
    context: { account: "user", scope: "scope", revision: "1" },
  } as AccountStatus,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("@/lib/clipboard", () => ({ copyText: mocks.copyText }));
vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: mocks.account }),
  getAccount: () => ({ status: mocks.account }),
  refreshAccount: vi.fn(async () => {}),
  signIn: vi.fn(),
}));
vi.mock("@/lib/cloudCatalog", () => ({
  refreshCloudWorkspaces: mocks.refresh,
  findCloudWorkspace: mocks.findWorkspace,
  getCloudCatalog: vi.fn(() => ({ orgs: {} })),
}));
vi.mock("@/lib/sessions", () => ({
  selectCloudWorkspace: mocks.select,
  selectCloudSession: mocks.selectSession,
  getSessionStore: () => mocks.sessionStore,
}));
vi.mock("@/lib/sessionTabs", () => ({
  activatePeer: mocks.activatePeer,
}));
vi.mock("@/lib/hotkeys", () => ({
  registerShortcut: (_id: string, handler: () => void | boolean) => {
    mocks.shortcutHandler = handler;
    return () => {
      mocks.shortcutHandler = null;
    };
  },
}));

import { CloudWorkspaceLinkHost } from "./CloudWorkspaceLinkHost";

const link = { org: "old-team", number: 12 };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.account.state = "signed-in";
  mocks.sessionStore.selectedCloudWorkspace = null;
  mocks.sessionStore.selectedSessionId = null;
  mocks.shortcutHandler = null;
  mocks.invoke.mockImplementation(async (command: string) =>
    command === "cloud_workspace_link_pending"
      ? link
      : command === "cloud_workspace_link_resolve"
        ? { orgId: "org", workspaceId: "ws" }
        : undefined,
  );
  mocks.refresh.mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("CloudWorkspaceLinkHost (PRO-163)", () => {
  it("opens a cold-start link only after the server resolves access and refreshes the target list", async () => {
    render(<CloudWorkspaceLinkHost />);
    await waitFor(() => expect(mocks.select).toHaveBeenCalledWith("cloud:org:ws"));
    expect(mocks.refresh).toHaveBeenCalledWith("org");
    expect(mocks.invoke).toHaveBeenCalledWith("cloud_workspace_link_clear", { link });
    expect(mocks.invoke.mock.calls.some(([name]) => /resume|create|attach/.test(name))).toBe(false);
  });

  it("retains a link through sign-in without resolving it while signed out", async () => {
    mocks.account.state = "signed-out";
    const view = render(<CloudWorkspaceLinkHost />);
    await screen.findByText("Sign in to open this workspace.");
    expect(mocks.invoke).not.toHaveBeenCalledWith("cloud_workspace_link_resolve", expect.anything());
    mocks.account.state = "signed-in";
    view.rerender(<CloudWorkspaceLinkHost />);
    await waitFor(() => expect(mocks.select).toHaveBeenCalledWith("cloud:org:ws"));
  });

  it("shows the desktop no-access screen without navigating when access is denied", async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "cloud_workspace_link_pending") return link;
      throw { code: "cloud_workspace_access_denied", message: "forbidden" };
    });
    render(<CloudWorkspaceLinkHost />);
    await screen.findByText("This workspace hasn't been shared with you");
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("shows wrong organization and not found states cleanly", async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "cloud_workspace_link_pending") return link;
      throw { code: "cloud_workspace_wrong_organization" };
    });
    const view = render(<CloudWorkspaceLinkHost />);
    await screen.findByText("You can't open this workspace");
    view.unmount();

    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "cloud_workspace_link_pending") return link;
      throw { code: "cloud_workspace_not_found" };
    });
    render(<CloudWorkspaceLinkHost />);
    await screen.findByText("Workspace not found");
  });

  it("ignores a resolve response after the host is unmounted", async () => {
    let finish!: (value: unknown) => void;
    mocks.invoke.mockImplementation(async (command: string) =>
      command === "cloud_workspace_link_pending"
        ? link
        : new Promise((resolve) => {
            finish = resolve;
          }),
    );
    const view = render(<CloudWorkspaceLinkHost />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("cloud_workspace_link_resolve", { link }));
    view.unmount();
    await act(async () => finish({ orgId: "org", workspaceId: "ws" }));
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it("copies the selected cloud workspace link via the workspace.copyLink shortcut", async () => {
    mocks.invoke.mockResolvedValue(null);
    mocks.sessionStore.selectedCloudWorkspace = "cloud:org:ws";
    mocks.findWorkspace.mockReturnValue({
      workspace: {
        id: "ws",
        orgId: "org",
        name: "api-fixes",
        number: 19,
        webUrl: "https://console.terminalx.ai/o/acme/w/19",
      },
    });
    render(<CloudWorkspaceLinkHost />);
    expect(mocks.shortcutHandler).toBeTruthy();
    await act(async () => {
      mocks.shortcutHandler?.();
    });
    expect(mocks.copyText).toHaveBeenCalledWith("https://console.terminalx.ai/o/acme/w/19");
  });

  it("opens a cloud link targeting a specific session, tab, and turn", async () => {
    const deepLink = { org: "old-team", number: 12, session: "s-1", tab: "t-2", turn: "turn-5" };
    window.location.hash = "";
    mocks.invoke.mockImplementation(async (command: string) =>
      command === "cloud_workspace_link_pending"
        ? deepLink
        : command === "cloud_workspace_link_resolve"
          ? { orgId: "org", workspaceId: "ws" }
          : undefined,
    );
    render(<CloudWorkspaceLinkHost />);
    await waitFor(() => expect(mocks.selectSession).toHaveBeenCalledWith("cloud:org:ws:s-1"));
    expect(mocks.activatePeer).toHaveBeenCalledWith("cloud:org:ws:s-1", { kind: "agent", id: "t-2" });
    expect(window.location.hash).toBe("#turn=turn-5");
    expect(mocks.select).not.toHaveBeenCalled();
  });
});
