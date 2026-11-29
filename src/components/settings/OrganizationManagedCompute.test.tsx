import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { OrganizationCompute } from "@/components/settings/OrganizationCompute";
import { OrganizationBilling } from "@/components/settings/OrganizationBilling";
import { ComputeQuotaBanner, COMPUTE_QUOTA_EXCEEDED_MESSAGE } from "@/components/cloud/ComputeQuotaBanner";
import { ComputeStep } from "@/components/cloudSetup/ComputeStep";
import { organizationCompute, type ComputePolicyView, type ComputeUsageReport } from "@/lib/organizationCompute";
import { api, type CloudProviderSummary, type ManagedComputeUsageSummary, type OrganizationBilling as Billing, type OrganizationSummary } from "@/lib/api";
import { onOpenOrganizationSettings, takeOrganizationRequest } from "@/lib/settingsLinks";
import { createErrorMessage } from "@/lib/cloudCreate";
import { describedAs, learnDescriptors } from "@/test/cloudProviderDescriptors";

vi.mock("@/lib/dataPrivacy", () => ({
  PRIVACY_MESSAGE: "Hidden",
  useDataPrivacy: () => ({ ready: true, enabled: false }),
}));

const managedSummary = (overrides: Partial<ManagedComputeUsageSummary> = {}): ManagedComputeUsageSummary => ({
  provider: "terminalx_managed",
  plan: "pro",
  seats: 1,
  periodStart: Date.UTC(2026, 10, 1),
  periodEnd: Date.UTC(2026, 11, 1),
  runningHoursUsed: 18.5,
  runningHoursIncluded: 100,
  runningHoursRemaining: 81.5,
  stoppedDiskGiBHoursUsed: 420,
  stoppedDiskGiBHoursIncluded: 25000,
  stoppedDiskGiBHoursRemaining: 24580,
  activeWorkspaces: 1,
  concurrentLimit: 5,
  quotaExceeded: false,
  computeSuspendedReason: null,
  ...overrides,
});

const policyView = (overrides: Partial<ComputePolicyView["policy"]> = {}): ComputePolicyView => ({
  policy: {
    version: 1,
    maxWorkspaces: null,
    maxRunningWorkspaces: null,
    maxIdleSuspendMinutes: null,
    allowedMachineClasses: {},
    allowedLocations: {},
    provisioningPaused: false,
    pausedReason: null,
    pausedAt: null,
    pausedBy: null,
    computeSuspendedReason: null,
    computeSuspendedAt: null,
    updatedBy: null,
    updatedAt: null,
    ...overrides,
  },
  canEdit: true,
  counts: { workspaces: 1, running: 1 },
  workspaceCeiling: null,
  noLimitAware: true,
  runningWorkspaceCeiling: null,
  createBudgetDefaults: null,
  contextRevision: "rev-1",
});

const baseUsage = (managedCompute?: ManagedComputeUsageSummary | null): ComputeUsageReport => ({
  generatedAt: Date.UTC(2026, 10, 15),
  period: { start: Date.UTC(2026, 10, 1), end: Date.UTC(2026, 10, 15) },
  counts: { workspaces: 1, running: 1 },
  providers: [
    {
      provider: "hetzner",
      currency: "EUR",
      measured: { source: "terminalx-lifecycle", runtimeSeconds: 3600, observedAt: Date.UTC(2026, 10, 15) },
      estimate: {
        source: "quoted-provider-rate",
        computeMicros: 50000,
        retainedStorageMonthlyMicros: 0,
        retainedStorageUnpricedCount: 0,
        pricingObservedAt: Date.UTC(2026, 10, 1),
      },
      providerReported: { status: "unavailable" },
    },
  ],
  workspaces: [],
  retained: [],
  alerts: [],
  ...(managedCompute ? { managedCompute } : {}),
  contextRevision: "rev-1",
});

const org: OrganizationSummary = {
  id: "org-1",
  name: "Acme",
  role: "owner",
  isPersonal: false,
  computerName: null,
  computerColor: null,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Desktop TerminalX managed compute UI (PRO-146)", () => {
  it("shows metered running hours, stopped-disk storage, and remaining quota on OrganizationCompute while preserving BYO billing notice", async () => {
    learnDescriptors(["terminalx_managed", "hetzner", "box", "local-docker"]);
    vi.spyOn(api, "cloudProviders").mockResolvedValue({ providers: [] } as never);
    vi.spyOn(organizationCompute, "policy").mockResolvedValue(policyView());
    vi.spyOn(organizationCompute, "usage").mockResolvedValue(baseUsage(managedSummary()));

    render(<OrganizationCompute contextRevision="rev-1" organizationId="org-1" />);

    await waitFor(() => {
      expect(screen.getByTestId("managed-compute-usage")).toBeTruthy();
    });
    expect(screen.getByText(/18\.5 \/ 100 h/)).toBeTruthy();
    expect(screen.getByText(/81\.5 h remaining/)).toBeTruthy();
    expect(screen.getByText(/420 \/ 25000 GB-h/)).toBeTruthy();
    expect(screen.getByText(/Managed · No cloud account needed/)).toBeTruthy();
    // BYO provider still preserves its "Not reported to TerminalX" message.
    expect(screen.getByText(/Not reported to TerminalX/i)).toBeTruthy();
  });

  it("shows suspension alert and quota-reached banner actions on OrganizationCompute", async () => {
    learnDescriptors(["terminalx_managed", "hetzner"]);
    vi.spyOn(api, "cloudProviders").mockResolvedValue({ providers: [] } as never);
    vi.spyOn(organizationCompute, "policy").mockResolvedValue(policyView({ computeSuspendedReason: "Abuse investigation" }));
    vi.spyOn(organizationCompute, "usage").mockResolvedValue(
      baseUsage(managedSummary({ runningHoursUsed: 100, runningHoursRemaining: 0, quotaExceeded: true, computeSuspendedReason: "Abuse investigation" })),
    );

    const rows: string[] = [];
    const unsubscribe = onOpenOrganizationSettings((row) => rows.push(row));

    render(<OrganizationCompute contextRevision="rev-1" organizationId="org-1" />);

    await waitFor(() => {
      expect(screen.getByTestId("compute-suspended-banner")).toBeTruthy();
    });
    expect(screen.getByText(/Abuse investigation/)).toBeTruthy();
    expect(screen.getByTestId("compute-quota-exceeded-banner")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "View billing" }));
    expect(rows.at(-1)).toBe("organizations.billing");
    expect(takeOrganizationRequest()).toBe("org-1");

    fireEvent.click(screen.getByRole("button", { name: "Connect your own provider" }));
    expect(rows.at(-1)).toBe("organizations.providers");
    expect(takeOrganizationRequest()).toBe("org-1");

    unsubscribe();
  });

  it("shows TerminalX compute metered usage on OrganizationBilling and preserves BYO copy when unused", async () => {
    const billingWithManaged: Billing = {
      plan: "pro",
      billedTo: "personal",
      seats: null,
      seatPrice: null,
      nextCharge: null,
      payer: null,
      canManageBilling: false,
      managedCompute: managedSummary(),
    };
    vi.spyOn(api, "organizationBilling").mockResolvedValue(billingWithManaged);

    render(<OrganizationBilling organization={org} contextRevision="rev-1" />);

    await waitFor(() => {
      expect(screen.getByTestId("organization-billing-managed-compute")).toBeTruthy();
    });
    expect(screen.getByText(/18\.5 of 100 h used/)).toBeTruthy();
    expect(screen.getByText(/420 of 25000 GB-h/)).toBeTruthy();
    expect(screen.getByText(/81\.5 h remaining/)).toBeTruthy();
  });

  it("surfaces TerminalX compute badged Managed alongside Hetzner, Boat, and Local Docker in ComputeStep", async () => {
    const providers: CloudProviderSummary[] = [
      {
        id: "terminalx_managed",
        displayName: "TerminalX compute",
        availability: "available",
        canManage: true,
        connection: null,
        capabilities: { suspend: true, resume: true, releaseDisposition: "destroyed", locationSelection: "required", sourceSelection: "none", pricing: "estimate" },
        descriptor: describedAs("terminalx_managed"),
      },
      {
        id: "hetzner",
        displayName: "Hetzner Cloud",
        availability: "not-connected",
        canManage: true,
        connection: null,
        capabilities: { suspend: true, resume: true, releaseDisposition: "destroyed", locationSelection: "required", sourceSelection: "none", pricing: "provider-rate" },
        descriptor: describedAs("hetzner"),
      },
      {
        id: "box",
        displayName: "Boat",
        availability: "not-connected",
        canManage: true,
        connection: null,
        capabilities: { suspend: true, resume: true, releaseDisposition: "destroyed", locationSelection: "required", sourceSelection: "optional", pricing: "provider-rate" },
        descriptor: describedAs("box"),
      },
      {
        id: "local-docker",
        displayName: "Local Docker (development)",
        availability: "not-connected",
        canManage: true,
        connection: null,
        capabilities: { suspend: true, resume: true, releaseDisposition: "destroyed", locationSelection: "required", sourceSelection: "none", pricing: "estimate" },
        descriptor: describedAs("local-docker"),
      },
    ];
    learnDescriptors(["terminalx_managed", "hetzner", "box", "local-docker"]);
    vi.spyOn(api, "cloudProviders").mockResolvedValue({ providers });
    vi.spyOn(api, "cloudWorkspaceSetup").mockResolvedValue({
      provider: "terminalx_managed",
      currency: "USD",
      pricing: "estimate",
      sources: [{ id: "standard", label: "Standard" }],
      locations: [{ id: "fsn1", label: "Falkenstein" }],
      machineClasses: [{ id: "small", label: "Small", vcpu: 2, memoryMiB: 4096, diskGiB: 20, architecture: "x86_64", activeHourlyMicros: 50000 }],
      defaults: { sourceId: "standard", locationId: "fsn1", machineClassId: "small", idleSuspendMinutes: 15, retentionDays: 30, networkPolicy: "relay-only" },
      allowedIdleSuspendMinutes: [5, 10, 15, 30, 60],
      allowedRetentionDays: [7, 30],
    } as never);

    render(
      <ComputeStep
        organization={org}
        accountEmail="owner@example.com"
        record={{ organizationId: "org-1", step: "compute" } as never}
        onRecord={vi.fn()}
        contextRevision="rev-1"
        onContinue={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("cloud-setup-provider-terminalx_managed")).toBeTruthy();
    });
    expect(screen.getByTestId("cloud-setup-managed-badge-terminalx_managed").textContent).toBe("Managed · No cloud account needed");
    expect(screen.getByTestId("cloud-setup-provider-hetzner")).toBeTruthy();
    expect(screen.getByTestId("cloud-setup-provider-box")).toBeTruthy();
    expect(screen.getByTestId("cloud-setup-provider-local-docker")).toBeTruthy();
  });

  it("maps COMPUTE_QUOTA_EXCEEDED to the exact message and renders View billing & Connect your own provider actions", () => {
    expect(createErrorMessage("COMPUTE_QUOTA_EXCEEDED")).toBe(COMPUTE_QUOTA_EXCEEDED_MESSAGE);
    const onViewBilling = vi.fn();
    const onConnectProvider = vi.fn();
    render(<ComputeQuotaBanner organizationId="org-1" onViewBilling={onViewBilling} onConnectProvider={onConnectProvider} />);
    expect(screen.getByText(COMPUTE_QUOTA_EXCEEDED_MESSAGE)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View billing" }));
    fireEvent.click(screen.getByRole("button", { name: "Connect your own provider" }));
    expect(onViewBilling).toHaveBeenCalledTimes(1);
    expect(onConnectProvider).toHaveBeenCalledTimes(1);
  });
});
