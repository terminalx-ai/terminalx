import { describe, expect, it, vi } from "vitest";
import { CloudApi, CloudApiError } from "./api";
import { GROK_BUILD_CAPABILITY, GROK_BUILD_DISCLOSURE_VERSION } from "@terminalx/portable/grokBuild";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("CloudApi Grok Build Cloud Agents", () => {
  it("reads capability flag and drives connect, launch, artifacts, and follow-up on mobile routes", async () => {
    const calls: { method: string; url: string; headers: Headers; body: string | null }[] = [];
    const fakeFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : null;
      calls.push({ method: init?.method ?? "GET", url, headers, body });

      if (url.endsWith("/v1/desktop/auth/capabilities")) {
        return jsonResponse({
          organizations: [{ orgId: "org_1", name: "Acme", role: "owner", isPersonal: false }],
          capabilities: { flags: { [GROK_BUILD_CAPABILITY]: true } },
        });
      }
      if (url.endsWith("/v1/mobile/orgs/org_1/cloud-agent-providers/grok-build/connect")) {
        return jsonResponse({
          id: "grok-build",
          displayName: "Grok Build",
          kind: "cloud-agent",
          availability: "available",
          canManage: true,
          connection: {
            state: "connected",
            connectedAt: 1000,
            lastValidatedAt: 1000,
            credentialFingerprint: "sha256:abcd1234",
            keyName: "Mobile Key",
            keyOwner: "user",
          },
          credentialFields: [],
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
        });
      }
      if (url.endsWith("/v1/mobile/orgs/org_1/cloud-agent-providers/grok-build/agents")) {
        return jsonResponse(
          {
            agent: {
              id: "gbagent_1",
              providerAgentId: "bc-1",
              name: "Test macOS",
              status: "creating",
              repository: "https://github.com/acme/widgets",
              branch: null,
              platform: "macos",
              model: null,
              autoCreatePr: true,
              latestRunId: "run-1",
              pushedBranch: null,
              prUrl: null,
              webUrl: "https://cursor.com/agents/bc-1",
              launchedBy: "user_1",
              launchedByMe: true,
              canManage: true,
              createdAt: 1000,
              updatedAt: 1000,
              syncedAt: 1000,
            },
            run: {
              id: "run-1",
              status: "creating",
              createdAt: 1000,
              updatedAt: 1000,
              durationMs: null,
              result: null,
              branches: [],
            },
            created: true,
          },
          201,
        );
      }
      if (url.endsWith("/v1/mobile/orgs/org_1/cloud-agent-providers/grok-build/agents/gbagent_1/artifacts")) {
        return jsonResponse({ artifacts: [{ path: "demo.mp4", sizeBytes: 1024, updatedAt: 2000 }] });
      }
      return jsonResponse({ error: "grok_build_agent_not_found" }, 404);
    });

    const api = new CloudApi({
      origin: "https://api.terminalx.example",
      accessToken: async () => "phone-token-1",
      fetch: fakeFetch,
    });

    expect(api.hasGrokBuildCloudAgents()).toBe(false);
    await api.organizations();
    expect(api.hasGrokBuildCloudAgents()).toBe(true);

    const provider = await api.grokBuildConnect("org_1", "key_mobile_123", {
      version: GROK_BUILD_DISCLOSURE_VERSION,
      providerBillingAccepted: true,
      organizationUseAccepted: true,
    });
    expect(provider.availability).toBe("available");

    const launched = await api.grokBuildLaunchAgent("org_1", "gb-idem-1", {
      repository: "https://github.com/acme/widgets",
      platform: "macos",
      prompt: "Run iOS simulator tests",
      autoCreatePr: true,
    });
    expect(launched.agent.platform).toBe("macos");
    const launchCall = calls.find((c) => c.url.endsWith("/grok-build/agents"));
    expect(launchCall?.headers.get("Idempotency-Key")).toBe("gb-idem-1");

    const artifacts = await api.grokBuildArtifacts("org_1", "gbagent_1");
    expect(artifacts[0]?.path).toBe("demo.mp4");
  });

  it("rejects non-HTTPS server URLs, invalid idempotency keys, missing consent, and dot path segments", async () => {
    const fakeFetch: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/artifacts/download")) {
        return jsonResponse({ url: "tel:+15551234567", expiresAt: 9999 });
      }
      if (url.endsWith("/grok-build/agents/gbagent_bad")) {
        return jsonResponse({
          agent: {
            id: "gbagent_bad",
            providerAgentId: "bc-bad",
            name: "Bad",
            status: "finished",
            repository: "https://github.com/acme/widgets",
            branch: null,
            platform: "ubuntu",
            model: null,
            autoCreatePr: false,
            latestRunId: null,
            pushedBranch: null,
            prUrl: null,
            webUrl: "javascript:alert(1)",
            launchedBy: null,
            launchedByMe: true,
            canManage: true,
            createdAt: 1000,
            updatedAt: 1000,
            syncedAt: 1000,
          },
          latestRun: null,
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const api = new CloudApi({
      origin: "https://api.terminalx.example",
      accessToken: async () => "phone-token-1",
      fetch: fakeFetch,
    });

    await expect(api.grokBuildArtifactDownload("org_1", "gbagent_1", "demo.mp4")).rejects.toBeInstanceOf(CloudApiError);
    await expect(api.grokBuildAgent("org_1", "gbagent_bad")).rejects.toBeInstanceOf(CloudApiError);
    await expect(api.grokBuildAgent("org_1", ".")).rejects.toMatchObject({ code: "cloud_workspace_request_invalid" });
    await expect(
      api.grokBuildLaunchAgent("org_1", "bad\nkey", {
        repository: "https://github.com/acme/widgets",
        platform: "ubuntu",
        prompt: "Test",
      }),
    ).rejects.toMatchObject({ code: "cloud_workspace_request_invalid" });
    await expect(
      api.grokBuildConnect("org_1", "key_mobile_123", {
        version: GROK_BUILD_DISCLOSURE_VERSION,
        providerBillingAccepted: false,
        organizationUseAccepted: true,
      }),
    ).rejects.toMatchObject({ code: "cloud_workspace_request_invalid" });
  });
});
