// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildArtifactDataUri,
  buildFixSetupScriptPrompt,
  buildHtmlArtifactSandboxGuard,
  buildTemplateStartSessionPrompt,
  DEFAULT_HTML_ARTIFACT_CSP,
  useArtifacts,
  useCustomizations,
  useHostAdmin,
  type ArtifactsApi,
  type CustomizationsApi,
  type HostAdminApi,
} from "./use-artifacts-customizations";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("PRO-641 pure helpers: HTML CSP sandbox guard, data URI, templates & setup fix prompt", () => {
  it("enforces strict CSP and rejects truncated or network-allowing HTML policies", () => {
    const safeHost = buildHtmlArtifactSandboxGuard({
      kind: "html",
      truncated: false,
      inlineLimitBytes: 524288,
      text: "<h1>Report</h1>",
      sandboxCsp: "default-src 'none'; style-src 'unsafe-inline'",
    });
    expect(safeHost.allowed).toBe(true);
    expect(safeHost.csp).toBe("default-src 'none'; style-src 'unsafe-inline'");

    const unsafeHost = buildHtmlArtifactSandboxGuard({
      kind: "html",
      truncated: false,
      inlineLimitBytes: 524288,
      text: "<h1>Report</h1>",
      sandboxCsp: "default-src 'none'; connect-src https://evil.example",
    });
    expect(unsafeHost.allowed).toBe(true);
    expect(unsafeHost.csp).toBe(DEFAULT_HTML_ARTIFACT_CSP);

    const truncated = buildHtmlArtifactSandboxGuard({
      kind: "html",
      truncated: true,
      inlineLimitBytes: 524288,
      text: null,
      sandboxCsp: null,
    });
    expect(truncated.allowed).toBe(false);
    expect(truncated.truncated).toBe(true);
  });

  it("builds safe data URIs, template starter prompts, and failed-setup prompts", () => {
    expect(
      buildArtifactDataUri({ truncated: false, contentType: "image/png", dataBase64: "iVBORw0K" }),
    ).toBe("data:image/png;base64,iVBORw0K");
    expect(
      buildArtifactDataUri({ truncated: false, contentType: "text/html", dataBase64: "PGgxPg==" }),
    ).toBeNull();
    expect(
      buildArtifactDataUri({ truncated: true, contentType: "image/png", dataBase64: "iVBORw0K" }),
    ).toBeNull();

    expect(
      buildTemplateStartSessionPrompt({
        title: "Security Audit",
        slug: "sec-audit",
        version: 2,
        note: "Focus on auth",
        text: "Audit every endpoint.",
      }),
    ).toEqual({
      title: "Security Audit",
      prompt: 'Start from team template "Security Audit" (v2).\n\nTemplate note: Focus on auth\n\nAudit every endpoint.',
    });

    const fixPrompt = buildFixSetupScriptPrompt({
      sessionId: "s1",
      hasScript: true,
      scriptPreview: "pnpm install",
      status: "failed",
      exitCode: 1,
      error: "ERR_PNPM_FETCH",
      hasPane: false,
      canRerun: true,
      logTail: "network failed",
    });
    expect(fixPrompt).toContain("Exit code: 1");
    expect(fixPrompt).toContain("pnpm install");
    expect(fixPrompt).toContain("network failed");
  });
});

describe("PRO-641 hooks: useArtifacts, useCustomizations & useHostAdmin", () => {
  it("loads local and team artifacts and switches versions with CSP sandbox guard", async () => {
    const api: ArtifactsApi = {
      hasArtifacts: vi.fn(async () => true),
      artifactsList: vi.fn<ArtifactsApi["artifactsList"]>(async () => ({
        sessionId: "s1",
        artifacts: [
          {
            id: "a1",
            slug: "report",
            title: "Build Report",
            sessionId: "s1",
            kind: "html",
            contentType: "text/html",
            latestVersion: 2,
            updatedAt: "2026-12-11T00:00:00Z",
            versions: [
              { version: 2, filename: "r.v2.html", relativePath: "report/v2/r.v2.html", sizeBytes: 120, contentType: "text/html", createdAt: "2026-12-11T00:00:00Z" },
              { version: 1, filename: "r.v1.html", relativePath: "report/v1/r.v1.html", sizeBytes: 100, contentType: "text/html", createdAt: "2026-12-10T00:00:00Z" },
            ],
          },
        ],
      })),
      artifactsGet: vi.fn<ArtifactsApi["artifactsGet"]>(async ({ version }) => ({
        sessionId: "s1",
        id: "a1",
        slug: "report",
        title: "Build Report",
        version: version ?? 2,
        latestVersion: 2,
        kind: "html",
        contentType: "text/html",
        filename: `r.v${version ?? 2}.html`,
        relativePath: `report/v${version ?? 2}/r.html`,
        sizeBytes: 120,
        createdAt: "2026-12-11T00:00:00Z",
        truncated: false,
        inlineLimitBytes: 524288,
        text: `<h1>v${version ?? 2}</h1>`,
        dataBase64: null,
        sandboxCsp: "default-src 'none'; style-src 'unsafe-inline'",
      })),
      teamArtifactsList: vi.fn(async () => ({
        available: true,
        publishEnabled: true,
        orgId: "org-1",
        reason: null,
        artifacts: [],
      })),
      teamArtifactsGet: vi.fn(),
    };

    let state!: ReturnType<typeof useArtifacts>;
    function Harness() {
      state = useArtifacts({ api, sessionId: "s1" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flush();

    expect(state.supported).toBe(true);
    expect(state.localArtifacts).toHaveLength(1);

    await act(async () => {
      await state.selectLocalArtifact("report", 1);
    });
    expect(state.selectedLocal?.version).toBe(1);
    expect(state.htmlSandboxGuard?.allowed).toBe(true);
  });

  it("toggles customizations and merges mcp.probe results for Driver while blocking Viewer", async () => {
    let scope: "driver" | "viewer" = "driver";
    const api: CustomizationsApi = {
      hasCustomizations: vi.fn(async () => true),
      deviceScope: vi.fn(async () => scope),
      customizationsList: vi.fn<CustomizationsApi["customizationsList"]>(async () => ({
        skills: [
          {
            id: "sk-1",
            name: "tdd",
            description: "TDD",
            source: "personal",
            sourceLabel: "Personal",
            agents: ["claude"],
            enabled: true,
            hasExecutables: false,
            estimatedTokens: 200,
            updatedAt: "2026-12-11T00:00:00Z",
          },
        ],
        plugins: [],
        mcpServers: [
          {
            id: "mcp-1",
            name: "Linear",
            transport: "http",
            targetDisplay: "mcp.linear.app",
            auth: "oauth",
            enabled: true,
            builtIn: false,
            sharedByOrg: null,
            hasSecret: true,
            agents: { claudeCode: true, codex: true },
            health: "pending",
            toolCount: null,
            estimatedTokens: 800,
            lastCheckedAt: null,
            error: null,
          },
        ],
        tokenBudget: {
          skillsTokens: 200,
          pluginsTokens: 0,
          mcpTokens: 800,
          totalTokens: 1000,
          budgetLimitTokens: 20000,
        },
      })),
      customizationsSetEnabled: vi.fn<CustomizationsApi["customizationsSetEnabled"]>(async ({ kind, id, enabled }) => ({
        ok: true,
        value: { kind, id, enabled, updated: true },
      })),
      mcpProbe: vi.fn<CustomizationsApi["mcpProbe"]>(async () => ({
        ok: true,
        value: {
          checkedAt: "2026-12-11T01:00:00Z",
          source: "live",
          servers: [{ id: "mcp-1", name: "Linear", health: "connected", toolCount: 14, transport: "http", builtIn: false, error: null }],
          probeError: null,
        },
      })),
    };

    let state!: ReturnType<typeof useCustomizations>;
    function Harness() {
      state = useCustomizations({ api, sessionId: "s1" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flush();

    expect(state.budgetPercent).toBe(5);
    await act(async () => {
      await state.setEnabled("skill", "sk-1", false);
      await state.probeMcp({ id: "mcp-1" });
    });
    expect(state.skills[0]!.enabled).toBe(false);
    expect(state.mcpServers[0]!.health).toBe("connected");
    expect(state.mcpServers[0]!.toolCount).toBe(14);

    // Viewer cannot mutate
    scope = "viewer";
    await act(async () => {
      await state.refresh();
    });
    const blocked = await state.setEnabled("skill", "sk-1", true);
    expect(blocked).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("loads host admin state, prevents self-device revocation, and runs actions/updates", async () => {
    const api: HostAdminApi = {
      hasHostAdmin: vi.fn(async () => true),
      deviceScope: vi.fn<HostAdminApi["deviceScope"]>(async () => "driver"),
      macSettings: vi.fn<HostAdminApi["macSettings"]>(async () => ({
        nativeCodex: false,
        defaultAgent: "claude",
        defaultModel: "claude-sonnet-4-6",
        defaultEffort: "high",
        dataPrivacyMode: false,
        dataPrivacyManaged: false,
      })),
      setMacSettings: vi.fn<HostAdminApi["setMacSettings"]>(async (patch) => ({
        nativeCodex: patch.nativeCodex ?? false,
        defaultAgent: patch.defaultAgent ?? "claude",
        defaultModel: patch.defaultModel ?? "claude-sonnet-4-6",
        defaultEffort: patch.defaultEffort ?? "high",
        dataPrivacyMode: patch.dataPrivacyMode ?? false,
        dataPrivacyManaged: false,
      })),
      actionsList: vi.fn<HostAdminApi["actionsList"]>(async () => ({
        projectId: "p1",
        projectName: "Raccoon",
        actions: [{ id: "dev", name: "Dev server", icon: "play", commandPreview: "pnpm dev", runAfterSetup: false, concurrent: false, hidden: false }],
      })),
      actionsStates: vi.fn<HostAdminApi["actionsStates"]>(async () => ({ sessionId: "s1", runs: [] })),
      actionsRun: vi.fn<HostAdminApi["actionsRun"]>(async ({ sessionId, actionId }) => ({
        ok: true,
        value: {
          sessionId,
          started: true,
          run: { sessionId, actionId, name: "Dev server", runId: "r1", state: "running", exitCode: null, started: "2026-12-11T00:00:00Z", ended: null },
        },
      })),
      setupStatus: vi.fn<HostAdminApi["setupStatus"]>(async () => ({
        sessionId: "s1",
        hasScript: true,
        scriptPreview: "pnpm i",
        status: "failed",
        exitCode: 1,
        error: "boom",
        hasPane: false,
        canRerun: true,
        logTail: "failed",
      })),
      setupRerun: vi.fn<HostAdminApi["setupRerun"]>(async () => ({
        ok: true,
        value: {
          sessionId: "s1",
          hasScript: true,
          scriptPreview: "pnpm i",
          status: "running",
          exitCode: null,
          error: null,
          hasPane: true,
          canRerun: false,
          logTail: null,
        },
      })),
      accountsList: vi.fn<HostAdminApi["accountsList"]>(async () => ({ providers: [] })),
      accountsSetDefault: vi.fn<HostAdminApi["accountsSetDefault"]>(async ({ provider, accountId }) => ({
        ok: true,
        value: { provider, defaultAccountId: accountId ?? "local", projectId: null },
      })),
      accountsSetAutoSwitch: vi.fn<HostAdminApi["accountsSetAutoSwitch"]>(async ({ provider, enabled }) => ({
        ok: true,
        value: {
          provider,
          autoSwitch: { offered: true, enabled, threshold: 90, order: "mostRoom", notifySwitch: true, notifyNoneLeft: true },
        },
      })),
      devicesList: vi.fn<HostAdminApi["devicesList"]>(async () => ({
        currentDeviceId: "dev-self",
        devices: [
          { id: "dev-self", name: "My iPhone", platform: "ios", scope: "driver", provenance: "explicit", fingerprint: "fp1", pairedAt: "2026-12-10T00:00:00Z", lastSeenAt: null, lastSeenTransport: "direct", isCurrent: true },
          { id: "dev-old", name: "Old iPad", platform: "ios", scope: "viewer", provenance: "explicit", fingerprint: "fp2", pairedAt: "2026-11-10T00:00:00Z", lastSeenAt: null, lastSeenTransport: "relay", isCurrent: false },
        ],
      })),
      devicesRevoke: vi.fn<HostAdminApi["devicesRevoke"]>(async ({ deviceId }) => ({ ok: true, value: { deviceId, revoked: true } })),
      updaterStatus: vi.fn<HostAdminApi["updaterStatus"]>(async () => ({
        currentVersion: "1.4.0",
        channel: "stable",
        platform: "macos",
        supported: true,
        state: "available",
        availableVersion: "1.5.0",
        updateId: "upd-1",
        lastCheckedAt: "2026-12-11T00:00:00Z",
        error: null,
      })),
      updaterInstall: vi.fn<HostAdminApi["updaterInstall"]>(async () => ({
        ok: true,
        value: { started: true, state: "downloading", availableVersion: "1.5.0", message: "Downloading update" },
      })),
    };

    let state!: ReturnType<typeof useHostAdmin>;
    function Harness() {
      state = useHostAdmin({ api, sessionId: "s1" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flush();

    // Self-revocation blocked locally
    let selfRes: Awaited<ReturnType<typeof state.revokeDevice>> | undefined;
    await act(async () => {
      selfRes = await state.revokeDevice("dev-self");
    });
    expect(selfRes).toMatchObject({ ok: false, code: "invalid" });
    expect(api.devicesRevoke).not.toHaveBeenCalled();

    // Revoking another device succeeds and updates local state
    await act(async () => {
      await state.revokeDevice("dev-old");
      await state.updateSettings({ dataPrivacyMode: true });
      await state.runAction("dev");
      await state.rerunSetup();
    });
    expect(state.devices?.devices.map((d) => d.id)).toEqual(["dev-self"]);
    expect(state.settings?.dataPrivacyMode).toBe(true);
    expect(state.actionRuns).toHaveLength(1);
    expect(state.setup?.status).toBe("running");
  });
});
