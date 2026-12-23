import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus, CloudWorkspaceListItem, CloudWorkspaceSnapshot } from "@/lib/api";
import { chooseMode } from "@/lib/dialogs";
import { setPrefs } from "@/lib/prefs";
import { mouseClick } from "@/test/press";

// PRO-68: the full new-workspace form, once the top of the full-window cloud
// page, is a dialog any surface opens with `openNewCloudWorkspace`.

const mocks = vi.hoisted(() => ({
  status: null as unknown as AccountStatus,
  form: [] as {
    organizationId: string;
    onOpen: (item: CloudWorkspaceListItem) => void;
    onChanged?: () => void;
    onProgress?: (snapshot: CloudWorkspaceSnapshot) => void;
  }[],
  refreshCloudCatalog: vi.fn(async () => undefined),
  applyCloudSnapshot: vi.fn(),
  refreshAccount: vi.fn(async () => undefined),
  organizationSelect: vi.fn(async () => ({}) as AccountStatus),
  openCloudSetup: vi.fn(),
  applied: vi.fn(),
}));

vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: mocks.status, ready: true, busy: false }),
  getAccount: () => ({ status: mocks.status, ready: true, busy: false }),
  refreshAccount: mocks.refreshAccount,
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      organizationSelect: mocks.organizationSelect,
    },
  };
});
vi.mock("@/lib/cloudSetupFlow", () => ({
  openCloudSetup: mocks.openCloudSetup,
}));
vi.mock("@/lib/cloudCatalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloudCatalog")>()),
  refreshCloudCatalog: mocks.refreshCloudCatalog,
  applyCloudSnapshot: mocks.applyCloudSnapshot,
}));
vi.mock("./CloudCreateWorkspace", () => ({
  CloudCreateWorkspace: (props: (typeof mocks.form)[number]) => {
    mocks.form.push(props);
    // The form's permission picker asks about bypass as every launch surface does.
    return (
      <div data-testid="cloud-create-stub">
        <button type="button" onClick={() => chooseMode("claude", "bypassPermissions", mocks.applied)}>
          Pick bypass
        </button>
      </div>
    );
  },
}));

const { NewCloudWorkspaceDialogHost, openNewCloudWorkspace } = await import("./NewCloudWorkspaceDialog");
const { BypassDialog } = await import("@/components/session/BypassDialog");
const sessions = await import("@/lib/sessions");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.form.length = 0;
  setPrefs({ bypassConfirmed: false });
  mocks.status = {
    state: "signed-in",
    identity: { name: "A", email: "a@example.com", organization: "Acme", organizationId: "org-a" },
    expiresAt: null,
    lastError: null,
    context: { scope: "s", revision: "s:1" },
  } as AccountStatus;
});

afterEach(() => {
  act(() => openNewCloudWorkspace(false));
  cleanup();
  act(() => sessions.selectCloudWorkspace(null));
});

describe("the new cloud workspace dialog", () => {
  it("shows nothing until it is opened, passes the real organizationId (not scope hash), avoids overflow-hidden clipping, and creates nothing by opening", () => {
    render(<NewCloudWorkspaceDialogHost />);
    expect(screen.queryByTestId("cloud-new-workspace-dialog")).toBeNull();
    act(() => openNewCloudWorkspace());
    const dialog = screen.getByTestId("cloud-new-workspace-dialog");
    expect(dialog.textContent).toContain("A new machine in Acme");
    expect(dialog.className).toContain("flex-col");
    expect(dialog.className).not.toContain("overflow-hidden");
    expect(screen.getByTestId("cloud-create-stub")).toBeTruthy();
    expect(mocks.form.at(-1)!.organizationId).toBe("org-a");
    expect(mocks.form.at(-1)!.organizationId).not.toBe("s");
  });

  it("opens the created workspace in the main slot and closes", () => {
    render(<NewCloudWorkspaceDialogHost />);
    act(() => openNewCloudWorkspace());
    act(() => mocks.form.at(-1)!.onOpen({ workspace: { id: "ws-new", orgId: "org-a" } } as CloudWorkspaceListItem));
    expect(screen.queryByTestId("cloud-new-workspace-dialog")).toBeNull();
    expect(sessions.getSessionStore().selectedCloudWorkspace).toBe("cloud:org-a:ws-new");
    // The sidebar's list is read again, so the new row shows.
    expect(mocks.refreshCloudCatalog).toHaveBeenCalled();
  });

  it("is not shown while signed out", () => {
    mocks.status = { state: "signed-out", identity: null, expiresAt: null, lastError: null } as unknown as AccountStatus;
    render(<NewCloudWorkspaceDialogHost />);
    act(() => openNewCloudWorkspace());
    expect(screen.queryByTestId("cloud-new-workspace-dialog")).toBeNull();
  });

  it("stays open while the bypass question asked from its form is put away, cancelled or agreed to", async () => {
    // Mounted beside it, as AppShell mounts both.
    render(
      <>
        <NewCloudWorkspaceDialogHost />
        <BypassDialog />
      </>,
    );
    act(() => openNewCloudWorkspace());
    const question = async () => {
      mouseClick(screen.getByRole("button", { name: "Pick bypass" }));
      return screen.findByRole("dialog", { name: /run without asking/ });
    };
    const answered = async () => {
      await waitFor(() => expect(screen.queryByRole("dialog", { name: /run without asking/ })).toBeNull());
      expect(screen.getByTestId("cloud-new-workspace-dialog")).toBeTruthy();
    };

    fireEvent.keyDown(await question(), { key: "Escape" });
    await answered();
    mouseClick(within(await question()).getByRole("button", { name: "Cancel" }));
    await answered();
    expect(mocks.applied).not.toHaveBeenCalled();
    mouseClick(within(await question()).getByRole("button", { name: "Bypass permissions" }));
    await answered();
    expect(mocks.applied).toHaveBeenCalledWith("bypassPermissions");
  });

  it("automatically selects a cloud-enabled organization when no active default organization is set instead of failing with account_organization_unavailable", async () => {
    mocks.status = {
      state: "signed-in",
      identity: { name: "A", email: "a@example.com", organization: null, organizationId: null },
      expiresAt: null,
      lastError: null,
      context: { scope: "s-none", revision: "s-none:1" },
      organizations: [
        { id: "org-cloud", name: "Cloud Co", slug: "cloud-co", role: "owner", cloud: { enabled: true } },
      ],
    } as AccountStatus;

    let resolveSelect!: () => void;
    mocks.organizationSelect.mockImplementationOnce(
      () => new Promise<AccountStatus>((resolve) => { resolveSelect = () => resolve(mocks.status); }),
    );
    mocks.refreshAccount.mockImplementationOnce(async () => {
      mocks.status = {
        ...mocks.status,
        identity: { name: "A", email: "a@example.com", organization: "Cloud Co", organizationId: "org-cloud" },
        context: { scope: "s-cloud", revision: "s-cloud:2" },
      } as AccountStatus;
    });

    const view = render(<NewCloudWorkspaceDialogHost />);
    act(() => openNewCloudWorkspace());

    const dialog = screen.getByTestId("cloud-new-workspace-dialog");
    expect(dialog.textContent).toContain("A new machine in Cloud Co");
    expect(screen.queryByTestId("cloud-create-stub")).toBeNull();
    expect(screen.getByTestId("cloud-new-workspace-org-activation").textContent).toContain("Preparing Cloud Co");
    expect(mocks.organizationSelect).toHaveBeenCalledWith("org-cloud", "s-none:1");

    await act(async () => {
      resolveSelect();
    });
    view.rerender(<NewCloudWorkspaceDialogHost />);

    await waitFor(() => expect(screen.getByTestId("cloud-create-stub")).toBeTruthy());
    expect(mocks.refreshAccount).toHaveBeenCalledTimes(1);
    expect(mocks.form.at(-1)!.organizationId).toBe("org-cloud");
  });

  it("recovers with Try again if automatic organization activation fails", async () => {
    mocks.status = {
      state: "signed-in",
      identity: { name: "A", email: "a@example.com", organization: null, organizationId: null },
      expiresAt: null,
      lastError: null,
      context: { scope: "s-none", revision: "s-none:1" },
      organizations: [
        { id: "org-cloud", name: "Cloud Co", slug: "cloud-co", role: "owner", cloud: { enabled: true } },
      ],
    } as AccountStatus;

    mocks.organizationSelect
      .mockRejectedValueOnce(new Error("network offline"))
      .mockResolvedValueOnce(mocks.status);

    render(<NewCloudWorkspaceDialogHost />);
    act(() => openNewCloudWorkspace());

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not select Cloud Co");
    expect(alert.textContent).toContain("network offline");

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(mocks.organizationSelect).toHaveBeenCalledTimes(2));
  });

  it("shows an actionable setup state when signed in with no organizations", () => {
    mocks.status = {
      state: "signed-in",
      identity: { name: "A", email: "a@example.com", organization: null, organizationId: null },
      expiresAt: null,
      lastError: null,
      context: { scope: "s-empty", revision: "s-empty:1" },
      organizations: [],
    } as AccountStatus;

    render(<NewCloudWorkspaceDialogHost />);
    act(() => openNewCloudWorkspace());

    expect(screen.getByTestId("cloud-new-workspace-no-org")).toBeTruthy();
    expect(screen.queryByTestId("cloud-create-stub")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set up cloud compute" }));
    expect(mocks.openCloudSetup).toHaveBeenCalledWith({ kind: "create" });
    expect(screen.queryByTestId("cloud-new-workspace-dialog")).toBeNull();
  });

  it("asks before switching on non-multi-org servers whether opened for another org or changed in the org picker", async () => {
    mocks.status = {
      state: "signed-in",
      identity: { name: "A", email: "a@example.com", organization: "Acme", organizationId: "org-a" },
      expiresAt: null,
      lastError: null,
      context: { scope: "s-a", revision: "s-a:1" },
      multiOrg: false,
      organizations: [
        { id: "org-a", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true } },
        { id: "org-b", name: "Beta", slug: "beta", role: "owner", cloud: { enabled: true } },
      ],
    } as AccountStatus;

    render(<NewCloudWorkspaceDialogHost />);
    act(() => openNewCloudWorkspace());
    expect(screen.getByTestId("cloud-create-stub")).toBeTruthy();

    // Switching in the in-dialog picker on a non-multi-org server must confirm instead of silently closing sessions.
    fireEvent.click(screen.getByTestId("cloud-new-workspace-org-select"));
    fireEvent.click(screen.getByRole("option", { name: "Beta" }));
    expect(mocks.organizationSelect).not.toHaveBeenCalled();

    const prompt = screen.getByTestId("cloud-new-workspace-org-activation");
    expect(prompt.textContent).toContain("Switch your active organization to Beta");
    expect(prompt.textContent).toContain("Cloud sessions open in Acme will close.");

    fireEvent.click(screen.getByRole("button", { name: "Switch to Beta" }));
    await waitFor(() => expect(mocks.organizationSelect).toHaveBeenCalledWith("org-b", "s-a:1"));
  });

  it("auto-switches via the org picker on multi-org servers and hides the picker once creation starts", async () => {
    mocks.status = {
      state: "signed-in",
      identity: { name: "A", email: "a@example.com", organization: "Acme", organizationId: "org-a" },
      expiresAt: null,
      lastError: null,
      context: { scope: "s-a", revision: "s-a:1" },
      multiOrg: true,
      organizations: [
        { id: "org-a", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true } },
        { id: "org-b", name: "Beta", slug: "beta", role: "owner", cloud: { enabled: true } },
      ],
    } as AccountStatus;

    mocks.refreshAccount.mockImplementationOnce(async () => {
      mocks.status = {
        ...mocks.status,
        identity: { name: "A", email: "a@example.com", organization: "Beta", organizationId: "org-b" },
        context: { scope: "s-b", revision: "s-b:2" },
      } as AccountStatus;
    });

    const view = render(<NewCloudWorkspaceDialogHost />);
    act(() => openNewCloudWorkspace());

    fireEvent.click(screen.getByTestId("cloud-new-workspace-org-select"));
    fireEvent.click(screen.getByRole("option", { name: "Beta" }));

    await waitFor(() => expect(mocks.organizationSelect).toHaveBeenCalledWith("org-b", "s-a:1"));
    view.rerender(<NewCloudWorkspaceDialogHost />);
    await waitFor(() => expect(screen.getByTestId("cloud-create-stub")).toBeTruthy());
    expect(mocks.form.at(-1)!.organizationId).toBe("org-b");

    // Once creation progress begins, the org picker hides so changing it cannot unmount progress.
    act(() => mocks.form.at(-1)!.onProgress?.({ workspace: { id: "ws-1", orgId: "org-b" } } as CloudWorkspaceSnapshot));
    expect(screen.queryByTestId("cloud-new-workspace-org-select")).toBeNull();
  });

  it("tells organizations with the same name apart in the org picker", () => {
    mocks.status = {
      ...mocks.status,
      identity: { name: "A", email: "a@example.com", organization: "Demo", organizationId: "org-a" },
      multiOrg: true,
      organizations: [
        { id: "org-a", name: "Demo", slug: "demo", role: "owner", cloud: { enabled: true } },
        { id: "org-b", name: "Demo", slug: "demo-2", role: "owner", cloud: { enabled: true } },
        { id: "org-c", name: "Beta", slug: "beta", role: "owner", cloud: { enabled: true } },
      ],
    } as AccountStatus;
    render(<NewCloudWorkspaceDialogHost />);
    act(() => openNewCloudWorkspace());
    fireEvent.click(screen.getByTestId("cloud-new-workspace-org-select"));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Demo · demo", "Demo · demo-2", "Beta"]);
  });

  it("auto-selects a cloud-enabled org when the active org does not have cloud enabled", async () => {
    mocks.status = {
      state: "signed-in",
      identity: { name: "A", email: "a@example.com", organization: "Local Only", organizationId: "org-local" },
      expiresAt: null,
      lastError: null,
      context: { scope: "s-local", revision: "s-local:1" },
      multiOrg: false,
      organizations: [
        { id: "org-local", name: "Local Only", slug: "local", role: "owner", cloud: { enabled: false } },
        { id: "org-cloud", name: "Cloud Co", slug: "cloud-co", role: "owner", cloud: { enabled: true } },
      ],
    } as AccountStatus;

    render(<NewCloudWorkspaceDialogHost />);
    act(() => openNewCloudWorkspace());

    await waitFor(() => expect(mocks.organizationSelect).toHaveBeenCalledWith("org-cloud", "s-local:1"));
  });
});
