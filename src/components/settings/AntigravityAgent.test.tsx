import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessInfo } from "@/types/session";

const { invokeMock, refreshModelsMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  refreshModelsMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

vi.mock("@/lib/models", () => ({
  refreshModels: refreshModelsMock,
}));

vi.mock("@/lib/externalUrl", () => ({
  openExternalWebUrl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./AgentExecutable", () => ({
  AgentExecutableRow: () => <div data-testid="executable-row" />,
  shortPath: (p: string) => p,
}));

vi.mock("./settingsRegistry", () => ({
  RegisteredSetting: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { AntigravityAgent } from "./AntigravityAgent";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";

const HARNESS: HarnessInfo = {
  id: "antigravity",
  name: "Antigravity",
  binary: "agy",
  available: true,
  path: "/Users/dev/.local/bin/agy",
  installHint: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
  installable: true,
  caps: {
    images: true,
    steer: true,
    permissionModes: true,
    effort: true,
    slashCommands: true,
    atMentions: false,
    fork: false,
    resume: true,
  },
};

beforeEach(() => {
  invokeMock.mockReset();
  refreshModelsMock.mockClear();
  invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    switch (cmd) {
      case "antigravity_auth_config":
        return { accountKey: "local", authMethod: "oauth-personal", hasApiKey: false };
      case "antigravity_set_auth_config":
        return {
          accountKey: "local",
          authMethod: args?.authMethod ?? "oauth-personal",
          hasApiKey: false,
        };
      case "antigravity_save_api_key":
        return {
          accountKey: "local",
          authMethod: "gemini-api-key",
          hasApiKey: true,
          apiKeyMasked: "AIza••••••••abcd",
        };
      case "antigravity_sign_in_status":
        return { flowId: null, accountKey: "local", phase: "idle" };
      case "antigravity_sign_in_start":
        return {
          flowId: "flow-1",
          accountKey: "local",
          phase: "waiting",
          authorizationUrl:
            "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st1",
          redirectUri: "https://antigravity.google/oauth-callback",
        };
      case "antigravity_sign_in_complete":
        return { flowId: "flow-1", accountKey: "local", phase: "signed_in" };
      case "structured_chat_discover_models":
        return [
          { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high"], isDefault: true },
          { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "high"], isDefault: false },
        ];
      default:
        return null;
    }
  });
});

afterEach(cleanup);

describe("AntigravityAgent settings panel", () => {
  it("runs official antigravity.google website sign-in and discovers Gemini 4 Neon models", async () => {
    render(
      <AntigravityAgent
        harness={HARNESS}
        readiness={{ state: "ready", checkedAt: "2026-12-04T12:00:00Z", version: "1.5.22" }}
        checking={false}
        recheck={() => {}}
      />,
    );

    await screen.findByText(/Installed · 1\.5\.22/);

    fireEvent.click(screen.getByRole("button", { name: /^Sign in on antigravity\.google$/i }));
    await screen.findByRole("button", { name: /Open antigravity\.google sign-in/i });

    const codeInput = screen.getByLabelText("Antigravity verification code");
    fireEvent.change(codeInput, {
      target: { value: "https://antigravity.google/oauth-callback?state=st1&code=abc123" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Verify/i }));

    await screen.findByText(/Signed in to Antigravity/i);

    fireEvent.click(screen.getByRole("button", { name: /Refresh models/i }));
    await waitFor(() => {
      expect(screen.getByText(/Gemini 4 Neon \(low\/medium\/high\)/)).toBeTruthy();
      expect(screen.getByText(/Gemini 4 Carbon \(low\/high\)/)).toBeTruthy();
    });
    expect(refreshModelsMock).toHaveBeenCalled();
  });

  it("lets users enter and save a Gemini API key securely outside settings.json", async () => {
    render(
      <AntigravityAgent
        harness={HARNESS}
        readiness={{ state: "ready", checkedAt: "2026-12-04T12:00:00Z", version: "1.5.22" }}
        checking={false}
        recheck={() => {}}
      />,
    );

    await screen.findByText(/Installed · 1\.5\.22/);
    fireEvent.click(screen.getByRole("button", { name: /Gemini API key/i }));

    const keyInput = await screen.findByLabelText("Antigravity API key");
    fireEvent.change(keyInput, { target: { value: "AIzaSyD1234567890abcd" } });
    fireEvent.click(screen.getByRole("button", { name: /Save key/i }));

    await screen.findByText(/Saved: AIza••••••••abcd/);
    expect(invokeMock).toHaveBeenCalledWith("antigravity_save_api_key", {
      accountKey: "local",
      apiKey: "AIzaSyD1234567890abcd",
    });
  });

  it("hides Claude & GPT usage by default, reveals it when experimental flag is on, and supports Refresh usage", async () => {
    resetExperimentalSettingsForTests();
    const now = Date.now();
    const resetsInMs = now + (2 * 60 + 15) * 60_000;
    const isoReset = new Date(now + (3 * 24 + 4) * 60 * 60_000).toISOString();
    const usagePayload = {
      available: true,
      allowances: [
        { id: "gemini-5h", label: "Gemini · 5h", usedPercent: 42, resetsAtMs: resetsInMs },
        { id: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 85, resetAt: isoReset },
        { id: "claude-gpt-5h", label: "Claude & GPT · 5h", usedPercent: 0, resetAt: null, resetsAtMs: null },
      ],
    };
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "antigravity_auth_config":
          return { accountKey: "local", authMethod: "oauth-personal", hasApiKey: false };
        case "antigravity_sign_in_status":
          return { flowId: null, accountKey: "local", phase: "idle" };
        case "antigravity_usage":
          return usagePayload;
        default:
          return null;
      }
    });

    render(
      <AntigravityAgent
        harness={HARNESS}
        readiness={{ state: "ready", checkedAt: "2026-12-04T12:00:00Z", version: "1.5.22" }}
        checking={false}
        recheck={() => {}}
      />,
    );

    await screen.findByText(/Installed · 1\.5\.22/);
    fireEvent.click(screen.getByRole("button", { name: "Usage" }));

    await screen.findByText("Antigravity usage");
    expect(screen.getByRole("meter", { name: "Gemini · 5h usage" }).getAttribute("aria-valuenow")).toBe("42");
    expect(screen.getByRole("meter", { name: "Gemini · Weekly usage" }).getAttribute("aria-valuenow")).toBe("85");
    expect(screen.queryByRole("meter", { name: "Claude & GPT · 5h usage" })).toBeNull();
    expect(screen.getByText(/Resets in 2h 1[45]m/)).toBeTruthy();
    expect(screen.getByText(/Resets in 3d [34]h/)).toBeTruthy();

    act(() => noteExperimentalSettings({ nativeCodex: false, antigravityClaudeGptLimits: true }));
    expect(screen.getByRole("meter", { name: "Claude & GPT · 5h usage" }).getAttribute("aria-valuenow")).toBe("0");
    const untouchedRow = screen.getByText("Claude & GPT · 5h").parentElement as HTMLElement;
    expect(untouchedRow.textContent).toBe("Claude & GPT · 5h0% used");

    fireEvent.click(screen.getByRole("button", { name: /Refresh usage/i }));
    await waitFor(() => {
      const usageCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === "antigravity_usage");
      expect(usageCalls).toHaveLength(2);
      expect(usageCalls[1][1]).toEqual({ accountKey: "local", forceRefresh: true });
    });
    resetExperimentalSettingsForTests();
  });
});
