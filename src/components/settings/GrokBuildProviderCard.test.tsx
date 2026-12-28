import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrokBuildProviderCard } from "./GrokBuildProviderCard";
import { api, type GrokBuildProviderSummary } from "@/lib/api";
import { confirmInApp } from "@/lib/confirm";

vi.mock("@/lib/confirm", () => ({
  confirmInApp: vi.fn(),
}));
vi.mock("@/lib/platform", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/platform")>();
  return { ...original, hasSecureDialog: true };
});

const BASE_PROVIDER: GrokBuildProviderSummary = {
  id: "grok-build",
  displayName: "Grok Build",
  kind: "cloud-agent",
  availability: "not-connected",
  canManage: true,
  connection: null,
  credentialFields: [
    {
      name: "credential",
      kind: "secret",
      label: "Grok Build Cloud Agents API key",
      helpUrl: "https://cursor.com/dashboard?tab=cloud-agents",
    },
  ],
  platforms: [
    { id: "ubuntu", label: "Ubuntu", beta: false, branchSelection: true },
    { id: "windows", label: "Windows", beta: true, branchSelection: false },
    { id: "macos", label: "macOS", beta: true, branchSelection: false },
  ],
  capabilities: {
    followUp: true,
    cancel: true,
    archive: true,
    stream: true,
    artifacts: true,
    autoCreatePr: true,
    webDesktop: true,
  },
  webUrl: "https://cursor.com/agents",
};

describe("GrokBuildProviderCard", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(confirmInApp).mockResolvedValue(true);
  });

  it("hides itself when the server capability flag is off", () => {
    const spy = vi.spyOn(api, "grokBuildProvider");
    const { container } = render(<GrokBuildProviderCard organizationId="org-1" enabled={false} />);
    expect(container.firstChild).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("requires disclosure checkboxes before connecting and shows connected details afterward", async () => {
    vi.spyOn(api, "grokBuildProvider").mockResolvedValue(BASE_PROVIDER);
    const connectSpy = vi.spyOn(api, "grokBuildConnect").mockResolvedValue({
      ...BASE_PROVIDER,
      availability: "available",
      connection: {
        state: "connected",
        connectedAt: 1000,
        lastValidatedAt: 1000,
        credentialFingerprint: "sha256:1a2b3c4d",
        keyName: "Org Key",
        keyOwner: "service-account",
      },
    });
    const disconnectSpy = vi.spyOn(api, "grokBuildDisconnect").mockResolvedValue(BASE_PROVIDER);

    render(<GrokBuildProviderCard organizationId="org-1" enabled />);

    await waitFor(() => expect(screen.getByTestId("grok-build-provider-status").textContent).toBe("Not connected"));
    const connectBtn = screen.getByTestId("grok-build-connect-button") as HTMLButtonElement;
    expect(connectBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId("grok-build-accept-billing"));
    fireEvent.click(screen.getByTestId("grok-build-accept-org"));
    expect(connectBtn.disabled).toBe(false);

    fireEvent.click(connectBtn);
    await waitFor(() => expect(connectSpy).toHaveBeenCalledOnce());
    expect(screen.getByTestId("grok-build-provider-status").textContent).toBe("Connected");
    expect(screen.getByTestId("grok-build-connection-details").textContent).toContain("Org Key");

    fireEvent.click(screen.getByTestId("grok-build-disconnect-button"));
    await waitFor(() => expect(disconnectSpy).toHaveBeenCalledOnce());
    expect(screen.getByTestId("grok-build-provider-status").textContent).toBe("Not connected");
  });

  it("replaces an existing API key immediately when the provider is already connected", async () => {
    const connectedProvider: GrokBuildProviderSummary = {
      ...BASE_PROVIDER,
      availability: "available",
      connection: {
        state: "connected",
        connectedAt: 1000,
        lastValidatedAt: 1000,
        credentialFingerprint: "sha256:oldkey11",
        keyName: "Old Key",
        keyOwner: "service-account",
      },
    };
    vi.spyOn(api, "grokBuildProvider").mockResolvedValue(connectedProvider);
    const connectSpy = vi.spyOn(api, "grokBuildConnect").mockResolvedValue({
      ...connectedProvider,
      connection: {
        ...connectedProvider.connection!,
        credentialFingerprint: "sha256:newkey22",
        keyName: "New Key",
      },
    });

    render(<GrokBuildProviderCard organizationId="org-1" enabled />);
    await waitFor(() => expect(screen.getByTestId("grok-build-provider-status").textContent).toBe("Connected"));

    const replaceBtn = screen.getByTestId("grok-build-connect-button") as HTMLButtonElement;
    expect(replaceBtn.textContent).toContain("Replace API key");
    expect(replaceBtn.disabled).toBe(false);

    fireEvent.click(replaceBtn);
    await waitFor(() => expect(connectSpy).toHaveBeenCalledOnce());
    expect(screen.getByTestId("grok-build-connection-details").textContent).toContain("New Key");
  });
});
