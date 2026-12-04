import { beforeEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));

import {
  isArtifactPreviewUrl,
  listRemoteDevProxies,
  registerArtifactPreview,
  startRemoteDevProxy,
  stopRemoteDevProxy,
  unregisterArtifactPreview,
} from "./remoteDevProxy";

beforeEach(() => {
  mockInvoke.mockReset();
});

describe("remoteDevProxy typed IPC wrappers (PRO-615)", () => {
  it("invokes start_remote_dev_proxy, list_remote_dev_proxies, and stop_remote_dev_proxy", async () => {
    const mapping = {
      id: "sess-1:http:5173",
      sessionId: "sess-1",
      remoteHost: "dev-box",
      remotePort: 5173,
      localPort: 54321,
      protocol: "http" as const,
      label: "Vite",
      state: { kind: "active" as const, localAddr: "127.0.0.1:54321" },
    };

    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "start_remote_dev_proxy") return mapping;
      if (cmd === "list_remote_dev_proxies") return [mapping];
      if (cmd === "stop_remote_dev_proxy") return true;
      return null;
    });

    const started = await startRemoteDevProxy({
      sessionId: "sess-1",
      remoteHost: "dev-box",
      remotePort: 5173,
      protocol: "http",
      localUpstreamPort: 15173,
      label: "Vite",
    });
    expect(started).toEqual(mapping);
    expect(mockInvoke).toHaveBeenCalledWith("start_remote_dev_proxy", {
      input: {
        sessionId: "sess-1",
        remoteHost: "dev-box",
        remotePort: 5173,
        protocol: "http",
        localUpstreamPort: 15173,
        label: "Vite",
      },
    });

    const listed = await listRemoteDevProxies("sess-1");
    expect(listed).toEqual([mapping]);
    expect(mockInvoke).toHaveBeenCalledWith("list_remote_dev_proxies", { sessionId: "sess-1" });

    const stopped = await stopRemoteDevProxy("sess-1:http:5173");
    expect(stopped).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith("stop_remote_dev_proxy", {
      mappingId: "sess-1:http:5173",
    });
  });

  it("validates artifact:// URLs and wraps artifact preview IPC commands", async () => {
    expect(isArtifactPreviewUrl("artifact://demo-app/")).toBe(true);
    expect(isArtifactPreviewUrl("artifact://preview_1/index.html")).toBe(true);
    expect(isArtifactPreviewUrl("http://localhost:5173")).toBe(false);
    expect(isArtifactPreviewUrl("artifact://-bad/")).toBe(false);

    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "register_artifact_preview") {
        return {
          artifactId: "demo-app",
          origin: "artifact://demo-app",
          entryUrl: "artifact://demo-app/index.html",
          sourceKind: "directory",
        };
      }
      if (cmd === "unregister_artifact_preview") return true;
      return null;
    });

    const reg = await registerArtifactPreview("demo-app", "/tmp/demo");
    expect(reg.entryUrl).toBe("artifact://demo-app/index.html");
    expect(mockInvoke).toHaveBeenCalledWith("register_artifact_preview", {
      artifactId: "demo-app",
      rootDir: "/tmp/demo",
    });

    expect(await unregisterArtifactPreview("demo-app")).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith("unregister_artifact_preview", {
      artifactId: "demo-app",
    });
  });
});
