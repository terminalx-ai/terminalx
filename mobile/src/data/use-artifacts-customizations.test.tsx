// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@terminalx/portable/events";
import {
  buildArtifactDataUri,
  buildFixSetupScriptPrompt,
  buildHtmlArtifactSandboxGuard,
  buildTemplateStartSessionPrompt,
  DEFAULT_HTML_ARTIFACT_CSP,
  extractChatArtifactsFromEvents,
  mergeChatArtifactItems,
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

  it("builds safe data URIs, prefers localUri for chunked media/videos, and builds template/setup prompts", () => {
    expect(
      buildArtifactDataUri({ truncated: false, contentType: "image/png", dataBase64: "iVBORw0K" }),
    ).toBe("data:image/png;base64,iVBORw0K");
    expect(
      buildArtifactDataUri({ truncated: false, contentType: "video/mp4", dataBase64: "AAAAIGZ0eXA=" }),
    ).toBe("data:video/mp4;base64,AAAAIGZ0eXA=");
    expect(
      buildArtifactDataUri({
        truncated: true,
        contentType: "video/mp4",
        dataBase64: null,
        localUri: "file:///cache/evidence.mp4",
      }),
    ).toBe("file:///cache/evidence.mp4");
    expect(
      buildArtifactDataUri({
        truncated: false,
        contentType: "image/png",
        dataBase64: null,
        localUri: "file:///cache/large-screenshot.png",
      }),
    ).toBe("file:///cache/large-screenshot.png");
    expect(
      buildArtifactDataUri({ truncated: false, contentType: "text/html", dataBase64: "PGgxPg==" }),
    ).toBeNull();
    expect(
      buildArtifactDataUri({ truncated: true, contentType: "image/png", dataBase64: "iVBORw0K" }),
    ).toBeNull();

    const merged = mergeChatArtifactItems(
      [
        {
          id: "chat-media:tab-1:12:0",
          filename: "demo.mp4",
          title: "demo.mp4",
          kind: "video",
          contentType: "video/mp4",
          sizeBytes: 2_400_000,
          sender: "agent",
          tabId: "tab-1",
          seq: 12,
          createdAt: "2026-12-27T10:00:00Z",
          previewPath: "chat-media:tab-1:12:0",
        },
      ],
      [
        {
          id: "fallback-dup",
          filename: "demo.mp4",
          title: "demo.mp4",
          kind: "video",
          contentType: "video/mp4",
          sender: "agent",
          tabId: "tab-1",
          seq: 12,
          createdAt: "2026-12-27T10:00:00Z",
          previewPath: "out/demo.mp4",
        },
        {
          id: "fallback-user-photo",
          filename: "screen.png",
          title: "screen.png",
          kind: "image",
          contentType: "image/png",
          sender: "user",
          tabId: "tab-1",
          seq: 15,
          createdAt: "2026-12-27T10:05:00Z",
          previewPath: "attachments/screen.png",
        },
      ],
    );
    expect(merged.map((m) => m.filename)).toEqual(["screen.png", "demo.mp4"]);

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

  it("extracts user & agent media/videos/documents from transcript events without leaking raw host paths", () => {
    const events: AgentEvent[] = [
      {
        id: "ev-1",
        sessionId: "s1",
        tabId: "tab-1",
        harness: "claude",
        seq: 5,
        ts: "2026-12-27T10:00:00Z",
        payload: {
          type: "user_message",
          text: "Sending you screenshot /Users/alice/Desktop/bug-shot.png and report.pdf",
          images: [{ url: "attachments/photo.jpg", name: "photo.jpg" }],
        } as AgentEvent["payload"],
      },
      {
        id: "ev-2",
        sessionId: "s1",
        tabId: "tab-1",
        harness: "claude",
        seq: 8,
        ts: "2026-12-27T10:01:00Z",
        payload: {
          type: "assistant_text",
          text: "Recorded [simulator video](file:///Users/alice/out/june-google-e2e-simulator.mp4) and [second clip](out/second.mp4).",
        } as AgentEvent["payload"],
      },
      {
        id: "ev-3",
        sessionId: "s1",
        tabId: "tab-1",
        harness: "claude",
        seq: 9,
        ts: "2026-12-27T10:02:00Z",
        payload: {
          type: "tool_call_completed",
          callId: "c1",
          result: {
            images: [{ url: "out/tool-chart.png" }],
            text: "Generated chart",
          },
        } as AgentEvent["payload"],
      },
    ];

    const items = extractChatArtifactsFromEvents(events, "tab-1", "Main");
    expect(items.map((i) => ({ filename: i.filename, kind: i.kind, sender: i.sender, seq: i.seq }))).toEqual([
      { filename: "photo.jpg", kind: "image", sender: "user", seq: 5 },
      { filename: "bug-shot.png", kind: "image", sender: "user", seq: 5 },
      { filename: "report.pdf", kind: "pdf", sender: "user", seq: 5 },
      { filename: "june-google-e2e-simulator.mp4", kind: "video", sender: "agent", seq: 8 },
      { filename: "second.mp4", kind: "video", sender: "agent", seq: 8 },
      { filename: "tool-chart.png", kind: "image", sender: "agent", seq: 9 },
    ]);
    // Snippets redact raw host paths so no `/Users/...` leaks on screen.
    for (const item of items) {
      expect(item.snippet ?? "").not.toContain("/Users/alice");
    }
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
    expect(state.chatItems).toEqual([]);
    expect(state.hasHostChatItems).toBe(false);

    // When a newer host explicitly returns `chatItems: []` (e.g. after filtering out missing files),
    // `hasHostChatItems` must stay true so the screen does not fall back to cached transcript extraction.
    (api.artifactsList as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      sessionId: "s1",
      artifacts: [],
      chatItems: [],
    });
    await act(async () => {
      await state.refresh();
    });
    expect(state.hasHostChatItems).toBe(true);
    expect(state.chatItems).toEqual([]);

    await act(async () => {
      await state.selectLocalArtifact("report", 1);
    });
    expect(state.selectedLocal?.version).toBe(1);
    expect(state.htmlSandboxGuard?.allowed).toBe(true);
  });

  it("exposes chatItems, merges fallbackChatItems, and auto-selects initialSlug", async () => {
    const api: ArtifactsApi = {
      hasArtifacts: vi.fn(async () => true),
      artifactsList: vi.fn<ArtifactsApi["artifactsList"]>(async () => ({
        sessionId: "s1",
        artifacts: [
          {
            id: "a-vid",
            slug: "e2e-recording",
            title: "E2E Recording",
            sessionId: "s1",
            kind: "video",
            contentType: "video/mp4",
            latestVersion: 1,
            updatedAt: "2026-12-27T11:00:00Z",
            sourceSeq: 40,
            sourceSender: "agent",
            versions: [
              {
                version: 1,
                filename: "e2e-recording.mp4",
                relativePath: "e2e-recording/v1/e2e-recording.mp4",
                sizeBytes: 3_200_000,
                contentType: "video/mp4",
                createdAt: "2026-12-27T11:00:00Z",
              },
            ],
          },
        ],
        chatItems: [
          {
            id: "chat-media:t1:18:0",
            filename: "sim-video.mp4",
            title: "sim-video.mp4",
            kind: "video",
            contentType: "video/mp4",
            sizeBytes: 1_800_000,
            sender: "agent",
            tabId: "t1",
            seq: 18,
            createdAt: "2026-12-27T10:30:00Z",
            snippet: "Attached simulator video evidence",
            previewPath: "chat-media:t1:18:0",
          },
        ],
      })),
      artifactsGet: vi.fn<ArtifactsApi["artifactsGet"]>(async ({ slug }) => ({
        sessionId: "s1",
        id: "a-vid",
        slug,
        title: "E2E Recording",
        version: 1,
        latestVersion: 1,
        kind: "video",
        contentType: "video/mp4",
        filename: "e2e-recording.mp4",
        relativePath: "e2e-recording/v1/e2e-recording.mp4",
        sizeBytes: 3_200_000,
        createdAt: "2026-12-27T11:00:00Z",
        truncated: false,
        inlineLimitBytes: 524288,
        text: null,
        dataBase64: null,
        sandboxCsp: null,
        localUri: "file:///cache/e2e-recording.mp4",
      })),
      teamArtifactsList: vi.fn(async () => ({
        available: false,
        publishEnabled: false,
        orgId: null,
        reason: null,
        artifacts: [],
      })),
      teamArtifactsGet: vi.fn(),
    };

    let state!: ReturnType<typeof useArtifacts>;
    function Harness() {
      state = useArtifacts({ api, sessionId: "s1", initialSlug: "e2e-recording" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flush();

    expect(api.artifactsGet).toHaveBeenCalledWith({ sessionId: "s1", slug: "e2e-recording", version: 1 }, expect.objectContaining({ onStream: expect.any(Function), signal: expect.any(AbortSignal) }));
    expect(state.selectedLocal?.localUri).toBe("file:///cache/e2e-recording.mp4");
    expect(state.chatItems).toHaveLength(1);
    expect(state.chatItems[0]?.filename).toBe("sim-video.mp4");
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

  it("extractChatArtifactsFromEvents skips inline data: and remote https: image URIs without creating broken rows", () => {
    const items = extractChatArtifactsFromEvents(
      [
        {
          id: "ev-data-uri",
          seq: 1,
          sessionId: "s1",
          tabId: "t1",
          harness: "claude",
          ts: "2026-12-27T00:00:00Z",
          payload: {
            type: "user_message",
            text: "Attached inline screenshot and local clip out/demo.mp4",
            images: [
              { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==" },
              { url: "https://example.com/remote.png", name: "remote.png" },
              { url: "file:///workspace/shot.png", name: "shot.png" },
            ],
            queued: false,
          },
        } as unknown as import("@terminalx/portable/events").AgentEvent,
      ],
      "t1",
      "Main",
    );

    expect(items.map((item) => item.filename)).toEqual(["shot.png", "demo.mp4"]);
    expect(items.every((item) => !item.previewPath.startsWith("data:"))).toBe(true);
    expect(items.every((item) => !item.previewPath.startsWith("https:"))).toBe(true);
  });
});

it.each([
  ["mp3", "audio/mpeg"], ["m4a", "audio/mp4"], ["aac", "audio/aac"], ["wav", "audio/wav"],
  ["ogg", "audio/ogg"], ["flac", "audio/flac"], ["aiff", "audio/aiff"], ["caf", "audio/x-caf"],
])("assigns playable audio metadata to extension-only chat %s files", (ext, contentType) => {
  const events = [{ id: "audio", sessionId: "s1", tabId: "t1", seq: 1, harness: "codex", ts: "",
    payload: { type: "assistant_text", text: `[Listen](out/song.${ext.toUpperCase()})` } }] as AgentEvent[];
  expect(extractChatArtifactsFromEvents(events, "t1")).toMatchObject([{ kind: "document", contentType }]);
});
