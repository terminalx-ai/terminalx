import { beforeEach, describe, expect, it, vi } from "vitest";
import { getErrorToasts, dismissError } from "@/lib/errorToasts";
import { getPrefs, setPrefs } from "@/lib/prefs";
import type { ExternalApp } from "./externalApps";

const { invoke, openPath } = vi.hoisted(() => ({
  invoke: vi.fn(),
  openPath: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/lib/api", async (orig) => {
  const actual = await orig<typeof import("@/lib/api")>();
  return { ...actual, fs: { ...actual.fs, openPath } };
});

const {
  loadExternalApps,
  openInDefaultExternalApp,
  openInExternalApp,
  orderExternalApps,
  rememberExternalApp,
  resetExternalAppsForTest,
} = await import("./externalApps");

const SAMPLE_APPS: ExternalApp[] = [
  { id: "cursor", name: "Cursor", category: "editor", bundleId: "com.todesktop.230313mzl4w4u92", icon: null, supportsLine: true },
  { id: "vscode", name: "VS Code", category: "editor", bundleId: "com.microsoft.VSCode", icon: null, supportsLine: true },
  { id: "ghostty", name: "Ghostty", category: "terminal", bundleId: "com.mitchellh.ghostty", icon: null, supportsLine: false },
  { id: "terminal", name: "Terminal", category: "terminal", bundleId: "com.apple.Terminal", icon: null, supportsLine: false },
];

beforeEach(() => {
  localStorage.clear();
  setPrefs({ defaultExternalApp: null, recentExternalApps: [] });
  resetExternalAppsForTest();
  for (const t of getErrorToasts()) dismissError(t.id);
  invoke.mockReset();
  openPath.mockReset();
});

describe("externalApps (PRO-247)", () => {
  it("orders apps MRU-first with default app leading", () => {
    const ordered = orderExternalApps(SAMPLE_APPS, "vscode", ["ghostty", "cursor"]);
    expect(ordered.map((a) => a.id)).toEqual(["vscode", "ghostty", "cursor", "terminal"]);
  });

  it("persists default app and MRU list when opening an app with file and line", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "external_apps_list") return SAMPLE_APPS;
      if (cmd === "external_apps_open") return undefined;
      throw new Error(cmd);
    });

    await loadExternalApps();
    const ok = await openInExternalApp("vscode", { path: "/repo/src/app.ts", line: 51 });
    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith("external_apps_open", {
      appId: "vscode",
      path: "/repo/src/app.ts",
      line: 51,
      col: null,
    });
    expect(getPrefs().defaultExternalApp).toBe("vscode");
    expect(getPrefs().recentExternalApps[0]).toBe("vscode");

    // Default app persists and is used by openInDefaultExternalApp.
    await openInDefaultExternalApp({ path: "/repo/src/next.ts", line: 12 });
    expect(invoke).toHaveBeenLastCalledWith("external_apps_open", {
      appId: "vscode",
      path: "/repo/src/next.ts",
      line: 12,
      col: null,
    });
  });

  it("raises a 'No terminal app found' toast with 'Use Terminal' recovery when a terminal is missing", async () => {
    invoke.mockImplementation(async (cmd: string, args?: { appId?: string }) => {
      if (cmd === "external_apps_list") return SAMPLE_APPS;
      if (cmd === "external_apps_open" && args?.appId === "ghostty") {
        throw new Error("APP_NOT_FOUND:terminal:Ghostty");
      }
      if (cmd === "external_apps_open" && args?.appId === "terminal") {
        return undefined;
      }
      throw new Error(cmd);
    });

    const onChooseApps = vi.fn();
    const ok = await openInExternalApp("ghostty", { path: "/repo" }, { onChooseApps });
    expect(ok).toBe(false);

    const toasts = getErrorToasts();
    expect(toasts).toHaveLength(1);
    expect(toasts[0].title).toBe("No terminal app found");
    const labels = toasts[0].actions?.map((a) => a.label);
    expect(labels).toContain("Use Terminal");
    expect(labels).toContain("Choose apps…");

    const useTerminal = toasts[0].actions!.find((a) => a.label === "Use Terminal")!;
    await useTerminal.run();
    expect(invoke).toHaveBeenCalledWith("external_apps_open", {
      appId: "terminal",
      path: "/repo",
      line: null,
      col: null,
    });
    expect(getPrefs().defaultExternalApp).toBe("terminal");
  });

  it("remembers MRU ordering cleanly across multiple switches", () => {
    rememberExternalApp("cursor");
    rememberExternalApp("vscode");
    rememberExternalApp("cursor");
    expect(getPrefs().defaultExternalApp).toBe("cursor");
    expect(getPrefs().recentExternalApps).toEqual(["cursor", "vscode"]);
  });
});
